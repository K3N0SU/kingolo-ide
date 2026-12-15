import type { ChatMessage, GenerateRequest, ModelProvider, ModelTurn } from '../provider';
import { postJson, stringifyOutput, trimSlash, type FetchLike } from './http';

type OllamaMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> } }> }
  | { role: 'tool'; content: string; tool_name: string };

interface OllamaResponse {
  message?: { content?: string; tool_calls?: Array<{ function?: { name?: string; arguments?: Record<string, unknown> | string } }> };
  prompt_eval_count?: number;
  eval_count?: number;
}

export function toOllamaMessages(system: string, messages: ChatMessage[]): OllamaMessage[] {
  const out: OllamaMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'model') {
      out.push({
        role: 'assistant',
        content: m.text ?? '',
        ...(m.toolCalls.length ? { tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: c.args ?? {} } })) } : {}),
      });
    } else for (const r of m.results) out.push({ role: 'tool', tool_name: r.name, content: stringifyOutput(r.output) });
  }
  return out;
}

export interface OllamaOptions {
  baseUrl?: string;
  fetch?: FetchLike;
  retryBaseMs?: number;
}

export class OllamaProvider implements ModelProvider {
  readonly name = 'ollama';

  constructor(readonly model: string, private readonly opts: OllamaOptions = {}) {}

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    const body: Record<string, unknown> = { model: this.model, messages: toOllamaMessages(req.system, req.messages), stream: false };
    if (req.tools.length) body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    if (req.maxTokens) body.options = { num_predict: req.maxTokens };
    const res = await postJson<OllamaResponse>(`${trimSlash(this.opts.baseUrl || 'http://localhost:11434')}/api/chat`, {}, body, {
      fetch: this.opts.fetch,
      signal: req.signal,
      retryBaseMs: this.opts.retryBaseMs,
    });
    const msg = res.message ?? {};
    const toolCalls = (msg.tool_calls ?? [])
      .filter((c) => c.function?.name)
      .map((c, i) => {
        const a = c.function!.arguments;
        let args: Record<string, unknown> = {};
        if (typeof a === 'string') {
          try {
            args = JSON.parse(a);
          } catch {
            args = { _raw: a };
          }
        } else if (a) args = a;
        return { id: `call-${Date.now()}-${i}`, name: c.function!.name!, args };
      });
    const text = (msg.content ?? '').trim();
    return {
      text: text || undefined,
      toolCalls,
      usage: res.prompt_eval_count !== undefined || res.eval_count !== undefined ? { inputTokens: res.prompt_eval_count ?? 0, outputTokens: res.eval_count ?? 0 } : undefined,
    };
  }
}
