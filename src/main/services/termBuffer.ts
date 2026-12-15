const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

export class TerminalBuffer {
  private readonly lines = new Map<number, string[]>();
  private readonly partial = new Map<number, string>();
  private lastActive: number | null = null;

  constructor(private readonly maxLines = 2000) {}

  append(id: number, data: string): void {
    this.lastActive = id;
    const text = (this.partial.get(id) ?? '') + stripAnsi(data).replace(/\r\n/g, '\n');
    const parts = text.split('\n');
    const rest = parts.pop() ?? '';
    const list = this.lines.get(id) ?? [];
    for (const p of parts) list.push(p.includes('\r') ? p.slice(p.lastIndexOf('\r') + 1) : p);
    if (list.length > this.maxLines) list.splice(0, list.length - this.maxLines);
    this.lines.set(id, list);
    this.partial.set(id, rest.includes('\r') ? rest.slice(rest.lastIndexOf('\r') + 1) : rest);
  }

  focus(id: number): void {
    if (this.lines.has(id) || this.partial.has(id)) this.lastActive = id;
  }

  remove(id: number): void {
    this.lines.delete(id);
    this.partial.delete(id);
    if (this.lastActive === id) this.lastActive = [...this.lines.keys()].pop() ?? null;
  }

  recent(count: number, id = this.lastActive): string {
    if (id === null) return '';
    const all = [...(this.lines.get(id) ?? []), ...(this.partial.get(id) ? [this.partial.get(id)!] : [])];
    while (all.length && !all[all.length - 1].trim()) all.pop();
    return all.slice(-count).join('\n');
  }
}
