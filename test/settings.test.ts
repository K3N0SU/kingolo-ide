import { describe, expect, it } from 'vitest';
import { pushRecent, sanitizeMcpServers, sanitizeSettings } from '../src/shared/settingsSanitize';
import { DEFAULT_SETTINGS } from '../src/shared/types';

describe('settings sanitizing', () => {
  it('keeps defaults for an empty object and is idempotent', () => {
    const s = sanitizeSettings({});
    expect(s).toEqual(DEFAULT_SETTINGS);
    expect(sanitizeSettings(s)).toEqual(s);
  });

  it('clamps numbers and rejects unknown enum values', () => {
    const s = sanitizeSettings({ fontSize: 200, uiScale: 10, verifyRounds: -3, theme: 'neon' as never, lineNumbers: 'sideways' as never, autoSave: 'afterDelay', completionDelayMs: Number.NaN, flakyReruns: 3.6 });
    expect(s).toMatchObject({ fontSize: 28, uiScale: 80, verifyRounds: 0, theme: 'midnight', lineNumbers: 'on', autoSave: 'afterDelay', completionDelayMs: 350, flakyReruns: 4 });
  });

  it('cleans MCP server entries', () => {
    expect(
      sanitizeMcpServers([
        { name: 'git hub', command: 'npx', args: ['-y', 'server', 3], env: { TOKEN: 'x', N: 1 } },
        { name: 'git hub', command: 'other' },
        { name: 'nocmd' },
        null,
        { name: 'off', command: 'node', enabled: false },
      ]),
    ).toEqual([
      { name: 'git-hub', command: 'npx', args: ['-y', 'server'], env: { TOKEN: 'x' }, enabled: true },
      { name: 'off', command: 'node', args: [], env: {}, enabled: false },
    ]);
  });

  it('keeps recent workspaces unique, newest first, at most 12', () => {
    let list = pushRecent([], ['C:/a'], 1);
    list = pushRecent(list, ['C:/b', 'C:/c'], 2);
    list = pushRecent(list, ['c:/A'], 3);
    expect(list.map((r) => r.roots)).toEqual([['c:/A'], ['C:/b', 'C:/c']]);
    for (let i = 0; i < 20; i++) list = pushRecent(list, [`/r${i}`], 10 + i);
    expect(list).toHaveLength(12);
    expect(list[0].roots).toEqual(['/r19']);
  });
});
