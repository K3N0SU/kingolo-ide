import { describe, expect, it } from 'vitest';
import { stripAnsi, TerminalBuffer } from '../src/main/services/termBuffer';

describe('terminal buffer', () => {
  it('strips colour codes, OSC titles and cursor moves', () => {
    expect(stripAnsi('\x1b[31mred\x1b[0m \x1b]0;title\x07ok\x1b[2K\x1b[1G')).toBe('red ok');
  });

  it('keeps lines across chunks, honours carriage-return progress output and caps length', () => {
    const b = new TerminalBuffer(3);
    b.append(1, 'PS> npm t');
    b.append(1, 'est\r\nprogress 10%\rprogress 100%\r\nline a\nline b\n');
    expect(b.recent(10)).toBe('progress 100%\nline a\nline b');
    b.append(2, 'other\n');
    expect(b.recent(10)).toBe('other');
    expect(b.recent(2, 1)).toBe('line a\nline b');
    b.focus(1);
    expect(b.recent(1)).toBe('line b');
    b.remove(1);
    expect(b.recent(5)).toBe('other');
  });
});
