import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type StopReason = 'breakpoint' | 'step' | 'exception' | 'pause' | 'entry';

export interface DebugFrame {
  id: string;
  name: string;
  file: string | null;
  line: number;
  column: number;
}

export interface StoppedEvent {
  reason: StopReason;
  frames: DebugFrame[];
  hitBreakpoints: string[];
  description?: string;
}

export interface OutputEvent {
  category: 'stdout' | 'stderr' | 'console';
  text: string;
}

export interface BreakpointSpec {
  line: number;
  condition?: string;
  logMessage?: string;
}

export interface BreakpointResult {
  line: number;
  verified: boolean;
  id?: string;
}

export interface DebugScope {
  name: string;
  type: string;
  variablesRef: string;
}

export interface DebugVariable {
  name: string;
  value: string;
  type: string;
  variablesRef?: string;
}

export interface EvaluateResult {
  value: string;
  type: string;
  variablesRef?: string;
}

export interface LaunchOptions {
  program: string;
  cwd: string;
  args?: string[];
  runtime?: string;
  runtimeArgs?: string[];
  env?: Record<string, string>;
  stopOnEntry?: boolean;
  timeoutMs?: number;
}

interface RemoteObject {
  type: string;
  subtype?: string;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
  preview?: ObjectPreview;
}

interface PropertyPreview {
  name: string;
  type: string;
  subtype?: string;
  value?: string;
}

interface ObjectPreview {
  type: string;
  subtype?: string;
  description?: string;
  overflow: boolean;
  properties: PropertyPreview[];
}

interface CallFrame {
  callFrameId: string;
  functionName: string;
  location: { scriptId: string; lineNumber: number; columnNumber?: number };
  url?: string;
  scopeChain: Array<{ type: string; name?: string; object: RemoteObject }>;
}

interface PropertyDescriptor {
  name: string;
  value?: RemoteObject;
  get?: RemoteObject;
  isOwn?: boolean;
}

interface ExceptionDetails {
  text: string;
  exception?: RemoteObject;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

const INSPECTOR_NOISE = [
  /^Debugger listening on ws:\/\/\S+\s*$/,
  /^For help, see: https:\/\/nodejs\.org\/en\/docs\/inspector\s*$/,
  /^Debugger attached\.\s*$/,
  /^Waiting for the debugger to disconnect\.\.\.\s*$/,
  /^Debugger ending on ws:\/\/\S+\s*$/,
];

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

function caseInsensitive(pattern: string): string {
  return pattern.replace(/(\\.)|([A-Za-z])/g, (_m, esc: string | undefined, ch: string | undefined) => (esc ? esc : `[${ch!.toLowerCase()}${ch!.toUpperCase()}]`));
}

export function fileUrlRegex(file: string): string {
  const windows = process.platform === 'win32';
  const abs = path.resolve(file);
  const plain = escapeRegex(abs.replace(/\\/g, '/')).replace(/\\\//g, '[\\\\/]');
  const href = pathToFileURL(abs).href;
  const url = escapeRegex(href);
  const alt = windows ? `${caseInsensitive(plain)}|${caseInsensitive(url)}` : `${plain}|${url}`;
  return `^(?:${alt})$`;
}

function logpointCondition(message: string): string {
  let out = '';
  let i = 0;
  while (i < message.length) {
    const ch = message[i];
    if (ch === '{') {
      const end = message.indexOf('}', i + 1);
      if (end > i) {
        out += '${' + message.slice(i + 1, end) + '}';
        i = end + 1;
        continue;
      }
    }
    out += ch === '`' || ch === '\\' ? '\\' + ch : ch === '$' ? '\\$' : ch;
    i++;
  }
  return `(console.log(\`${out}\`), false)`;
}

function previewValue(p: PropertyPreview): string {
  if (p.type === 'string') return JSON.stringify(p.value ?? '');
  if (p.type === 'object') return p.subtype === 'null' ? 'null' : p.value || 'Object';
  if (p.type === 'function') return 'ƒ';
  return p.value ?? p.type;
}

function formatPreview(preview: ObjectPreview, className?: string): string {
  const isArray = preview.subtype === 'array' || preview.subtype === 'typedarray';
  const items = preview.properties.map((p) => (isArray && /^\d+$/.test(p.name) ? previewValue(p) : `${p.name}: ${previewValue(p)}`));
  if (preview.overflow) items.push('...');
  if (isArray) return `${preview.description ?? 'Array'} [${items.join(', ')}]`;
  const prefix = className && className !== 'Object' ? `${className} ` : '';
  return `${prefix}{${items.join(', ')}}`;
}

export function formatRemote(obj: RemoteObject, forConsole = false): string {
  switch (obj.type) {
    case 'undefined':
      return 'undefined';
    case 'string':
      return forConsole ? String(obj.value) : JSON.stringify(obj.value);
    case 'number':
    case 'boolean':
      return obj.unserializableValue ?? String(obj.value);
    case 'bigint':
      return obj.unserializableValue ?? obj.description ?? String(obj.value);
    case 'symbol':
      return obj.description ?? 'Symbol()';
    case 'function': {
      const first = (obj.description ?? 'function').split('\n')[0];
      return first.length > 120 ? first.slice(0, 117) + '...' : first;
    }
    case 'object': {
      if (obj.subtype === 'null') return 'null';
      if (obj.subtype === 'array' || obj.subtype === 'typedarray') return obj.description ?? 'Array';
      if (obj.subtype && ['regexp', 'date', 'error', 'promise', 'map', 'set'].includes(obj.subtype) && !obj.preview) return obj.description ?? obj.subtype;
      if (obj.subtype === 'error' || obj.subtype === 'regexp' || obj.subtype === 'date') return (obj.description ?? obj.subtype).split('\n')[0];
      if (obj.preview && (!obj.subtype || obj.subtype === 'map' || obj.subtype === 'set')) {
        if (obj.subtype) return obj.description ?? obj.subtype;
        return formatPreview(obj.preview, obj.className);
      }
      return obj.description ?? obj.className ?? 'Object';
    }
    default:
      return obj.description ?? String(obj.value);
  }
}

function remoteType(obj: RemoteObject): string {
  return obj.type === 'object' && obj.subtype ? obj.subtype : obj.type;
}

function remoteRef(obj: RemoteObject): string | undefined {
  if (!obj.objectId) return undefined;
  if (obj.type === 'object' && obj.subtype !== 'null') return obj.objectId;
  if (obj.type === 'function') return obj.objectId;
  return undefined;
}

function scopeName(type: string): string {
  return type.length ? type[0].toUpperCase() + type.slice(1) : type;
}

export class NodeDebugSession extends EventEmitter {
  private ws: WebSocket | null = null;
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly scripts = new Map<string, string>();
  private readonly fileBreakpoints = new Map<string, string[]>();
  private frames: CallFrame[] = [];
  private lastAction: 'step' | 'pause' | null = null;
  private configured = false;
  private entryWaiter: ((v: void) => void) | null = null;
  private entryPaused = false;
  private stopOnEntry = false;
  private exited = false;
  private exitCode: number | null = null;
  private closed = false;
  private stderrTail = '';
  paused = false;

  private constructor() {
    super();
  }

  static async launch(opts: LaunchOptions): Promise<NodeDebugSession> {
    const session = new NodeDebugSession();
    session.stopOnEntry = !!opts.stopOnEntry;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const runtime = opts.runtime ?? 'node';
    const program = path.resolve(opts.cwd, opts.program);
    const child = spawn(runtime, [...(opts.runtimeArgs ?? []), '--inspect-brk=127.0.0.1:0', program, ...(opts.args ?? [])], {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    session.child = child;
    const wsUrl = await withTimeout(
      new Promise<string>((resolve, reject) => {
        let buffer = '';
        let found = false;
        child.stdout!.on('data', (b: Buffer) => session.emitOutput('stdout', b.toString('utf8')));
        child.stderr!.on('data', (b: Buffer) => {
          const text = b.toString('utf8');
          if (!found) {
            buffer += text;
            const m = /Debugger listening on (ws:\/\/\S+)/.exec(buffer);
            if (m) {
              found = true;
              resolve(m[1]);
              session.handleStderr(buffer);
            }
            return;
          }
          session.handleStderr(text);
        });
        child.on('error', (e) => reject(e));
        child.on('close', (code) => {
          session.onChildExit(code);
          if (!found) reject(new Error(`debuggee exited before the inspector started (code ${code}): ${buffer.trim()}`));
        });
      }),
      timeoutMs,
      'inspector start',
    ).catch((e) => {
      session.killChild();
      throw e;
    });
    try {
      await session.connect(wsUrl, timeoutMs);
      const entry = new Promise<void>((resolve) => {
        session.entryWaiter = resolve;
      });
      await session.send('Runtime.runIfWaitingForDebugger');
      await withTimeout(entry, timeoutMs, 'initial pause');
    } catch (e) {
      session.terminate();
      throw e;
    }
    return session;
  }

  static async attach(port: number, host = '127.0.0.1', timeoutMs = 15_000): Promise<NodeDebugSession> {
    const res = await withTimeout(fetch(`http://${host}:${port}/json/list`), timeoutMs, 'inspector discovery');
    const targets = (await res.json()) as Array<{ webSocketDebuggerUrl?: string; type?: string }>;
    const target = targets.find((t) => t.webSocketDebuggerUrl && (!t.type || t.type === 'node')) ?? targets.find((t) => t.webSocketDebuggerUrl);
    if (!target?.webSocketDebuggerUrl) throw new Error(`no inspector target on ${host}:${port}`);
    const session = new NodeDebugSession();
    session.configured = true;
    await session.connect(target.webSocketDebuggerUrl, timeoutMs);
    await session.send('Runtime.runIfWaitingForDebugger').catch(() => undefined);
    return session;
  }

  async configurationDone(): Promise<void> {
    if (this.configured) return;
    this.configured = true;
    if (!this.entryPaused) return;
    this.entryPaused = false;
    if (this.stopOnEntry) {
      this.emitStopped('entry', []);
      return;
    }
    await this.send('Debugger.resume');
  }

  ready(): Promise<void> {
    return this.configurationDone();
  }

  get isRunning(): boolean {
    return !this.closed;
  }

  async setBreakpoints(file: string, lines: BreakpointSpec[]): Promise<BreakpointResult[]> {
    const key = this.fileKey(file);
    for (const id of this.fileBreakpoints.get(key) ?? []) {
      await this.send('Debugger.removeBreakpoint', { breakpointId: id }).catch(() => undefined);
    }
    this.fileBreakpoints.set(key, []);
    const urlRegex = fileUrlRegex(file);
    const results: BreakpointResult[] = [];
    const ids: string[] = [];
    for (const bp of lines) {
      let condition = bp.condition?.trim() ?? '';
      if (bp.logMessage !== undefined) condition = condition ? `(${condition}) && ${logpointCondition(bp.logMessage)}` : logpointCondition(bp.logMessage);
      try {
        const r = (await this.send('Debugger.setBreakpointByUrl', { lineNumber: bp.line - 1, urlRegex, condition })) as {
          breakpointId: string;
          locations: Array<{ lineNumber: number }>;
        };
        ids.push(r.breakpointId);
        const loc = r.locations[0];
        results.push({ line: loc ? loc.lineNumber + 1 : bp.line, verified: r.locations.length > 0, id: r.breakpointId });
      } catch {
        results.push({ line: bp.line, verified: false });
      }
    }
    this.fileBreakpoints.set(key, ids);
    return results;
  }

  async setExceptionBreakpoints(state: 'none' | 'uncaught' | 'all'): Promise<void> {
    await this.send('Debugger.setPauseOnExceptions', { state });
  }

  async continue(): Promise<void> {
    this.lastAction = null;
    await this.send('Debugger.resume');
  }

  async pause(): Promise<void> {
    this.lastAction = 'pause';
    await this.send('Debugger.pause');
  }

  async stepOver(): Promise<void> {
    this.lastAction = 'step';
    await this.send('Debugger.stepOver');
  }

  async stepInto(): Promise<void> {
    this.lastAction = 'step';
    await this.send('Debugger.stepInto');
  }

  async stepOut(): Promise<void> {
    this.lastAction = 'step';
    await this.send('Debugger.stepOut');
  }

  async restartFrame(frameId: string): Promise<void> {
    this.lastAction = 'step';
    await this.send('Debugger.restartFrame', { callFrameId: frameId, mode: 'StepInto' });
  }

  async scopes(frameId: string): Promise<DebugScope[]> {
    const frame = this.frames.find((f) => f.callFrameId === frameId);
    if (!frame) throw new Error(`unknown frame ${frameId}`);
    return frame.scopeChain
      .filter((s) => s.object.objectId)
      .map((s) => ({ name: scopeName(s.type), type: s.type, variablesRef: s.object.objectId! }));
  }

  async variables(ref: string): Promise<DebugVariable[]> {
    const r = (await this.send('Runtime.getProperties', { objectId: ref, ownProperties: true, generatePreview: true })) as {
      result: PropertyDescriptor[];
    };
    const out: DebugVariable[] = [];
    for (const p of r.result) {
      if (p.name === '__proto__') continue;
      if (p.value) {
        out.push({ name: p.name, value: formatRemote(p.value), type: remoteType(p.value), variablesRef: remoteRef(p.value) });
      } else if (p.get && p.get.type !== 'undefined') {
        out.push({ name: p.name, value: '(...)', type: 'accessor' });
      }
    }
    return out;
  }

  async evaluate(expression: string, frameId?: string): Promise<EvaluateResult> {
    const r = (
      frameId
        ? await this.send('Debugger.evaluateOnCallFrame', { callFrameId: frameId, expression, generatePreview: true })
        : await this.send('Runtime.evaluate', { expression, generatePreview: true, includeCommandLineAPI: true, replMode: true })
    ) as { result: RemoteObject; exceptionDetails?: ExceptionDetails };
    if (r.exceptionDetails) {
      const desc = r.exceptionDetails.exception?.description ?? r.exceptionDetails.exception?.value ?? r.exceptionDetails.text;
      throw new Error(String(desc).split('\n')[0]);
    }
    return { value: formatRemote(r.result), type: remoteType(r.result), variablesRef: remoteRef(r.result) };
  }

  terminate(): void {
    this.killChild();
    this.closeSocket();
    if (!this.child) this.finish(null);
  }

  private killChild(): void {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      try {
        this.child.kill();
      } catch {
      }
    }
  }

  private closeSocket(): void {
    const ws = this.ws;
    if (!ws) return;
    try {
      ws.close();
    } catch {
    }
  }

  private fileKey(file: string): string {
    const abs = path.resolve(file);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }

  private async connect(url: string, timeoutMs: number): Promise<void> {
    const ws = new WebSocket(url);
    this.ws = ws;
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error(`could not connect to ${url}`));
      }),
      timeoutMs,
      'inspector connect',
    );
    ws.onerror = () => undefined;
    ws.onmessage = (ev: MessageEvent) => this.onMessage(typeof ev.data === 'string' ? ev.data : String(ev.data));
    ws.onclose = () => this.onSocketClose();
    await this.send('Runtime.enable');
    await this.send('Debugger.enable');
  }

  private send(method: string, params?: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('debug session is not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params: params ?? {} }));
    });
  }

  private onMessage(raw: string): void {
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
      return;
    }
    const params = msg.params ?? {};
    switch (msg.method) {
      case 'Debugger.scriptParsed':
        this.scripts.set(String(params.scriptId), String(params.url ?? ''));
        break;
      case 'Debugger.paused':
        this.onPaused(params as unknown as { callFrames: CallFrame[]; reason: string; hitBreakpoints?: string[]; data?: RemoteObject });
        break;
      case 'Debugger.resumed':
        this.paused = false;
        this.frames = [];
        this.emit('continued');
        break;
      case 'Runtime.consoleAPICalled': {
        const args = (params.args as RemoteObject[] | undefined) ?? [];
        this.emitOutput('console', args.map((a) => formatRemote(a, true)).join(' ') + '\n');
        break;
      }
      case 'Runtime.executionContextDestroyed':
        if (this.child) setTimeout(() => this.closeSocket(), 50);
        break;
    }
  }

  private onPaused(params: { callFrames: CallFrame[]; reason: string; hitBreakpoints?: string[]; data?: RemoteObject }): void {
    this.paused = true;
    this.frames = params.callFrames;
    if (this.entryWaiter) {
      const done = this.entryWaiter;
      this.entryWaiter = null;
      this.entryPaused = true;
      done();
      return;
    }
    const hit = params.hitBreakpoints ?? [];
    let reason: StopReason;
    if (params.reason === 'exception' || params.reason === 'promiseRejection') reason = 'exception';
    else if (hit.length) reason = 'breakpoint';
    else if (params.reason === 'Break on start') reason = 'entry';
    else if (this.lastAction === 'pause') reason = 'pause';
    else if (this.lastAction === 'step') reason = 'step';
    else reason = 'breakpoint';
    this.lastAction = null;
    const description = reason === 'exception' && params.data ? formatRemote(params.data).split('\n')[0] : undefined;
    this.emitStopped(reason, hit, description);
  }

  private emitStopped(reason: StopReason, hitBreakpoints: string[], description?: string): void {
    const event: StoppedEvent = { reason, frames: this.frames.map((f) => this.mapFrame(f)), hitBreakpoints };
    if (description) event.description = description;
    this.emit('stopped', event);
  }

  private mapFrame(f: CallFrame): DebugFrame {
    const url = this.scripts.get(f.location.scriptId) ?? f.url ?? '';
    let file: string | null = null;
    if (url.startsWith('file://')) {
      try {
        file = fileURLToPath(url);
      } catch {
        file = url;
      }
    } else if (url) {
      file = url;
    }
    return { id: f.callFrameId, name: f.functionName || '(anonymous)', file, line: f.location.lineNumber + 1, column: (f.location.columnNumber ?? 0) + 1 };
  }

  private handleStderr(text: string): void {
    this.stderrTail = (this.stderrTail + text).slice(-4096);
    if (/Waiting for the debugger to disconnect/.test(text)) this.closeSocket();
    const kept = text
      .split(/(?<=\n)/)
      .filter((line) => !INSPECTOR_NOISE.some((re) => re.test(line.replace(/\r?\n$/, ''))))
      .join('');
    if (kept) this.emitOutput('stderr', kept);
  }

  private emitOutput(category: OutputEvent['category'], text: string): void {
    if (text) this.emit('output', { category, text } satisfies OutputEvent);
  }

  private onSocketClose(): void {
    this.ws = null;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('debug session closed'));
      this.pending.delete(id);
    }
    if (this.entryWaiter) this.entryWaiter = null;
    if (!this.child) this.finish(null);
  }

  private onChildExit(code: number | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.closeSocket();
    this.finish(code);
  }

  private finish(code: number | null): void {
    if (this.closed) return;
    this.closed = true;
    this.paused = false;
    this.emit('exited', { code: code ?? this.exitCode });
  }
}
