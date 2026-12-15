import fs from 'node:fs/promises';
import path from 'node:path';
import { SemanticIndex, type Embedder, type IndexProgress, type SemanticHit, type SemanticStats } from '../chat/semantic';
import { walk } from './search';

const TEXT_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|scala|rb|php|cs|cpp|cc|cxx|c|h|hpp|swift|m|mm|lua|sh|ps1|sql|vue|svelte|astro|html|css|scss|less|md|mdx|json|ya?ml|toml|gradle|xml|proto|graphql|dart|ex|exs|erl|hs|clj|zig|nim|r|jl)$/i;
const SKIP = /(?:^|[\\/])(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|.*\.min\.[jt]s|.*\.map)$/i;

export interface CodeIndexOptions {
  roots: () => string[];
  cacheDir: string;
  embedder: () => Embedder | null;
  maxFileBytes?: number;
  maxFiles?: number;
  refreshMs?: number;
}

export class CodeIndex {
  private index: SemanticIndex | null = null;
  private embedderId = '';
  private readonly mtimes = new Map<string, number>();
  private lastRefresh = 0;
  private refreshing: Promise<SemanticStats> | null = null;
  progress: IndexProgress | null = null;

  constructor(private readonly opts: CodeIndexOptions) {}

  private current(): SemanticIndex {
    const embedder = this.opts.embedder();
    const id = embedder?.id ?? 'bm25';
    if (!this.index || id !== this.embedderId) {
      this.index = new SemanticIndex({ embedder, cacheDir: this.opts.cacheDir });
      this.embedderId = id;
      this.mtimes.clear();
      this.lastRefresh = 0;
    }
    return this.index;
  }

  async refresh(force = false, signal?: AbortSignal): Promise<SemanticStats> {
    const index = this.current();
    if (!force && Date.now() - this.lastRefresh < (this.opts.refreshMs ?? 20_000)) return index.stats();
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const seen = new Set<string>();
      const changed: Array<{ path: string; text: string; mtimeMs: number }> = [];
      const maxBytes = this.opts.maxFileBytes ?? 400_000;
      const maxFiles = this.opts.maxFiles ?? 8000;
      for (const root of this.opts.roots()) {
        for await (const file of walk(root)) {
          if (seen.size >= maxFiles) break;
          if (!TEXT_EXT.test(file) || SKIP.test(file) || /[\\/]\.kingolo[\\/]/.test(file)) continue;
          seen.add(file);
          let st;
          try {
            st = await fs.stat(file);
          } catch {
            continue;
          }
          if (st.size > maxBytes || this.mtimes.get(file) === st.mtimeMs) continue;
          const text = await fs.readFile(file, 'utf8').catch(() => null);
          if (text === null || text.includes('\u0000')) continue;
          changed.push({ path: file, text, mtimeMs: st.mtimeMs });
          this.mtimes.set(file, st.mtimeMs);
        }
      }
      const gone = [...this.mtimes.keys()].filter((f) => !seen.has(f));
      for (const f of gone) this.mtimes.delete(f);
      if (gone.length) await index.removeFiles(gone);
      if (changed.length) await index.indexFiles(changed, (p) => (this.progress = p), { signal });
      this.progress = null;
      this.lastRefresh = Date.now();
      return index.stats();
    })().finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  async search(query: string, k = 8, signal?: AbortSignal): Promise<SemanticHit[]> {
    await this.refresh(false, signal);
    return this.current().search(query, k, signal);
  }

  stats(): SemanticStats & { indexing: IndexProgress | null } {
    return { ...this.current().stats(), indexing: this.progress };
  }

  relative(file: string): string {
    const root = this.opts.roots().find((r) => file.toLowerCase().startsWith(path.resolve(r).toLowerCase()));
    return root ? path.relative(root, file) : file;
  }
}
