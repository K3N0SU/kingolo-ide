export interface TextChange {
  startOffset: number;
  endOffset: number;
  oldText: string;
  newText: string;
}

export type NextEditReason = 'rename' | 'repeat' | 'signature';

export interface PredictedEdit {
  startOffset: number;
  endOffset: number;
  newText: string;
  reason: NextEditReason;
}

export interface PredictOptions {
  language?: string;
  maxResults?: number;
}

interface PlacedChange extends TextChange {
  afterStart: number;
  afterEnd: number;
}

type Lang = 'js' | 'python' | 'java' | 'go' | 'rust' | 'hash' | 'clike' | 'unknown';

const IDENT_RE = /^[A-Za-z_$][\w$]*$/;
const KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default', 'defer', 'del',
  'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'final', 'finally', 'fn', 'for', 'from', 'func', 'function',
  'go', 'if', 'impl', 'implements', 'import', 'in', 'instanceof', 'interface', 'is', 'lambda', 'let', 'loop', 'match', 'mod', 'mut',
  'new', 'nil', 'None', 'not', 'null', 'or', 'and', 'package', 'pass', 'private', 'protected', 'pub', 'public', 'raise', 'return',
  'self', 'static', 'struct', 'super', 'switch', 'this', 'throw', 'throws', 'trait', 'True', 'False', 'true', 'try', 'type',
  'typeof', 'undefined', 'use', 'var', 'void', 'while', 'with', 'yield',
]);
const BRACKETS = '()[]{}"\'`,;';
const DECL_PREFIX = /(?:\bfunction\s*\*?\s*|\bdef\s+|\bfn\s+|\bfunc\s+(?:\([^()]*\)\s*)?)([A-Za-z_$][\w$]*)\s*(?:<[^<>()]*>)?\s*$/;

function normalizeLang(language?: string): Lang {
  const l = (language ?? '').toLowerCase();
  if (['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'javascript', 'typescript', 'javascriptreact', 'typescriptreact'].includes(l)) return 'js';
  if (['py', 'python'].includes(l)) return 'python';
  if (l === 'java' || l === 'kotlin' || l === 'kt') return 'java';
  if (l === 'go' || l === 'golang') return 'go';
  if (l === 'rust' || l === 'rs') return 'rust';
  if (['sh', 'bash', 'shell', 'shellscript', 'ruby', 'rb', 'yaml', 'yml', 'toml', 'r'].includes(l)) return 'hash';
  if (['c', 'cpp', 'c++', 'h', 'hpp', 'cs', 'csharp', 'swift', 'scala', 'dart'].includes(l)) return 'clike';
  return 'unknown';
}

function isIdentChar(c: string | undefined): boolean {
  return c !== undefined && /[A-Za-z0-9_$]/.test(c);
}

function charClass(c: string | undefined): 'w' | 's' | 'x' | 'p' | '' {
  if (c === undefined || c === '') return '';
  if (isIdentChar(c)) return 'w';
  if (/\s/.test(c)) return 's';
  if (BRACKETS.includes(c)) return 'x';
  return 'p';
}

export function codeMask(text: string, language?: string): Uint8Array {
  const lang = normalizeLang(language);
  const n = text.length;
  const mask = new Uint8Array(n).fill(1);
  const hashLang = lang === 'python' || lang === 'hash';
  const slashComments = !hashLang;
  const templates = lang === 'js' || lang === 'unknown';
  const rawBackticks = lang === 'go';
  const tripleQuotes = lang === 'python' || lang === 'java' || lang === 'unknown';
  const lifetimes = lang === 'rust';
  const mark = (a: number, b: number): void => {
    mask.fill(0, a, Math.min(b, n));
  };
  const lineEnd = (from: number): number => {
    const e = text.indexOf('\n', from);
    return e < 0 ? n : e;
  };
  const scanQuoted = (from: number, q: string): number => {
    let j = from + 1;
    while (j < n) {
      const c = text[j];
      if (c === '\\') j += 2;
      else if (c === q) return j + 1;
      else if (c === '\n') return j;
      else j++;
    }
    return n;
  };
  const scanTemplate = (from: number): { end: number; open: boolean } => {
    let j = from;
    while (j < n) {
      const c = text[j];
      if (c === '\\') j += 2;
      else if (c === '`') return { end: j + 1, open: false };
      else if (c === '$' && text[j + 1] === '{') return { end: j + 2, open: true };
      else j++;
    }
    return { end: n, open: false };
  };
  const isHashComment = (i: number): boolean => {
    if (hashLang) return true;
    if (lang !== 'unknown') return false;
    const next = text[i + 1];
    return next === undefined || /[\s#!]/.test(next);
  };
  const tplStack: number[] = [];
  let depth = 0;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (slashComments && c === '/' && text[i + 1] === '/') {
      const e = lineEnd(i);
      mark(i, e);
      i = e;
      continue;
    }
    if (slashComments && c === '/' && text[i + 1] === '*') {
      const e = text.indexOf('*/', i + 2);
      const end = e < 0 ? n : e + 2;
      mark(i, end);
      i = end;
      continue;
    }
    if (c === '#' && isHashComment(i)) {
      const e = lineEnd(i);
      mark(i, e);
      i = e;
      continue;
    }
    if (lifetimes && c === 'r' && !isIdentChar(text[i - 1]) && (text[i + 1] === '"' || (text[i + 1] === '#' && /^#+"/.test(text.slice(i + 1, i + 40))))) {
      const hashes = /^#*/.exec(text.slice(i + 1))![0];
      const close = '"' + hashes;
      const e = text.indexOf(close, i + 2 + hashes.length);
      const end = e < 0 ? n : e + close.length;
      mark(i, end);
      i = end;
      continue;
    }
    if (tripleQuotes && (c === '"' || c === "'") && text.startsWith(c.repeat(3), i)) {
      const e = text.indexOf(c.repeat(3), i + 3);
      const end = e < 0 ? n : e + 3;
      mark(i, end);
      i = end;
      continue;
    }
    if (c === "'" && lifetimes && isIdentChar(text[i + 1]) && text[i + 2] !== "'") {
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = scanQuoted(i, c);
      mark(i, end);
      i = end;
      continue;
    }
    if (c === '`' && rawBackticks) {
      const e = text.indexOf('`', i + 1);
      const end = e < 0 ? n : e + 1;
      mark(i, end);
      i = end;
      continue;
    }
    if (c === '`' && templates) {
      const r = scanTemplate(i + 1);
      mark(i, r.end);
      if (r.open) {
        tplStack.push(depth);
        depth = 0;
      }
      i = r.end;
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      if (depth === 0 && tplStack.length) {
        depth = tplStack.pop()!;
        const r = scanTemplate(i + 1);
        mark(i, r.end);
        if (r.open) {
          tplStack.push(depth);
          depth = 0;
        }
        i = r.end;
        continue;
      }
      depth = Math.max(0, depth - 1);
    }
    i++;
  }
  return mask;
}

export function applyEdit(text: string, edit: { startOffset: number; endOffset: number; newText: string }): string {
  return text.slice(0, edit.startOffset) + edit.newText + text.slice(edit.endOffset);
}

export function applyEdits(text: string, edits: ReadonlyArray<{ startOffset: number; endOffset: number; newText: string }>): string {
  const sorted = [...edits].sort((a, b) => b.startOffset - a.startOffset || b.endOffset - a.endOffset);
  let out = text;
  for (const e of sorted) out = applyEdit(out, e);
  return out;
}

export function composeChanges(prev: TextChange, next: TextChange): TextChange | null {
  const pa = prev.startOffset;
  const pb = prev.startOffset + prev.newText.length;
  if (next.startOffset < pa || next.endOffset > pb) return null;
  const rel0 = next.startOffset - pa;
  const rel1 = next.endOffset - pa;
  if (prev.newText.slice(rel0, rel1) !== next.oldText) return null;
  return {
    startOffset: prev.startOffset,
    endOffset: prev.endOffset,
    oldText: prev.oldText,
    newText: prev.newText.slice(0, rel0) + next.newText + prev.newText.slice(rel1),
  };
}

function placeChanges(textAfter: string, changes: TextChange[]): { placed: PlacedChange[]; before: string } | null {
  const sorted = [...changes].sort((a, b) => a.startOffset - b.startOffset);
  const placed: PlacedChange[] = [];
  let delta = 0;
  let lastEnd = -1;
  for (const c of sorted) {
    if (c.startOffset < 0 || c.endOffset < c.startOffset || c.endOffset - c.startOffset !== c.oldText.length) return null;
    if (c.startOffset < lastEnd) return null;
    lastEnd = c.endOffset;
    const afterStart = c.startOffset + delta;
    const afterEnd = afterStart + c.newText.length;
    if (textAfter.slice(afterStart, afterEnd) !== c.newText) return null;
    placed.push({ ...c, afterStart, afterEnd });
    delta += c.newText.length - c.oldText.length;
  }
  let before = '';
  let cursor = 0;
  for (const c of placed) {
    before += textAfter.slice(cursor, c.afterStart) + c.oldText;
    cursor = c.afterEnd;
  }
  before += textAfter.slice(cursor);
  return { placed, before };
}

function overlaps(a0: number, a1: number, b0: number, b1: number): boolean {
  if (a0 === a1 && b0 === b1) return a0 === b0;
  if (a0 === a1) return b0 < a0 && a0 < b1;
  if (b0 === b1) return a0 < b0 && b0 < a1;
  return a0 < b1 && b0 < a1;
}

function allCode(mask: Uint8Array, from: number, to: number): boolean {
  for (let i = from; i < to; i++) if (!mask[i]) return false;
  return true;
}

function prevNonSpace(text: string, from: number): string | undefined {
  let i = from - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  return i >= 0 ? text[i] : undefined;
}

function nextNonSpace(text: string, from: number): string | undefined {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i < text.length ? text[i] : undefined;
}

function contextKind(c: string | undefined): string {
  if (c === undefined || c === ';' || c === '{' || c === '}') return 'S';
  return isIdentChar(c) ? 'w' : c;
}

function findTokenOccurrences(text: string, needle: string, mask: Uint8Array): number[] {
  const out: number[] = [];
  if (!needle) return out;
  const firstClass = charClass(needle[0]);
  const lastClass = charClass(needle[needle.length - 1]);
  let i = text.indexOf(needle);
  while (i >= 0) {
    const end = i + needle.length;
    const leftOk = !(firstClass === 'w' || firstClass === 'p') || charClass(text[i - 1]) !== firstClass;
    const rightOk = !(lastClass === 'w' || lastClass === 'p') || charClass(text[end]) !== lastClass;
    if (leftOk && rightOk && allCode(mask, i, end)) out.push(i);
    i = text.indexOf(needle, i + 1);
  }
  return out;
}

function expandChange(c: PlacedChange, before: string, after: string): { s: number; e: number; as: number; ae: number } {
  let s = c.startOffset;
  let e = c.endOffset;
  let as = c.afterStart;
  let ae = c.afterEnd;
  const leftClasses = new Set<string>([charClass(c.oldText[0]), charClass(c.newText[0])].filter((k) => k === 'w' || k === 'p'));
  while (s > 0 && as > 0 && before[s - 1] === after[as - 1] && leftClasses.has(charClass(before[s - 1]))) {
    s--;
    as--;
  }
  const rightClasses = new Set<string>([charClass(c.oldText[c.oldText.length - 1]), charClass(c.newText[c.newText.length - 1])].filter((k) => k === 'w' || k === 'p'));
  while (e < before.length && ae < after.length && before[e] === after[ae] && rightClasses.has(charClass(before[e]))) {
    e++;
    ae++;
  }
  return { s, e, as, ae };
}

function splitTopLevel(text: string, from: number, to: number, mask: Uint8Array, angles: boolean): string[] {
  const inner = text.slice(from, to);
  if (!inner.trim()) return [];
  const parts: string[] = [];
  let depth = 0;
  let segStart = from;
  for (let i = from; i < to; i++) {
    if (!mask[i]) continue;
    const c = text[i];
    if (c === '(' || c === '[' || c === '{' || (angles && c === '<')) depth++;
    else if (c === ')' || c === ']' || c === '}' || (angles && c === '>' && text[i - 1] !== '=')) depth--;
    else if (c === ',' && depth === 0) {
      parts.push(text.slice(segStart, i).trim());
      segStart = i + 1;
    }
  }
  parts.push(text.slice(segStart, to).trim());
  return parts;
}

function matchingClose(text: string, open: number, mask: Uint8Array): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (!mask[i]) continue;
    const c = text[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function enclosingOpen(text: string, from: number, mask: Uint8Array): number {
  let depth = 0;
  const limit = Math.max(0, from - 4000);
  for (let i = from - 1; i >= limit; i--) {
    if (!mask[i]) continue;
    const c = text[i];
    if (c === ')') depth++;
    else if (c === '(') {
      if (depth === 0) return i;
      depth--;
    } else if ((c === '{' || c === '}' || c === ';') && depth === 0) return -1;
  }
  return -1;
}

function paramName(param: string): string | null {
  if (/^[.*&]/.test(param) || param.includes('=') || /^[A-Za-z_$][\w$]*\s*\?/.test(param)) return null;
  const colon = param.indexOf(':');
  const head = colon >= 0 ? param.slice(0, colon) : param;
  const m = /^(?:(?:mut|final|const|readonly)\s+)?([A-Za-z_$][\w$]*)/.exec(head.trim());
  if (!m || KEYWORDS.has(m[1])) return null;
  return m[1];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function afterToBefore(placed: PlacedChange[], offset: number): number {
  let delta = 0;
  for (const c of placed) {
    if (c.afterEnd <= offset) delta += c.newText.length - c.oldText.length;
    else break;
  }
  return offset - delta;
}

function predictSignature(change: PlacedChange, placed: PlacedChange[], before: string, after: string, mask: Uint8Array, language?: string): PredictedEdit[] {
  const open = enclosingOpen(after, change.afterStart, mask);
  if (open < 0) return [];
  const close = matchingClose(after, open, mask);
  if (close < 0 || close < change.afterEnd) return [];
  const lineStart = after.lastIndexOf('\n', open - 1) + 1;
  const decl = DECL_PREFIX.exec(after.slice(lineStart, open));
  if (!decl) return [];
  const name = decl[1];
  const declRe = new RegExp(`(?:\\bfunction\\s*\\*?\\s*|\\bdef\\s+|\\bfn\\s+|\\bfunc\\s+(?:\\([^()]*\\)\\s*)?)${escapeRe(name)}\\b`, 'g');
  let declCount = 0;
  for (const m of after.matchAll(declRe)) if (mask[m.index]) declCount++;
  if (declCount !== 1) return [];
  const beforeMask = codeMask(before, language);
  const bOpen = afterToBefore(placed, open);
  const bClose = afterToBefore(placed, close);
  if (before[bOpen] !== '(' || before[bClose] !== ')') return [];
  const paramsBefore = splitTopLevel(before, bOpen + 1, bClose, beforeMask, true);
  if (paramsBefore.length && paramsBefore[paramsBefore.length - 1] === '') paramsBefore.pop();
  const paramsAfter = splitTopLevel(after, open + 1, close, mask, true);
  if (paramsAfter.length !== paramsBefore.length + 1) return [];
  for (let i = 0; i < paramsBefore.length; i++) if (paramsBefore[i] !== paramsAfter[i]) return [];
  const added = paramName(paramsAfter[paramsAfter.length - 1]);
  if (!added) return [];
  const out: PredictedEdit[] = [];
  for (const at of findTokenOccurrences(after, name, mask)) {
    let p = at + name.length;
    while (p < after.length && /[ \t]/.test(after[p])) p++;
    if (after[p] !== '(' || p === open) continue;
    if (prevNonSpace(after, at) === '.') continue;
    if (/(?:\bfunction\s*\*?|\bdef|\bfn|\bfunc)\s*$/.test(after.slice(Math.max(0, at - 20), at))) continue;
    const end = matchingClose(after, p, mask);
    if (end < 0) continue;
    const args = splitTopLevel(after, p + 1, end, mask, false);
    if (args.length !== paramsBefore.length || args.some((a) => a === '')) continue;
    out.push({ startOffset: end, endOffset: end, newText: args.length ? `, ${added}` : added, reason: 'signature' });
  }
  return out;
}

function predictForChange(change: PlacedChange, placed: PlacedChange[], before: string, after: string, mask: Uint8Array, language?: string): PredictedEdit[] {
  const { s, e, as, ae } = expandChange(change, before, after);
  const x = before.slice(s, e);
  const y = after.slice(as, ae);
  const out: PredictedEdit[] = [];
  const siteIsCode = as < after.length ? mask[as] === 1 : as === 0 || mask[as - 1] === 1;
  if (x !== y && siteIsCode) {
    if (IDENT_RE.test(x) && IDENT_RE.test(y) && !KEYWORDS.has(x) && !KEYWORDS.has(y)) {
      for (const at of findTokenOccurrences(after, x, mask)) {
        out.push({ startOffset: at, endOffset: at + x.length, newText: y, reason: 'rename' });
      }
    } else if (x.trim() && !x.includes('\n') && x.length <= 200 && !(x.trim().length < 2 && !y.trim())) {
      const ctxL = contextKind(prevNonSpace(before, s));
      const ctxR = contextKind(nextNonSpace(before, e));
      for (const at of findTokenOccurrences(after, x, mask)) {
        const end = at + x.length;
        if (contextKind(prevNonSpace(after, at)) !== ctxL || contextKind(nextNonSpace(after, end)) !== ctxR) continue;
        out.push({ startOffset: at, endOffset: end, newText: y, reason: 'repeat' });
      }
    }
  }
  if (siteIsCode) out.push(...predictSignature(change, placed, before, after, mask, language));
  return out;
}

const PRIORITY: Record<NextEditReason, number> = { rename: 0, signature: 1, repeat: 2 };

export function predictNextEdits(textAfter: string, lastChanges: TextChange[], cursorOffset: number, opts: PredictOptions = {}): PredictedEdit[] {
  if (!lastChanges.length) return [];
  const placedInfo = placeChanges(textAfter, lastChanges);
  if (!placedInfo) return [];
  const { placed, before } = placedInfo;
  const mask = codeMask(textAfter, opts.language);
  const candidates: PredictedEdit[] = [];
  for (const change of placed) candidates.push(...predictForChange(change, placed, before, textAfter, mask, opts.language));
  candidates.sort((a, b) => PRIORITY[a.reason] - PRIORITY[b.reason] || a.startOffset - b.startOffset);
  const kept: PredictedEdit[] = [];
  for (const c of candidates) {
    if (placed.some((p) => overlaps(c.startOffset, c.endOffset, p.afterStart, p.afterEnd))) continue;
    if (kept.some((k) => overlaps(c.startOffset, c.endOffset, k.startOffset, k.endOffset))) continue;
    kept.push(c);
  }
  const n = textAfter.length + 1;
  const cursor = Math.max(0, Math.min(cursorOffset, textAfter.length));
  const dist = (o: number): number => (((o - cursor) % n) + n) % n;
  kept.sort((a, b) => dist(a.startOffset) - dist(b.startOffset) || a.endOffset - b.endOffset);
  return kept.slice(0, opts.maxResults ?? 50);
}
