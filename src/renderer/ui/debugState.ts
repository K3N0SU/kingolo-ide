export interface Breakpoint {
  line: number;
  enabled: boolean;
  condition?: string;
  logMessage?: string;
  verified: boolean;
}

export interface BreakpointSpec {
  line: number;
  condition?: string;
  logMessage?: string;
}

export interface BreakpointEntry extends Breakpoint {
  file: string;
}

interface FileEntry {
  path: string;
  bps: Breakpoint[];
}

export function normalizePath(p: string, caseInsensitive: boolean): string {
  const unified = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return caseInsensitive ? unified.toLowerCase() : unified;
}

export function samePath(a: string, b: string, caseInsensitive: boolean): boolean {
  return normalizePath(a, caseInsensitive) === normalizePath(b, caseInsensitive);
}

const clean = (s: string | undefined): string | undefined => {
  const t = s?.trim();
  return t ? t : undefined;
};

export class BreakpointStore {
  private readonly files = new Map<string, FileEntry>();

  constructor(readonly caseInsensitive: boolean) {}

  private key(file: string): string {
    return normalizePath(file, this.caseInsensitive);
  }

  private entry(file: string, create: boolean): FileEntry | undefined {
    const k = this.key(file);
    let e = this.files.get(k);
    if (!e && create) {
      e = { path: file, bps: [] };
      this.files.set(k, e);
    }
    return e;
  }

  private find(file: string, line: number): Breakpoint | undefined {
    return this.entry(file, false)?.bps.find((b) => b.line === line);
  }

  private prune(file: string): void {
    const k = this.key(file);
    const e = this.files.get(k);
    if (e && !e.bps.length) this.files.delete(k);
  }

  pathFor(file: string): string {
    return this.entry(file, false)?.path ?? file;
  }

  list(file: string): Breakpoint[] {
    return (this.entry(file, false)?.bps ?? []).map((b) => ({ ...b })).sort((a, b) => a.line - b.line);
  }

  get(file: string, line: number): Breakpoint | undefined {
    const b = this.find(file, line);
    return b ? { ...b } : undefined;
  }

  filePaths(): string[] {
    return [...this.files.values()].map((e) => e.path).sort((a, b) => a.localeCompare(b));
  }

  all(): BreakpointEntry[] {
    const out: BreakpointEntry[] = [];
    for (const file of this.filePaths()) for (const b of this.list(file)) out.push({ file, ...b });
    return out;
  }

  get size(): number {
    let n = 0;
    for (const e of this.files.values()) n += e.bps.length;
    return n;
  }

  add(file: string, line: number, opts: { condition?: string; logMessage?: string; enabled?: boolean } = {}): void {
    if (!Number.isInteger(line) || line < 1) return;
    const existing = this.find(file, line);
    if (existing) {
      existing.condition = clean(opts.condition) ?? existing.condition;
      existing.logMessage = clean(opts.logMessage) ?? existing.logMessage;
      if (opts.enabled !== undefined) existing.enabled = opts.enabled;
      return;
    }
    this.entry(file, true)!.bps.push({ line, enabled: opts.enabled ?? true, condition: clean(opts.condition), logMessage: clean(opts.logMessage), verified: false });
  }

  remove(file: string, line: number): boolean {
    const e = this.entry(file, false);
    if (!e) return false;
    const before = e.bps.length;
    e.bps = e.bps.filter((b) => b.line !== line);
    this.prune(file);
    return e.bps.length !== before;
  }

  toggle(file: string, line: number): boolean {
    if (this.find(file, line)) {
      this.remove(file, line);
      return false;
    }
    this.add(file, line);
    return true;
  }

  removeAll(): string[] {
    const paths = this.filePaths();
    this.files.clear();
    return paths;
  }

  setEnabled(file: string, line: number, enabled: boolean): boolean {
    const b = this.find(file, line);
    if (!b || b.enabled === enabled) return false;
    b.enabled = enabled;
    return true;
  }

  setCondition(file: string, line: number, condition: string | undefined): void {
    const b = this.find(file, line);
    if (!b) {
      this.add(file, line, { condition });
      return;
    }
    b.condition = clean(condition);
  }

  setLogMessage(file: string, line: number, message: string | undefined): void {
    const b = this.find(file, line);
    if (!b) {
      this.add(file, line, { logMessage: message });
      return;
    }
    b.logMessage = clean(message);
  }

  specs(file: string): BreakpointSpec[] {
    return this.list(file)
      .filter((b) => b.enabled)
      .map((b) => {
        const spec: BreakpointSpec = { line: b.line };
        if (b.condition) spec.condition = b.condition;
        if (b.logMessage) spec.logMessage = b.logMessage;
        return spec;
      });
  }

  applyVerified(file: string, sent: BreakpointSpec[], results: Array<{ line: number; verified: boolean }>): void {
    const e = this.entry(file, false);
    if (!e) return;
    sent.forEach((spec, i) => {
      const r = results[i];
      const b = e.bps.find((x) => x.line === spec.line);
      if (!b || !r) return;
      b.verified = r.verified;
      if (r.verified && r.line !== spec.line && !e.bps.some((x) => x.line === r.line)) b.line = r.line;
    });
  }

  resetVerified(): void {
    for (const e of this.files.values()) for (const b of e.bps) b.verified = false;
  }

  relocate(file: string, moves: Array<{ from: number; to: number }>): boolean {
    const e = this.entry(file, false);
    if (!e || !moves.length) return false;
    const targets = new Map(moves.map((m) => [m.from, m.to]));
    let changed = false;
    for (const b of e.bps) {
      const to = targets.get(b.line);
      if (to !== undefined && to !== b.line && to >= 1) {
        b.line = to;
        changed = true;
      }
    }
    const seen = new Set<number>();
    e.bps = e.bps.filter((b) => (seen.has(b.line) ? false : (seen.add(b.line), true)));
    return changed;
  }

  serialize(): string {
    const data: Record<string, Array<Omit<Breakpoint, 'verified'>>> = {};
    for (const e of this.files.values()) {
      data[e.path] = e.bps
        .slice()
        .sort((a, b) => a.line - b.line)
        .map((b) => {
          const o: Omit<Breakpoint, 'verified'> = { line: b.line, enabled: b.enabled };
          if (b.condition) o.condition = b.condition;
          if (b.logMessage) o.logMessage = b.logMessage;
          return o;
        });
    }
    return JSON.stringify(data);
  }

  static deserialize(raw: string | null | undefined, caseInsensitive: boolean): BreakpointStore {
    const store = new BreakpointStore(caseInsensitive);
    if (!raw) return store;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return store;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return store;
    for (const [file, list] of Object.entries(data as Record<string, unknown>)) {
      if (!file || !Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const o = item as Record<string, unknown>;
        const line = typeof o.line === 'number' ? o.line : NaN;
        if (!Number.isInteger(line) || line < 1) continue;
        store.add(file, line, {
          enabled: o.enabled !== false,
          condition: typeof o.condition === 'string' ? o.condition : undefined,
          logMessage: typeof o.logMessage === 'string' ? o.logMessage : undefined,
        });
      }
    }
    return store;
  }
}

export function valueKind(type: string, value: string): 'string' | 'number' | 'boolean' | 'nullish' | 'function' | 'object' {
  const t = type.toLowerCase();
  if (t === 'string') return 'string';
  if (t === 'number' || t === 'bigint') return 'number';
  if (t === 'boolean') return 'boolean';
  if (t === 'undefined' || t === 'null' || value === 'null' || value === 'undefined') return 'nullish';
  if (t === 'function') return 'function';
  return 'object';
}

export function cleanErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(Error:\s*)+/, '').trim() || 'Something went wrong';
}

export class History {
  private items: string[] = [];
  private cursor = 0;

  constructor(private readonly max = 100) {}

  push(entry: string): void {
    const t = entry.trim();
    if (!t) return;
    this.items = this.items.filter((x) => x !== t);
    this.items.push(t);
    if (this.items.length > this.max) this.items.shift();
    this.cursor = this.items.length;
  }

  prev(): string | undefined {
    if (!this.items.length) return undefined;
    this.cursor = Math.max(0, this.cursor - 1);
    return this.items[this.cursor];
  }

  next(): string {
    if (this.cursor >= this.items.length) return '';
    this.cursor += 1;
    return this.items[this.cursor] ?? '';
  }

  get entries(): string[] {
    return this.items.slice();
  }
}
