import { GoogleGenAI, type Content, type Part } from '@google/genai';
import type { ChatMessage, GenerateRequest, ModelProvider, ModelTurn } from '../provider';

function toContents(messages: ChatMessage[]): Content[] {
  return messages.map((m): Content => {
    if (m.role === 'user') return { role: 'user', parts: [{ text: m.text }] };
    if (m.role === 'model') {
      if (m.raw) return m.raw as Content;
      const parts: Part[] = [];
      if (m.text) parts.push({ text: m.text });
      for (const c of m.toolCalls) parts.push({ functionCall: { id: c.id, name: c.name, args: c.args } });
      return { role: 'model', parts };
    }
    return {
      role: 'user',
      parts: m.results.map((r) => ({
        functionResponse: {
          id: r.id,
          name: r.name,
          response: r.output !== null && typeof r.output === 'object' && !Array.isArray(r.output) ? (r.output as Record<string, unknown>) : { output: r.output },
        },
      })),
    };
  });
}

function isRetryable(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 429 || (typeof status === 'number' && status >= 500);
}

export class GeminiProvider implements ModelProvider {
  readonly name = 'gemini';
  private readonly client: GoogleGenAI;

  constructor(apiKey: string, readonly model: string, private readonly maxRetries = 3) {
    if (!apiKey) throw new Error('Gemini API key is not set. Add it in Settings.');
    this.client = new GoogleGenAI({ apiKey });
  }

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const response = await this.client.models.generateContent({
          model: this.model,
          contents: toContents(req.messages),
          config: {
            systemInstruction: req.system,
            tools: req.tools.length
              ? [
                  {
                    functionDeclarations: req.tools.map((t) => ({
                      name: t.name,
                      description: t.description,
                      parametersJsonSchema: t.parameters,
                    })),
                  },
                ]
              : undefined,
            maxOutputTokens: req.maxTokens,
            abortSignal: req.signal,
          },
        });
        const content = response.candidates?.[0]?.content;
        const parts = content?.parts ?? [];
        const text = parts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => p.text)
          .join('')
          .trim();
        const toolCalls = parts
          .filter((p) => p.functionCall?.name)
          .map((p, i) => ({
            id: p.functionCall!.id ?? `call-${Date.now()}-${i}`,
            name: p.functionCall!.name!,
            args: (p.functionCall!.args ?? {}) as Record<string, unknown>,
          }));
        const meta = response.usageMetadata;
        const usage = meta
          ? {
              inputTokens: meta.promptTokenCount ?? 0,
              outputTokens: (meta.candidatesTokenCount ?? 0) + (meta.thoughtsTokenCount ?? 0),
            }
          : undefined;
        return { text: text || undefined, toolCalls, raw: content ? { role: 'model', parts } : undefined, usage };
      } catch (err) {
        lastErr = err;
        if (req.signal?.aborted || !isRetryable(err) || attempt === this.maxRetries) break;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}
