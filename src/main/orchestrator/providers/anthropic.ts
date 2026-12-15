import type { ChatMessage, GenerateRequest, ModelProvider, ModelTurn } from '../provider';
import { postJson, stringifyOutput, trimSlash, type FetchLike } from './http';

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: Block[];
}

interface AnthropicResponse {
  content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  stop_reason?: string;
}

export function toAnthropicMessages(messages: ChatMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  const push = (role: AnthropicMessage['role'], blocks: Block[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === 'user') push('user', [{ type: 'text', text: m.text }]);
    else if (m.role === 'model') {
      const blocks: Block[] = [];
      if (m.text) blocks.push({ type: 'text', text: m.text });
      for (const c of m.toolCalls) blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args ?? {} });
      push('assistant', blocks.length ? blocks : [{ type: 'text', text: '(no output)' }]);
    } else {
      push('user', m.results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: stringifyOutput(r.output) })));
    }
  }
  return out;
}

export interface AnthropicOptions {
  baseUrl?: string;
  maxTokens?: number;
  fetch?: FetchLike;
  retryBaseMs?: number;
}

export class AnthropicProvider implements ModelProvider {
  readonly name = 'anthropic';

  constructor(private readonly apiKey: string, readonly model: string, private readonly opts: AnthropicOptions = {}) {
    if (!apiKey) throw new Error('Anthropic API key is not set. Add it in Settings.');
  }

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: req.maxTokens ?? this.opts.maxTokens ?? 8192,
      system: req.system,
      messages: toAnthropicMessages(req.messages),
    };
    if (req.tools.length) body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    const res = await postJson<AnthropicResponse>(
      `${trimSlash(this.opts.baseUrl ?? 'https://api.anthropic.com')}/v1/messages`,
      { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      body,
      { fetch: this.opts.fetch, signal: req.signal, retryBaseMs: this.opts.retryBaseMs },
    );
    const blocks = res.content ?? [];
    const text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();
    const toolCalls = blocks
      .filter((b) => b.type === 'tool_use' && b.name)
      .map((b, i) => ({ id: b.id ?? `call-${Date.now()}-${i}`, name: b.name!, args: b.input ?? {} }));
    const u = res.usage;
    return {
      text: text || undefined,
      toolCalls,
      usage: u ? { inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), outputTokens: u.output_tokens ?? 0 } : undefined,
    };
  }
}
