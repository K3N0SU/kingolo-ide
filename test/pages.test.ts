import { describe, expect, it } from 'vitest';
import { formatEnv, formatKeys, joinArgs, matchesSetting, parseEnv, relativeTime, splitArgs } from '../src/renderer/ui/pageUtil';

describe('splitArgs', () => {
  it('splits on whitespace', () => {
    expect(splitArgs('  -y  @scope/server   --port 3000 ')).toEqual(['-y', '@scope/server', '--port', '3000']);
  });
  it('keeps quoted arguments together', () => {
    expect(splitArgs('serve "C:\\My Files" \'two words\'')).toEqual(['serve', 'C:\\My Files', 'two words']);
  });
  it('supports escaped quotes and empty quoted args', () => {
    expect(splitArgs('a "say \\"hi\\"" ""')).toEqual(['a', 'say "hi"', '']);
    expect(splitArgs('a\\ b c')).toEqual(['a b', 'c']);
  });
  it('joins quoted segments with adjacent text', () => {
    expect(splitArgs('--root="C:\\a b"')).toEqual(['--root=C:\\a b']);
  });
  it('returns nothing for empty input', () => {
    expect(splitArgs('   ')).toEqual([]);
  });
  it('round-trips through joinArgs', () => {
    const args = ['-y', 'C:\\My Files', 'say "hi"', '', 'plain', 'C:\\bin', 'C:\\out\\', 'it\'s "x"'];
    expect(splitArgs(joinArgs(args))).toEqual(args);
  });
  it('keeps Windows paths readable when joined', () => {
    expect(joinArgs(['serve', 'C:\\My Files', 'C:\\bin'])).toBe('serve "C:\\My Files" C:\\bin');
  });
});

describe('env parsing', () => {
  it('parses KEY=VALUE lines and skips junk', () => {
    expect(parseEnv('A=1\n\n# comment\nB = two words \nnovalue\n=x\nC="quoted"\nD=a=b')).toEqual({ A: '1', B: 'two words', C: 'quoted', D: 'a=b' });
  });
  it('formats and parses back', () => {
    const env = { TOKEN: 'abc', PATH_EXTRA: 'C:\\bin' };
    expect(parseEnv(formatEnv(env))).toEqual(env);
    expect(formatEnv({})).toBe('');
  });
});

describe('relativeTime', () => {
  const now = 1_700_000_000_000;
  const min = 60_000;
  it('covers each range', () => {
    expect(relativeTime(now - 5_000, now)).toBe('just now');
    expect(relativeTime(now + 5_000, now)).toBe('just now');
    expect(relativeTime(now - min, now)).toBe('1 minute ago');
    expect(relativeTime(now - 12 * min, now)).toBe('12 minutes ago');
    expect(relativeTime(now - 60 * min, now)).toBe('1 hour ago');
    expect(relativeTime(now - 3 * 60 * min, now)).toBe('3 hours ago');
    expect(relativeTime(now - 26 * 60 * min, now)).toBe('yesterday');
    expect(relativeTime(now - 4 * 1440 * min, now)).toBe('4 days ago');
    expect(relativeTime(now - 8 * 1440 * min, now)).toBe('last week');
    expect(relativeTime(now - 21 * 1440 * min, now)).toBe('3 weeks ago');
    expect(relativeTime(now - 95 * 1440 * min, now)).toBe('3 months ago');
    expect(relativeTime(now - 400 * 1440 * min, now)).toBe('last year');
    expect(relativeTime(now - 900 * 1440 * min, now)).toBe('2 years ago');
  });
});

describe('matchesSetting', () => {
  it('matches every term across label and description, ignoring case', () => {
    expect(matchesSetting('', 'Font size')).toBe(true);
    expect(matchesSetting('FONT', 'Font size')).toBe(true);
    expect(matchesSetting('size code', 'Font size', 'Size of code text')).toBe(true);
    expect(matchesSetting('font tab', 'Font size', 'Size of code text')).toBe(false);
    expect(matchesSetting('minimap', 'Word wrap')).toBe(false);
  });
});

describe('formatKeys', () => {
  it('splits keys and chords', () => {
    expect(formatKeys('Ctrl+Shift+P')).toEqual([['Ctrl', 'Shift', 'P']]);
    expect(formatKeys('Ctrl+K Ctrl+S')).toEqual([['Ctrl', 'K'], ['Ctrl', 'S']]);
    expect(formatKeys('Ctrl++')).toEqual([['Ctrl', '+']]);
    expect(formatKeys('F5')).toEqual([['F5']]);
    expect(formatKeys('  ')).toEqual([]);
  });
});
