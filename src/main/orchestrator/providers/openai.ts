import type { ChatMessage, GenerateRequest, ModelProvider, ModelTurn } from '../provider';
import { postJson, stringifyOutput, trimSlash, type FetchLike } from './http';

type OpenAiMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string };

interface OpenAiResponse {
  choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function toOpenAiMessages(system: string, messages: ChatMessage[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'model') {
      out.push({
        role: 'assistant',
        content: m.text ?? null,
        ...(m.toolCalls.length
          ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) }
          : {}),
      });
    } else for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.id, content: stringifyOutput(r.output) });
  }
  return out;
}

export function parseArguments(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return { _raw: raw };
  }
}

export interface OpenAiOptions {
  baseUrl: string;
  fetch?: FetchLike;
  retryBaseMs?: number;
  extraHeaders?: Record<string, string>;
}

export class OpenAiCompatibleProvider implements ModelProvider {
  readonly name = 'openai';

  constructor(private readonly apiKey: string, readonly model: string, private readonly opts: OpenAiOptions) {
    if (!opts.baseUrl) throw new Error('Set the base URL of the OpenAI-compatible endpoint in Settings.');
  }

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const body: Record<string, unknown> = { model: this.model, messages: toOpenAiMessages(req.system, req.messages) };
    if (req.maxTokens) body.max_tokens = req.maxTokens;
    if (req.tools.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    const headers: Record<string, string> = { ...(this.opts.extraHeaders ?? {}) };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    const res = await postJson<OpenAiResponse>(`${trimSlash(this.opts.baseUrl)}/chat/completions`, headers, body, {
      fetch: this.opts.fetch,
      signal: req.signal,
      retryBaseMs: this.opts.retryBaseMs,
    });
    const msg = res.choices?.[0]?.message ?? {};
    const toolCalls = (msg.tool_calls ?? [])
      .filter((c) => c.function?.name)
      .map((c, i) => ({ id: c.id ?? `call-${Date.now()}-${i}`, name: c.function!.name!, args: parseArguments(c.function!.arguments) }));
    const text = (msg.content ?? '').trim();
    return {
      text: text || undefined,
      toolCalls,
      usage: res.usage ? { inputTokens: res.usage.prompt_tokens ?? 0, outputTokens: res.usage.completion_tokens ?? 0 } : undefined,
    };
  }
}
