import { describe, expect, it } from 'vitest';
import { layoutHunk, parseHunkHeader } from '../src/renderer/ui/hunkBlocks';

const lines = [' a', '-b', '-c', '+B', ' d', '+e', ' f'];

describe('inline hunk layout', () => {
  it('parses unified diff headers', () => {
    expect(parseHunkHeader('@@ -10,7 +12,6 @@ fn')).toEqual({ oldStart: 10, newStart: 12 });
    expect(parseHunkHeader('@@ -1 +1 @@')).toEqual({ oldStart: 1, newStart: 1 });
    expect(parseHunkHeader('nonsense')).toBeNull();
  });

  it('marks removed lines and puts added text in zones when the file is unchanged', () => {
    expect(layoutHunk('@@ -10,5 +10,5 @@', lines, false)).toEqual({ anchorLine: 11, marked: [11, 12], zones: [{ afterLine: 12, lines: ['B'] }, { afterLine: 13, lines: ['e'] }] });
  });

  it('marks added lines and puts removed text in zones when the edit is already on disk', () => {
    expect(layoutHunk('@@ -10,5 +10,5 @@', lines, true)).toEqual({ anchorLine: 11, marked: [11, 13], zones: [{ afterLine: 10, lines: ['b', 'c'] }] });
  });

  it('handles a pure insertion at the top of a new file', () => {
    expect(layoutHunk('@@ -0,0 +1,2 @@', ['+x', '+y'], false)).toEqual({ anchorLine: 1, marked: [], zones: [{ afterLine: 0, lines: ['x', 'y'] }] });
  });
});
