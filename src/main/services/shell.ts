import { spawn, spawnSync } from 'node:child_process';

export interface CommandResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

export interface CommandOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onData?: (stream: 'stdout' | 'stderr', text: string) => void;
  maxOutput?: number;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try { process.kill(pid, 'SIGKILL'); } catch {  }
    }
  }
}

export function runCommand(command: string, opts: CommandOptions): Promise<CommandResult> {
  const started = Date.now();
  const maxOutput = opts.maxOutput ?? 16_000;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      resolve({ exitCode: null, output: '', timedOut: false, cancelled: true, durationMs: 0 });
      return;
    }
    let output = '';
    let timedOut = false;
    let cancelled = false;
    const child = spawn(command, {
      cwd: opts.cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    const append = (stream: 'stdout' | 'stderr') => (buf: Buffer) => {
      const text = buf.toString('utf8');
      output = (output + text).slice(-maxOutput);
      opts.onData?.(stream, text);
    };
    child.stdout.on('data', append('stdout'));
    child.stderr.on('data', append('stderr'));

    const onAbort = () => {
      cancelled = true;
      killTree(child.pid);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child.pid);
        }, opts.timeoutMs)
      : undefined;

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode: code, output, timedOut, cancelled, durationMs: Date.now() - started });
    });
  });
}
