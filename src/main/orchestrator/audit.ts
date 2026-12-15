import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditEntry } from '../../shared/types';

export class AuditLog extends EventEmitter {
  private readonly entries: AuditEntry[] = [];

  constructor(private readonly file?: string) {
    super();
    if (file) fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  add(entry: Omit<AuditEntry, 'time'>): AuditEntry {
    const full: AuditEntry = { time: Date.now(), ...entry };
    this.entries.push(full);
    if (this.file) {
      try {
        fs.appendFileSync(this.file, JSON.stringify(full) + '\n');
      } catch {
      }
    }
    this.emit('entry', full);
    return full;
  }

  list(): AuditEntry[] {
    return [...this.entries];
  }
}
