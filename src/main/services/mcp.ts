import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';

export interface McpServerConfig {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  enabled?: boolean;
}

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: object;
}

export interface McpCallResult {
  text: string;
  isError: boolean;
}

export interface McpCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface McpQualifiedTool {
  server: string;
  name: string;
  qualified: string;
  description: string;
  inputSchema: object;
}

export type McpServerState = 'starting' | 'ready' | 'error' | 'stopped';

export interface McpServerStatus {
  name: string;
  state: McpServerState;
  error?: string;
  toolCount: number;
}

interface ContentBlock {
  type: string;
  text?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: { uri?: string; text?: string; mimeType?: string; blob?: string };
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; cleanup: () => void };

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const STDERR_LIMIT = 64 * 1024;

function quoteWindowsArg(arg: string): string {
  if (arg && !/[\s"&|<>^()%!]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export function flattenContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content as ContentBlock[]) {
    if (!raw || typeof raw !== 'object') continue;
    switch (raw.type) {
      case 'text':
        parts.push(raw.text ?? '');
        break;
      case 'image':
        parts.push(`[image ${raw.mimeType ?? 'unknown'}]`);
        break;
      case 'audio':
        parts.push(`[audio ${raw.mimeType ?? 'unknown'}]`);
        break;
      case 'resource':
        parts.push(raw.resource?.text ?? raw.resource?.uri ?? '');
        break;
      case 'resource_link':
        parts.push(raw.uri ?? raw.name ?? '');
        break;
      default:
        if (typeof raw.text === 'string') parts.push(raw.text);
    }
  }
  return parts.join('\n');
}

export function sanitizeToolName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]/g, '_');
}

export function qualifyToolName(server: string, tool: string): string {
  return `mcp__${sanitizeToolName(server)}__${sanitizeToolName(tool)}`;
}

export class McpClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private stderr = '';
  private exitError: Error | null = null;
  private closing = false;
  serverInfo: { name?: string; version?: string } = {};
  capabilities: Record<string, unknown> = {};
  protocolVersion = '';

  constructor(readonly config: McpServerConfig, private readonly requestTimeoutMs = 30_000) {
    super();
  }

  get stderrLog(): string {
    return this.stderr;
  }

  get running(): boolean {
    return !!this.proc && !this.exitError && !this.closing;
  }

  async start(): Promise<void> {
    const { command, args = [], env, cwd } = this.config;
    const useShell = process.platform === 'win32' && !/\.(exe|com)$/i.test(command) && !/^node$/i.test(command);
    const proc = useShell
      ? spawn([command, ...args].map(quoteWindowsArg).join(' '), { cwd, env: { ...process.env, ...env }, shell: true, windowsHide: true })
      : spawn(command, args, { cwd, env: { ...process.env, ...env }, windowsHide: true });
    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => this.appendStderr(chunk));
    proc.stdin.on('error', () => undefined);
    proc.on('error', (e) => this.onExit(new Error(`failed to start MCP server ${this.config.name}: ${e.message}`)));
    proc.on('exit', (code, signal) => {
      const tail = this.stderr.trim().split('\n').slice(-3).join('\n');
      const why = signal ? `signal ${signal}` : `code ${code}`;
      this.onExit(new Error(`MCP server ${this.config.name} exited (${why})${tail ? `: ${tail}` : ''}`));
    });
    const result = (await this.request(
      'initialize',
      { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'kingolo-ide', version: '1.0.0' } },
      { timeoutMs: this.requestTimeoutMs },
    )) as { protocolVersion?: string; capabilities?: Record<string, unknown>; serverInfo?: { name?: string; version?: string } };
    this.protocolVersion = result.protocolVersion ?? '';
    this.capabilities = result.capabilities ?? {};
    this.serverInfo = result.serverInfo ?? {};
    this.notify('notifications/initialized');
  }

  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = (await this.request('tools/list', cursor ? { cursor } : {})) as { tools?: McpTool[]; nextCursor?: string };
      tools.push(...(page.tools ?? []));
      cursor = page.nextCursor || undefined;
      if (cursor) {
        if (seen.has(cursor)) break;
        seen.add(cursor);
      }
    } while (cursor);
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown> = {}, opts: McpCallOptions = {}): Promise<McpCallResult> {
    const result = (await this.request('tools/call', { name, arguments: args }, { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 120_000 })) as {
      content?: unknown;
      structuredContent?: unknown;
      isError?: boolean;
    };
    let text = flattenContent(result.content);
    if (!text && result.structuredContent !== undefined) text = JSON.stringify(result.structuredContent);
    return { text, isError: !!result.isError };
  }

  request(method: string, params?: Record<string, unknown>, opts: McpCallOptions = {}): Promise<unknown> {
    if (this.exitError) return Promise.reject(this.exitError);
    const proc = this.proc;
    if (!proc || this.closing) return Promise.reject(new Error(`MCP server ${this.config.name} is not running`));
    if (opts.signal?.aborted) return Promise.reject(new Error(`${method} aborted`));
    const id = this.nextId++;
    const timeoutMs = opts.timeoutMs ?? this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const onAbort = () => fail(new Error(`${method} aborted`), true);
      const timer = setTimeout(() => fail(new Error(`${method} timed out after ${timeoutMs}ms`), true), timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const fail = (err: Error, cancel: boolean) => {
        if (!this.pending.has(id)) return;
        cleanup();
        if (cancel) this.notify('notifications/cancelled', { requestId: id, reason: err.message });
        reject(err);
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, cleanup });
      this.write({ jsonrpc: '2.0', id, method, params: params ?? {} });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.write(params ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method });
  }

  async close(): Promise<void> {
    const proc = this.proc;
    if (!proc || this.closing) return;
    this.closing = true;
    this.rejectAll(new Error(`MCP server ${this.config.name} was closed`));
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
        }
        resolve();
      }, 1500);
      proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.stdin.end();
      } catch {
      }
      try {
        proc.kill();
      } catch {
      }
    });
  }

  private write(message: object): void {
    const proc = this.proc;
    if (!proc || !proc.stdin.writable) return;
    proc.stdin.write(JSON.stringify(message) + '\n');
  }

  private appendStderr(chunk: string): void {
    this.stderr += chunk;
    if (this.stderr.length > STDERR_LIMIT) this.stderr = this.stderr.slice(-STDERR_LIMIT);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        this.appendStderr(`[stdout] ${line}\n`);
        continue;
      }
      this.onMessage(msg);
    }
  }

  private onMessage(msg: { id?: number | string | null; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string } }): void {
    if (msg.method) {
      if (msg.id !== undefined && msg.id !== null) {
        if (msg.method === 'ping') this.write({ jsonrpc: '2.0', id: msg.id, result: {} });
        else this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
        return;
      }
      if (msg.method === 'notifications/tools/list_changed') this.emit('toolsChanged');
      else this.emit('notification', msg.method, msg.params);
      return;
    }
    if (typeof msg.id !== 'number') return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    p.cleanup();
    if (msg.error) p.reject(new Error(msg.error.message ?? `JSON-RPC error ${msg.error.code}`));
    else p.resolve(msg.result ?? {});
  }

  private rejectAll(err: Error): void {
    for (const p of [...this.pending.values()]) {
      p.cleanup();
      p.reject(err);
    }
  }

  private onExit(err: Error): void {
    if (this.exitError) return;
    this.exitError = err;
    this.rejectAll(err);
    this.emit('exit', this.closing ? null : err);
  }
}

interface ServerEntry {
  config: McpServerConfig;
  key: string;
  client: McpClient | null;
  state: McpServerState;
  error?: string;
  tools: McpTool[];
  starting: Promise<void> | null;
}

export class McpManager extends EventEmitter {
  private readonly servers = new Map<string, ServerEntry>();

  constructor(private readonly createClient: (config: McpServerConfig) => McpClient = (c) => new McpClient(c)) {
    super();
  }

  async sync(configs: McpServerConfig[]): Promise<void> {
    const wanted = new Map<string, McpServerConfig>();
    for (const c of configs) if (c.enabled !== false && c.name && c.command) wanted.set(c.name, c);
    const stops: Promise<void>[] = [];
    for (const [name, entry] of this.servers) {
      const next = wanted.get(name);
      if (!next || JSON.stringify(next) !== entry.key || entry.state === 'error') {
        this.servers.delete(name);
        stops.push(this.stopEntry(entry));
      }
    }
    await Promise.all(stops);
    const starts: Promise<void>[] = [];
    for (const [name, config] of wanted) {
      if (this.servers.has(name)) continue;
      const entry: ServerEntry = { config, key: JSON.stringify(config), client: null, state: 'starting', tools: [], starting: null };
      this.servers.set(name, entry);
      entry.starting = this.startEntry(entry);
      starts.push(entry.starting);
    }
    await Promise.all(starts);
    this.emit('changed');
  }

  tools(): McpQualifiedTool[] {
    const out: McpQualifiedTool[] = [];
    const seen = new Set<string>();
    for (const entry of this.servers.values()) {
      if (entry.state !== 'ready') continue;
      for (const t of entry.tools) {
        const qualified = qualifyToolName(entry.config.name, t.name);
        if (seen.has(qualified)) continue;
        seen.add(qualified);
        out.push({
          server: entry.config.name,
          name: t.name,
          qualified,
          description: t.description ?? '',
          inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
        });
      }
    }
    return out;
  }

  async call(qualified: string, args: Record<string, unknown> = {}, opts: McpCallOptions = {}): Promise<McpCallResult> {
    for (const entry of this.servers.values()) {
      const tool = entry.tools.find((t) => qualifyToolName(entry.config.name, t.name) === qualified);
      if (!tool) continue;
      if (entry.state !== 'ready' || !entry.client) throw new Error(`MCP server ${entry.config.name} is ${entry.state}`);
      return entry.client.callTool(tool.name, args, opts);
    }
    throw new Error(`unknown MCP tool ${qualified}`);
  }

  status(): McpServerStatus[] {
    return [...this.servers.values()].map((e) => {
      const s: McpServerStatus = { name: e.config.name, state: e.state, toolCount: e.tools.length };
      if (e.error) s.error = e.error;
      return s;
    });
  }

  stderr(name: string): string {
    return this.servers.get(name)?.client?.stderrLog ?? '';
  }

  async dispose(): Promise<void> {
    const entries = [...this.servers.values()];
    this.servers.clear();
    await Promise.all(entries.map((e) => this.stopEntry(e)));
  }

  private async startEntry(entry: ServerEntry): Promise<void> {
    const client = this.createClient(entry.config);
    entry.client = client;
    client.on('exit', (err: Error | null) => {
      if (!err || this.servers.get(entry.config.name) !== entry) return;
      entry.state = 'error';
      entry.error = err.message;
      entry.tools = [];
      this.emit('changed');
    });
    client.on('toolsChanged', () => {
      if (entry.state !== 'ready') return;
      client
        .listTools()
        .then((tools) => {
          entry.tools = tools;
          this.emit('changed');
        })
        .catch(() => undefined);
    });
    try {
      await client.start();
      entry.tools = await client.listTools();
      if (entry.state === 'starting') entry.state = 'ready';
    } catch (e) {
      if (entry.state !== 'stopped') {
        entry.state = 'error';
        entry.error = e instanceof Error ? e.message : String(e);
        entry.tools = [];
      }
      await client.close().catch(() => undefined);
    }
  }

  private async stopEntry(entry: ServerEntry): Promise<void> {
    entry.state = 'stopped';
    entry.tools = [];
    await entry.client?.close().catch(() => undefined);
  }
}
