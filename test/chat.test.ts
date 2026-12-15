import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { completeCode, inlineEdit, parseJsonObject, stripFences, suggestRenames } from '../src/main/chat/assist';
import { ChatService } from '../src/main/chat/chatService';
import { AuditLog } from '../src/main/orchestrator/audit';
import { PermissionGate } from '../src/main/orchestrator/permissions';
import type { GenerateRequest, ModelProvider, ModelTurn } from '../src/main/orchestrator/provider';
import { MockProvider } from '../src/main/orchestrator/providers/mock';
import { MockAssistProvider } from '../src/main/orchestrator/providers/mockAssist';
import { Workspace } from '../src/main/services/workspace';
import type { ApprovalRequest, ChatEvent } from '../src/shared/types';
import { makeRepos } from './helpers';

function setup(provider: ModelProvider | ((ws: Workspace) => ModelProvider), files: Record<string, string>, decide: 'once' | 'deny' = 'once') {
  const { roots } = makeRepos({ app: files });
  const workspace = new Workspace(roots);
  const audit = new AuditLog();
  const approvals: Array<Omit<ApprovalRequest, 'id'>> = [];
  const gate = new PermissionGate(workspace, new Set(), async (r) => {
    approvals.push(r);
    return decide;
  }, audit);
  const p = typeof provider === 'function' ? provider(workspace) : provider;
  const chat = new ChatService({ workspace, gate, audit, provider: () => p, maxSteps: () => 12 });
  const events: ChatEvent[] = [];
  chat.on('event', (e: ChatEvent) => events.push(e));
  return { root: roots[0], chat, events, approvals, audit };
}

const SOURCE = "export function add(a, b) {\n  return a + b;\n}\n\nconst TODO = 'subtract';\n\nexport function mul(a, b) {\n  return a * b;\n}\n";

describe('chat agent', () => {
  it('ask mode proposes edits without touching disk, then applies the chosen hunks', async () => {
    const { root, chat, events } = setup((ws) => new MockAssistProvider(ws, 0), { 'src/math.js': SOURCE, 'package.json': '{"scripts":{"test":"node -e 0"}}' });
    await chat.send('s1', 'Fix the TODO', 'ask');
    expect(fs.readFileSync(path.join(root, 'src/math.js'), 'utf8')).toBe(SOURCE);
    const p = chat.proposal('s1')!;
    expect(p.files).toHaveLength(1);
    expect(p.files[0].path).toBe('app/src/math.js');
    expect(p.files[0].hunks[0].lines).toContain("-const TODO = 'subtract';");
    const steps = events.filter((e) => e.type === 'step').map((e) => (e as { step: { kind: string; text: string } }).step);
    expect(steps.map((s) => s.kind)).toEqual(['user', 'assistant', 'tool', 'tool', 'assistant', 'edit', 'assistant']);
    expect(events.some((e) => e.type === 'edits' && e.proposal)).toBe(true);
    const applied = await chat.applyEdits('s1', p.files[0].hunks.map((x) => x.id));
    expect(applied.status).toBe('applied');
    expect(fs.readFileSync(path.join(root, 'src/math.js'), 'utf8')).not.toContain('TODO');
    expect(chat.proposal('s1')).toBeNull();
  });

  it('agent mode writes, runs the tests with approval, and rejecting a hunk reverts it', async () => {
    const { root, chat, events, approvals } = setup((ws) => new MockAssistProvider(ws, 0), { 'src/math.js': SOURCE, 'package.json': '{"scripts":{"test":"node -e \\"process.exit(0)\\""}}' });
    await chat.send('s2', 'Resolve the TODO and run the tests', 'agent');
    expect(fs.readFileSync(path.join(root, 'src/math.js'), 'utf8')).not.toContain('TODO');
    expect(approvals.map((a) => a.kind)).toEqual(['shell']);
    const last = events.filter((e) => e.type === 'step').pop() as { step: { text: string } };
    expect(last.step.text).toMatch(/tests pass/);
    await chat.discardEdits('s2');
    expect(fs.readFileSync(path.join(root, 'src/math.js'), 'utf8')).toBe(SOURCE);
  });

  it('refuses to apply when the file changed on disk after the proposal', async () => {
    const { root, chat } = setup((ws) => new MockAssistProvider(ws, 0), { 'src/math.js': SOURCE });
    await chat.send('s3', 'fix todo', 'ask');
    fs.writeFileSync(path.join(root, 'src/math.js'), SOURCE + '\n');
    await expect(chat.applyEdits('s3', ['f0h0'])).rejects.toThrow(/Changed on disk/);
  });

  it('passes @file, @folder and @symbol context to the model', async () => {
    let seen = '';
    const provider: ModelProvider = {
      name: 'spy',
      model: 'spy',
      async generate(req: GenerateRequest): Promise<ModelTurn> {
        seen = (req.messages[0] as { text: string }).text;
        expect(req.tools.map((t) => t.name)).not.toContain('run_command');
        return { text: 'ok', toolCalls: [] };
      },
    };
    const { root, chat } = setup(provider, { 'src/math.js': SOURCE, 'src/util/strings.js': 'export class Slugger {}\n' });
    await chat.send('s4', 'Explain these', 'ask', [
      { kind: 'file', value: path.join(root, 'src/math.js'), label: 'math.js' },
      { kind: 'folder', value: path.join(root, 'src/util'), label: 'util' },
      { kind: 'symbol', value: 'Slugger', label: 'Slugger' },
    ]);
    expect(seen).toContain('### file app/src/math.js');
    expect(seen).toContain('return a * b;');
    expect(seen).toContain('### folder app/src/util\nstrings.js');
    expect(seen).toMatch(/### symbol Slugger \(class\) in app\/src\/util\/strings\.js:1/);
  });

  it('edit_file reports missing and ambiguous matches back to the model', async () => {
    const provider = new MockProvider({
      workers: {},
      defaultWorker: [
        { call: 'edit_file', args: { repo: 'app', path: 'a.txt', old_text: 'zzz', new_text: 'y' } },
        { call: 'edit_file', args: { repo: 'app', path: 'a.txt', old_text: 'x', new_text: 'y' } },
        { call: 'write_file', args: { repo: 'app', path: 'new/b.txt', content: 'hello\n' } },
        { text: 'done' },
      ],
    });
    const { root, chat, events } = setup(provider, { 'a.txt': 'x\nx\n' });
    await chat.send('s5', 'go', 'ask');
    const tools = events.flatMap((e) => (e.type === 'step' && e.step.kind === 'tool' ? [e.step] : []));
    expect(tools[0].detail).toMatch(/not found/);
    expect(tools[1].detail).toMatch(/more than once/);
    const p = chat.proposal('s5')!;
    expect(p.files.map((f) => [f.path, f.status])).toEqual([['app/new/b.txt', 'added']]);
    await chat.discardEdits('s5');
    expect(fs.existsSync(path.join(root, 'new/b.txt'))).toBe(false);
  });

  it('stop aborts a running chat', async () => {
    const provider = new MockProvider({ workers: {}, defaultWorker: [{ hang: true }] });
    const { chat, events } = setup(provider, { 'a.txt': 'x' });
    const done = chat.send('s6', 'wait', 'agent');
    await new Promise((r) => setTimeout(r, 50));
    expect(chat.isRunning('s6')).toBe(true);
    expect(chat.stop('s6')).toBe(true);
    await done;
    expect(chat.isRunning('s6')).toBe(false);
    expect(events.some((e) => e.type === 'step' && e.step.text === 'Stopped.')).toBe(true);
  });

  it('denied commands are reported as failed steps', async () => {
    const provider = new MockProvider({ workers: {}, defaultWorker: [{ call: 'run_command', args: { repo: 'app', command: 'echo hi' } }, { text: 'ok' }] });
    const { chat, events } = setup(provider, { 'a.txt': 'x' }, 'deny');
    await chat.send('s7', 'run it', 'agent');
    const tool = events.find((e) => e.type === 'step' && e.step.kind === 'tool') as { step: { ok: boolean; detail: string } };
    expect(tool.step.ok).toBe(false);
    expect(tool.step.detail).toBe('denied by user');
  });
});

describe('assist helpers', () => {
  const echo = (text: string): ModelProvider => ({ name: 'echo', model: 'echo', generate: async () => ({ text, toolCalls: [] }) });

  it('strips fences and repeated prefix from completions', async () => {
    expect(stripFences('```ts\nconst a = 1;\n```')).toBe('const a = 1;');
    expect(await completeCode(echo('  return a'), { file: 'a.ts', language: 'typescript', prefix: 'function f(a) {\n  return a', suffix: '' })).toBe('');
    expect(await completeCode(echo('```js\n + b;\n```'), { file: 'a.ts', language: 'typescript', prefix: 'x = a', suffix: '' })).toBe(' + b;');
  });

  it('runs an inline edit through the scripted provider', async () => {
    const p = new MockAssistProvider(new Workspace([]), 0);
    expect(await inlineEdit(p, { file: 'a.js', language: 'javascript', before: '', selection: 'var x = "a";', after: '', instruction: 'tidy' })).toBe("const x = 'a';");
  });

  it('parses JSON replies and applies model-suggested renames through scope analysis', async () => {
    expect(parseJsonObject('Here:\n```json\n{"a":"b"}\n```')).toEqual({ a: 'b' });
    expect(parseJsonObject('nope')).toEqual({});
    const code = 'function a(b){var c=[b];return c.length}console.log(a(1));';
    const res = await suggestRenames(new MockAssistProvider(new Workspace([]), 0), code);
    expect(res.applied).toBe(3);
    expect(res.code).toContain('function fn(arg)');
    expect(res.code).toContain('items.length');
  });
});
