import { describe, expect, it } from 'vitest';
import { eventKey, KeyRouter, parseChord, parseKeys } from '../src/renderer/ui/keys';

const ev = (key: string, mods: Partial<{ ctrl: boolean; shift: boolean; alt: boolean }> = {}, code?: string) => ({ key, code, ctrlKey: Boolean(mods.ctrl), shiftKey: Boolean(mods.shift), altKey: Boolean(mods.alt), metaKey: false });

describe('keyboard shortcuts', () => {
  it('parses chords and sequences', () => {
    expect(parseChord('Ctrl+Shift+P')).toEqual({ ctrl: true, shift: true, alt: false, key: 'p' });
    expect(parseChord('Ctrl++')).toEqual({ ctrl: true, shift: false, alt: false, key: '+' });
    expect(parseChord('Shift+F11')).toEqual({ ctrl: false, shift: true, alt: false, key: 'f11' });
    expect(parseKeys('Ctrl+K Ctrl+T')).toHaveLength(2);
  });

  it('reads the physical key so Shift and Alt layouts still match', () => {
    expect(eventKey(ev('T', { shift: true }, 'KeyT'))).toBe('t');
    expect(eventKey(ev('~', { shift: true }, 'Backquote'))).toBe('`');
    expect(eventKey(ev('|', { shift: true }))).toBe('\\');
    expect(eventKey(ev('F5', {}, 'F5'))).toBe('f5');
  });

  it('routes single chords, sequences and conditions', () => {
    const r = new KeyRouter<string>();
    let zen = false;
    r.add('Ctrl+Shift+P', 'palette');
    r.add('Ctrl+K Ctrl+T', 'theme');
    r.add('Escape', 'exitZen', () => zen);
    expect(r.feed(ev('P', { ctrl: true, shift: true }, 'KeyP')).matched).toBe('palette');
    expect(r.feed(ev('k', { ctrl: true }, 'KeyK'), 0)).toEqual({ matched: null, consumed: true });
    expect(r.feed(ev('t', { ctrl: true }, 'KeyT'), 100).matched).toBe('theme');
    expect(r.feed(ev('Escape')).consumed).toBe(false);
    zen = true;
    expect(r.feed(ev('Escape')).matched).toBe('exitZen');
    expect(r.feed(ev('Shift')).consumed).toBe(false);
  });

  it('drops a half-typed sequence after a pause', () => {
    const r = new KeyRouter<string>();
    r.add('Ctrl+K Ctrl+T', 'theme');
    r.feed(ev('k', { ctrl: true }, 'KeyK'), 0);
    expect(r.feed(ev('t', { ctrl: true }, 'KeyT'), 5000).matched).toBeNull();
  });
});
