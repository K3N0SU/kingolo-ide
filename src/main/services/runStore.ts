import fs from 'node:fs';
import path from 'node:path';
import type { LogLine, Proposal, RunSnapshot } from '../../shared/types';

export interface WorktreeInfo {
  path: string;
  base: string;
  root: string;
}

export interface StoredRun {
  snapshot: RunSnapshot;
  summaries: Record<string, string>;
  worktrees: Record<string, WorktreeInfo>;
}

export class RunStore {
  private readonly runsDir: string;
  private readonly proposalsDir: string;
  private readonly logQueue = new Map<string, LogLine[]>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(readonly dir: string) {
    this.runsDir = path.join(dir, 'runs');
    this.proposalsDir = path.join(dir, 'proposals');
    fs.mkdirSync(this.runsDir, { recursive: true });
    fs.mkdirSync(this.proposalsDir, { recursive: true });
  }

  saveRun(run: StoredRun): void {
    writeAtomic(path.join(this.runsDir, `${run.snapshot.id}.json`), JSON.stringify(run));
  }

  loadRuns(): StoredRun[] {
    const out: StoredRun[] = [];
    for (const f of fs.readdirSync(this.runsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(this.runsDir, f), 'utf8')));
      } catch {
      }
    }
    return out.sort((a, b) => a.snapshot.createdAt - b.snapshot.createdAt);
  }

  appendLog(line: LogLine): void {
    const q = this.logQueue.get(line.runId) ?? [];
    q.push(line);
    this.logQueue.set(line.runId, q);
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 200);
  }

  flush(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    for (const [runId, lines] of this.logQueue) {
      if (!lines.length) continue;
      fs.appendFileSync(path.join(this.runsDir, `${runId}.log.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    }
    this.logQueue.clear();
  }

  loadLogs(runId: string): LogLine[] {
    const file = path.join(this.runsDir, `${runId}.log.jsonl`);
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as LogLine];
        } catch {
          return [];
        }
      });
  }

  saveProposal(p: Proposal): void {
    writeAtomic(path.join(this.proposalsDir, `${p.id}.json`), JSON.stringify(p));
  }

  loadProposals(): Proposal[] {
    return fs
      .readdirSync(this.proposalsDir)
      .filter((f) => f.endsWith('.json'))
      .flatMap((f) => {
        try {
          return [JSON.parse(fs.readFileSync(path.join(this.proposalsDir, f), 'utf8')) as Proposal];
        } catch {
          return [];
        }
      });
  }
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}
