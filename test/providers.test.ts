import { describe, expect, it } from 'vitest';
import { AnthropicProvider, toAnthropicMessages } from '../src/main/orchestrator/providers/anthropic';
import type { FetchLike } from '../src/main/orchestrator/providers/http';
import { createProvider } from '../src/main/orchestrator/providers/index';
import { mockInlineEdit, mockRenames, mockWordCompletion } from '../src/main/orchestrator/providers/mockAssist';
import { OllamaProvider } from '../src/main/orchestrator/providers/ollama';
import { OpenAiCompatibleProvider, parseArguments } from '../src/main/orchestrator/providers/openai';
import type { ChatMessage, ToolSpec } from '../src/main/orchestrator/provider';
import { Workspace } from '../src/main/services/workspace';
import { DEFAULT_SETTINGS } from '../src/shared/types';

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(responses: Array<{ status: number; body: unknown }>): { fetch: FetchLike; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return { ok: r.status < 400, status: r.status, text: async () => JSON.stringify(r.body) };
  };
  return { fetch, calls };
}

const tools: ToolSpec[] = [
  { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
];

const history: ChatMessage[] = [
  { role: 'user', text: 'Open the readme' },
  { role: 'model', text: 'Reading it.', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'README.md' } }] },
  { role: 'tool', results: [{ id: 'c1', name: 'read_file', output: { content: '# Hi' } }] },
  { role: 'user', text: 'Now summarise it' },
];

describe('Anthropic provider', () => {
  it('sends a Messages API request with tools and parses tool use and usage', async () => {
    const { fetch, calls } = fakeFetch([
      {
        status: 200,
        body: {
          content: [
            { type: 'text', text: 'Let me look.' },
            { type: 'tool_use', id: 'toolu_1', name: 'read_file', input: { path: 'a.ts' } },
          ],
          usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 10 },
          stop_reason: 'tool_use',
        },
      },
    ]);
    const p = new AnthropicProvider('sk-test', 'claude-sonnet-5-5', { fetch });
    const turn = await p.generate({ agent: 'chat', system: 'sys', messages: history, tools });
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].headers['x-api-key']).toBe('sk-test');
    expect(calls[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(calls[0].body.model).toBe('claude-sonnet-5-5');
    expect(calls[0].body.system).toBe('sys');
    expect((calls[0].body.tools as Array<{ input_schema: unknown }>)[0].input_schema).toEqual(tools[0].parameters);
    expect(turn.text).toBe('Let me look.');
    expect(turn.toolCalls).toEqual([{ id: 'toolu_1', name: 'read_file', args: { path: 'a.ts' } }]);
    expect(turn.usage).toEqual({ inputTokens: 130, outputTokens: 30 });
  });

  it('merges tool results and the next user text into one user turn', () => {
    const msgs = toAnthropicMessages(history);
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(msgs[2].content[0]).toEqual({ type: 'tool_result', tool_use_id: 'c1', content: '{"content":"# Hi"}' });
    expect(msgs[2].content[1]).toEqual({ type: 'text', text: 'Now summarise it' });
    expect(msgs[1].content[1]).toEqual({ type: 'tool_use', id: 'c1', name: 'read_file', input: { path: 'README.md' } });
  });

  it('retries 429 and 529 responses and reports the API error message otherwise', async () => {
    const { fetch, calls } = fakeFetch([
      { status: 429, body: { error: { message: 'rate limited' } } },
      { status: 529, body: { error: { message: 'overloaded' } } },
      { status: 200, body: { content: [{ type: 'text', text: 'ok' }] } },
    ]);
    const p = new AnthropicProvider('k', 'claude-haiku-5-5', { fetch, retryBaseMs: 1 });
    expect((await p.generate({ agent: 'chat', system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })).text).toBe('ok');
    expect(calls).toHaveLength(3);
    expect(calls[0].body.tools).toBeUndefined();
    const bad = fakeFetch([{ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens is too large' } } }]);
    const p2 = new AnthropicProvider('k', 'claude-opus-5-5', { fetch: bad.fetch, retryBaseMs: 1 });
    await expect(p2.generate({ agent: 'chat', system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })).rejects.toThrow('HTTP 400: max_tokens is too large');
    expect(bad.calls).toHaveLength(1);
  });

  it('refuses to start without a key', () => {
    expect(() => new AnthropicProvider('', 'claude-sonnet-5-5')).toThrow(/API key/);
  });
});

describe('OpenAI-compatible provider', () => {
  it('posts chat completions with function tools and parses tool calls', async () => {
    const { fetch, calls } = fakeFetch([
      {
        status: 200,
        body: {
          choices: [{ message: { content: null, tool_calls: [{ id: 'call_9', type: 'function', function: { name: 'read_file', arguments: '{"path":"x.ts"}' } }] } }],
          usage: { prompt_tokens: 50, completion_tokens: 7 },
        },
      },
    ]);
    const p = new OpenAiCompatibleProvider('sk-or', 'openai/gpt-4.1', { baseUrl: 'https://openrouter.ai/api/v1/', fetch });
    const turn = await p.generate({ agent: 'chat', system: 'sys', messages: history, tools });
    expect(calls[0].url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(calls[0].headers.authorization).toBe('Bearer sk-or');
    const sent = calls[0].body.messages as Array<Record<string, unknown>>;
    expect(sent.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(sent[2].tool_calls).toEqual([{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }]);
    expect(sent[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"content":"# Hi"}' });
    expect(turn.toolCalls).toEqual([{ id: 'call_9', name: 'read_file', args: { path: 'x.ts' } }]);
    expect(turn.text).toBeUndefined();
    expect(turn.usage).toEqual({ inputTokens: 50, outputTokens: 7 });
  });

  it('works without a key for local servers such as LM Studio', async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: { choices: [{ message: { content: 'hello' } }] } }]);
    const p = new OpenAiCompatibleProvider('', 'local-model', { baseUrl: 'http://localhost:1234/v1', fetch });
    expect((await p.generate({ agent: 'chat', system: '', messages: [{ role: 'user', text: 'hi' }], tools: [] })).text).toBe('hello');
    expect(calls[0].headers.authorization).toBeUndefined();
    expect(calls[0].body.tools).toBeUndefined();
  });

  it('keeps malformed tool arguments instead of throwing', () => {
    expect(parseArguments('{bad')).toEqual({ _raw: '{bad' });
    expect(parseArguments('')).toEqual({});
  });
});

describe('Ollama provider', () => {
  it('posts to /api/chat without streaming and parses object arguments', async () => {
    const { fetch, calls } = fakeFetch([
      {
        status: 200,
        body: { message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'y.py' } } }] }, prompt_eval_count: 33, eval_count: 4 },
      },
    ]);
    const p = new OllamaProvider('qwen2.5-coder', { fetch });
    const turn = await p.generate({ agent: 'chat', system: 'sys', messages: history, tools, maxTokens: 64 });
    expect(calls[0].url).toBe('http://localhost:11434/api/chat');
    expect(calls[0].body.stream).toBe(false);
    expect(calls[0].body.options).toEqual({ num_predict: 64 });
    const sent = calls[0].body.messages as Array<Record<string, unknown>>;
    expect(sent[3]).toEqual({ role: 'tool', tool_name: 'read_file', content: '{"content":"# Hi"}' });
    expect(turn.toolCalls[0].name).toBe('read_file');
    expect(turn.toolCalls[0].args).toEqual({ path: 'y.py' });
    expect(turn.usage).toEqual({ inputTokens: 33, outputTokens: 4 });
  });
});

describe('provider factory and scripted helpers', () => {
  it('builds the configured provider with the matching key and completion model', async () => {
    const { fetch, calls } = fakeFetch([{ status: 200, body: { content: [{ type: 'text', text: 'x' }] } }]);
    const deps = { workspace: new Workspace([]), getKey: (p: string) => (p === 'anthropic' ? 'ak' : undefined), fetch };
    const s = { ...DEFAULT_SETTINGS, provider: 'anthropic' as const, model: 'claude-sonnet-5-5', completionModel: 'claude-haiku-5-5' };
    expect(createProvider(s, deps).model).toBe('claude-sonnet-5-5');
    const c = createProvider(s, deps, 'completion');
    await c.generate({ agent: 'complete', system: '', messages: [{ role: 'user', text: 'x' }], tools: [] });
    expect(calls[0].body.model).toBe('claude-haiku-5-5');
    expect(calls[0].headers['x-api-key']).toBe('ak');
    expect(createProvider({ ...s, provider: 'ollama', model: 'llama3.1' }, deps).name).toBe('ollama');
    expect(createProvider({ ...s, provider: 'openai', model: 'm' }, deps).name).toBe('openai');
    expect(createProvider({ ...s, provider: 'mock' }, deps).name).toBe('mock');
  });

  it('scripted completion, inline edit and rename helpers are deterministic', () => {
    expect(mockWordCompletion('const total = 1;\nconsole.log(tot', '')).toBe('al');
    expect(mockInlineEdit('var a = "x";\nif (a == b) {}', 'use strict equality')).toBe("const a = 'x';\nif (a === b) {}");
    expect(mockRenames(JSON.stringify([{ id: '1', kind: 'variable', snippet: 'var a = [1]' }, { id: '2', kind: 'function', snippet: 'function b(){}' }, { id: '3', kind: 'variable', snippet: 'var c = [2]' }]))).toEqual({
      '1': 'items',
      '2': 'fn',
      '3': 'items2',
    });
  });
});
