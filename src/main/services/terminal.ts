import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';

type PtyModule = typeof import('node-pty');

let pty: PtyModule | null | undefined;
function loadPty(): PtyModule | null {
  if (pty === undefined) {
    try {
      pty = require('node-pty') as PtyModule;
    } catch {
      pty = null;
    }
  }
  return pty;
}

interface Session {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export interface TerminalEvents {
  onData(id: number, data: string): void;
  onExit(id: number, code: number | null): void;
}

export class TerminalManager {
  private readonly sessions = new Map<number, Session>();
  private nextId = 1;

  constructor(private readonly events: TerminalEvents) {}

  get backend(): 'pty' | 'pipe' {
    return loadPty() ? 'pty' : 'pipe';
  }

  create(cwd: string, cols = 100, rows = 24, profile?: { command: string; args: string[] }): number {
    const id = this.nextId++;
    const shell = profile?.command ?? (process.platform === 'win32' ? 'powershell.exe' : process.env.SHELL || 'bash');
    const shellArgs = profile ? profile.args : process.platform === 'win32' ? ['-NoLogo'] : [];
    const mod = loadPty();
    if (mod) {
      const p = mod.spawn(shell, shellArgs, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: cwd || os.homedir(),
        env: process.env as Record<string, string>,
      });
      p.onData((d) => this.events.onData(id, d));
      p.onExit(({ exitCode }) => {
        this.sessions.delete(id);
        this.events.onExit(id, exitCode);
      });
      this.sessions.set(id, { write: (d) => p.write(d), resize: (c, r) => p.resize(c, r), kill: () => p.kill() });
    } else {
      const child: ChildProcessWithoutNullStreams = spawn(shell, profile ? shellArgs : [], { cwd: cwd || os.homedir(), env: process.env });
      child.stdout.on('data', (b: Buffer) => this.events.onData(id, b.toString()));
      child.stderr.on('data', (b: Buffer) => this.events.onData(id, b.toString()));
      child.on('exit', (code) => {
        this.sessions.delete(id);
        this.events.onExit(id, code);
      });
      this.sessions.set(id, {
        write: (d) => {
          const text = d.replace(/\r/g, '\r\n');
          this.events.onData(id, text);
          child.stdin.write(d.replace(/\r/g, os.EOL));
        },
        resize: () => {},
        kill: () => child.kill(),
      });
    }
    return id;
  }

  write(id: number, data: string): void {
    this.sessions.get(id)?.write(data);
  }

  resize(id: number, cols: number, rows: number): void {
    if (cols > 0 && rows > 0) this.sessions.get(id)?.resize(cols, rows);
  }

  kill(id: number): void {
    this.sessions.get(id)?.kill();
    this.sessions.delete(id);
  }

  killAll(): void {
    for (const id of [...this.sessions.keys()]) this.kill(id);
  }
}
