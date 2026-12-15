import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatMessage, GenerateRequest, ModelProvider, ModelTurn, ToolCall, ToolSpec } from '../provider';
import { stringifyOutput } from './http';

export interface CliRun {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface CliRunOptions {
  stdin: string;
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type CliRunner = (command: string, args: string[], opts: CliRunOptions) => Promise<CliRun>;

export class CliMissingError extends Error {}

function quoteForCmd(arg: string): string {
  if (arg === '') return '""';
  return /[\s"&|<>^()%!]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

export const runCli: CliRunner = (command, args, opts) =>
  new Promise((resolve, reject) => {
    const win = process.platform === 'win32';
    const child = spawn(win ? quoteForCmd(command) : command, win ? args.map(quoteForCmd) : args, {
      cwd: opts.cwd,
      shell: win,
      windowsHide: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      child.kill();
      finish(() => reject(new Error('aborted')));
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(new Error(`${command} did not answer within ${Math.round((opts.timeoutMs ?? 0) / 1000)} s`)));
    }, opts.timeoutMs ?? 300_000);
    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr += d));
    child.on('error', (e: NodeJS.ErrnoException) =>
      finish(() => reject(e.code === 'ENOENT' ? new CliMissingError(`${command} was not found`) : e)),
    );
    child.on('close', (code) => {
      if (win && code !== 0 && /is not recognized|cannot find the path/i.test(stderr)) {
        return finish(() => reject(new CliMissingError(`${command} was not found`)));
      }
      finish(() => resolve({ stdout, stderr, code }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.stdin);
  });

export function toolInstructions(tools: ToolSpec[]): string {
  if (!tools.length) return '';
  const list = tools.map((t) => `- ${t.name}: ${t.description}\n  parameters: ${JSON.stringify(t.parameters)}`).join('\n');
  return [
    'You are running inside Kingolo IDE. You cannot read files, run commands or browse on your own: the IDE does that for you through the tools below.',
    'To use tools, end your reply with exactly one block in this form and nothing after it:',
    '<tool_calls>',
    '[{"name": "tool_name", "args": {"param": "value"}}]',
    '</tool_calls>',
    'You may call several tools at once. The IDE runs them and sends the results back in the next message.',
    'When the task is finished, reply in plain text with no tool_calls block.',
    '',
    'Available tools:',
    list,
  ].join('\n');
}

export function transcript(messages: ChatMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') parts.push(`### User\n${m.text}`);
    else if (m.role === 'model') {
      const calls = m.toolCalls.length ? `\n<tool_calls>\n${JSON.stringify(m.toolCalls.map((c) => ({ name: c.name, args: c.args })))}\n</tool_calls>` : '';
      parts.push(`### Assistant\n${(m.text ?? '').trim()}${calls}`.trim());
    } else {
      parts.push(`### Tool results\n${m.results.map((r) => `[${r.name}]\n${stringifyOutput(r.output)}`).join('\n\n')}`);
    }
  }
  parts.push('### Assistant');
  return parts.join('\n\n');
}

export function parseToolCalls(output: string, known: ToolSpec[]): { text?: string; toolCalls: ToolCall[] } {
  const re = /<tool_calls>\s*([\s\S]*?)\s*<\/tool_calls>/g;
  const names = new Set(known.map((t) => t.name));
  const toolCalls: ToolCall[] = [];
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(output))) {
    const body = m[1].replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    for (const c of Array.isArray(parsed) ? parsed : [parsed]) {
      if (!c || typeof c !== 'object') continue;
      const name = (c as { name?: unknown }).name;
      const args = (c as { args?: unknown; arguments?: unknown }).args ?? (c as { arguments?: unknown }).arguments;
      if (typeof name !== 'string' || (names.size && !names.has(name))) continue;
      toolCalls.push({ id: `cli-${Date.now()}-${n++}`, name, args: args && typeof args === 'object' ? (args as Record<string, unknown>) : {} });
    }
  }
  const text = output.replace(re, '').trim();
  return { text: text || undefined, toolCalls };
}

function scratchDir(): string {
  const dir = path.join(os.tmpdir(), 'kingolo-cli');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export interface CliProviderOptions {
  command?: string;
  run?: CliRunner;
  timeoutMs?: number;
}

const CLAUDE_INSTALL = 'Claude Code is not installed. Install it with "npm install -g @anthropic-ai/claude-code", run "claude" once and sign in with your Claude account, then try again.';
const CODEX_INSTALL = 'The Codex CLI is not installed. Install it with "npm install -g @openai/codex", run "codex login" and sign in with your ChatGPT account, then try again.';

export class ClaudeCodeProvider implements ModelProvider {
  readonly name = 'claude-code';

  constructor(readonly model: string, private readonly opts: CliProviderOptions = {}) {}

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const dir = scratchDir();
    const sysFile = path.join(dir, `system-${randomBytes(6).toString('hex')}.txt`);
    fs.writeFileSync(sysFile, [req.system, toolInstructions(req.tools)].filter(Boolean).join('\n\n'));
    const args = ['-p', '--output-format', 'json', '--tools', '', '--system-prompt-file', sysFile, '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'];
    if (this.model && this.model !== 'default') args.push('--model', this.model);
    let res: CliRun;
    try {
      res = await (this.opts.run ?? runCli)(this.opts.command || 'claude', args, { stdin: transcript(req.messages), cwd: dir, signal: req.signal, timeoutMs: this.opts.timeoutMs });
    } catch (e) {
      throw e instanceof CliMissingError ? new Error(CLAUDE_INSTALL) : e;
    } finally {
      fs.rmSync(sysFile, { force: true });
    }
    let out: { result?: string; is_error?: boolean; usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } };
    try {
      out = JSON.parse(res.stdout.trim().split('\n').pop() ?? '');
    } catch {
      throw new Error(`Claude Code failed: ${(res.stderr || res.stdout).trim().slice(0, 400) || `exit code ${res.code}`}`);
    }
    if (out.is_error) {
      const msg = out.result ?? 'unknown error';
      throw new Error(/log ?in|auth|credential/i.test(msg) ? `Claude Code is not signed in. Run "claude" in a terminal and sign in with your Claude account. (${msg})` : `Claude Code: ${msg}`);
    }
    const u = out.usage;
    return {
      ...parseToolCalls(out.result ?? '', req.tools),
      usage: u ? { inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0 } : undefined,
    };
  }
}

export class CodexProvider implements ModelProvider {
  readonly name = 'codex';

  constructor(readonly model: string, private readonly opts: CliProviderOptions = {}) {}

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const dir = scratchDir();
    const prompt = [
      '# Instructions',
      req.system,
      toolInstructions(req.tools),
      'Do not run shell commands or edit files yourself. Answer only from the conversation below.',
      '# Conversation',
      transcript(req.messages),
    ]
      .filter(Boolean)
      .join('\n\n');
    const args = ['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--cd', dir];
    if (this.model && this.model !== 'default') args.push('--model', this.model);
    args.push('-');
    let res: CliRun;
    try {
      res = await (this.opts.run ?? runCli)(this.opts.command || 'codex', args, { stdin: prompt, cwd: dir, signal: req.signal, timeoutMs: this.opts.timeoutMs });
    } catch (e) {
      throw e instanceof CliMissingError ? new Error(CODEX_INSTALL) : e;
    }
    let text = '';
    let usage: ModelTurn['usage'];
    let failure = '';
    for (const line of res.stdout.split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      let ev: { type?: string; item?: { type?: string; text?: string }; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string }; message?: string };
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') text = ev.item.text;
      else if (ev.type === 'turn.completed' && ev.usage) usage = { inputTokens: ev.usage.input_tokens ?? 0, outputTokens: ev.usage.output_tokens ?? 0 };
      else if (ev.type === 'turn.failed' || ev.type === 'error') failure = ev.error?.message ?? ev.message ?? 'unknown error';
    }
    if (!text) {
      const msg = failure || (res.stderr || res.stdout).trim().slice(0, 400) || `exit code ${res.code}`;
      throw new Error(/log ?in|auth|401|unauthori/i.test(msg) ? `Codex is not signed in. Run "codex login" in a terminal and sign in with your ChatGPT account. (${msg})` : `Codex: ${msg}`);
    }
    return { ...parseToolCalls(text, req.tools), usage };
  }
}

export async function cliSignInStatus(provider: 'claude-code' | 'codex', run: CliRunner = runCli): Promise<{ ok: boolean; detail: string }> {
  const [cmd, args] = provider === 'claude-code' ? ['claude', ['auth', 'status']] : ['codex', ['login', 'status']];
  try {
    const r = await run(cmd, args, { stdin: '', cwd: os.tmpdir(), timeoutMs: 20_000 });
    const all = `${r.stdout}\n${r.stderr}`.trim();
    if (provider === 'claude-code') {
      try {
        const j = JSON.parse(r.stdout);
        return j.loggedIn ? { ok: true, detail: `Signed in (${j.authMethod === 'claude.ai' ? 'Claude plan' : j.authMethod})` } : { ok: false, detail: 'Not signed in. Run "claude" in a terminal and sign in.' };
      } catch {
        return { ok: r.code === 0, detail: all.split('\n')[0] || 'Unknown' };
      }
    }
    return r.code === 0 ? { ok: true, detail: all.split('\n')[0] || 'Signed in' } : { ok: false, detail: 'Not signed in. Run "codex login" in a terminal.' };
  } catch (e) {
    if (e instanceof CliMissingError) return { ok: false, detail: provider === 'claude-code' ? CLAUDE_INSTALL : CODEX_INSTALL };
    return { ok: false, detail: (e as Error).message };
  }
}
