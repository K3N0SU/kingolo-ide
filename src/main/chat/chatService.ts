import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { applySelectedHunks, makeFileDiff } from '../../shared/lineDiff';
import type { ChatCheckpoint, ChatEvent, ChatMode, ChatStep, Mention, Proposal } from '../../shared/types';
import type { AuditLog } from '../orchestrator/audit';
import type { PermissionGate } from '../orchestrator/permissions';
import type { ChatMessage, ModelProvider, ToolCall, ToolResult, ToolSpec } from '../orchestrator/provider';
import { executeTool, WORKER_TOOLS, type ToolEnv } from '../orchestrator/tools';
import type { Workspace } from '../services/workspace';
import { relativeLabel, resolveMentions } from './context';
import { failureDigest, verifyCommands } from './verify';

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

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required });

export const SEMANTIC_TOOL: ToolSpec = {
  name: 'semantic_search',
  description: 'Search the codebase by meaning, not exact text. Returns the most relevant code chunks with file and line range. Use it to find where a concept is implemented.',
  parameters: obj({ query: { type: 'string', description: 'What you are looking for, in plain words or identifiers.' }, k: { type: 'number', description: 'How many chunks to return, default 8.' } }, ['query']),
};

export const WEB_FETCH_TOOL: ToolSpec = {
  name: 'web_fetch',
  description: 'Fetch a public web page or JSON document over http(s) and return it as readable text. Use it for documentation, changelogs and API references.',
  parameters: obj({ url: { type: 'string', description: 'Absolute http or https URL.' } }, ['url']),
};

export const TERMINAL_TOOL: ToolSpec = {
  name: 'terminal_output',
  description: 'Read the most recent output of the user\'s integrated terminal, for example the error the user is looking at.',
  parameters: obj({ lines: { type: 'number', description: 'How many trailing lines to return, default 120.' } }, []),
};

export const REMEMBER_TOOL: ToolSpec = {
  name: 'remember',
  description: 'Save a durable fact about this repo to its memory file (.kingolo/memory.md) so future chats know it: build commands, conventions, gotchas. One short line.',
  parameters: obj({ repo: { type: 'string', description: 'Workspace folder name.' }, note: { type: 'string', description: 'The fact to remember.' } }, ['repo', 'note']),
};

export const DELEGATE_TOOL: ToolSpec = {
  name: 'delegate',
  description: 'Run up to 4 independent read-only research subtasks in parallel, each handled by a separate helper with its own context. Each returns a written summary. Use it to investigate several areas of the codebase at once.',
  parameters: obj(
    {
      tasks: {
        type: 'array',
        items: obj({ title: { type: 'string' }, instructions: { type: 'string' } }, ['title', 'instructions']),
        description: 'The subtasks. Each must be answerable without the others.',
      },
    },
    ['tasks'],
  ),
};

export interface ToolExtras {
  semantic?: boolean;
  web?: boolean;
  terminal?: boolean;
  mcp?: ToolSpec[];
  delegate?: boolean;
}

export function chatTools(mode: ChatMode, extras: ToolExtras = {}): ToolSpec[] {
  const base = WORKER_TOOLS.filter((t) => READ_TOOLS.includes(t.name));
  const write = WORKER_TOOLS.find((t) => t.name === 'write_file')!;
  const run = WORKER_TOOLS.find((t) => t.name === 'run_command')!;
  const shared = [
    ...base,
    ...(extras.semantic ? [SEMANTIC_TOOL] : []),
    ...(extras.web ? [WEB_FETCH_TOOL] : []),
    ...(extras.terminal ? [TERMINAL_TOOL] : []),
    REMEMBER_TOOL,
  ];
  if (mode === 'ask') {
    return [...shared, { ...write, description: 'Propose a full new content for a file. The user reviews the change before it is written.' }, { ...EDIT_FILE_TOOL, description: `${EDIT_FILE_TOOL.description} The user reviews the change before it is written.` }];
  }
  if (mode === 'plan') return [...shared, ...(extras.delegate ? [DELEGATE_TOOL] : [])];
  return [...shared, ...(extras.delegate ? [DELEGATE_TOOL] : []), write, EDIT_FILE_TOOL, run, ...(extras.mcp ?? [])];
}

const MODE_TEXT: Record<ChatMode, string> = {
  ask: 'You are in ask mode. File writes are proposals: they are shown to the user as a diff and only written if accepted. You cannot run commands.',
  plan: 'You are in plan mode. Investigate with the read-only tools, then reply with a concrete numbered plan: which files change, how, and how the result will be verified. Do not write code changes; the user switches to agent mode to carry the plan out.',
  agent:
    'You are in agent mode. Work step by step with the tools until the job is done: read and search code, edit files, and run builds or tests (each command needs the user\'s approval). When you are finished, reply with a short summary and no tool calls.',
};

export function readMemory(workspace: Workspace, maxChars = 8000): string {
  const parts: string[] = [];
  for (const f of workspace.list()) {
    try {
      const text = fsSync.readFileSync(path.join(f.root, '.kingolo', 'memory.md'), 'utf8').trim();
      if (text) parts.push(`## ${f.name}\n${text}`);
    } catch {
    }
  }
  const all = parts.join('\n\n');
  return all.length > maxChars ? all.slice(-maxChars) : all;
}

export function chatSystemPrompt(workspace: Workspace, mode: ChatMode, memory = readMemory(workspace)): string {
  return [
    'You are the coding assistant inside Kingolo IDE. Answer questions about the user\'s code and make changes when asked.',
    MODE_TEXT[mode],
    'Prefer edit_file for small changes to existing files and write_file for new files. Paths are relative to the repo root.',
    'When you learn something durable about a repo (how to build or test it, a convention, a trap), save it with the remember tool.',
    'Be concise. Use Markdown code blocks for code.',
    'Workspace repos:',
    ...workspace.list().map((f) => `- ${f.name}: ${f.root}`),
    ...(memory ? ['', 'Project memory (saved notes from earlier sessions):', memory] : []),
  ].join('\n');
}

export interface SemanticHit {
  file: string;
  startLine: number;
  endLine: number;
  text: string;
  score: number;
}

export interface McpBridge {
  tools(): ToolSpec[];
  call(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError: boolean }>;
}

interface EditRecord {
  file: string;
  original: string | null;
  proposed: string;
  onDisk: boolean;
}

interface Checkpoint {
  id: string;
  label: string;
  time: number;
  messageIndex: number;
  before: Map<string, { file: string; content: string | null }>;
}

interface Session {
  id: string;
  messages: ChatMessage[];
  abort?: AbortController;
  edits: Map<string, EditRecord>;
  status: Proposal['status'];
  stepSeq: number;
  checkpoints: Checkpoint[];
  touched: Set<string>;
}

export interface ChatServiceOptions {
  workspace: Workspace;
  gate: PermissionGate;
  audit: AuditLog;
  provider: () => ModelProvider;
  maxSteps: () => number;
  semanticSearch?: (query: string, k: number, signal: AbortSignal) => Promise<SemanticHit[]>;
  fetchUrl?: (url: string, signal: AbortSignal) => Promise<{ finalUrl: string; status: number; title?: string; text: string; truncated: boolean }>;
  terminalOutput?: (lines: number) => string;
  mcp?: McpBridge;
  autoVerify?: () => boolean;
  verifyRounds?: () => number;
  verifyCommands?: (root: string) => string[];
}

const MAX_SUBAGENTS = 4;

const pathKey = (p: string) => path.resolve(p).toLowerCase();

export class ChatService extends EventEmitter {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly opts: ChatServiceOptions) {
    super();
  }

  private session(id: string): Session {
    let s = this.sessions.get(id);
    if (!s) {
      s = { id, messages: [], edits: new Map(), status: 'pending', stepSeq: 0, checkpoints: [], touched: new Set() };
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

  checkpoints(id: string): ChatCheckpoint[] {
    const s = this.sessions.get(id);
    return (s?.checkpoints ?? []).map((c) => ({ id: c.id, label: c.label, time: c.time, files: [...c.before.values()].map((b) => relativeLabel(this.opts.workspace, b.file)) }));
  }

  private emitCheckpoints(s: Session): void {
    this.emitEvent({ type: 'checkpoints', sessionId: s.id, checkpoints: this.checkpoints(s.id) });
  }

  async rollback(id: string, checkpointId: string): Promise<string[]> {
    const s = this.sessions.get(id);
    if (!s) throw new Error('unknown chat session');
    if (s.abort) throw new Error('Stop the chat before rolling back.');
    const idx = s.checkpoints.findIndex((c) => c.id === checkpointId);
    if (idx < 0) throw new Error('unknown checkpoint');
    const restore = new Map<string, { file: string; content: string | null }>();
    for (let i = s.checkpoints.length - 1; i >= idx; i--) for (const [k, v] of s.checkpoints[i].before) restore.set(k, v);
    for (const v of restore.values()) {
      if (v.content === null) await fs.rm(v.file, { force: true });
      else {
        await fs.mkdir(path.dirname(v.file), { recursive: true });
        await fs.writeFile(v.file, v.content, 'utf8');
      }
    }
    const label = s.checkpoints[idx].label;
    s.checkpoints.splice(idx);
    for (const [k, e] of [...s.edits]) {
      if (!e.onDisk) continue;
      const disk = await fs.readFile(e.file, 'utf8').catch(() => null);
      if (disk === e.original) s.edits.delete(k);
      else if (disk !== null) e.proposed = disk;
    }
    const files = [...restore.values()].map((v) => relativeLabel(this.opts.workspace, v.file));
    s.messages.push({ role: 'user', text: `I rolled back every file change you made since my request "${label}". These files are back to how they were before it: ${files.join(', ') || 'none'}.` });
    this.step(s, { kind: 'status', text: `Rolled back ${files.length} file${files.length === 1 ? '' : 's'} to before "${label}".` });
    this.emitEvent({ type: 'edits', sessionId: id, proposal: this.proposal(id) });
    this.emitCheckpoints(s);
    return files;
  }

  async send(id: string, text: string, mode: ChatMode, mentions: Mention[] = []): Promise<void> {
    const s = this.session(id);
    if (s.abort) throw new Error('This chat is still working. Stop it first.');
    const abort = new AbortController();
    s.abort = abort;
    this.emitEvent({ type: 'state', sessionId: id, running: true });
    this.step(s, { kind: 'user', text });
    if (mode === 'agent') {
      s.checkpoints.push({ id: `${id}-cp${s.checkpoints.length + 1}-${Date.now().toString(36)}`, label: text.length > 70 ? `${text.slice(0, 67)}...` : text, time: Date.now(), messageIndex: s.messages.length, before: new Map() });
      this.emitCheckpoints(s);
    }
    s.touched = new Set();
    try {
      const context = mentions.length ? await resolveMentions(this.opts.workspace, mentions) : '';
      s.messages.push({ role: 'user', text: context ? `${text}\n\nAttached context:\n\n${context}` : text });
      await this.loop(s, mode, abort.signal);
      if (mode === 'agent') await this.verifyLoop(s, abort.signal);
    } catch (err) {
      if (abort.signal.aborted) this.step(s, { kind: 'status', text: 'Stopped.' });
      else this.step(s, { kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      s.abort = undefined;
      this.emitEvent({ type: 'state', sessionId: id, running: false });
    }
  }

  private extras(): ToolExtras {
    return {
      semantic: Boolean(this.opts.semanticSearch),
      web: Boolean(this.opts.fetchUrl),
      terminal: Boolean(this.opts.terminalOutput),
      mcp: this.opts.mcp?.tools() ?? [],
      delegate: true,
    };
  }

  private async verifyLoop(s: Session, signal: AbortSignal): Promise<void> {
    if (!this.opts.autoVerify?.()) return;
    const rounds = Math.max(0, this.opts.verifyRounds?.() ?? 2);
    for (let round = 0; round <= rounds; round++) {
      if (!s.touched.size) return;
      const repos = new Map<string, string>();
      for (const file of s.touched) {
        const folder = this.opts.workspace.list().find((f) => file.startsWith(path.resolve(f.root).toLowerCase()));
        if (folder) repos.set(folder.name, folder.root);
      }
      const failures: string[] = [];
      for (const [repo, root] of repos) {
        const commands = (this.opts.verifyCommands ?? verifyCommands)(root);
        if (!commands.length) continue;
        for (const command of commands) {
          if (signal.aborted) throw new Error('aborted');
          const call: ToolCall = { id: `verify-${Date.now()}`, name: 'run_command', args: { repo, command } };
          const out = (await executeTool(call, this.toolEnv(s, signal))) as { exitCode?: number; output?: string; error?: string };
          const ok = !out.error && out.exitCode === 0;
          this.step(s, { kind: 'tool', text: `Checked \`${command}\` in ${repo}`, tool: 'verify', detail: (out.error ?? out.output ?? '').slice(-2000), ok });
          if (!ok) failures.push(`\`${command}\` in ${repo} failed (${out.error ?? `exit ${out.exitCode}`}):\n${failureDigest(out.output ?? '')}`);
        }
      }
      if (!failures.length) {
        if (repos.size) this.step(s, { kind: 'status', text: 'Checks passed after the edits.' });
        return;
      }
      if (round === rounds) {
        this.step(s, { kind: 'error', text: `Checks still fail after ${rounds} fix attempt${rounds === 1 ? '' : 's'}.` });
        return;
      }
      s.touched = new Set();
      s.messages.push({ role: 'user', text: `I ran the project checks after your edits and they fail. Fix the cause, then stop.\n\n${failures.join('\n\n')}` });
      this.step(s, { kind: 'status', text: 'Checks failed. Sending the failures back to the agent.' });
      await this.loop(s, 'agent', signal);
    }
  }

  private async loop(s: Session, mode: ChatMode, signal: AbortSignal): Promise<void> {
    const provider = this.opts.provider();
    const tools = chatTools(mode, this.extras());
    const system = chatSystemPrompt(this.opts.workspace, mode);
    const limit = mode === 'agent' ? Math.max(this.opts.maxSteps(), 20) : mode === 'plan' ? 16 : 8;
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

  private async runTool(s: Session, mode: ChatMode, call: ToolCall, signal: AbortSignal, prefix?: string): Promise<unknown> {
    const a = call.args ?? {};
    const label = prefix ? `${prefix} › ${describeCall(call)}` : describeCall(call);
    try {
      if (!chatTools(mode, { ...this.extras(), delegate: true }).some((t) => t.name === call.name)) {
        return this.toolDone(s, call, label, { error: `${call.name} is not available in ${mode} mode` });
      }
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
      if (!chatTools(mode, this.extras()).some((t) => t.name === call.name)) return this.toolDone(s, call, label, { error: `tool ${call.name} is not available in ${mode} mode` });
      const special = await this.runExtraTool(s, mode, call, signal);
      if (special !== undefined) return this.toolDone(s, call, label, special);
      const out = await executeTool(call, this.toolEnv(s, signal));
      return this.toolDone(s, call, label, out);
    } catch (err) {
      if (signal.aborted) throw err;
      return this.toolDone(s, call, label, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private async runExtraTool(s: Session, mode: ChatMode, call: ToolCall, signal: AbortSignal): Promise<unknown> {
    const a = call.args ?? {};
    switch (call.name) {
      case 'semantic_search': {
        const hits = await this.opts.semanticSearch!(String(a.query ?? ''), Math.min(20, Math.max(1, Number(a.k) || 8)), signal);
        return {
          results: hits.map((h) => ({ file: relativeLabel(this.opts.workspace, h.file), lines: `${h.startLine}-${h.endLine}`, score: Number(h.score.toFixed(4)), code: h.text.slice(0, 2400) })),
          hits: hits.map((h) => `${relativeLabel(this.opts.workspace, h.file)}:${h.startLine}-${h.endLine}`),
        };
      }
      case 'web_fetch': {
        const r = await this.opts.fetchUrl!(String(a.url ?? ''), signal);
        return { url: r.finalUrl, status: r.status, title: r.title, content: r.text, truncated: r.truncated };
      }
      case 'terminal_output': {
        const n = Math.min(1000, Math.max(1, Number(a.lines) || 120));
        return { output: this.opts.terminalOutput!(n) || '(the terminal has no output yet)' };
      }
      case 'remember': {
        const folder = this.opts.workspace.byName(String(a.repo ?? ''));
        if (!folder) return { error: `unknown repo ${String(a.repo)}` };
        const note = String(a.note ?? '').replace(/\s+/g, ' ').trim();
        if (!note) return { error: 'empty note' };
        const file = path.join(folder.root, '.kingolo', 'memory.md');
        await fs.mkdir(path.dirname(file), { recursive: true });
        const prev = await fs.readFile(file, 'utf8').catch(() => '');
        if (prev.split('\n').some((l) => l.replace(/^- /, '').trim() === note)) return { ok: true, note: 'already remembered' };
        await fs.writeFile(file, `${prev}${prev && !prev.endsWith('\n') ? '\n' : ''}- ${note}\n`, 'utf8');
        this.opts.audit.add({ runId: `chat-${s.id}`, taskId: 'chat', action: 'remember', repo: folder.name, detail: file, decision: 'allowed', note });
        return { ok: true, file: relativeLabel(this.opts.workspace, file) };
      }
      case 'delegate': {
        const tasks = (Array.isArray(a.tasks) ? a.tasks : []).slice(0, MAX_SUBAGENTS) as Array<{ title?: unknown; instructions?: unknown }>;
        if (!tasks.length) return { error: 'no tasks given' };
        const results = await Promise.all(tasks.map((t, i) => this.runSubagent(s, String(t.title ?? `Subtask ${i + 1}`), String(t.instructions ?? ''), signal)));
        return { results: results.map((summary, i) => ({ title: String(tasks[i].title ?? `Subtask ${i + 1}`), summary })), content: results.join('\n\n') };
      }
      default:
        if (call.name.startsWith('mcp__') && this.opts.mcp && mode === 'agent') {
          const repo = this.opts.workspace.list()[0]?.name ?? '';
          const verdict = await this.opts.gate.check({ runId: `chat-${s.id}`, taskId: 'chat' }, 'shell', repo, `MCP tool ${call.name} ${JSON.stringify(a).slice(0, 400)}`);
          if (verdict === 'denied') return { error: 'denied by user' };
          const r = await this.opts.mcp.call(call.name, a as Record<string, unknown>, signal);
          return r.isError ? { error: r.text } : { output: r.text };
        }
        return undefined;
    }
  }

  private async runSubagent(parent: Session, title: string, instructions: string, signal: AbortSignal): Promise<string> {
    const child: { messages: ChatMessage[] } = { messages: [{ role: 'user', text: instructions }] };
    const provider = this.opts.provider();
    const tools = chatTools('plan', { ...this.extras(), delegate: false });
    const system = [
      'You are a research helper inside Kingolo IDE, working on one subtask for the main assistant. Use the read-only tools, then reply with a compact written finding: what you found, with file paths and line numbers. You cannot edit files.',
      'Workspace repos:',
      ...this.opts.workspace.list().map((f) => `- ${f.name}: ${f.root}`),
    ].join('\n');
    let last = '';
    for (let i = 0; i < 10; i++) {
      if (signal.aborted) throw new Error('aborted');
      const turn = await provider.generate({ agent: 'chat', system, messages: child.messages, tools, signal });
      child.messages.push({ role: 'model', text: turn.text, toolCalls: turn.toolCalls, raw: turn.raw });
      if (turn.text) last = turn.text;
      if (!turn.toolCalls.length) break;
      const results: ToolResult[] = [];
      for (const call of turn.toolCalls) {
        const output = await this.runTool(parent, 'plan', call, signal, title);
        results.push({ id: call.id, name: call.name, output });
      }
      child.messages.push({ role: 'tool', results });
    }
    this.step(parent, { kind: 'tool', text: `${title}: done`, tool: 'delegate', detail: last.slice(0, 2000), ok: Boolean(last) });
    return last || 'The helper finished without a written finding.';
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
      const cp = s.checkpoints[s.checkpoints.length - 1];
      if (cp && !cp.before.has(key)) {
        cp.before.set(key, { file, content: await fs.readFile(file, 'utf8').catch(() => null) });
        this.emitCheckpoints(s);
      }
      s.touched.add(key);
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
    case 'semantic_search':
      return `Searched the codebase for "${a.query}"`;
    case 'web_fetch':
      return `Fetched ${a.url}`;
    case 'terminal_output':
      return 'Read the terminal output';
    case 'remember':
      return `Remembered for ${a.repo}: ${a.note}`;
    case 'delegate':
      return `Delegated ${Array.isArray(a.tasks) ? a.tasks.length : 0} subtask(s)`;
    case 'write_file':
    case 'edit_file':
      return `${call.name === 'write_file' ? 'Write' : 'Edit'} ${a.repo}/${a.path}`;
    default:
      return call.name;
  }
}
