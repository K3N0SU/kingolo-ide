import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { chatSystemPrompt, chatTools, ChatService, readMemory, type ChatServiceOptions } from '../src/main/chat/chatService';
import { failureDigest, verifyCommands } from '../src/main/chat/verify';
import { AuditLog } from '../src/main/orchestrator/audit';
import { PermissionGate } from '../src/main/orchestrator/permissions';
import type { GenerateRequest, ModelProvider, ModelTurn, ToolCall } from '../src/main/orchestrator/provider';
import { Workspace } from '../src/main/services/workspace';
import type { ApprovalRequest, ChatEvent } from '../src/shared/types';
import { makeRepos } from './helpers';

type Script = (req: GenerateRequest, n: number) => ModelTurn;

class ScriptProvider implements ModelProvider {
  readonly name = 'mock' as const;
  readonly model = 'script';
  calls: GenerateRequest[] = [];
  constructor(private readonly script: Script) {}
  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const snap = { ...req, messages: [...req.messages] };
    this.calls.push(snap);
    return this.script(snap, this.calls.length - 1);
  }
}

let seq = 0;
const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: `c${++seq}`, name, args });
const turn = (text: string, ...toolCalls: ToolCall[]): ModelTurn => ({ text, toolCalls });

function setup(script: Script | ScriptProvider, files: Record<string, string>, extra: Partial<ChatServiceOptions> = {}, decide: 'once' | 'deny' = 'once') {
  const { roots } = makeRepos({ app: files });
  const workspace = new Workspace(roots);
  const audit = new AuditLog();
  const approvals: Array<Omit<ApprovalRequest, 'id'>> = [];
  const gate = new PermissionGate(workspace, new Set(), async (r) => {
    approvals.push(r);
    return decide;
  }, audit);
  const provider = script instanceof ScriptProvider ? script : new ScriptProvider(script);
  const chat = new ChatService({ workspace, gate, audit, provider: () => provider, maxSteps: () => 12, ...extra });
  const events: ChatEvent[] = [];
  chat.on('event', (e: ChatEvent) => events.push(e));
  return { root: roots[0], workspace, chat, events, approvals, provider, audit };
}

const steps = (events: ChatEvent[]) => events.flatMap((e) => (e.type === 'step' ? [e.step] : []));
const lastResult = (req: GenerateRequest) => {
  const m = req.messages[req.messages.length - 1];
  return m.role === 'tool' ? (m.results[0].output as Record<string, unknown>) : null;
};

describe('chat modes and tools', () => {
  it('plan mode offers only read-only tools and the plan prompt', () => {
    const names = chatTools('plan', { semantic: true, web: true, terminal: true, delegate: true, mcp: [{ name: 'mcp__x__y', description: '', parameters: {} }] }).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['read_file', 'search', 'semantic_search', 'web_fetch', 'terminal_output', 'remember', 'delegate']));
    expect(names).not.toEqual(expect.arrayContaining(['write_file']));
    for (const banned of ['write_file', 'edit_file', 'run_command', 'mcp__x__y']) expect(names).not.toContain(banned);
    const agent = chatTools('agent', { mcp: [{ name: 'mcp__x__y', description: '', parameters: {} }] }).map((t) => t.name);
    expect(agent).toContain('mcp__x__y');
    expect(chatTools('ask', { mcp: [{ name: 'mcp__x__y', description: '', parameters: {} }] }).map((t) => t.name)).not.toContain('mcp__x__y');
  });

  it('plan mode refuses a write the model attempts anyway', async () => {
    const { root, chat, provider } = setup((req, n) => (n === 0 ? turn('', call('write_file', { repo: 'app', path: 'a.txt', content: 'x' })) : turn(`result: ${JSON.stringify(lastResult(req))}`)), { 'README.md': 'hi\n' });
    await chat.send('p', 'plan something', 'plan');
    expect(fs.existsSync(path.join(root, 'a.txt'))).toBe(false);
    expect(chat.proposal('p')).toBeNull();
    expect(lastResult(provider.calls[1])).toMatchObject({ error: 'write_file is not available in plan mode' });
  });

  it('remember writes the memory file and later prompts include it', async () => {
    const { root, workspace, chat, provider } = setup((_r, n) => (n === 0 ? turn('', call('remember', { repo: 'app', note: 'Run tests with  npm test -- --run' })) : n === 1 ? turn('', call('remember', { repo: 'app', note: 'Run tests with npm test -- --run' })) : turn('saved')), { 'README.md': 'hi\n' });
    await chat.send('m', 'remember how to test', 'ask');
    const mem = fs.readFileSync(path.join(root, '.kingolo', 'memory.md'), 'utf8');
    expect(mem).toBe('- Run tests with npm test -- --run\n');
    expect(lastResult(provider.calls[2])).toMatchObject({ note: 'already remembered' });
    expect(readMemory(workspace)).toContain('## app\n- Run tests with npm test -- --run');
    expect(chatSystemPrompt(workspace, 'agent')).toContain('Project memory');
    await chat.send('m2', 'next', 'ask');
    expect(provider.calls[provider.calls.length - 1].system).toContain('Run tests with npm test -- --run');
  });

  it('wires semantic search, web fetch and terminal output', async () => {
    const queries: string[] = [];
    const { chat, provider } = setup(
      (_r, n) =>
        [
          turn('', call('semantic_search', { query: 'where is auth', k: 3 })),
          turn('', call('web_fetch', { url: 'https://example.com/docs' })),
          turn('', call('terminal_output', { lines: 2 })),
          turn('done'),
        ][n],
      { 'src/auth.js': 'export function login() {}\n' },
      {
        semanticSearch: async (q, k) => {
          queries.push(`${q}:${k}`);
          return [{ file: 'X', startLine: 1, endLine: 4, text: 'export function login() {}', score: 0.91234 }];
        },
        fetchUrl: async (url) => ({ finalUrl: url, status: 200, title: 'Docs', text: '# Docs\nhello', truncated: false }),
        terminalOutput: (n) => ['a', 'b', 'c'].slice(-n).join('\n'),
      },
    );
    await chat.send('w', 'go', 'ask');
    expect(queries).toEqual(['where is auth:3']);
    expect(lastResult(provider.calls[1])).toMatchObject({ results: [{ lines: '1-4', score: 0.9123 }] });
    expect(lastResult(provider.calls[2])).toMatchObject({ title: 'Docs', content: '# Docs\nhello' });
    expect(lastResult(provider.calls[3])).toEqual({ output: 'b\nc' });
  });

  it('delegate runs read-only helpers in parallel and returns their findings', async () => {
    let concurrent = 0;
    let peak = 0;
    const provider = new ScriptProvider(() => turn('unused'));
    provider.generate = async (req: GenerateRequest) => {
      req = { ...req, messages: [...req.messages] };
      provider.calls.push(req);
      if (req.system.startsWith('You are a research helper')) {
        concurrent++;
        peak = Math.max(peak, concurrent);
        await new Promise((r) => setTimeout(r, 40));
        concurrent--;
        const first = req.messages[0];
        const asked = first.role === 'user' ? first.text : '';
        if (req.messages.length === 1) return turn('', call('read_file', { repo: 'app', path: asked.endsWith(' a') ? 'a.js' : 'b.js' }));
        return turn(`finding for ${asked}`);
      }
      const last = req.messages[req.messages.length - 1];
      if (last.role === 'user') return turn('', call('delegate', { tasks: [{ title: 'A', instructions: 'look at a' }, { title: 'B', instructions: 'look at b' }] }));
      return turn(`summary: ${JSON.stringify(lastResult(req))}`);
    };
    const { chat, events } = setup(provider, { 'a.js': 'a\n', 'b.js': 'b\n' });
    await chat.send('d', 'investigate', 'plan');
    expect(peak).toBe(2);
    const final = steps(events).filter((s) => s.kind === 'assistant').pop()!.text;
    expect(final).toContain('finding for look at a');
    expect(final).toContain('finding for look at b');
    expect(steps(events).map((s) => s.text)).toEqual(expect.arrayContaining(['A › Read app/a.js', 'B › Read app/b.js', 'A: done', 'B: done']));
    expect(new Set(steps(events).map((s) => s.id)).size).toBe(steps(events).length);
  });

  it('MCP tools need approval in agent mode and return the server output', async () => {
    const calls: string[] = [];
    const { chat, approvals, provider } = setup(
      (_r, n) => [turn('', call('mcp__gh__issues', { q: 'bug' })), turn('ok')][n],
      { 'a.js': '' },
      { mcp: { tools: () => [{ name: 'mcp__gh__issues', description: 'list issues', parameters: { type: 'object', properties: {} } }], call: async (name, args) => (calls.push(`${name}:${JSON.stringify(args)}`), { text: 'issue #1', isError: false }) } },
    );
    await chat.send('x', 'list issues', 'agent');
    expect(approvals).toHaveLength(1);
    expect(approvals[0].detail).toContain('mcp__gh__issues');
    expect(calls).toEqual(['mcp__gh__issues:{"q":"bug"}']);
    expect(lastResult(provider.calls[1])).toEqual({ output: 'issue #1' });
  });

  it('a denied MCP call is not executed', async () => {
    const calls: string[] = [];
    const { chat, provider } = setup(
      (_r, n) => [turn('', call('mcp__gh__issues', {})), turn('ok')][n],
      { 'a.js': '' },
      { mcp: { tools: () => [{ name: 'mcp__gh__issues', description: '', parameters: {} }], call: async (name) => (calls.push(name), { text: '', isError: false }) } },
      'deny',
    );
    await chat.send('x', 'go', 'agent');
    expect(calls).toEqual([]);
    expect(lastResult(provider.calls[1])).toEqual({ error: 'denied by user' });
  });
});

describe('checkpoints', () => {
  it('rolls every agent edit back to before a chosen request, including created files', async () => {
    const script: Script = (req) => {
      const last = req.messages[req.messages.length - 1];
      if (last.role === 'user' && last.text === 'first') return turn('', call('write_file', { repo: 'app', path: 'a.txt', content: 'A1' }));
      if (last.role === 'user' && last.text === 'second') return turn('', call('write_file', { repo: 'app', path: 'a.txt', content: 'A2' }), call('write_file', { repo: 'app', path: 'new.txt', content: 'N' }));
      return turn('done');
    };
    const { root, chat } = setup(script, { 'a.txt': 'A0' });
    await chat.send('c', 'first', 'agent');
    await chat.send('c', 'second', 'agent');
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A2');
    const cps = chat.checkpoints('c');
    expect(cps.map((c) => c.label)).toEqual(['first', 'second']);
    expect(cps[1].files.sort()).toEqual(['app/a.txt', 'app/new.txt']);
    await chat.rollback('c', cps[1].id);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A1');
    expect(fs.existsSync(path.join(root, 'new.txt'))).toBe(false);
    expect(chat.checkpoints('c')).toHaveLength(1);
    expect(chat.proposal('c')!.files.map((f) => f.path)).toEqual(['app/a.txt']);
    await chat.rollback('c', cps[0].id);
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('A0');
    expect(chat.proposal('c')).toBeNull();
  });

  it('ask mode does not create checkpoints', async () => {
    const { chat } = setup(() => turn('hi'), {});
    await chat.send('a', 'hello', 'ask');
    expect(chat.checkpoints('a')).toEqual([]);
  });
});

describe('auto verify', () => {
  it('runs checks after agent edits and sends failures back until they pass', async () => {
    const script: Script = (req) => {
      const last = req.messages[req.messages.length - 1];
      if (last.role === 'user' && last.text === 'make it') return turn('', call('write_file', { repo: 'app', path: 'value.txt', content: 'bad' }));
      if (last.role === 'user' && last.text.startsWith('I ran the project checks')) return turn('', call('write_file', { repo: 'app', path: 'value.txt', content: 'good' }));
      return turn('done');
    };
    const check = 'node -e "process.exit(require(\'fs\').readFileSync(\'value.txt\',\'utf8\')===\'good\'?0:(console.log(\'expected good\'),1))"';
    const { root, chat, events, provider, approvals } = setup(script, { 'value.txt': '' }, { autoVerify: () => true, verifyRounds: () => 2, verifyCommands: () => [check] });
    await chat.send('v', 'make it', 'agent');
    expect(fs.readFileSync(path.join(root, 'value.txt'), 'utf8')).toBe('good');
    const feedback = provider.calls.find((c) => c.messages.some((m) => m.role === 'user' && m.text.startsWith('I ran the project checks')));
    expect(feedback).toBeTruthy();
    expect(JSON.stringify(feedback!.messages)).toContain('expected good');
    const texts = steps(events).map((s) => s.text);
    expect(texts).toContain('Checks passed after the edits.');
    expect(texts.filter((t) => t.startsWith('Checked'))).toHaveLength(2);
    expect(approvals.map((a) => a.kind)).toEqual(['shell', 'shell']);
  });

  it('gives up after the configured rounds', async () => {
    const script: Script = (req) => {
      const last = req.messages[req.messages.length - 1];
      if (last.role === 'user') return turn('', call('write_file', { repo: 'app', path: 'v.txt', content: String(Math.random()) }));
      return turn('done');
    };
    const { chat, events } = setup(script, {}, { autoVerify: () => true, verifyRounds: () => 1, verifyCommands: () => ['node -e "process.exit(2)"'] });
    await chat.send('g', 'go', 'agent');
    const texts = steps(events).map((s) => s.text);
    expect(texts).toContain('Checks still fail after 1 fix attempt.');
    expect(texts.filter((t) => t.startsWith('Checked'))).toHaveLength(2);
  });

  it('picks verify commands from the project type', () => {
    const { roots } = makeRepos({
      js: { 'package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'vitest run', typecheck: 'tsc' } }), 'pnpm-lock.yaml': '' },
      none: { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) },
      rs: { 'Cargo.toml': '[package]' },
      go: { 'go.mod': 'module x' },
      py: { 'pyproject.toml': '' },
      mvn: { 'pom.xml': '<project/>' },
    });
    expect(roots.map(verifyCommands)).toEqual([
      ['pnpm run typecheck', 'pnpm run lint', 'pnpm test'],
      [],
      ['cargo test --quiet'],
      ['go vet ./...', 'go test ./...'],
      ['python -m pytest -q'],
      ['mvn -q test'],
    ]);
  });

  it('digests long failure output around the errors', () => {
    const out = [...Array.from({ length: 500 }, (_, i) => `ok line ${i}`), 'FAIL src/a.test.ts', 'AssertionError: expected 1 to be 2', ...Array.from({ length: 500 }, (_, i) => `tail ${i}`)].join('\n');
    const d = failureDigest(out, 3000);
    expect(d.length).toBeLessThanOrEqual(3000);
    expect(d).toContain('AssertionError: expected 1 to be 2');
    expect(d).toContain('tail 499');
  });
});
