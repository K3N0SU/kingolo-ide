import fs from 'node:fs';
import path from 'node:path';
import type { Workspace } from '../../services/workspace';
import type { ChatMessage, GenerateRequest, ModelProvider, ModelTurn, ToolResult } from '../provider';
import { MockProvider, TODO_FIXES, createDemoScript } from './mock';

function lastUserIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i;
  return -1;
}

function between(text: string, tag: string): string {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(text);
  return m ? m[1] : '';
}

export function mockWordCompletion(prefix: string, suffix: string): string {
  const m = /([A-Za-z_$][\w$]*)$/.exec(prefix);
  if (!m) return '';
  const partial = m[1];
  const words = new Map<string, number>();
  for (const w of (prefix + ' ' + suffix).match(/[A-Za-z_$][\w$]{2,}/g) ?? []) words.set(w, (words.get(w) ?? 0) + 1);
  let best = '';
  let score = 0;
  for (const [w, n] of words) {
    if (w.length <= partial.length || !w.startsWith(partial)) continue;
    if (n > score || (n === score && w.length < best.length)) {
      best = w;
      score = n;
    }
  }
  return best ? best.slice(partial.length) : '';
}

export function mockInlineEdit(selection: string, instruction: string): string {
  let out = selection.replace(/\bvar\s+/g, 'const ').replace(/"([^"\\\n]*)"/g, "'$1'");
  if (/arrow/i.test(instruction)) {
    out = out.replace(/function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g, 'const $1 = ($2) => {');
  }
  if (/semicolon/i.test(instruction)) out = out.replace(/([^;{}\s])\s*$/gm, '$1;');
  if (/upper/i.test(instruction)) out = out.toUpperCase();
  if (/strict|===/i.test(instruction)) out = out.replace(/([^=!])==([^=])/g, '$1===$2').replace(/!=([^=])/g, '!==$1');
  return out;
}

export function mockRenames(candidatesJson: string): Record<string, string> {
  let list: Array<{ id: string; kind: string; snippet: string }> = [];
  try {
    list = JSON.parse(candidatesJson);
  } catch {
    return {};
  }
  const counters = new Map<string, number>();
  const out: Record<string, string> = {};
  for (const c of list) {
    let base = c.kind === 'function' ? 'fn' : c.kind === 'param' ? 'arg' : c.kind === 'class' ? 'Klass' : c.kind === 'catch' ? 'err' : 'value';
    if (c.kind === 'variable' || c.kind === 'param') {
      if (/=\s*\[/.test(c.snippet)) base = 'items';
      else if (/=\s*['"`]/.test(c.snippet)) base = 'text';
      else if (/=\s*\{/.test(c.snippet)) base = 'obj';
      else if (/=\s*(function|\()/.test(c.snippet)) base = 'handler';
      else if (/=\s*\d/.test(c.snippet)) base = 'count';
    }
    const n = (counters.get(base) ?? 0) + 1;
    counters.set(base, n);
    out[c.id] = n === 1 ? base : `${base}${n}`;
  }
  return out;
}

function testCommand(root: string): string | null {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg.scripts?.test) return 'npm test';
  } catch {
  }
  return null;
}

export class MockAssistProvider implements ModelProvider {
  readonly name = 'mock';
  readonly model = 'scripted';
  private seq = 0;

  constructor(private readonly workspace: Workspace, private readonly pace = 250) {}

  private turn(text: string | undefined, call?: { name: string; args: Record<string, unknown> }): ModelTurn {
    const toolCalls = call ? [{ id: `assist-${++this.seq}`, name: call.name, args: call.args }] : [];
    return { text, toolCalls, usage: { inputTokens: 200, outputTokens: Math.ceil(JSON.stringify({ text, call }).length / 4) } };
  }

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const ui = lastUserIndex(req.messages);
    const user = ui >= 0 ? (req.messages[ui] as { text: string }).text : '';
    if (req.agent === 'complete') return this.turn(mockWordCompletion(between(user, 'prefix'), between(user, 'suffix')));
    if (req.agent === 'inline-edit') return this.turn(mockInlineEdit(between(user, 'selection'), between(user, 'instruction')));
    if (req.agent === 'rename') return this.turn(JSON.stringify(mockRenames(between(user, 'candidates'))));
    await new Promise((r) => setTimeout(r, this.pace));
    if (req.signal?.aborted) throw new Error('aborted');
    const after = req.messages.slice(ui + 1);
    const step = after.filter((m) => m.role === 'model').length;
    const last = [...after].reverse().find((m) => m.role === 'tool') as { results: ToolResult[] } | undefined;
    const out = (last?.results[0]?.output ?? {}) as Record<string, unknown>;
    const agentMode = req.tools.some((t) => t.name === 'run_command');
    const request = user.split('\n\nAttached context')[0];
    const repo = this.workspace.list()[0]?.name;

    if (/todo/i.test(request) && repo) {
      const state = this.todoState(req.messages.slice(ui + 1));
      if (step === 0) return this.turn('Looking for TODO markers first.', { name: 'search', args: { query: 'TODO' } });
      if (step === 1) {
        const hit = ((out.hits as string[]) ?? [])[0];
        if (!hit) return this.turn('There are no TODO markers in the workspace.');
        const file = hit.slice(0, hit.search(/:\d+:/));
        const folder = this.workspace.list().find((f) => file.toLowerCase().startsWith(f.root.toLowerCase()));
        state.repo = folder?.name ?? repo;
        state.file = (folder ? path.relative(folder.root, file) : file).replace(/\\/g, '/');
        return this.turn(undefined, { name: 'read_file', args: { repo: state.repo, path: state.file } });
      }
      if (step === 2) {
        const content = String(out.content ?? '');
        const line = /^.*TODO.*$/m.exec(content)?.[0];
        if (!line) return this.turn('The file no longer contains the TODO.');
        let next = content;
        for (const [re, rep] of TODO_FIXES) next = next.replace(re, rep);
        if (next === content) next = content.replace(line + '\n', '');
        const a = content.split('\n');
        const b = next.split('\n');
        let head = 0;
        while (head < a.length && head < b.length && a[head] === b[head]) head++;
        let tail = 0;
        while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
        const removed = a.slice(head, a.length - tail);
        const added = b.slice(head, b.length - tail);
        return this.turn(`Replacing the TODO in ${state.file}.`, {
          name: 'edit_file',
          args: { repo: state.repo, path: state.file, old_text: removed.join('\n'), new_text: added.join('\n') },
        });
      }
      if (step === 3 && agentMode) {
        const folder = this.workspace.byName(state.repo ?? repo);
        const command = testCommand(folder?.root ?? '');
        if (!command) return this.turn(`Done. I resolved the TODO in ${state.file}. This repo has no test script, so there was nothing to run.`);
        return this.turn('Running the tests to check the change.', { name: 'run_command', args: { repo: state.repo, command } });
      }
      if (agentMode) {
        const code = out.exitCode;
        return this.turn(code === 0 ? `Done. I resolved the TODO in ${state.file} and the tests pass.` : `I resolved the TODO in ${state.file}, but the test command exited with ${String(code ?? out.error)}.`);
      }
      return this.turn(`I proposed an edit to ${state.file} that replaces the TODO. Review it below and apply the hunks you want.`);
    }

    const files = [...user.matchAll(/^### (file|folder|symbol) (.+)$/gm)].map((m) => `${m[1]} ${m[2]}`);
    const symbols = [...new Set([...user.matchAll(/(?:function|class|const|let)\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))].slice(0, 8);
    if (step === 0 && !files.length && repo) return this.turn(undefined, { name: 'repo_map', args: { repo } });
    const outline = typeof out.outline === 'string' ? out.outline.split('\n').slice(0, 6).join('\n') : '';
    const parts = [
      files.length ? `You attached ${files.join(', ')}.` : `Here is the outline of ${repo ?? 'the workspace'}:\n${outline}`,
      symbols.length ? `It defines ${symbols.map((s) => `\`${s}\``).join(', ')}.` : '',
      'This answer comes from the offline scripted provider. Pick a real model in Settings for real answers.',
    ];
    return this.turn(parts.filter(Boolean).join('\n\n'));
  }

  private lastState: { key: string; repo?: string; file?: string } = { key: '' };

  private todoState(after: ChatMessage[]): { repo?: string; file?: string } {
    const first = after.find((m) => m.role === 'model') as { toolCalls: Array<{ id: string }> } | undefined;
    const key = first?.toolCalls[0]?.id ?? 'none';
    if (this.lastState.key !== key) this.lastState = { key };
    const read = after.flatMap((m) => (m.role === 'model' ? m.toolCalls : [])).find((c) => c.name === 'read_file');
    if (read) {
      this.lastState.repo = String(read.args.repo);
      this.lastState.file = String(read.args.path);
    }
    return this.lastState;
  }
}

export class RoutingMockProvider implements ModelProvider {
  readonly name = 'mock';
  readonly model = 'scripted';
  private readonly orchestration: MockProvider;
  private readonly assist: MockAssistProvider;

  constructor(workspace: Workspace) {
    this.orchestration = new MockProvider(createDemoScript(workspace));
    this.assist = new MockAssistProvider(workspace);
  }

  generate(req: GenerateRequest): Promise<ModelTurn> {
    return req.agent === 'planner' || req.agent === 'worker' ? this.orchestration.generate(req) : this.assist.generate(req);
  }
}
