export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

export interface Chord {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

const ALIASES: Record<string, string> = { esc: 'escape', del: 'delete', ins: 'insert', return: 'enter', space: ' ', plus: '+', backtick: '`', up: 'arrowup', down: 'arrowdown', left: 'arrowleft', right: 'arrowright' };

export function parseChord(text: string): Chord {
  const parts = text.split('+').map((p) => p.trim());
  const keyPart = text.endsWith('++') ? '+' : parts[parts.length - 1];
  const mods = new Set(parts.slice(0, text.endsWith('++') ? -2 : -1).map((m) => m.toLowerCase()));
  const lower = keyPart.toLowerCase();
  return { ctrl: mods.has('ctrl') || mods.has('cmd'), shift: mods.has('shift'), alt: mods.has('alt'), key: ALIASES[lower] ?? lower };
}

export function parseKeys(text: string): Chord[] {
  return text.trim().split(/\s+/).filter(Boolean).map(parseChord);
}

const SHIFTED: Record<string, string> = { '~': '`', '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0', _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/' };

export function eventKey(e: KeyLike): string {
  if (e.code && /^Key[A-Z]$/.test(e.code)) return e.code.slice(3).toLowerCase();
  if (e.code && /^Digit\d$/.test(e.code)) return e.code.slice(5);
  if (e.code === 'Backquote') return '`';
  if (e.code === 'Backslash') return '\\';
  if (e.code === 'Comma') return ',';
  if (e.code === 'Period') return '.';
  if (e.code === 'Slash') return '/';
  if (e.code === 'BracketLeft') return '[';
  if (e.code === 'BracketRight') return ']';
  if (e.code === 'Minus') return '-';
  if (e.code === 'Equal') return '=';
  const k = e.key.toLowerCase();
  return SHIFTED[k] ?? k;
}

export function matchesChord(e: KeyLike, c: Chord): boolean {
  return (e.ctrlKey || e.metaKey) === c.ctrl && e.shiftKey === c.shift && e.altKey === c.alt && eventKey(e) === c.key;
}

export class KeyRouter<T> {
  private readonly bindings: Array<{ chords: Chord[]; value: T; when?: () => boolean }> = [];
  private pending: { index: number; candidates: number[]; at: number } | null = null;

  add(keys: string, value: T, when?: () => boolean): void {
    this.bindings.push({ chords: parseKeys(keys), value, when });
  }

  clear(): void {
    this.bindings.length = 0;
    this.pending = null;
  }

  feed(e: KeyLike, now = Date.now()): { matched: T | null; consumed: boolean } {
    if (['control', 'shift', 'alt', 'meta'].includes(e.key.toLowerCase())) return { matched: null, consumed: false };
    const active = (i: number) => this.bindings[i].when?.() ?? true;
    if (this.pending && now - this.pending.at < 1500) {
      const step = this.pending.index;
      const next = this.pending.candidates.filter((i) => matchesChord(e, this.bindings[i].chords[step]));
      this.pending = null;
      const done = next.find((i) => this.bindings[i].chords.length === step + 1);
      if (done !== undefined) return { matched: this.bindings[done].value, consumed: true };
      if (next.length) {
        this.pending = { index: step + 1, candidates: next, at: now };
        return { matched: null, consumed: true };
      }
      return { matched: null, consumed: true };
    }
    this.pending = null;
    const first = this.bindings.map((_, i) => i).filter((i) => active(i) && matchesChord(e, this.bindings[i].chords[0]));
    const single = first.find((i) => this.bindings[i].chords.length === 1);
    if (single !== undefined) return { matched: this.bindings[single].value, consumed: true };
    if (first.length) {
      this.pending = { index: 1, candidates: first, at: now };
      return { matched: null, consumed: true };
    }
    return { matched: null, consumed: false };
  }
}
