import { describe, expect, it } from 'vitest';
import { BreakpointStore, History, cleanErrorMessage, normalizePath, samePath, valueKind } from '../src/renderer/ui/debugState';

describe('breakpoint store', () => {
  it('toggles breakpoints on and off', () => {
    const s = new BreakpointStore(true);
    expect(s.toggle('C:\\proj\\a.js', 3)).toBe(true);
    expect(s.list('C:\\proj\\a.js').map((b) => b.line)).toEqual([3]);
    expect(s.toggle('c:/proj/A.js', 3)).toBe(false);
    expect(s.list('C:\\proj\\a.js')).toEqual([]);
    expect(s.filePaths()).toEqual([]);
  });

  it('treats paths case-insensitively only when asked', () => {
    const win = new BreakpointStore(true);
    win.toggle('C:\\Proj\\main.js', 1);
    expect(win.list('c:/proj/MAIN.js')).toHaveLength(1);
    const posix = new BreakpointStore(false);
    posix.toggle('/proj/Main.js', 1);
    expect(posix.list('/proj/main.js')).toHaveLength(0);
    expect(posix.list('/proj/Main.js')).toHaveLength(1);
    expect(normalizePath('C:\\A\\b\\', true)).toBe('c:/a/b');
    expect(samePath('C:\\A\\b.js', 'c:/a/B.JS', true)).toBe(true);
    expect(samePath('/a/b.js', '/a/B.js', false)).toBe(false);
  });

  it('keeps the first path spelling for display', () => {
    const s = new BreakpointStore(true);
    s.toggle('C:\\Proj\\Main.js', 1);
    s.toggle('c:/proj/main.js', 2);
    expect(s.filePaths()).toEqual(['C:\\Proj\\Main.js']);
    expect(s.all().map((b) => [b.file, b.line])).toEqual([
      ['C:\\Proj\\Main.js', 1],
      ['C:\\Proj\\Main.js', 2],
    ]);
  });

  it('sets and clears conditions, creating a breakpoint if needed', () => {
    const s = new BreakpointStore(false);
    s.setCondition('/a.js', 7, '  i > 2 ');
    expect(s.get('/a.js', 7)).toMatchObject({ line: 7, enabled: true, condition: 'i > 2' });
    s.setCondition('/a.js', 7, '   ');
    expect(s.get('/a.js', 7)?.condition).toBeUndefined();
    s.setLogMessage('/a.js', 9, 'value is {x}');
    expect(s.get('/a.js', 9)?.logMessage).toBe('value is {x}');
  });

  it('only sends enabled breakpoints, sorted, with their options', () => {
    const s = new BreakpointStore(false);
    s.toggle('/a.js', 10);
    s.toggle('/a.js', 2);
    s.setCondition('/a.js', 5, 'n === 1');
    expect(s.setEnabled('/a.js', 10, false)).toBe(true);
    expect(s.setEnabled('/a.js', 10, false)).toBe(false);
    expect(s.specs('/a.js')).toEqual([{ line: 2 }, { line: 5, condition: 'n === 1' }]);
    expect(s.specs('/missing.js')).toEqual([]);
  });

  it('records verification and follows lines the runtime moved', () => {
    const s = new BreakpointStore(false);
    s.toggle('/a.js', 4);
    s.toggle('/a.js', 8);
    const sent = s.specs('/a.js');
    s.applyVerified('/a.js', sent, [
      { line: 5, verified: true },
      { line: 8, verified: false },
    ]);
    expect(s.list('/a.js')).toMatchObject([
      { line: 5, verified: true },
      { line: 8, verified: false },
    ]);
    s.resetVerified();
    expect(s.list('/a.js').every((b) => !b.verified)).toBe(true);
  });

  it('does not move a breakpoint onto a line that already has one', () => {
    const s = new BreakpointStore(false);
    s.toggle('/a.js', 4);
    s.toggle('/a.js', 5);
    s.applyVerified('/a.js', s.specs('/a.js'), [
      { line: 5, verified: true },
      { line: 5, verified: true },
    ]);
    expect(s.list('/a.js').map((b) => b.line)).toEqual([4, 5]);
  });

  it('relocates after edits and merges collisions', () => {
    const s = new BreakpointStore(false);
    s.toggle('/a.js', 3);
    s.toggle('/a.js', 6);
    expect(s.relocate('/a.js', [{ from: 3, to: 4 }, { from: 6, to: 7 }])).toBe(true);
    expect(s.list('/a.js').map((b) => b.line)).toEqual([4, 7]);
    s.relocate('/a.js', [{ from: 7, to: 4 }]);
    expect(s.list('/a.js').map((b) => b.line)).toEqual([4]);
    expect(s.relocate('/a.js', [])).toBe(false);
  });

  it('round-trips through serialization without verification state', () => {
    const s = new BreakpointStore(true);
    s.toggle('C:\\p\\a.js', 2);
    s.setCondition('C:\\p\\a.js', 9, 'x');
    s.setEnabled('C:\\p\\a.js', 2, false);
    s.applyVerified('C:\\p\\a.js', [{ line: 9 }], [{ line: 9, verified: true }]);
    const back = BreakpointStore.deserialize(s.serialize(), true);
    expect(back.list('c:/p/a.js')).toEqual([
      { line: 2, enabled: false, condition: undefined, logMessage: undefined, verified: false },
      { line: 9, enabled: true, condition: 'x', logMessage: undefined, verified: false },
    ]);
  });

  it('ignores corrupt stored data', () => {
    expect(BreakpointStore.deserialize('not json', true).size).toBe(0);
    expect(BreakpointStore.deserialize(null, true).size).toBe(0);
    expect(BreakpointStore.deserialize('[1,2]', true).size).toBe(0);
    const s = BreakpointStore.deserialize(JSON.stringify({ '/a.js': [{ line: 0 }, { line: 2.5 }, 'x', { line: 3 }], '/b.js': 'nope' }), false);
    expect(s.all().map((b) => [b.file, b.line])).toEqual([['/a.js', 3]]);
  });

  it('removes everything and reports affected files', () => {
    const s = new BreakpointStore(false);
    s.toggle('/b.js', 1);
    s.toggle('/a.js', 1);
    expect(s.removeAll()).toEqual(['/a.js', '/b.js']);
    expect(s.size).toBe(0);
  });
});

describe('debug view helpers', () => {
  it('classifies values for coloring', () => {
    expect(valueKind('string', '"hi"')).toBe('string');
    expect(valueKind('number', '3')).toBe('number');
    expect(valueKind('bigint', '3n')).toBe('number');
    expect(valueKind('boolean', 'true')).toBe('boolean');
    expect(valueKind('undefined', 'undefined')).toBe('nullish');
    expect(valueKind('object', 'null')).toBe('nullish');
    expect(valueKind('function', 'f')).toBe('function');
    expect(valueKind('object', 'Array(3)')).toBe('object');
  });

  it('strips IPC prefixes from error messages', () => {
    expect(cleanErrorMessage(new Error("Error invoking remote method 'debug:evaluate': Error: No debug session is running"))).toBe('No debug session is running');
    expect(cleanErrorMessage('plain')).toBe('plain');
    expect(cleanErrorMessage(new Error(''))).toBe('Something went wrong');
  });

  it('walks input history like a shell', () => {
    const hist = new History(3);
    hist.push('a');
    hist.push('b');
    hist.push('a');
    expect(hist.entries).toEqual(['b', 'a']);
    expect(hist.prev()).toBe('a');
    expect(hist.prev()).toBe('b');
    expect(hist.prev()).toBe('b');
    expect(hist.next()).toBe('a');
    expect(hist.next()).toBe('');
    hist.push('c');
    hist.push('d');
    expect(hist.entries).toEqual(['a', 'c', 'd']);
  });
});
