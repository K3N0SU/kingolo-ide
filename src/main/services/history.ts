import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface HistoryEntry {
  id: string;
  time: number;
  size: number;
  label?: string;
}

interface Index {
  path: string;
  entries: HistoryEntry[];
}

export class LocalHistory {
  constructor(private readonly dir: string, private readonly maxPerFile = 50, private readonly maxBytes = 2_000_000) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private folder(file: string): string {
    return path.join(this.dir, createHash('sha1').update(path.resolve(file).toLowerCase()).digest('hex').slice(0, 20));
  }

  private index(file: string): Index {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.folder(file), 'index.json'), 'utf8')) as Index;
    } catch {
      return { path: path.resolve(file), entries: [] };
    }
  }

  list(file: string): HistoryEntry[] {
    return [...this.index(file).entries].reverse();
  }

  read(file: string, id: string): string {
    if (!/^[\w-]+$/.test(id)) throw new Error('bad snapshot id');
    return fs.readFileSync(path.join(this.folder(file), `${id}.snap`), 'utf8');
  }

  record(file: string, content: string, label?: string): HistoryEntry | null {
    if (Buffer.byteLength(content) > this.maxBytes) return null;
    const idx = this.index(file);
    const last = idx.entries[idx.entries.length - 1];
    if (last) {
      try {
        if (this.read(file, last.id) === content) return null;
      } catch {
      }
    }
    const dir = this.folder(file);
    fs.mkdirSync(dir, { recursive: true });
    let time = Date.now();
    if (last && time <= last.time) time = last.time + 1;
    const entry: HistoryEntry = { id: String(time), time, size: Buffer.byteLength(content), ...(label ? { label } : {}) };
    fs.writeFileSync(path.join(dir, `${entry.id}.snap`), content, 'utf8');
    idx.entries.push(entry);
    while (idx.entries.length > this.maxPerFile) {
      const old = idx.entries.shift()!;
      fs.rmSync(path.join(dir, `${old.id}.snap`), { force: true });
    }
    fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(idx));
    return entry;
  }

  recordFromDisk(file: string, label?: string): HistoryEntry | null {
    try {
      return this.record(file, fs.readFileSync(file, 'utf8'), label);
    } catch {
      return null;
    }
  }
}
