import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FetchLike } from '../src/main/orchestrator/providers/http';
import { Bm25Index, chunkFile, createEmbedder, SemanticIndex, splitIdentifier, tokenize, type Embedder } from '../src/main/chat/semantic';
import { DEFAULT_SETTINGS, type Settings } from '../src/shared/types';
import { tempDir } from './helpers';

function fn(name: string, bodyLines: number, indent = ''): string[] {
  const out = [`${indent}function ${name}() {`];
  for (let i = 0; i < bodyLines; i++) out.push(`${indent}  step${i}();`);
  out.push(`${indent}}`);
  return out;
}

const CORPUS: Record<string, string> = {
  'src/auth/login.ts': 'export function verifyPassword(user, password) {\n  return bcrypt.compare(password, user.passwordHash);\n}\nexport function issueSessionToken(user) {\n  return jwt.sign({ sub: user.id }, secret);\n}',
  'src/auth/oauth.ts': 'export async function exchangeOAuthCode(code) {\n  const res = await http.post(tokenEndpoint, { code });\n  return res.accessToken;\n}',
  'src/cart/cart.ts': 'export class ShoppingCart {\n  addItem(item, quantity) { this.items.push({ item, quantity }); }\n  totalPrice() { return this.items.reduce((s, i) => s + i.item.price * i.quantity, 0); }\n}',
  'src/cart/discount.ts': 'export function applyDiscountCode(cart, code) {\n  const pct = discounts[code] ?? 0;\n  return cart.totalPrice() * (1 - pct);\n}',
  'src/parse/json.ts': 'export function parseJsonSafely(text) {\n  try { return JSON.parse(text); } catch { return undefined; }\n}',
  'src/parse/csv.ts': 'export function parseCsvRows(text, delimiter = ",") {\n  return text.split("\\n").map((line) => line.split(delimiter));\n}',
  'src/parse/tokenizer.ts': 'export function tokenizeExpression(src) {\n  const tokens = [];\n  for (const ch of src) tokens.push(ch);\n  return tokens;\n}',
  'src/ui/button.tsx': 'export function PrimaryButton(props) {\n  return <button className="primary" onClick={props.onClick}>{props.label}</button>;\n}',
  'src/db/users.ts': 'export async function findUserByEmail(email) {\n  return db.query("select * from users where email = ?", [email]);\n}',
  'src/util/retry.ts': 'export async function retryWithBackoff(fn, attempts) {\n  for (let i = 0; i < attempts; i++) { try { return await fn(); } catch { await sleep(2 ** i * 100); } }\n}',
};

function corpusFiles(mtime = 1): Array<{ path: string; text: string; mtimeMs: number }> {
  return Object.entries(CORPUS).map(([p, text]) => ({ path: p, text, mtimeMs: mtime }));
}

describe('chunkFile', () => {
  it('keeps small files in one chunk with symbols', () => {
    const chunks = chunkFile('a.ts', CORPUS['src/auth/login.ts']);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ file: 'a.ts', startLine: 1, endLine: 6 });
    expect(chunks[0].symbols).toEqual(expect.arrayContaining(['verifyPassword', 'issueSessionToken']));
    expect(chunks[0].id).toMatch(/^a\.ts:1-6:[0-9a-f]{16}$/);
  });

  it('cuts at top-level declarations once a chunk reaches the minimum size', () => {
    const lines = [...fn('alpha', 28), ...fn('beta', 28), ...fn('gamma', 28), ...fn('delta', 28)];
    const chunks = chunkFile('m.ts', lines.join('\n'));
    const starts = chunks.map((c) => c.startLine);
    expect(starts).toEqual([1, 61]);
    expect(chunks[0].endLine).toBe(60);
    expect(chunks[1].endLine).toBe(120);
    expect(chunks[0].symbols).toEqual(['alpha', 'beta']);
    expect(chunks[1].symbols).toEqual(['gamma', 'delta']);
    for (const c of chunks) expect(lines[c.startLine - 1]).toMatch(/^function /);
  });

  it('ignores indented declarations as boundaries and keeps leading comments with the declaration', () => {
    const lines = ['class Big {', ...fn('inner', 50, '  '), '}', '// docs for after', ...fn('after', 10)];
    const chunks = chunkFile('k.ts', lines.join('\n'));
    expect(chunks).toHaveLength(2);
    expect(chunks[1].text.startsWith('// docs for after')).toBe(true);
  });

  it('falls back to fixed windows with a five-line overlap', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `  x${i} = ${i};`);
    const chunks = chunkFile('flat.py', lines.join('\n'));
    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([
      [1, 80],
      [76, 155],
      [151, 200],
    ]);
  });

  it('returns nothing for empty text', () => {
    expect(chunkFile('e.ts', '')).toEqual([]);
  });
});

describe('tokenize', () => {
  it('splits camelCase, snake_case, kebab-case and digits while keeping originals', () => {
    expect(splitIdentifier('parseHTTPResponse2xx')).toEqual(['parse', 'http', 'response', '2', 'xx']);
    const t = tokenize('getUserName user_id_value data-test-id utf8Decode the and');
    expect(t).toEqual(
      expect.arrayContaining(['getusername', 'get', 'user', 'name', 'user_id_value', 'id', 'value', 'data-test-id', 'data', 'test', 'utf8decode', 'utf', 'decode']),
    );
    expect(t).not.toContain('the');
    expect(t).not.toContain('and');
    expect(t).not.toContain('8');
  });
});

describe('Bm25Index', () => {
  function build(): Bm25Index {
    const idx = new Bm25Index();
    for (const f of corpusFiles()) for (const c of chunkFile(f.path, f.text)) idx.add(c);
    return idx;
  }

  it('ranks the obviously relevant chunk first', () => {
    const idx = build();
    expect(idx.search('verify user password', 3)[0].chunk.file).toBe('src/auth/login.ts');
    expect(idx.search('apply discount code to cart', 3)[0].chunk.file).toBe('src/cart/discount.ts');
    expect(idx.search('parse csv rows', 3)[0].chunk.file).toBe('src/parse/csv.ts');
    expect(idx.search('retry backoff', 3)[0].chunk.file).toBe('src/util/retry.ts');
    expect(idx.search('find user by email', 3)[0].chunk.file).toBe('src/db/users.ts');
  });

  it('boosts symbol names and file paths', () => {
    const idx = build();
    expect(idx.search('ShoppingCart', 1)[0].chunk.file).toBe('src/cart/cart.ts');
    expect(idx.search('oauth', 1)[0].chunk.file).toBe('src/auth/oauth.ts');
  });

  it('removes all chunks of a file', () => {
    const idx = build();
    const n = idx.size;
    idx.remove('src/parse/csv.ts');
    expect(idx.size).toBe(n - 1);
    expect(idx.search('csv rows delimiter', 5).map((h) => h.chunk.file)).not.toContain('src/parse/csv.ts');
    expect(idx.search('zzzunknownzzz', 5)).toEqual([]);
  });
});

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(respond: (body: Record<string, unknown>) => unknown): { fetch: FetchLike; calls: Captured[] } {
  const calls: Captured[] = [];
  const fetch: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, headers: init.headers, body });
    return { ok: true, status: 200, text: async () => JSON.stringify(respond(body)) };
  };
  return { fetch, calls };
}

function settings(over: Partial<Settings>): Settings {
  return { ...DEFAULT_SETTINGS, ...over };
}

const keys = (p: string): string | undefined => ({ openai: 'sk-test', gemini: 'g-key' } as Record<string, string>)[p];

describe('createEmbedder', () => {
  it('returns null for providers without embeddings', () => {
    expect(createEmbedder(settings({ provider: 'mock' }), keys)).toBeNull();
    expect(createEmbedder(settings({ provider: 'anthropic' }), keys)).toBeNull();
  });

  it('builds OpenAI-compatible requests and batches by 64', async () => {
    const { fetch, calls } = fakeFetch((b) => ({ data: (b.input as string[]).map((_, i) => ({ index: i, embedding: [i, 1] })).reverse() }));
    const e = createEmbedder(settings({ provider: 'openai', openaiBaseUrl: 'https://proxy.example/v1/' }), keys, fetch)!;
    expect(e.id).toBe('openai:text-embedding-3-small');
    const texts = Array.from({ length: 70 }, (_, i) => `t${i}`);
    const out = await e.embed(texts);
    expect(out).toHaveLength(70);
    expect(out[0]).toEqual([0, 1]);
    expect(out[65]).toEqual([1, 1]);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('https://proxy.example/v1/embeddings');
    expect(calls[0].headers.authorization).toBe('Bearer sk-test');
    expect(calls[0].body).toEqual({ model: 'text-embedding-3-small', input: texts.slice(0, 64) });
    expect((calls[1].body.input as string[]).length).toBe(6);
  });

  it('honors an embedding model override', async () => {
    const { fetch, calls } = fakeFetch(() => ({ data: [{ index: 0, embedding: [1] }] }));
    const e = createEmbedder(settings({ provider: 'openai' }), keys, fetch, { model: 'text-embedding-3-large' })!;
    await e.embed(['a']);
    expect(calls[0].body.model).toBe('text-embedding-3-large');
    expect(e.id).toBe('openai:text-embedding-3-large');
  });

  it('builds Gemini batchEmbedContents requests', async () => {
    const { fetch, calls } = fakeFetch((b) => ({ embeddings: (b.requests as unknown[]).map(() => ({ values: [0.5, 0.5] })) }));
    const e = createEmbedder(settings({ provider: 'gemini' }), keys, fetch)!;
    const out = await e.embed(['hello', 'world']);
    expect(out).toEqual([[0.5, 0.5], [0.5, 0.5]]);
    expect(calls[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:batchEmbedContents');
    expect(calls[0].headers['x-goog-api-key']).toBe('g-key');
    expect(calls[0].body).toEqual({
      requests: [
        { model: 'models/text-embedding-004', content: { parts: [{ text: 'hello' }] } },
        { model: 'models/text-embedding-004', content: { parts: [{ text: 'world' }] } },
      ],
    });
  });

  it('builds Ollama /api/embed requests', async () => {
    const { fetch, calls } = fakeFetch((b) => ({ embeddings: (b.input as string[]).map(() => [1, 0]) }));
    const e = createEmbedder(settings({ provider: 'ollama', ollamaBaseUrl: 'http://127.0.0.1:11434' }), keys, fetch)!;
    await e.embed(['a', 'b']);
    expect(calls[0].url).toBe('http://127.0.0.1:11434/api/embed');
    expect(calls[0].body).toEqual({ model: 'nomic-embed-text', input: ['a', 'b'] });
    expect(calls[0].headers.authorization).toBeUndefined();
  });

  it('rejects mismatched vector counts', async () => {
    const { fetch } = fakeFetch(() => ({ embeddings: [[1]] }));
    const e = createEmbedder(settings({ provider: 'ollama' }), keys, fetch)!;
    await expect(e.embed(['a', 'b'])).rejects.toThrow(/1 vectors for 2 inputs/);
  });
});


function topicVector(text: string): number[] {
  const t = text.toLowerCase();
  if (/login|sign.?in|credential|password|auth/.test(t)) return [1, 0, 0];
  if (/cart|basket|shopping|discount|checkout/.test(t)) return [0, 1, 0];
  if (/parse|csv|json|token/.test(t)) return [0, 0, 1];
  return [0.3, 0.3, 0.3];
}

class FakeEmbedder implements Embedder {
  id = 'fake:topics';
  calls: string[][] = [];
  async embed(texts: string[]): Promise<number[][]> {
    this.calls.push(texts);
    return texts.map(topicVector);
  }
}

describe('SemanticIndex', () => {
  it('indexes incrementally by mtime and drops stale chunks', async () => {
    const idx = new SemanticIndex();
    await idx.indexFiles(corpusFiles());
    expect(idx.stats()).toMatchObject({ files: 10, chunks: 10, embedded: 0, mode: 'bm25' });
    expect((await idx.search('csv delimiter'))[0]).toMatchObject({ file: 'src/parse/csv.ts', via: 'bm25' });
    await idx.indexFiles([{ path: 'src/parse/csv.ts', text: 'export function readSpreadsheetCells() {}', mtimeMs: 2 }]);
    expect(await idx.search('delimiter')).toEqual([]);
    expect((await idx.search('spreadsheet cells'))[0].file).toBe('src/parse/csv.ts');
    await idx.indexFiles([{ path: 'src/parse/csv.ts', text: 'export function ignoredBecauseSameMtime() {}', mtimeMs: 2 }]);
    expect(await idx.search('ignoredBecauseSameMtime')).toEqual([]);
    await idx.indexFiles(corpusFiles().filter((f) => f.path !== 'src/db/users.ts'), undefined, { prune: true });
    expect(idx.stats().files).toBe(9);
    expect((await idx.search('find user by email')).map((h) => h.file)).not.toContain('src/db/users.ts');
  });

  it('persists to cacheDir and reloads without re-embedding', async () => {
    const dir = tempDir('semantic-');
    const first = new FakeEmbedder();
    const a = new SemanticIndex({ embedder: first, cacheDir: dir });
    const progress: string[] = [];
    await a.indexFiles(corpusFiles(), (p) => progress.push(`${p.phase}:${p.done}/${p.total}`));
    expect(progress).toContain('embed:10/10');
    expect(a.stats()).toMatchObject({ files: 10, chunks: 10, embedded: 10, mode: 'hybrid', embedder: 'fake:topics' });
    const files = fs.readdirSync(dir);
    expect(files).toEqual(['semantic-fake_topics.json']);
    const second = new FakeEmbedder();
    const b = new SemanticIndex({ embedder: second, cacheDir: dir });
    expect((await b.search('shopping basket', 3))[0].file).toMatch(/^src\/cart\//);
    expect(b.stats()).toMatchObject({ files: 10, chunks: 10, embedded: 10 });
    await b.indexFiles(corpusFiles());
    expect(second.calls.filter((c) => c.length > 1 || !c[0].includes('basket'))).toEqual([]);
    await b.indexFiles([{ path: 'src/new.ts', text: 'export function signInUser() {}', mtimeMs: 5 }]);
    expect(second.calls.at(-1)).toHaveLength(1);
    const c = new SemanticIndex({ cacheDir: dir });
    expect(c.stats().files).toBe(0);
    await c.search('anything');
    expect(c.stats().files).toBe(0);
    expect(fs.existsSync(path.join(dir, 'semantic-bm25.json'))).toBe(false);
  });

  it('reuses vectors for unchanged chunks when a file mtime changes', async () => {
    const emb = new FakeEmbedder();
    const idx = new SemanticIndex({ embedder: emb });
    await idx.indexFiles(corpusFiles());
    const before = emb.calls.flat().length;
    await idx.indexFiles(corpusFiles(2));
    expect(emb.calls.flat().length).toBe(before);
  });

  it('fuses embedding and BM25 rankings with reciprocal rank fusion', async () => {
    const idx = new SemanticIndex({ embedder: new FakeEmbedder() });
    await idx.indexFiles(corpusFiles());
    const hits = await idx.search('credential check', 5);
    expect(hits[0].file).toMatch(/^src\/auth\//);
    expect(hits[0].via).toBe('embedding');
    expect(hits[0].score).toBeCloseTo(1 / 61, 6);
    const both = await idx.search('verify password', 5);
    expect(both[0]).toMatchObject({ file: 'src/auth/login.ts', via: 'hybrid' });
    expect(both[0].score).toBeGreaterThan(1 / 61);
  });

  it('falls back to BM25 when the embedder fails', async () => {
    const broken: Embedder = { id: 'broken', embed: async () => { throw new Error('offline'); } };
    const idx = new SemanticIndex({ embedder: broken });
    await idx.indexFiles(corpusFiles());
    expect(idx.stats()).toMatchObject({ embedded: 0, error: 'offline' });
    const hits = await idx.search('parse json');
    expect(hits[0]).toMatchObject({ file: 'src/parse/json.ts', via: 'bm25' });
  });
});
