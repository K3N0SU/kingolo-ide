import fs from 'node:fs/promises';
import path from 'node:path';
import type { SearchHit } from '../../shared/types';

export const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.gradle', '.idea', '.vite', 'target', 'coverage']);
const MAX_FILE_BYTES = 1_000_000;

export interface SearchOptions {
  regex?: boolean;
  caseSensitive?: boolean;
  maxResults?: number;
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 4000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export async function* walk(dir: string): AsyncGenerator<string> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!IGNORED_DIRS.has(e.name)) yield* walk(full);
    } else if (e.isFile()) {
      yield full;
    }
  }
}

export async function searchFiles(roots: string[], query: string, opts: SearchOptions = {}): Promise<SearchHit[]> {
  if (!query) return [];
  const max = opts.maxResults ?? 500;
  const flags = opts.caseSensitive ? 'g' : 'gi';
  const source = opts.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(source, flags);
  const hits: SearchHit[] = [];
  for (const root of roots) {
    for await (const file of walk(root)) {
      let buf: Buffer;
      try {
        const st = await fs.stat(file);
        if (st.size > MAX_FILE_BYTES) continue;
        buf = await fs.readFile(file);
      } catch {
        continue;
      }
      if (looksBinary(buf)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        re.lastIndex = 0;
        const m = re.exec(lines[i]);
        if (!m) continue;
        hits.push({ path: file, line: i + 1, column: m.index + 1, preview: lines[i].trim().slice(0, 200) });
        if (hits.length >= max) return hits;
      }
    }
  }
  return hits;
}
