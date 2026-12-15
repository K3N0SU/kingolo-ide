import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderName, Settings } from '../../shared/types';
import { postJson, trimSlash, type FetchLike } from '../orchestrator/providers/http';

export interface Chunk {
  id: string;
  file: string;
  startLine: number;
  endLine: number;
  text: string;
  symbols: string[];
}

export interface ChunkOptions {
  minLines?: number;
  maxLines?: number;
  overlap?: number;
}

const DECL_LINE = /^(?:export\s+(?:default\s+)?|pub(?:\([^)]*\))?\s+|public\s+|private\s+|protected\s+|internal\s+|static\s+|abstract\s+|final\s+|async\s+|unsafe\s+|extern\s+(?:"[^"]*"\s+)?|override\s+|open\s+|data\s+|sealed\s+|declare\s+)*(?:function\b|class\b|def\b|fn\b|func\b|interface\b|struct\b|enum\b|trait\b|impl\b|type\b|object\b|module\b|namespace\b|record\b|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]*)?=\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>))/;
const LEADING_LINE = /^\s*(?:\/\/|\/\*|\*|#|@)/;
const SYMBOL_PATTERNS = [
  /\b(?:function\*?|class|def|fn|func|interface|struct|enum|trait|type|record)\s+([A-Za-z_$][\w$]*)/g,
  /\bfunc\s*\([^)]*\)\s*([A-Za-z_]\w*)/g,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]*)?=\s*(?:async\s*)?(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=\n]*)?=>/g,
  /^[ \t]+(?:(?:public|private|protected|static|async|override|readonly|abstract|final|synchronized)\s+)*(?:[\w<>\[\],.]+\s+)?([A-Za-z_$][\w$]*)\s*\([^)\n]*\)\s*(?::\s*[^{;\n]+)?\{/gm,
];
const NOT_SYMBOLS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function', 'else', 'do', 'try', 'new', 'await', 'typeof', 'sizeof', 'elif', 'match']);

function hashText(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function chunkHash(id: string): string {
  return id.slice(id.lastIndexOf(':') + 1);
}

export function extractSymbols(text: string): string[] {
  const out = new Set<string>();
  for (const re of SYMBOL_PATTERNS) {
    for (const m of text.matchAll(re)) {
      const name = m[1];
      if (name && !NOT_SYMBOLS.has(name)) out.add(name);
    }
  }
  return [...out];
}

function makeChunk(file: string, lines: string[], start: number, end: number): Chunk {
  const text = lines.slice(start, end + 1).join('\n');
  const hash = hashText(text);
  return { id: `${file}:${start + 1}-${end + 1}:${hash}`, file, startLine: start + 1, endLine: end + 1, text, symbols: extractSymbols(text) };
}

export function chunkFile(path: string, text: string, _lang?: string, opts: ChunkOptions = {}): Chunk[] {
  const minLines = opts.minLines ?? 40;
  const maxLines = opts.maxLines ?? 80;
  const overlap = Math.min(opts.overlap ?? 5, maxLines - 1);
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  if (!lines.length || (lines.length === 1 && !lines[0].trim())) return [];
  const isBoundary = (i: number): boolean => DECL_LINE.test(lines[i]);
  const chunks: Chunk[] = [];
  let start = 0;
  for (let i = 1; i < lines.length; i++) {
    const len = i - start;
    if (len >= minLines && isBoundary(i)) {
      let cut = i;
      while (cut - 1 > start + minLines / 2 && LEADING_LINE.test(lines[cut - 1])) cut--;
      chunks.push(makeChunk(path, lines, start, cut - 1));
      start = cut;
    } else if (len >= maxLines) {
      chunks.push(makeChunk(path, lines, start, i - 1));
      start = i - overlap;
    }
  }
  chunks.push(makeChunk(path, lines, start, lines.length - 1));
  return chunks;
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'not', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'as', 'is', 'are', 'was', 'be',
  'been', 'it', 'its', 'this', 'that', 'these', 'those', 'if', 'else', 'then', 'do', 'does', 'how', 'what', 'where', 'which',
  'who', 'why', 'when', 'we', 'you', 'me', 'my', 'our', 'return', 'const', 'let', 'var', 'new', 'null', 'undefined', 'true',
  'false', 'void', 'none', 'self',
]);

export function splitIdentifier(raw: string): string[] {
  const out: string[] = [];
  for (const piece of raw.split(/[_$-]+/)) {
    if (!piece) continue;
    const spaced = piece
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([A-Za-z])(\d)/g, '$1 $2')
      .replace(/(\d)([A-Za-z])/g, '$1 $2');
    for (const p of spaced.split(' ')) if (p) out.push(p.toLowerCase());
  }
  return out;
}

function keepToken(t: string): boolean {
  return t.length >= 2 && !STOPWORDS.has(t);
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9_$]+(?:-[A-Za-z0-9_$]+)*/g)) {
    const raw = m[0];
    const lower = raw.toLowerCase();
    const parts = splitIdentifier(raw);
    const whole = parts.length !== 1 || parts[0] !== lower;
    if (whole && keepToken(lower)) out.push(lower);
    for (const p of parts) if (keepToken(p)) out.push(p);
  }
  return out;
}

interface Bm25Doc {
  chunk: Chunk;
  len: number;
  tf: Map<string, number>;
  symbolTerms: Set<string>;
  pathTerms: Set<string>;
}

export interface Bm25Hit {
  chunk: Chunk;
  score: number;
}

const SYMBOL_BOOST = 1.5;
const PATH_BOOST = 0.75;

export class Bm25Index {
  private readonly docs = new Map<string, Bm25Doc>();
  private readonly postings = new Map<string, Map<string, number>>();
  private readonly pathPostings = new Map<string, Set<string>>();
  private readonly byFile = new Map<string, Set<string>>();
  private totalLen = 0;

  constructor(readonly k1 = 1.2, readonly b = 0.75) {}

  get size(): number {
    return this.docs.size;
  }

  get(id: string): Chunk | undefined {
    return this.docs.get(id)?.chunk;
  }

  chunks(): Chunk[] {
    return [...this.docs.values()].map((d) => d.chunk);
  }

  add(chunk: Chunk): void {
    if (this.docs.has(chunk.id)) this.removeChunk(chunk.id);
    const tokens = tokenize(chunk.text);
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    const symbolTerms = new Set<string>();
    for (const s of chunk.symbols) for (const t of tokenize(s)) symbolTerms.add(t);
    const pathTerms = new Set(tokenize(chunk.file));
    this.docs.set(chunk.id, { chunk, len: tokens.length, tf, symbolTerms, pathTerms });
    this.totalLen += tokens.length;
    for (const [t, n] of tf) {
      let p = this.postings.get(t);
      if (!p) this.postings.set(t, (p = new Map()));
      p.set(chunk.id, n);
    }
    for (const t of pathTerms) {
      let p = this.pathPostings.get(t);
      if (!p) this.pathPostings.set(t, (p = new Set()));
      p.add(chunk.id);
    }
    let ids = this.byFile.get(chunk.file);
    if (!ids) this.byFile.set(chunk.file, (ids = new Set()));
    ids.add(chunk.id);
  }

  removeChunk(id: string): void {
    const doc = this.docs.get(id);
    if (!doc) return;
    this.docs.delete(id);
    this.totalLen -= doc.len;
    for (const t of doc.tf.keys()) {
      const p = this.postings.get(t);
      p?.delete(id);
      if (p && !p.size) this.postings.delete(t);
    }
    for (const t of doc.pathTerms) {
      const p = this.pathPostings.get(t);
      p?.delete(id);
      if (p && !p.size) this.pathPostings.delete(t);
    }
    const ids = this.byFile.get(doc.chunk.file);
    ids?.delete(id);
    if (ids && !ids.size) this.byFile.delete(doc.chunk.file);
  }

  remove(file: string): void {
    for (const id of [...(this.byFile.get(file) ?? [])]) this.removeChunk(id);
  }

  search(query: string, k = 8): Bm25Hit[] {
    const n = this.docs.size;
    if (!n) return [];
    const avg = this.totalLen / n || 1;
    const terms = [...new Set(tokenize(query))];
    const scores = new Map<string, number>();
    for (const t of terms) {
      const body = this.postings.get(t);
      const paths = this.pathPostings.get(t);
      if (!body && !paths) continue;
      const union = new Set<string>(body ? body.keys() : []);
      if (paths) for (const id of paths) union.add(id);
      const df = union.size;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      for (const id of union) {
        const doc = this.docs.get(id)!;
        const tf = body?.get(id) ?? 0;
        let s = tf ? (idf * tf * (this.k1 + 1)) / (tf + this.k1 * (1 - this.b + (this.b * doc.len) / avg)) : 0;
        if (doc.symbolTerms.has(t)) s += idf * SYMBOL_BOOST;
        if (doc.pathTerms.has(t)) s += idf * PATH_BOOST;
        scores.set(id, (scores.get(id) ?? 0) + s);
      }
    }
    return [...scores]
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, k)
      .map(([id, score]) => ({ chunk: this.docs.get(id)!.chunk, score }));
  }
}

export interface Embedder {
  id: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
}

export interface EmbedderOptions {
  model?: string;
  batchSize?: number;
  maxRetries?: number;
  retryBaseMs?: number;
}

export const DEFAULT_EMBEDDING_MODELS: Partial<Record<ProviderName, string>> = {
  openai: 'text-embedding-3-small',
  gemini: 'text-embedding-004',
  ollama: 'nomic-embed-text',
};

class BatchedEmbedder implements Embedder {
  constructor(
    readonly id: string,
    private readonly batchSize: number,
    private readonly call: (texts: string[], signal?: AbortSignal) => Promise<number[][]>,
  ) {}

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += this.batchSize) {
      const batch = texts.slice(i, i + this.batchSize);
      const vectors = await this.call(batch, signal);
      if (vectors.length !== batch.length) throw new Error(`Embedding response had ${vectors.length} vectors for ${batch.length} inputs`);
      out.push(...vectors);
    }
    return out;
  }
}

export function createEmbedder(
  settings: Settings,
  getKey: (provider: ProviderName) => string | undefined,
  fetch?: FetchLike,
  opts: EmbedderOptions = {},
): Embedder | null {
  const provider = settings.provider;
  const model = opts.model || DEFAULT_EMBEDDING_MODELS[provider];
  if (!model) return null;
  const batch = Math.max(1, opts.batchSize ?? 64);
  const post = { fetch, maxRetries: opts.maxRetries, retryBaseMs: opts.retryBaseMs };
  switch (provider) {
    case 'openai': {
      const url = `${trimSlash(settings.openaiBaseUrl || 'https://api.openai.com/v1')}/embeddings`;
      return new BatchedEmbedder(`openai:${model}`, batch, async (input, signal) => {
        const key = getKey('openai');
        const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
        const res = await postJson<{ data: Array<{ embedding: number[]; index?: number }> }>(url, headers, { model, input }, { ...post, signal });
        return [...res.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
      });
    }
    case 'gemini': {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:batchEmbedContents`;
      return new BatchedEmbedder(`gemini:${model}`, batch, async (texts, signal) => {
        const body = { requests: texts.map((text) => ({ model: `models/${model}`, content: { parts: [{ text }] } })) };
        const res = await postJson<{ embeddings: Array<{ values: number[] }> }>(url, { 'x-goog-api-key': getKey('gemini') ?? '' }, body, { ...post, signal });
        return res.embeddings.map((e) => e.values);
      });
    }
    case 'ollama': {
      const url = `${trimSlash(settings.ollamaBaseUrl || 'http://127.0.0.1:11434')}/api/embed`;
      return new BatchedEmbedder(`ollama:${model}`, batch, async (input, signal) => {
        const res = await postJson<{ embeddings: number[][] }>(url, {}, { model, input }, { ...post, signal });
        return res.embeddings;
      });
    }
    default:
      return null;
  }
}

export interface SemanticHit {
  file: string;
  startLine: number;
  endLine: number;
  text: string;
  score: number;
  via: 'bm25' | 'embedding' | 'hybrid';
}

export interface IndexProgress {
  phase: 'chunk' | 'embed';
  done: number;
  total: number;
}

export interface SemanticStats {
  files: number;
  chunks: number;
  embedded: number;
  mode: 'bm25' | 'hybrid';
  embedder?: string;
  error?: string;
}

export interface IndexFilesOptions {
  prune?: boolean;
  signal?: AbortSignal;
}

interface FileEntry {
  mtimeMs: number;
  chunks: Chunk[];
}

interface CachedChunk {
  startLine: number;
  endLine: number;
  text: string;
  symbols: string[];
  hash: string;
  vector?: string;
}

interface CacheFile {
  version: number;
  embedder: string | null;
  files: Record<string, { mtimeMs: number; chunks: CachedChunk[] }>;
}

const CACHE_VERSION = 1;
const RRF_K = 60;
const EMBED_BATCH = 64;
const EMBED_TEXT_LIMIT = 8000;

function encodeVector(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}

function decodeVector(s: string): Float32Array {
  const bytes = Buffer.from(s, 'base64');
  const out = new Float32Array(Math.floor(bytes.length / 4));
  new Uint8Array(out.buffer).set(bytes.subarray(0, out.length * 4));
  return out;
}

function normalize(v: ArrayLike<number>): Float32Array {
  const out = Float32Array.from(v);
  let sum = 0;
  for (let i = 0; i < out.length; i++) sum += out[i] * out[i];
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let i = 0; i < out.length; i++) out[i] /= norm;
  return out;
}

function dot(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

function safeName(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, '_');
}

export class SemanticIndex {
  private readonly bm25 = new Bm25Index();
  private readonly files = new Map<string, FileEntry>();
  private readonly vectors = new Map<string, Float32Array>();
  private readonly embedder: Embedder | null;
  private readonly cacheDir?: string;
  private loaded = false;
  private queue: Promise<unknown> = Promise.resolve();
  private lastError?: string;

  constructor(opts: { embedder?: Embedder | null; cacheDir?: string } = {}) {
    this.embedder = opts.embedder ?? null;
    this.cacheDir = opts.cacheDir;
  }

  get cachePath(): string | undefined {
    return this.cacheDir ? join(this.cacheDir, `semantic-${safeName(this.embedder?.id ?? 'bm25')}.json`) : undefined;
  }

  indexFiles(files: Array<{ path: string; text: string; mtimeMs: number }>, onProgress?: (p: IndexProgress) => void, opts: IndexFilesOptions = {}): Promise<SemanticStats> {
    const run = this.queue.then(() => this.doIndex(files, onProgress, opts));
    this.queue = run.catch(() => undefined);
    return run;
  }

  async removeFiles(paths: string[]): Promise<void> {
    await this.ensureLoaded();
    let changed = false;
    for (const p of paths) changed = this.removeFile(p) || changed;
    if (changed) await this.save();
  }

  async search(query: string, k = 8, signal?: AbortSignal): Promise<SemanticHit[]> {
    await this.ensureLoaded();
    const pool = Math.max(k * 5, 50);
    const lexical = this.bm25.search(query, pool);
    const toHit = (c: Chunk, score: number, via: SemanticHit['via']): SemanticHit => ({
      file: c.file,
      startLine: c.startLine,
      endLine: c.endLine,
      text: c.text,
      score,
      via,
    });
    if (!this.embedder || !this.vectors.size || !query.trim()) return lexical.slice(0, k).map((h) => toHit(h.chunk, h.score, 'bm25'));
    let qv: Float32Array;
    try {
      const [v] = await this.embedder.embed([query], signal);
      qv = normalize(v);
    } catch (err) {
      if (signal?.aborted) throw err;
      this.lastError = err instanceof Error ? err.message : String(err);
      return lexical.slice(0, k).map((h) => toHit(h.chunk, h.score, 'bm25'));
    }
    const dense = [...this.vectors]
      .map(([id, v]) => ({ id, score: dot(qv, v) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, pool);
    const fused = new Map<string, { score: number; lex: boolean; emb: boolean }>();
    lexical.forEach((h, i) => fused.set(h.chunk.id, { score: 1 / (RRF_K + i + 1), lex: true, emb: false }));
    dense.forEach((h, i) => {
      const cur = fused.get(h.id);
      if (cur) {
        cur.score += 1 / (RRF_K + i + 1);
        cur.emb = true;
      } else fused.set(h.id, { score: 1 / (RRF_K + i + 1), lex: false, emb: true });
    });
    const out: SemanticHit[] = [];
    for (const [id, f] of [...fused].sort((a, b) => b[1].score - a[1].score)) {
      const c = this.bm25.get(id);
      if (!c) continue;
      out.push(toHit(c, f.score, f.lex && f.emb ? 'hybrid' : f.lex ? 'bm25' : 'embedding'));
      if (out.length >= k) break;
    }
    return out;
  }

  stats(): SemanticStats {
    const s: SemanticStats = {
      files: this.files.size,
      chunks: this.bm25.size,
      embedded: this.vectors.size,
      mode: this.embedder ? 'hybrid' : 'bm25',
    };
    if (this.embedder) s.embedder = this.embedder.id;
    if (this.lastError) s.error = this.lastError;
    return s;
  }

  private async doIndex(files: Array<{ path: string; text: string; mtimeMs: number }>, onProgress: ((p: IndexProgress) => void) | undefined, opts: IndexFilesOptions): Promise<SemanticStats> {
    await this.ensureLoaded();
    let changed = false;
    if (opts.prune) {
      const keep = new Set(files.map((f) => f.path));
      for (const p of [...this.files.keys()]) if (!keep.has(p)) changed = this.removeFile(p) || changed;
    }
    let done = 0;
    for (const f of files) {
      if (opts.signal?.aborted) throw new Error('aborted');
      const prev = this.files.get(f.path);
      if (!prev || prev.mtimeMs !== f.mtimeMs) {
        const reuse = new Map<string, Float32Array>();
        if (prev) {
          for (const c of prev.chunks) {
            const v = this.vectors.get(c.id);
            if (v) reuse.set(chunkHash(c.id), v);
          }
        }
        this.removeFile(f.path);
        const chunks = chunkFile(f.path, f.text);
        for (const c of chunks) {
          this.bm25.add(c);
          const v = reuse.get(chunkHash(c.id));
          if (v) this.vectors.set(c.id, v);
        }
        this.files.set(f.path, { mtimeMs: f.mtimeMs, chunks });
        changed = true;
      }
      onProgress?.({ phase: 'chunk', done: ++done, total: files.length });
    }
    if (this.embedder) {
      const pending = this.bm25.chunks().filter((c) => !this.vectors.has(c.id));
      let embedded = 0;
      try {
        for (let i = 0; i < pending.length; i += EMBED_BATCH) {
          const batch = pending.slice(i, i + EMBED_BATCH);
          const texts = batch.map((c) => `${c.file}\n${c.text}`.slice(0, EMBED_TEXT_LIMIT));
          const vecs = await this.embedder.embed(texts, opts.signal);
          batch.forEach((c, j) => this.vectors.set(c.id, normalize(vecs[j])));
          embedded += batch.length;
          changed = true;
          onProgress?.({ phase: 'embed', done: embedded, total: pending.length });
        }
        this.lastError = undefined;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        if (changed) await this.save();
        if (opts.signal?.aborted) throw err;
        return this.stats();
      }
    }
    if (changed) await this.save();
    return this.stats();
  }

  private removeFile(path: string): boolean {
    const entry = this.files.get(path);
    if (!entry) return false;
    for (const c of entry.chunks) this.vectors.delete(c.id);
    this.bm25.remove(path);
    this.files.delete(path);
    return true;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const file = this.cachePath;
    if (!file) return;
    let data: CacheFile;
    try {
      data = JSON.parse(await readFile(file, 'utf8')) as CacheFile;
    } catch {
      return;
    }
    if (data.version !== CACHE_VERSION || data.embedder !== (this.embedder?.id ?? null) || !data.files) return;
    for (const [path, entry] of Object.entries(data.files)) {
      const chunks: Chunk[] = [];
      for (const c of entry.chunks) {
        const chunk: Chunk = { id: `${path}:${c.startLine}-${c.endLine}:${c.hash}`, file: path, startLine: c.startLine, endLine: c.endLine, text: c.text, symbols: c.symbols };
        chunks.push(chunk);
        this.bm25.add(chunk);
        if (c.vector && this.embedder) this.vectors.set(chunk.id, decodeVector(c.vector));
      }
      this.files.set(path, { mtimeMs: entry.mtimeMs, chunks });
    }
  }

  private async save(): Promise<void> {
    const file = this.cachePath;
    if (!file || !this.cacheDir) return;
    const data: CacheFile = { version: CACHE_VERSION, embedder: this.embedder?.id ?? null, files: {} };
    for (const [path, entry] of this.files) {
      data.files[path] = {
        mtimeMs: entry.mtimeMs,
        chunks: entry.chunks.map((c) => {
          const out: CachedChunk = { startLine: c.startLine, endLine: c.endLine, text: c.text, symbols: c.symbols, hash: chunkHash(c.id) };
          const v = this.vectors.get(c.id);
          if (v) out.vector = encodeVector(v);
          return out;
        }),
      };
    }
    await mkdir(this.cacheDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(data));
    await rename(tmp, file);
  }
}
