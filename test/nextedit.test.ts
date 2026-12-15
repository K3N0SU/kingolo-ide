import { describe, expect, it } from 'vitest';
import { applyEdit, applyEdits, codeMask, composeChanges, predictNextEdits, type TextChange } from '../src/shared/nextEdit';

function edit(before: string, find: string, replacement: string, nth = 0): { after: string; change: TextChange } {
  let at = -1;
  for (let i = 0; i <= nth; i++) at = before.indexOf(find, at + 1);
  if (at < 0) throw new Error('find not found');
  const change: TextChange = { startOffset: at, endOffset: at + find.length, oldText: find, newText: replacement };
  return { after: applyEdit(before, change), change };
}

function insertAt(before: string, marker: string, text: string): { after: string; change: TextChange } {
  const at = before.indexOf(marker) + marker.length;
  const change: TextChange = { startOffset: at, endOffset: at, oldText: '', newText: text };
  return { after: applyEdit(before, change), change };
}

describe('codeMask', () => {
  it('masks strings, comments and template text but not interpolations', () => {
    const src = 'a "b" // c\n`d ${e} f` /* g */ h';
    const mask = codeMask(src, 'ts');
    const codeChars = [...src].filter((_, i) => mask[i]).join('');
    expect(codeChars).toContain('a');
    expect(codeChars).toContain('e');
    expect(codeChars).toContain('h');
    expect(codeChars).not.toContain('b');
    expect(codeChars).not.toContain('c');
    expect(codeChars).not.toContain('d');
    expect(codeChars).not.toContain('g');
  });

  it('handles python hash comments and triple quotes', () => {
    const src = 'x = 1  # x here\ns = """x\nx"""\nx';
    const mask = codeMask(src, 'python');
    const xs = [...src].map((c, i) => (c === 'x' && mask[i] ? i : -1)).filter((i) => i >= 0);
    expect(xs).toEqual([0, src.length - 1]);
  });

  it('treats rust lifetimes as code and raw strings as strings', () => {
    const src = "fn f<'a>(x: &'a str) { let s = r#\"x\"#; x }";
    const mask = codeMask(src, 'rust');
    const xs = [...src].map((c, i) => (c === 'x' && mask[i] ? i : -1)).filter((i) => i >= 0);
    expect(xs.length).toBe(2);
  });
});

describe('rename propagation', () => {
  const before = [
    'function load(count) {',
    '  const total = count * 2;',
    '  // count is documented here',
    '  const msg = "count";',
    '  const accountId = recount + count;',
    '  return total + count;',
    '}',
  ].join('\n');

  it('predicts remaining whole-word code occurrences only', () => {
    const { after, change } = edit(before, 'count', 'amount');
    const preds = predictNextEdits(after, [change], change.startOffset + 6, { language: 'ts' });
    expect(preds.every((p) => p.reason === 'rename' && p.newText === 'amount')).toBe(true);
    const result = applyEdits(after, preds);
    expect(result).toContain('const total = amount * 2;');
    expect(result).toContain('// count is documented here');
    expect(result).toContain('"count"');
    expect(result).toContain('accountId = recount + amount');
    expect(result).toContain('return total + amount;');
    expect(preds).toHaveLength(3);
  });

  it('expands a single-character insertion to the whole identifier', () => {
    const src = 'let foo = 1;\nfoo += foo;\nconsole.log(foo);';
    const { after, change } = insertAt(src, 'let fo', 'x');
    const preds = predictNextEdits(after, [change], change.startOffset + 1, { language: 'js' });
    expect(preds.map((p) => p.newText)).toEqual(['foxo', 'foxo', 'foxo']);
    expect(applyEdits(after, preds)).toBe('let foxo = 1;\nfoxo += foxo;\nconsole.log(foxo);');
  });

  it('does not treat edits inside strings or comments as renames', () => {
    const src = 'const a = "foo";\nfoo();\n';
    const { after, change } = edit(src, 'foo', 'bar');
    expect(predictNextEdits(after, [change], 0, { language: 'js' })).toEqual([]);
  });

  it('skips python comments and strings', () => {
    const src = 'def run(val):\n    # val is used\n    print("val", val)\n    return val\n';
    const { after, change } = edit(src, 'val', 'value');
    const preds = predictNextEdits(after, [change], 0, { language: 'python' });
    expect(applyEdits(after, preds)).toBe('def run(value):\n    # val is used\n    print("val", value)\n    return value\n');
  });

  it('does not rename keywords', () => {
    const src = 'var a = 1;\nvar b = 2;';
    const { after, change } = edit(src, 'var', 'let');
    const preds = predictNextEdits(after, [change], 0, { language: 'js' });
    expect(preds.every((p) => p.reason !== 'rename')).toBe(true);
    expect(preds).toEqual([{ startOffset: after.indexOf('var'), endOffset: after.indexOf('var') + 3, newText: 'let', reason: 'repeat' }]);
  });

  it('returns nothing when the change does not match the text', () => {
    expect(predictNextEdits('abc', [{ startOffset: 0, endOffset: 1, oldText: 'x', newText: 'zz' }], 0)).toEqual([]);
    expect(predictNextEdits('abc', [], 0)).toEqual([]);
  });
});

describe('ordering', () => {
  it('sorts by distance after the cursor and wraps around', () => {
    const src = 'a1 = q;\nq;\nq;\nq;\n';
    const { after, change } = edit(src, 'q', 'r', 2);
    const cursor = after.indexOf('r') + 1;
    const preds = predictNextEdits(after, [change], cursor, { language: 'js' });
    const starts = preds.map((p) => p.startOffset);
    const all = [...after.matchAll(/\bq\b/g)].map((m) => m.index!);
    expect(all).toHaveLength(3);
    const afterCursor = all.filter((i) => i >= cursor);
    const beforeCursor = all.filter((i) => i < cursor);
    expect(starts).toEqual([...afterCursor, ...beforeCursor]);
    expect(afterCursor.length).toBe(1);
  });

  it('respects maxResults', () => {
    const src = 'x;x;x;x;x;x;';
    const { after, change } = edit(src, 'x', 'yy');
    expect(predictNextEdits(after, [change], 0, { maxResults: 2 })).toHaveLength(2);
  });
});

describe('repeated literal edits', () => {
  it('propagates == to === in the same context and skips other operators', () => {
    const src = 'if (a == b) {}\nif (c == d) {}\nif (e === f) {}\nif (g != h) {}\nconst s = "x == y";';
    const { after, change } = insertAt(src, 'if (a ==', '=');
    const preds = predictNextEdits(after, [change], change.startOffset + 1, { language: 'js' });
    expect(preds).toHaveLength(1);
    expect(preds[0].reason).toBe('repeat');
    expect(applyEdits(after, preds)).toBe('if (a === b) {}\nif (c === d) {}\nif (e === f) {}\nif (g != h) {}\nconst s = "x == y";');
  });

  it('propagates a multi-token replacement but not into a different context', () => {
    const src = 'console.log(a);\nconsole.log(b);\nx = console.log;\n';
    const { after, change } = edit(src, 'console.log', 'logger.info');
    const preds = predictNextEdits(after, [change], 0, { language: 'js' });
    expect(applyEdits(after, preds)).toBe('logger.info(a);\nlogger.info(b);\nx = console.log;\n');
  });

  it('ignores tiny deletions like a single semicolon', () => {
    const src = 'a;\nb;\nc;';
    const { after, change } = edit(src, ';', '');
    expect(predictNextEdits(after, [change], 0, { language: 'js' })).toEqual([]);
  });
});

describe('signature changes', () => {
  it('adds the new parameter to unambiguous call sites', () => {
    const src = [
      'function area(w) {',
      '  return w * w;',
      '}',
      'area(3);',
      'const x = area(f(1, 2));',
      'other.area(4);',
      'area(1, 2);',
      'const s = "area(5)";',
    ].join('\n');
    const { after, change } = insertAt(src, 'function area(w', ', h');
    const preds = predictNextEdits(after, [change], 0, { language: 'ts' });
    expect(preds.every((p) => p.reason === 'signature')).toBe(true);
    expect(applyEdits(after, preds)).toBe(
      ['function area(w, h) {', '  return w * w;', '}', 'area(3, h);', 'const x = area(f(1, 2), h);', 'other.area(4);', 'area(1, 2);', 'const s = "area(5)";'].join('\n'),
    );
  });

  it('handles empty parameter lists and python defs', () => {
    const src = 'def tick():\n    pass\n\ntick()\ntick()\n';
    const { after, change } = insertAt(src, 'def tick(', 'dt');
    const preds = predictNextEdits(after, [change], 0, { language: 'python' });
    expect(applyEdits(after, preds)).toBe('def tick(dt):\n    pass\n\ntick(dt)\ntick(dt)\n');
  });

  it('works after the last keystroke of a typed parameter', () => {
    const src = 'function go(a, ) {}\ngo(1);';
    const { after, change } = insertAt(src, 'function go(a, ', 'b');
    const preds = predictNextEdits(after, [change], 0, { language: 'js' });
    expect(preds.filter((p) => p.reason === 'signature').map((p) => applyEdit(after, p))).toEqual(['function go(a, b) {}\ngo(1, b);']);
  });

  it('skips parameters with defaults and ambiguous declarations', () => {
    const withDefault = insertAt('function f(a) {}\nf(1);', 'function f(a', ', b = 2');
    expect(predictNextEdits(withDefault.after, [withDefault.change], 0, { language: 'js' })).toEqual([]);
    const twice = insertAt('function f(a) {}\nfunction f(a) {}\nf(1);', 'function f(a', ', b');
    expect(predictNextEdits(twice.after, [twice.change], 0, { language: 'js' }).filter((p) => p.reason === 'signature')).toEqual([]);
  });
});

describe('composeChanges', () => {
  it('merges successive keystrokes into one change', () => {
    const src = 'let foo = foo + 1;';
    const first = edit(src, 'foo', 'b');
    const second: TextChange = { startOffset: first.change.startOffset + 1, endOffset: first.change.startOffset + 1, oldText: '', newText: 'ar' };
    const after = applyEdit(first.after, second);
    const merged = composeChanges(first.change, second)!;
    expect(merged).toEqual({ startOffset: 4, endOffset: 7, oldText: 'foo', newText: 'bar' });
    const preds = predictNextEdits(after, [merged], 0, { language: 'js' });
    expect(applyEdits(after, preds)).toBe('let bar = bar + 1;');
  });

  it('refuses changes outside the previous range', () => {
    const prev: TextChange = { startOffset: 4, endOffset: 7, oldText: 'foo', newText: 'b' };
    expect(composeChanges(prev, { startOffset: 0, endOffset: 1, oldText: 'l', newText: 'L' })).toBeNull();
  });
});
