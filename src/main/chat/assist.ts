import { applyRenames, collectRenameCandidates } from '../deobf';
import type { ModelProvider } from '../orchestrator/provider';

export function stripFences(text: string): string {
  const m = /^\s*```[\w+-]*\n([\s\S]*?)\n?```\s*$/.exec(text);
  return m ? m[1] : text;
}

export interface CompletionRequest {
  file: string;
  language: string;
  prefix: string;
  suffix: string;
}

export async function completeCode(provider: ModelProvider, req: CompletionRequest, signal?: AbortSignal): Promise<string> {
  const prefix = req.prefix.slice(-6000);
  const suffix = req.suffix.slice(0, 2000);
  const turn = await provider.generate({
    agent: 'complete',
    system:
      'You are a code completion engine. Continue the code at the cursor, which sits between <prefix> and <suffix>. Reply with only the text to insert: no explanations, no Markdown fences, and do not repeat the prefix or the suffix. Keep it short, at most a few lines. Reply with nothing if no completion makes sense.',
    messages: [{ role: 'user', text: `File: ${req.file}\nLanguage: ${req.language}\n<prefix>${prefix}</prefix><suffix>${suffix}</suffix>` }],
    tools: [],
    maxTokens: 256,
    signal,
  });
  let text = stripFences(turn.text ?? '');
  const lastLine = prefix.slice(prefix.lastIndexOf('\n') + 1);
  if (lastLine.trim() && text.startsWith(lastLine)) text = text.slice(lastLine.length);
  return text;
}

export interface InlineEditRequest {
  file: string;
  language: string;
  before: string;
  selection: string;
  after: string;
  instruction: string;
}

export async function inlineEdit(provider: ModelProvider, req: InlineEditRequest, signal?: AbortSignal): Promise<string> {
  const turn = await provider.generate({
    agent: 'inline-edit',
    system:
      'You rewrite a selected piece of code following an instruction. Reply with only the replacement for the selection, keeping its indentation style. No explanations and no Markdown fences.',
    messages: [
      {
        role: 'user',
        text: `File: ${req.file}\nLanguage: ${req.language}\n<before>${req.before.slice(-4000)}</before>\n<selection>${req.selection}</selection>\n<after>${req.after.slice(0, 2000)}</after>\n<instruction>${req.instruction}</instruction>`,
      },
    ],
    tools: [],
    maxTokens: 4096,
    signal,
  });
  return stripFences(turn.text ?? '').replace(/^\n+/, '');
}

export function parseJsonObject(text: string): Record<string, unknown> {
  const body = stripFences(text.trim());
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end < start) return {};
  try {
    const v = JSON.parse(body.slice(start, end + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export async function suggestRenames(provider: ModelProvider, code: string, signal?: AbortSignal): Promise<{ code: string; renames: Record<string, string>; applied: number; skipped: string[] }> {
  const candidates = collectRenameCandidates(code, { limit: 120 });
  if (!candidates.length) return { code, renames: {}, applied: 0, skipped: [] };
  const turn = await provider.generate({
    agent: 'rename',
    system:
      'You name identifiers in deobfuscated JavaScript. For each candidate, pick a short, descriptive camelCase name based on how it is used. Reply with only a JSON object that maps each candidate id to its new name. Leave out candidates you cannot name with confidence.',
    messages: [
      {
        role: 'user',
        text: `<code>${code.slice(0, 30000)}</code>\n<candidates>${JSON.stringify(candidates.map((c) => ({ id: c.id, name: c.name, kind: c.kind, snippet: c.snippet })))}</candidates>`,
      },
    ],
    tools: [],
    maxTokens: 4096,
    signal,
  });
  const raw = parseJsonObject(turn.text ?? '');
  const renames: Record<string, string> = {};
  for (const [id, name] of Object.entries(raw)) if (typeof name === 'string' && candidates.some((c) => c.id === id)) renames[id] = name;
  const res = applyRenames(code, renames);
  return { code: res.code, renames, applied: res.applied, skipped: res.skipped };
}
