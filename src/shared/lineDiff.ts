import type { DiffHunk, FileDiff } from './types';

export type DiffOp = { t: 'eq' | 'del' | 'ins'; line: string };

export function splitLines(text: string): string[] {
  if (!text) return [];
  return text.split(/(?<=\n)/);
}

function myers(a: string[], b: string[], maxD: number): DiffOp[] | null {
  const n = a.length;
  const m = b.length;
  const trace: Int32Array[] = [];
  let prev = new Int32Array(1);
  for (let d = 0; d <= Math.min(maxD, n + m); d++) {
    const cur = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) x = 0;
      else if (k === -d || (k !== d && prev[k - 1 + d - 1] < prev[k + 1 + d - 1])) x = prev[k + 1 + d - 1];
      else x = prev[k - 1 + d - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      cur[k + d] = x;
      if (x >= n && y >= m) {
        trace.push(cur);
        return backtrack(a, b, trace);
      }
    }
    trace.push(cur);
    prev = cur;
  }
  return null;
}

function backtrack(a: string[], b: string[], trace: Int32Array[]): DiffOp[] {
  const ops: DiffOp[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d > 0; d--) {
    const p = trace[d - 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && p[k - 1 + d - 1] < p[k + 1 + d - 1]) ? k + 1 : k - 1;
    const prevX = p[prevK + d - 1];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ t: 'eq', line: a[x - 1] });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ t: 'ins', line: b[y - 1] });
      y--;
    } else {
      ops.push({ t: 'del', line: a[x - 1] });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    ops.push({ t: 'eq', line: a[x - 1] });
    x--;
    y--;
  }
  return ops.reverse();
}

export function diffLines(oldText: string, newText: string, maxD = 4000): DiffOp[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const mid = myers(midA, midB, maxD) ?? [...midA.map((line) => ({ t: 'del' as const, line })), ...midB.map((line) => ({ t: 'ins' as const, line }))];
  return [
    ...a.slice(0, start).map((line) => ({ t: 'eq' as const, line })),
    ...mid,
    ...a.slice(endA).map((line) => ({ t: 'eq' as const, line })),
  ];
}

interface HunkRange {
  from: number;
  to: number;
}

function hunkRanges(ops: DiffOp[], context: number): HunkRange[] {
  const ranges: HunkRange[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].t === 'eq') {
      i++;
      continue;
    }
    let from = Math.max(0, i - context);
    let j = i;
    let lastChange = i;
    while (j < ops.length) {
      if (ops[j].t !== 'eq') lastChange = j;
      else if (j - lastChange > context * 2) break;
      j++;
    }
    const to = Math.min(ops.length, lastChange + context + 1);
    const prev = ranges[ranges.length - 1];
    if (prev && from <= prev.to) prev.to = to;
    else ranges.push({ from, to });
    i = lastChange + 1;
    from = to;
  }
  return ranges;
}

const display = (line: string) => line.replace(/\r?\n$/, '');

export function computeHunks(oldText: string, newText: string, idPrefix = 'h', context = 3): { ops: DiffOp[]; ranges: HunkRange[]; hunks: DiffHunk[] } {
  const ops = diffLines(oldText, newText);
  const ranges = hunkRanges(ops, context);
  const oldLineAt: number[] = [];
  const newLineAt: number[] = [];
  let o = 1;
  let nn = 1;
  for (const op of ops) {
    oldLineAt.push(o);
    newLineAt.push(nn);
    if (op.t !== 'ins') o++;
    if (op.t !== 'del') nn++;
  }
  const hunks = ranges.map((r, idx): DiffHunk => {
    const slice = ops.slice(r.from, r.to);
    const oldCount = slice.filter((x) => x.t !== 'ins').length;
    const newCount = slice.filter((x) => x.t !== 'del').length;
    const oldStart = oldCount ? oldLineAt[r.from] : oldLineAt[r.from] - 1;
    const newStart = newCount ? newLineAt[r.from] : newLineAt[r.from] - 1;
    return {
      id: `${idPrefix}${idx}`,
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      lines: slice.map((x) => (x.t === 'eq' ? ' ' : x.t === 'del' ? '-' : '+') + display(x.line)),
      added: slice.filter((x) => x.t === 'ins').length,
      removed: slice.filter((x) => x.t === 'del').length,
    };
  });
  return { ops, ranges, hunks };
}

export function makeFileDiff(path: string, oldText: string | null, newText: string | null, idPrefix = 'h'): FileDiff {
  const { hunks } = computeHunks(oldText ?? '', newText ?? '', idPrefix);
  const status: FileDiff['status'] = oldText === null ? 'added' : newText === null ? 'deleted' : 'modified';
  return { path, status, header: [], hunks };
}

export function applySelectedHunks(oldText: string, newText: string, selected: ReadonlySet<string>, idPrefix = 'h'): string {
  const { ops, ranges } = computeHunks(oldText, newText, idPrefix);
  const owner = new Array<number>(ops.length).fill(-1);
  ranges.forEach((r, idx) => {
    for (let i = r.from; i < r.to; i++) owner[i] = idx;
  });
  let out = '';
  ops.forEach((op, i) => {
    if (op.t === 'eq') out += op.line;
    else {
      const take = owner[i] >= 0 && selected.has(`${idPrefix}${owner[i]}`);
      if ((op.t === 'ins') === take) out += op.line;
    }
  });
  return out;
}
