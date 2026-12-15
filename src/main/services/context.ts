import fs from 'node:fs/promises';
import path from 'node:path';
import { searchFiles, walk } from './search';

export interface SymbolEntry {
  name: string;
  kind: string;
  file: string;
  line: number;
}

interface Pattern {
  re: RegExp;
  kind: (m: RegExpExecArray) => string;
  name: (m: RegExpExecArray) => string;
}

const TS_JS: Pattern[] = [
  { re: /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(function\*?|class|interface|type|enum|abstract class)\s+([A-Za-z_$][\w$]*)/, kind: (m) => m[1].replace('abstract ', '').replace('*', ''), name: (m) => m[2] },
  { re: /^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: () => 'const', name: (m) => m[1] },
  { re: /^\s{2,4}(?:public\s+|private\s+|protected\s+|static\s+|async\s+|readonly\s+)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/, kind: () => 'method', name: (m) => m[1] },
];

const LANGS: Record<string, Pattern[]> = {
  '.ts': TS_JS, '.tsx': TS_JS, '.js': TS_JS, '.jsx': TS_JS, '.mjs': TS_JS, '.cjs': TS_JS,
  '.java': [
    { re: /^\s*(?:public|private|protected|static|final|abstract|sealed|\s)*\s*(class|interface|enum|record)\s+(\w+)/, kind: (m) => m[1], name: (m) => m[2] },
    { re: /^\s+(?:public|private|protected)\s+(?:static\s+|final\s+|synchronized\s+|abstract\s+)*[\w<>[\],.? ]+\s+(\w+)\s*\(/, kind: () => 'method', name: (m) => m[1] },
  ],
  '.kt': [{ re: /^\s*(?:\w+\s+)*(class|interface|object|fun)\s+(?:<[^>]+>\s*)?([\w.]+)/, kind: (m) => m[1], name: (m) => m[2].split('.').pop()! }],
  '.py': [{ re: /^\s*(def|class|async def)\s+(\w+)/, kind: (m) => m[1].replace('async ', ''), name: (m) => m[2] }],
  '.rs': [{ re: /^\s*(?:pub(?:\([^)]*\))?\s+)?(fn|struct|enum|trait|mod|impl)\s+(\w+)/, kind: (m) => m[1], name: (m) => m[2] }],
  '.go': [
    { re: /^func\s+(?:\([^)]*\)\s*)?(\w+)/, kind: () => 'func', name: (m) => m[1] },
    { re: /^type\s+(\w+)\s+(struct|interface)/, kind: (m) => m[2], name: (m) => m[1] },
  ],
};

const MAX_FILES = 4000;
const cache = new Map<string, { at: number; symbols: SymbolEntry[] }>();

export async function symbolIndex(root: string, maxAgeMs = 15_000): Promise<SymbolEntry[]> {
  const hit = cache.get(root);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.symbols;
  const symbols: SymbolEntry[] = [];
  let files = 0;
  for await (const file of walk(root)) {
    const patterns = LANGS[path.extname(file).toLowerCase()];
    if (!patterns) continue;
    if (++files > MAX_FILES) break;
    let text: string;
    try {
      const st = await fs.stat(file);
      if (st.size > 500_000) continue;
      text = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(root, file).split(path.sep).join('/');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      for (const p of patterns) {
        const m = p.re.exec(lines[i]);
        if (m) {
          const name = p.name(m);
          if (!['if', 'for', 'while', 'switch', 'catch', 'return', 'constructor'].includes(name)) symbols.push({ name, kind: p.kind(m), file: rel, line: i + 1 });
          break;
        }
      }
    }
  }
  cache.set(root, { at: Date.now(), symbols });
  return symbols;
}

export function clearSymbolCache(): void {
  cache.clear();
}

export function findSymbols(symbols: SymbolEntry[], query: string, limit = 30): SymbolEntry[] {
  const q = query.toLowerCase();
  const score = (s: SymbolEntry) => (s.name === query ? 0 : s.name.toLowerCase() === q ? 1 : s.name.toLowerCase().startsWith(q) ? 2 : s.name.toLowerCase().includes(q) ? 3 : 9);
  return symbols
    .map((s) => [score(s), s] as const)
    .filter(([n]) => n < 9)
    .sort((a, b) => a[0] - b[0] || a[1].file.localeCompare(b[1].file))
    .slice(0, limit)
    .map(([, s]) => s);
}

export async function repoMap(root: string, budget = 4000): Promise<string> {
  const symbols = await symbolIndex(root);
  const byFile = new Map<string, SymbolEntry[]>();
  for (const s of symbols) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
  const allFiles: string[] = [];
  for await (const f of walk(root)) {
    allFiles.push(path.relative(root, f).split(path.sep).join('/'));
    if (allFiles.length > 2000) break;
  }
  allFiles.sort();
  const out: string[] = [];
  let used = 0;
  for (const f of allFiles) {
    const syms = byFile.get(f);
    const line = syms ? `${f}: ${syms.slice(0, 12).map((s) => `${s.name}(${s.kind})`).join(', ')}${syms.length > 12 ? ', ...' : ''}` : f;
    if (used + line.length + 1 > budget) {
      out.push(`... ${allFiles.length - out.length} more files`);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out.join('\n');
}

const STOP = new Set(['this', 'that', 'with', 'from', 'into', 'then', 'when', 'what', 'have', 'should', 'would', 'could', 'every', 'each', 'file', 'files', 'repo', 'repos', 'task', 'make', 'sure', 'report', 'build', 'test', 'tests', 'write', 'read', 'list', 'update', 'change', 'look', 'their', 'there', 'about', 'after', 'before', 'using', 'also', 'only', 'some', 'like', 'code', 'result', 'results', 'markers', 'TODO']);

export function keywords(text: string): string[] {
  const words = text.match(/[A-Za-z_$][\w$.-]{3,}/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of words) {
    const clean = w.replace(/[.-]+$/, '');
    if (clean.length < 4 || STOP.has(clean) || STOP.has(clean.toLowerCase()) || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out.sort((a, b) => Number(/[A-Z_.]/.test(b.slice(1))) - Number(/[A-Z_.]/.test(a.slice(1)))).slice(0, 8);
}

export async function packContext(opts: { repoRoot: string; text: string; budget?: number }): Promise<string> {
  const budget = opts.budget ?? 6000;
  const sections: string[] = [];
  const map = await repoMap(opts.repoRoot, Math.floor(budget * 0.5));
  sections.push(`Outline:\n${map}`);

  const symbols = await symbolIndex(opts.repoRoot);
  const words = keywords(opts.text);
  const symLines: string[] = [];
  for (const w of words) {
    for (const s of findSymbols(symbols, w, 5)) symLines.push(`${s.name} (${s.kind}) ${s.file}:${s.line}`);
  }
  if (symLines.length) sections.push(`Symbols matching the task:\n${[...new Set(symLines)].slice(0, 25).join('\n')}`);

  const hitLines: string[] = [];
  for (const w of words.slice(0, 4)) {
    const hits = await searchFiles([opts.repoRoot], w, { maxResults: 6 });
    for (const h of hits) hitLines.push(`${path.relative(opts.repoRoot, h.path).split(path.sep).join('/')}:${h.line}: ${h.preview}`);
  }
  if (hitLines.length) sections.push(`Lines mentioning task keywords:\n${[...new Set(hitLines)].slice(0, 20).join('\n')}`);

  let text = sections.join('\n\n');
  if (text.length > budget) text = text.slice(0, budget) + '\n...';
  return text;
}
