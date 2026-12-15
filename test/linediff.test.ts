import { describe, expect, it } from 'vitest';
import { applySelectedHunks, computeHunks, diffLines, makeFileDiff } from '../src/shared/lineDiff';

const lines = (n: number, f = (i: number) => `line ${i}`) => Array.from({ length: n }, (_, i) => f(i + 1) + '\n').join('');

describe('line diff', () => {
  it('produces an edit script that rebuilds both sides', () => {
    const a = 'a\nb\nc\nd\ne\n';
    const b = 'a\nc\nd\nX\ne\nf\n';
    const ops = diffLines(a, b);
    expect(ops.filter((o) => o.t !== 'ins').map((o) => o.line).join('')).toBe(a);
    expect(ops.filter((o) => o.t !== 'del').map((o) => o.line).join('')).toBe(b);
    expect(ops.filter((o) => o.t === 'eq').length).toBe(4);
  });

  it('builds unified hunk headers with correct line numbers', () => {
    const a = lines(20);
    const b = a.replace('line 5\n', 'line five\n').replace('line 18\n', '');
    const { hunks } = computeHunks(a, b);
    expect(hunks).toHaveLength(2);
    expect(hunks[0].header).toBe('@@ -2,7 +2,7 @@');
    expect(hunks[0].lines).toContain('-line 5');
    expect(hunks[0].lines).toContain('+line five');
    expect(hunks[1].header).toBe('@@ -15,6 +15,5 @@');
    expect(hunks[1].removed).toBe(1);
  });

  it('merges changes that are close together into one hunk', () => {
    const a = lines(12);
    const b = a.replace('line 3\n', 'x\n').replace('line 7\n', 'y\n');
    expect(computeHunks(a, b).hunks).toHaveLength(1);
  });

  it('applies all, none, or some of the hunks', () => {
    const a = lines(30);
    const b = a.replace('line 2\n', 'two\n').replace('line 15\n', 'fifteen\nfifteen and a half\n').replace('line 29\n', '');
    const ids = computeHunks(a, b).hunks.map((x) => x.id);
    expect(ids).toEqual(['h0', 'h1', 'h2']);
    expect(applySelectedHunks(a, b, new Set(ids))).toBe(b);
    expect(applySelectedHunks(a, b, new Set())).toBe(a);
    const middle = applySelectedHunks(a, b, new Set(['h1']));
    expect(middle).toContain('line 2\n');
    expect(middle).toContain('fifteen and a half\n');
    expect(middle).toContain('line 29\n');
  });

  it('handles new files, deleted files, missing final newline and CRLF', () => {
    const added = makeFileDiff('new.txt', null, 'x\ny\n');
    expect(added.status).toBe('added');
    expect(added.hunks[0].header).toBe('@@ -0,0 +1,2 @@');
    expect(makeFileDiff('gone.txt', 'x\n', null).status).toBe('deleted');
    const { hunks } = computeHunks('a\nb', 'a\nb\n');
    expect(hunks).toHaveLength(1);
    expect(applySelectedHunks('a\r\nb\r\n', 'a\r\nc\r\n', new Set(['h0']))).toBe('a\r\nc\r\n');
  });

  it('falls back to a whole replacement when the edit distance is too large', () => {
    const a = lines(3000, (i) => `a${i}`);
    const b = lines(3000, (i) => `b${i}`);
    const ops = diffLines(a, b, 50);
    expect(ops.filter((o) => o.t === 'del')).toHaveLength(3000);
    expect(applySelectedHunks(a, b, new Set(['h0']))).toBe(b);
  });

  it('diffs a large file with a few changes quickly', () => {
    const a = lines(20000);
    const b = a.replace('line 100\n', 'changed\n').replace('line 19000\n', 'changed too\n');
    const t = Date.now();
    const { hunks } = computeHunks(a, b);
    expect(hunks).toHaveLength(2);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
