import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { applySelectedHunks, makeFileDiff } from '../../shared/lineDiff';
import type { ChatEvent, ChatMode, ChatStep, Mention, Proposal } from '../../shared/types';
import type { AuditLog } from '../orchestrator/audit';
import type { PermissionGate } from '../orchestrator/permissions';
import type { ChatMessage, ModelProvider, ToolCall, ToolResult, ToolSpec } from '../orchestrator/provider';
import { executeTool, WORKER_TOOLS, type ToolEnv } from '../orchestrator/tools';
import type { Workspace } from '../services/workspace';
import { relativeLabel, resolveMentions } from './context';

const READ_TOOLS = ['list_dir', 'read_file', 'search', 'find_symbol', 'repo_map'];

const EDIT_FILE_TOOL: ToolSpec = {
  name: 'edit_file',
  description: 'Replace one exact, unique piece of text in a file with new text. Include enough surrounding lines in old_text to make it unique.',
  parameters: {
    type: 'object',
    properties: {
      repo: { type: 'string', description: 'Workspace folder name.' },
      path: { type: 'string', description: 'Path relative to the repo root.' },
      old_text: { type: 'string', description: 'Exact text to replace. Empty to append to the file.' },
      new_text: { type: 'string', description: 'Replacement text.' },
    },
    required: ['repo', 'path', 'old_text', 'new_text'],
  },
};

export function chatTools(mode: ChatMode): ToolSpec[] {
  const base = WORKER_TOOLS.filter((t) => READ_TOOLS.includes(t.name));
  const write = WORKER_TOOLS.find((t) => t.name === 'write_file')!;
  const run = WORKER_TOOLS.find((t) => t.name === 'run_command')!;
  if (mode === 'ask') {
    return [...base, { ...write, description: 'Propose a full new content for a file. The user reviews the change before it is written.' }, { ...EDIT_FILE_TOOL, description: `${EDIT_FILE_TOOL.description} The user reviews the change before it is written.` }];
  }
  return [...base, write, EDIT_FILE_TOOL, run];
}

export function chatSystemPrompt(workspace: Workspace, mode: ChatMode): string {
  return [
    'You are the coding assistant inside Kingolo IDE. Answer questions about the user\'s code and make changes when asked.',
    mode === 'ask'
      ? 'You are in ask mode. File writes are proposals: they are shown to the user as a diff and only written if accepted. You cannot run commands.'
      : 'You are in agent mode. Work step by step with the tools until the job is done: read and search code, edit files, and run builds or tests (each command needs the user\'s approval). When you are finished, reply with a short summary and no tool calls.',
    'Prefer edit_file for small changes to existing files and write_file for new files. Paths are relative to the repo root.',
    'Be concise. Use Markdown code blocks for code.',
    'Workspace repos:',
    ...workspace.list().map((f) => `- ${f.name}: ${f.root}`),
  ].join('\n');
}

interface EditRecord {
  file: string;
  original: string | null;
  proposed: string;
  onDisk: boolean;
}

interface Session {
  id: string;
  messages: ChatMessage[];
  abort?: AbortController;
  edits: Map<string, EditRecord>;
  status: Proposal['status'];
  stepSeq: number;
}

export interface ChatServiceOptions {
  workspace: Workspace;
  gate: PermissionGate;
  audit: AuditLog;
  provider: () => ModelProvider;
  maxSteps: () => number;
}

const pathKey = (p: string) => path.resolve(p).toLowerCase();

export class ChatService extends EventEmitter {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly opts: ChatServiceOptions) {
    super();
  }

  private session(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      s = { id, messages: [], edits: new Map(), status: 'pending', stepSeq: 0 };
      this.sessions.set(id, s);
    }
    return s;
  }

  private emitEvent(e: ChatEvent): void {
    this.emit('event', e);
  }

  private step(s: Session, step: Omit<ChatStep, 'id' | 'time'>): void {
    this.emitEvent({ type: 'step', sessionId: s.id, step: { ...step, id: `${s.id}-${++s.stepSeq}`, time: Date.now() } });
  }

  isRunning(id: string): boolean {
    return Boolean(this.sessions.get(id)?.abort);
  }

  stop(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s?.abort) return false;
    s.abort.abort();
    return true;
  }

  reset(id: string): void {
    this.stop(id);
    this.sessions.delete(id);
    this.emitEvent({ type: 'edits', sessionId: id, proposal: null });
  }

  async send(id: string, text: string, mode: ChatMode, mentions: Mention[] = []): Promise<void> {
    const s = this.session(id);
    if (s.abort) throw new Error('This chat is still working. Stop it first.');
    const abort = new AbortController();
    s.abort = abort;
    this.emitEvent({ type: 'state', sessionId: id, running: true });
    this.step(s, { kind: 'user', text });
    try {
      const context = mentions.length ? await resolveMentions(this.opts.workspace, mentions) : '';
      s.messages.push({ role: 'user', text: context ? `${text}\n\nAttached context:\n\n${context}` : text });
      await this.loop(s, mode, abort.signal);
    } catch (err) {
      if (abort.signal.aborted) this.step(s, { kind: 'status', text: 'Stopped.' });
      else this.step(s, { kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      s.abort = undefined;
      this.emitEvent({ type: 'state', sessionId: id, running: false });
    }
  }

  private async loop(s: Session, mode: ChatMode, signal: AbortSignal): Promise<void> {
    const provider = this.opts.provider();
    const tools = chatTools(mode);
    const system = chatSystemPrompt(this.opts.workspace, mode);
    const limit = mode === 'agent' ? Math.max(this.opts.maxSteps(), 20) : 8;
    for (let i = 0; i < limit; i++) {
      if (signal.aborted) throw new Error('aborted');
      const turn = await provider.generate({ agent: 'chat', system, messages: s.messages, tools, signal });
      if (signal.aborted) throw new Error('aborted');
      s.messages.push({ role: 'model', text: turn.text, toolCalls: turn.toolCalls, raw: turn.raw });
      if (turn.text) this.step(s, { kind: 'assistant', text: turn.text });
      if (!turn.toolCalls.length) return;
      const results: ToolResult[] = [];
      for (const call of turn.toolCalls) {
        const output = await this.runTool(s, mode, call, signal);
        results.push({ id: call.id, name: call.name, output });
      }
      s.messages.push({ role: 'tool', results });
    }
    this.step(s, { kind: 'status', text: `Stopped after ${limit} steps. Send another message to continue.` });
  }

  private toolEnv(s: Session, signal: AbortSignal): ToolEnv {
    return {
      workspace: this.opts.workspace,
      gate: this.opts.gate,
      audit: this.opts.audit,
      dryRun: false,
      ctx: { runId: `chat-${s.id}`, taskId: 'chat' },
      signal,
      log: () => {},
    };
  }

  private async currentText(s: Session, file: string): Promise<string | null> {
    const e = s.edits.get(pathKey(file));
    if (e) return e.proposed;
    try {
      return await fs.readFile(file, 'utf8');
    } catch {
      return null;
    }
  }

  private async runTool(s: Session, mode: ChatMode, call: ToolCall, signal: AbortSignal): Promise<unknown> {
    const a = call.args ?? {};
    const label = describeCall(call);
    try {
      if (call.name === 'write_file' || call.name === 'edit_file') {
        const repo = String(a.repo ?? '');
        const file = this.opts.workspace.resolve(repo, String(a.path ?? ''));
        if (!this.opts.workspace.contains(file)) return this.toolDone(s, call, label, { error: 'path is outside the workspace' });
        const before = await this.currentText(s, file);
        let next: string;
        if (call.name === 'write_file') next = String(a.content ?? '');
        else {
          const oldText = String(a.old_text ?? '');
          const newText = String(a.new_text ?? '');
          const cur = before ?? '';
          if (!oldText) next = cur + newText;
          else {
            const at = cur.indexOf(oldText);
            if (at < 0) return this.toolDone(s, call, label, { error: 'old_text was not found in the file' });
            if (cur.indexOf(oldText, at + 1) >= 0) return this.toolDone(s, call, label, { error: 'old_text matches more than once; include more context' });
            next = cur.slice(0, at) + newText + cur.slice(at + oldText.length);
          }
        }
        await this.recordEdit(s, file, before, next, mode === 'agent');
        this.step(s, { kind: 'edit', text: `${mode === 'agent' ? 'Edited' : 'Proposed an edit to'} ${relativeLabel(this.opts.workspace, file)}`, tool: call.name, ok: true });
        this.opts.audit.add({ runId: `chat-${s.id}`, taskId: 'chat', action: call.name, repo, detail: file, decision: mode === 'agent' ? 'allowed' : 'dry-run', note: `${next.length} chars` });
        return { ok: true, mode: mode === 'agent' ? 'written' : 'proposed for review' };
      }
      if (call.name === 'read_file') {
        const file = this.opts.workspace.resolve(String(a.repo ?? ''), String(a.path ?? ''));
        const pending = s.edits.get(pathKey(file));
        if (pending && !pending.onDisk) return this.toolDone(s, call, label, { content: pending.proposed, note: 'includes your proposed, not yet accepted, edits' });
      }
      if (!chatTools(mode).some((t) => t.name === call.name)) return this.toolDone(s, call, label, { error: `tool ${call.name} is not available in ${mode} mode` });
      const out = await executeTool(call, this.toolEnv(s, signal));
      return this.toolDone(s, call, label, out);
    } catch (err) {
      if (signal.aborted) throw err;
      return this.toolDone(s, call, label, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private toolDone(s: Session, call: ToolCall, label: string, out: unknown): unknown {
    const o = (out ?? {}) as Record<string, unknown>;
    const ok = !o.error && (o.exitCode === undefined || o.exitCode === 0);
    let detail = '';
    if (typeof o.error === 'string') detail = o.error;
    else if (typeof o.output === 'string') detail = o.output.slice(-2000);
    else if (Array.isArray(o.hits)) detail = `${o.hits.length} match(es)\n${(o.hits as string[]).slice(0, 8).join('\n')}`;
    else if (Array.isArray(o.matches)) detail = (o.matches as string[]).slice(0, 8).join('\n');
    else if (typeof o.content === 'string') detail = `${o.content.split('\n').length} lines`;
    else if (Array.isArray(o.entries)) detail = (o.entries as string[]).slice(0, 30).join('  ');
    this.step(s, { kind: 'tool', text: label, tool: call.name, detail, ok });
    return out;
  }

  private async recordEdit(s: Session, file: string, before: string | null, next: string, write: boolean): Promise<void> {
    const key = pathKey(file);
    const existing = s.edits.get(key);
    const original = existing ? existing.original : before;
    if (write) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, next, 'utf8');
    }
    s.edits.set(key, { file, original, proposed: next, onDisk: write || Boolean(existing?.onDisk) });
    s.status = 'pending';
    this.emitEvent({ type: 'edits', sessionId: s.id, proposal: this.proposal(s.id) });
  }

  proposal(id: string): Proposal | null {
    const s = this.sessions.get(id);
    if (!s || !s.edits.size) return null;
    const files = [...s.edits.values()].map((e, i) => makeFileDiff(relativeLabel(this.opts.workspace, e.file), e.original, e.proposed, `f${i}h`)).filter((f) => f.hunks.length);
    return { id: `chat:${id}`, runId: `chat-${id}`, repo: 'chat', repoRoot: '', baseCommit: 'working tree', createdAt: Date.now(), status: s.status, files };
  }

  async applyEdits(id: string, hunkIds: string[]): Promise<Proposal> {
    const s = this.sessions.get(id);
    if (!s) throw new Error('unknown chat session');
    const selected = new Set(hunkIds);
    const entries = [...s.edits.values()];
    const conflicts: string[] = [];
    for (const e of entries) {
      const disk = await fs.readFile(e.file, 'utf8').catch(() => null);
      const expected = e.onDisk ? e.proposed : e.original;
      if (disk !== expected) conflicts.push(relativeLabel(this.opts.workspace, e.file));
    }
    if (conflicts.length) throw new Error(`Changed on disk since the edit was made: ${conflicts.join(', ')}`);
    let applied = 0;
    let total = 0;
    entries.forEach((e, i) => {
      const prefix = `f${i}h`;
      const ids = makeFileDiff('', e.original, e.proposed, prefix).hunks.map((x) => x.id);
      total += ids.length;
      applied += ids.filter((x) => selected.has(x)).length;
    });
    for (const [i, e] of entries.entries()) {
      const prefix = `f${i}h`;
      const result = applySelectedHunks(e.original ?? '', e.proposed, selected, prefix);
      if (e.original === null && result === '' && !makeFileDiff('', e.original, e.proposed, prefix).hunks.some((x) => selected.has(x.id))) {
        if (e.onDisk) await fs.rm(e.file, { force: true });
        continue;
      }
      await fs.mkdir(path.dirname(e.file), { recursive: true });
      await fs.writeFile(e.file, result, 'utf8');
    }
    s.status = applied === total ? 'applied' : applied === 0 ? 'discarded' : 'partially-applied';
    const p = this.proposal(id)!;
    s.edits.clear();
    this.emitEvent({ type: 'edits', sessionId: id, proposal: p });
    return p;
  }

  async discardEdits(id: string): Promise<void> {
    await this.applyEdits(id, []);
  }
}

function describeCall(call: ToolCall): string {
  const raw = call.args ?? {};
  const a: Record<string, unknown> = { ...raw, path: typeof raw.path === 'string' ? raw.path.replace(/\\/g, '/') : raw.path };
  switch (call.name) {
    case 'read_file':
      return `Read ${a.repo}/${a.path}`;
    case 'list_dir':
      return `Listed ${a.repo}/${a.path ?? ''}`;
    case 'search':
      return `Searched for "${a.query}"`;
    case 'find_symbol':
      return `Looked up symbol ${a.name}`;
    case 'repo_map':
      return `Outlined ${a.repo}`;
    case 'run_command':
      return `Ran \`${a.command}\` in ${a.repo}`;
    case 'write_file':
    case 'edit_file':
      return `${call.name === 'write_file' ? 'Write' : 'Edit'} ${a.repo}/${a.path}`;
    default:
      return call.name;
  }
}
