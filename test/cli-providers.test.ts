import { describe, expect, it } from 'vitest';
import type { ChatMessage, ToolSpec } from '../src/main/orchestrator/provider';
import { ClaudeCodeProvider, CodexProvider, cliSignInStatus, parseToolCalls, transcript, type CliRunner } from '../src/main/orchestrator/providers/cli';
import { createProvider } from '../src/main/orchestrator/providers/index';
import { Workspace } from '../src/main/services/workspace';
import { DEFAULT_SETTINGS } from '../src/shared/types';

const tools: ToolSpec[] = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];

const history: ChatMessage[] = [
  { role: 'user', text: 'Open the readme' },
  { role: 'model', text: 'Reading it.', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'README.md' } }] },
  { role: 'tool', results: [{ id: 'c1', name: 'read_file', output: { content: '# Hi' } }] },
  { role: 'user', text: 'Now summarise it' },
];

function fakeRun(stdout: string, code = 0, stderr = ''): { run: CliRunner; calls: Array<{ command: string; args: string[]; stdin: string }> } {
  const calls: Array<{ command: string; args: string[]; stdin: string }> = [];
  const run: CliRunner = async (command, args, opts) => {
    calls.push({ command, args, stdin: opts.stdin });
    return { stdout, stderr, code };
  };
  return { run, calls };
}

describe('CLI tool-call protocol', () => {
  it('parses one or more tool calls and keeps the surrounding text', () => {
    const out = 'I will read both.\n<tool_calls>\n[{"name":"read_file","args":{"path":"a.ts"}},{"name":"read_file","arguments":{"path":"b.ts"}}]\n</tool_calls>';
    const r = parseToolCalls(out, tools);
    expect(r.text).toBe('I will read both.');
    expect(r.toolCalls.map((c) => c.args.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('accepts a fenced block, ignores unknown tools and broken JSON', () => {
    expect(parseToolCalls('<tool_calls>\n```json\n{"name":"read_file","args":{"path":"x"}}\n```\n</tool_calls>', tools).toolCalls).toHaveLength(1);
    expect(parseToolCalls('<tool_calls>[{"name":"rm_rf","args":{}}]</tool_calls>', tools).toolCalls).toHaveLength(0);
    const broken = parseToolCalls('Done.\n<tool_calls>[{oops</tool_calls>', tools);
    expect(broken.toolCalls).toHaveLength(0);
    expect(broken.text).toBe('Done.');
  });

  it('writes the conversation, earlier tool calls and tool results into the transcript', () => {
    const t = transcript(history);
    expect(t).toContain('### User\nOpen the readme');
    expect(t).toContain('"name":"read_file"');
    expect(t).toContain('[read_file]');
    expect(t).toContain('# Hi');
    expect(t.endsWith('### Assistant')).toBe(true);
  });
});

describe('Claude Code provider', () => {
  it('runs claude headless with its own tools off and parses the result and usage', async () => {
    const { run, calls } = fakeRun(JSON.stringify({ type: 'result', is_error: false, result: 'Checking.\n<tool_calls>[{"name":"read_file","args":{"path":"README.md"}}]</tool_calls>', usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 7 } }));
    const p = new ClaudeCodeProvider('sonnet', { run });
    const turn = await p.generate({ agent: 'chat', system: 'Be brief.', messages: history, tools });
    expect(calls[0].command).toBe('claude');
    expect(calls[0].args).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--tools', '', '--model', 'sonnet', '--no-session-persistence']));
    expect(calls[0].stdin).toContain('Now summarise it');
    expect(turn.text).toBe('Checking.');
    expect(turn.toolCalls[0]).toMatchObject({ name: 'read_file', args: { path: 'README.md' } });
    expect(turn.usage).toEqual({ inputTokens: 100, outputTokens: 7 });
  });

  it('explains how to sign in when Claude Code is logged out', async () => {
    const { run } = fakeRun(JSON.stringify({ type: 'result', is_error: true, result: 'Not logged in · Please run /login' }));
    await expect(new ClaudeCodeProvider('sonnet', { run }).generate({ agent: 'chat', system: '', messages: history, tools: [] })).rejects.toThrow(/not signed in/);
  });
});

describe('Codex provider', () => {
  it('runs codex exec with a read-only sandbox and reads the final agent message from JSONL', async () => {
    const lines = [
      { type: 'thread.started', thread_id: 't1' },
      { type: 'item.completed', item: { id: 'i1', type: 'reasoning', text: 'thinking' } },
      { type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'The readme says hi.' } },
      { type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 6 } },
    ];
    const { run, calls } = fakeRun(lines.map((l) => JSON.stringify(l)).join('\n'));
    const turn = await new CodexProvider('default', { run }).generate({ agent: 'chat', system: 'Be brief.', messages: history, tools });
    expect(calls[0].args.slice(0, 2)).toEqual(['exec', '--json']);
    expect(calls[0].args).toEqual(expect.arrayContaining(['--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check']));
    expect(calls[0].args).not.toContain('--model');
    expect(calls[0].args.at(-1)).toBe('-');
    expect(calls[0].stdin).toContain('Be brief.');
    expect(turn).toMatchObject({ text: 'The readme says hi.', toolCalls: [], usage: { inputTokens: 50, outputTokens: 6 } });
  });

  it('reports a failed turn and points to codex login on auth errors', async () => {
    const { run } = fakeRun(JSON.stringify({ type: 'turn.failed', error: { message: '401 Unauthorized' } }), 1);
    await expect(new CodexProvider('default', { run }).generate({ agent: 'chat', system: '', messages: history, tools: [] })).rejects.toThrow(/codex login/);
  });
});

describe('subscription providers in settings', () => {
  it('creates the CLI providers from settings', () => {
    const ws = new Workspace([]);
    expect(createProvider({ ...DEFAULT_SETTINGS, provider: 'claude-code', model: 'opus' }, { workspace: ws, getKey: () => undefined }).name).toBe('claude-code');
    expect(createProvider({ ...DEFAULT_SETTINGS, provider: 'codex', model: 'default' }, { workspace: ws, getKey: () => undefined }).name).toBe('codex');
  });

  it('reads sign-in status from each CLI', async () => {
    expect(await cliSignInStatus('claude-code', fakeRun('{"loggedIn":true,"authMethod":"claude.ai"}').run)).toEqual({ ok: true, detail: 'Signed in (Claude plan)' });
    expect((await cliSignInStatus('codex', fakeRun('Not logged in', 1).run)).ok).toBe(false);
  });
});
