import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NodeDebugSession, type OutputEvent, type StoppedEvent } from '../src/main/services/debugger';
import { tempDir } from './helpers';

const WAIT = 15_000;
const dir = tempDir('kingolo-dbg-');
const main = path.join(dir, 'main.js');
fs.writeFileSync(
  main,
  [
    'function add(a, b) {',
    '  const sum = a + b;',
    '  return sum;',
    '}',
    "const obj = { name: 'kingolo', nums: [1, 2, 3], nested: { deep: true } };",
    'let total = 0;',
    'for (let i = 0; i < 5; i++) {',
    '  total = add(total, i);',
    '}',
    "console.log('total is', total, obj.name);",
    'process.exitCode = 3;',
    '',
  ].join('\n'),
);
const thrower = path.join(dir, 'thrower.js');
fs.writeFileSync(thrower, "setTimeout(() => {\n  throw new Error('boom');\n}, 20);\n");
const looper = path.join(dir, 'looper.js');
fs.writeFileSync(looper, 'let n = 0;\nsetInterval(() => {\n  n++;\n}, 5);\n');

class Recorder {
  readonly stopped: StoppedEvent[] = [];
  readonly output: OutputEvent[] = [];
  exitCode: number | null | undefined = undefined;
  private waiters: Array<() => void> = [];

  constructor(session: NodeDebugSession) {
    session.on('stopped', (e: StoppedEvent) => this.push(() => this.stopped.push(e)));
    session.on('output', (e: OutputEvent) => this.push(() => this.output.push(e)));
    session.on('exited', (e: { code: number | null }) => this.push(() => (this.exitCode = e.code)));
  }

  private push(fn: () => void): void {
    fn();
    for (const w of this.waiters.splice(0)) w();
  }

  until<T>(probe: () => T | undefined | false, label: string, ms = WAIT): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
      const check = () => {
        const v = probe();
        if (v !== undefined && v !== false) {
          clearTimeout(timer);
          resolve(v);
        } else {
          this.waiters.push(check);
        }
      };
      check();
    });
  }

  nextStop(after: number): Promise<StoppedEvent> {
    return this.until(() => this.stopped[after], `stop #${after + 1}`);
  }

  exited(): Promise<number | null> {
    return this.until(() => (this.exitCode !== undefined ? { code: this.exitCode } : undefined), 'exit').then((v) => v.code);
  }

  consoleText(): string {
    return this.output.filter((o) => o.category === 'console').map((o) => o.text).join('');
  }
}

const sessions: NodeDebugSession[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const s of sessions.splice(0)) s.terminate();
  for (const c of children.splice(0)) if (c.exitCode === null) c.kill();
});

async function start(program: string, stopOnEntry = false): Promise<{ s: NodeDebugSession; r: Recorder }> {
  const s = await NodeDebugSession.launch({ program, cwd: dir, stopOnEntry });
  sessions.push(s);
  return { s, r: new Recorder(s) };
}

describe('NodeDebugSession', () => {
  it('stops at a breakpoint with frames, locals, object expansion and evaluation', async () => {
    const { s, r } = await start(main);
    const bps = await s.setBreakpoints(main, [{ line: 2 }]);
    expect(bps).toEqual([expect.objectContaining({ line: 2, verified: true })]);
    await s.configurationDone();
    const stop = await r.nextStop(0);
    expect(stop.reason).toBe('breakpoint');
    expect(stop.hitBreakpoints).toEqual([bps[0].id]);
    expect(stop.frames[0]).toMatchObject({ name: 'add', line: 2 });
    expect(path.resolve(stop.frames[0].file!).toLowerCase()).toBe(path.resolve(main).toLowerCase());
    expect(stop.frames[1]).toMatchObject({ line: 8 });

    const scopes = await s.scopes(stop.frames[0].id);
    expect(scopes[0].name).toBe('Local');
    const locals = await s.variables(scopes[0].variablesRef);
    expect(locals.find((v) => v.name === 'a')).toMatchObject({ value: '0', type: 'number' });
    expect(locals.find((v) => v.name === 'b')).toMatchObject({ value: '0', type: 'number' });

    const outerScopes = await s.scopes(stop.frames[1].id);
    const outerVars = (await Promise.all(outerScopes.filter((x) => x.type !== 'global').map((x) => s.variables(x.variablesRef)))).flat();
    const obj = outerVars.find((v) => v.name === 'obj');
    expect(obj?.value).toBe('{name: "kingolo", nums: Array(3), nested: Object}');
    expect(obj?.variablesRef).toBeTruthy();
    const fields = await s.variables(obj!.variablesRef!);
    expect(fields.map((f) => f.name)).toEqual(['name', 'nums', 'nested']);
    expect(fields[1]).toMatchObject({ value: 'Array(3)', type: 'array' });
    const nums = await s.variables(fields[1].variablesRef!);
    expect(nums.filter((n) => /^\d$/.test(n.name)).map((n) => n.value)).toEqual(['1', '2', '3']);
    expect(outerVars.find((v) => v.name === 'i')).toMatchObject({ value: '0' });

    expect(await s.evaluate('a + b + 40', stop.frames[0].id)).toMatchObject({ value: '40', type: 'number' });
    expect(await s.evaluate('obj.nums.length * 2', stop.frames[1].id)).toMatchObject({ value: '6' });
    const evObj = await s.evaluate('obj.nested', stop.frames[1].id);
    expect(evObj).toMatchObject({ value: '{deep: true}', type: 'object' });
    expect(evObj.variablesRef).toBeTruthy();
    await expect(s.evaluate('notDefinedAnywhere', stop.frames[0].id)).rejects.toThrow(/notDefinedAnywhere/);

    await s.setBreakpoints(main, []);
    await s.continue();
    expect(await r.exited()).toBe(3);
    expect(r.stopped).toHaveLength(1);
  });

  it('stepOver advances the line and stepInto enters a function', async () => {
    const { s, r } = await start(main);
    await s.setBreakpoints(main, [{ line: 8 }]);
    await s.configurationDone();
    const first = await r.nextStop(0);
    expect(first.frames[0].line).toBe(8);
    await s.stepInto();
    const inside = await r.nextStop(1);
    expect(inside.reason).toBe('step');
    expect(inside.frames[0]).toMatchObject({ name: 'add', line: 2 });
    await s.stepOver();
    const next = await r.nextStop(2);
    expect(next.reason).toBe('step');
    expect(next.frames[0]).toMatchObject({ name: 'add', line: 3 });
    await s.stepOut();
    const out = await r.nextStop(3);
    expect(out.frames[0].name).not.toBe('add');
    expect([7, 8]).toContain(out.frames[0].line);
    await s.setBreakpoints(main, []);
    await s.continue();
    expect(await r.exited()).toBe(3);
  });

  it('honours conditional breakpoints and logpoints', async () => {
    const { s, r } = await start(main);
    const res = await s.setBreakpoints(main, [{ line: 2, condition: 'b === 3' }, { line: 3, logMessage: 'sum={sum} `ok`' }]);
    expect(res.every((x) => x.verified)).toBe(true);
    await s.configurationDone();
    const stop = await r.nextStop(0);
    const locals = await s.variables((await s.scopes(stop.frames[0].id))[0].variablesRef);
    expect(locals.find((v) => v.name === 'b')?.value).toBe('3');
    expect(locals.find((v) => v.name === 'a')?.value).toBe('3');
    await s.continue();
    expect(await r.exited()).toBe(3);
    expect(r.stopped).toHaveLength(1);
    const text = r.consoleText();
    expect(text).toContain('sum=0 `ok`\nsum=1 `ok`\nsum=3 `ok`\nsum=6 `ok`\nsum=10 `ok`\n');
    expect(text).toContain('total is 10 kingolo\n');
    expect(r.output.filter((o) => o.category === 'stdout').map((o) => o.text).join('')).toContain('total is 10 kingolo');
    expect(r.output.some((o) => /Debugger (listening|attached)/.test(o.text))).toBe(false);
  });

  it('replaces breakpoints for a file', async () => {
    const { s, r } = await start(main);
    await s.setBreakpoints(main, [{ line: 2 }]);
    await s.setBreakpoints(main, [{ line: 10 }]);
    await s.configurationDone();
    const stop = await r.nextStop(0);
    expect(stop.frames[0].line).toBe(10);
    await s.continue();
    expect(await r.exited()).toBe(3);
    expect(r.stopped).toHaveLength(1);
  });

  it('stops on uncaught exceptions when enabled and reports the exit code', async () => {
    const { s, r } = await start(thrower);
    await s.setExceptionBreakpoints('uncaught');
    await s.configurationDone();
    const stop = await r.nextStop(0);
    expect(stop.reason).toBe('exception');
    expect(stop.description).toContain('boom');
    expect(stop.frames[0].line).toBe(2);
    await s.continue();
    expect(await r.exited()).toBe(1);
  });

  it('does not stop on exceptions when disabled', async () => {
    const { s, r } = await start(thrower);
    await s.setExceptionBreakpoints('none');
    await s.configurationDone();
    expect(await r.exited()).toBe(1);
    expect(r.stopped).toHaveLength(0);
    expect(r.output.filter((o) => o.category === 'stderr').map((o) => o.text).join('')).toContain('boom');
  });

  it('stops on entry when requested and can pause a running program', async () => {
    const { s, r } = await start(looper, true);
    await s.configurationDone();
    const entry = await r.nextStop(0);
    expect(entry.reason).toBe('entry');
    expect(entry.frames[0].line).toBe(1);
    await s.continue();
    await new Promise((res) => setTimeout(res, 100));
    await s.pause();
    const paused = await r.nextStop(1);
    expect(paused.reason).toBe('pause');
    s.terminate();
    await r.exited();
  });

  it('attaches to a process started with --inspect', async () => {
    const child = spawn('node', ['--inspect=127.0.0.1:0', looper], { cwd: dir, windowsHide: true });
    children.push(child);
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no inspector port')), WAIT);
      let buf = '';
      child.stderr.on('data', (b: Buffer) => {
        buf += b.toString();
        const m = /ws:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
    });
    const s = await NodeDebugSession.attach(port);
    sessions.push(s);
    const r = new Recorder(s);
    await s.setBreakpoints(looper, [{ line: 3 }]);
    const stop = await r.nextStop(0);
    expect(stop.reason).toBe('breakpoint');
    expect(stop.frames[0].line).toBe(3);
    const n = Number((await s.evaluate('n', stop.frames[0].id)).value);
    expect(n).toBeGreaterThanOrEqual(0);
    await s.setBreakpoints(looper, []);
    await s.continue();
    s.terminate();
    expect(await r.exited()).toBeNull();
  });
});
