export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface PostOptions {
  fetch?: FetchLike;
  signal?: AbortSignal;
  maxRetries?: number;
  retryBaseMs?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new Error('aborted'));
    }, { once: true });
  });
}

function errorMessage(status: number, body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    const m = typeof j.error === 'string' ? j.error : j.error?.message ?? j.message;
    if (m) return `HTTP ${status}: ${m}`;
  } catch {
  }
  return `HTTP ${status}: ${body.slice(0, 300)}`;
}

export async function postJson<T>(url: string, headers: Record<string, string>, body: unknown, opts: PostOptions = {}): Promise<T> {
  const doFetch: FetchLike = opts.fetch ?? ((u, init) => fetch(u, init));
  const maxRetries = opts.maxRetries ?? 3;
  const base = opts.retryBaseMs ?? 1000;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: opts.signal,
      });
      const text = await res.text();
      if (!res.ok) throw new HttpError(res.status, errorMessage(res.status, text));
      return JSON.parse(text) as T;
    } catch (err) {
      lastErr = err;
      const status = err instanceof HttpError ? err.status : 0;
      const retryable = status === 429 || status === 529 || status >= 500;
      if (opts.signal?.aborted || !retryable || attempt === maxRetries) break;
      await sleep(base * 2 ** attempt, opts.signal);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function stringifyOutput(output: unknown): string {
  return typeof output === 'string' ? output : JSON.stringify(output);
}
