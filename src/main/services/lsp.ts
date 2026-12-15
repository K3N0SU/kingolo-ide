import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export class LspClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  capabilities: Record<string, unknown> = {};

  constructor(private readonly command: string, private readonly args: string[]) {
    super();
  }

  async start(rootPath: string, folders: string[]): Promise<void> {
    this.proc = spawn(this.command, this.args, { cwd: rootPath, windowsHide: true, shell: process.platform === 'win32' && !/\.exe$/i.test(this.command) });
    this.proc.stdout.on('data', (b: Buffer) => this.onData(b));
    this.proc.stderr.on('data', (b: Buffer) => this.emit('stderr', b.toString()));
    this.proc.on('exit', (code) => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`language server exited (${code})`));
      }
      this.pending.clear();
      this.emit('exit', code);
    });
    this.proc.on('error', (err) => this.emit('error', err));
    const result = (await this.request('initialize', {
      processId: process.pid,
      rootUri: toUri(rootPath),
      workspaceFolders: folders.map((f) => ({ uri: toUri(f), name: path.basename(f) })),
      capabilities: {
        textDocument: {
          synchronization: { didSave: true, dynamicRegistration: false },
          hover: { contentFormat: ['markdown', 'plaintext'] },
          completion: { completionItem: { snippetSupport: false, documentationFormat: ['markdown', 'plaintext'] } },
          definition: { linkSupport: false },
          publishDiagnostics: { relatedInformation: false },
          diagnostic: { dynamicRegistration: false },
        },
        workspace: { workspaceFolders: true, configuration: true },
      },
    }, 30_000)) as { capabilities?: Record<string, unknown> };
    this.capabilities = result?.capabilities ?? {};
    this.notify('initialized', {});
  }

  request(method: string, params: unknown, timeoutMs = 15_000): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  async stop(): Promise<void> {
    if (!this.proc) return;
    try {
      await this.request('shutdown', null, 3000);
      this.notify('exit', null);
    } catch {
    }
    const proc = this.proc;
    this.proc = null;
    if (proc.exitCode === null) {
      const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
      proc.kill();
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    }
  }

  private send(msg: unknown): void {
    if (!this.proc) throw new Error('language server not started');
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const len = Number(/Content-Length: *(\d+)/i.exec(header)?.[1] ?? -1);
      if (len < 0) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      if (this.buffer.length < headerEnd + 4 + len) return;
      const body = this.buffer.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      this.buffer = this.buffer.subarray(headerEnd + 4 + len);
      try {
        this.dispatch(JSON.parse(body));
      } catch (err) {
        this.emit('stderr', `bad message: ${(err as Error).message}`);
      }
    }
  }

  private dispatch(msg: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { message: string } }): void {
    if (msg.method && msg.id !== undefined) {
      const result = msg.method === 'workspace/configuration' ? ((msg.params as { items?: unknown[] })?.items ?? []).map(() => null) : null;
      this.send({ jsonrpc: '2.0', id: msg.id, result });
      return;
    }
    if (msg.method) {
      this.emit('notification', msg.method, msg.params);
      return;
    }
    const p = this.pending.get(Number(msg.id));
    if (!p) return;
    this.pending.delete(Number(msg.id));
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
  }
}

export function toUri(p: string): string {
  return pathToFileURL(path.resolve(p)).href;
}

export function fromUri(uri: string): string {
  return path.resolve(fileURLToPath(uri));
}

export interface LspDiagnostic {
  severity: number;
  message: string;
  code?: string | number;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
}

export interface LspLocation {
  file: string;
  range: LspDiagnostic['range'];
}

export interface LspFileEdit {
  file: string;
  edits: Array<{ range: LspDiagnostic['range']; newText: string }>;
}

export function applyTextEdits(text: string, edits: LspFileEdit['edits']): string {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const offset = (p: { line: number; character: number }) => Math.min(text.length, (starts[p.line] ?? text.length) + p.character);
  const sorted = [...edits].sort((a, b) => offset(b.range.start) - offset(a.range.start));
  let out = text;
  for (const e of sorted) out = out.slice(0, offset(e.range.start)) + e.newText + out.slice(offset(e.range.end));
  return out;
}

export interface ServerSpec {
  id: string;
  command: string;
  args: string[];
  languages: string[];
}

export function typescriptServerSpec(): ServerSpec | null {
  try {
    const pkg = require.resolve(`@typescript/typescript-${process.platform}-${process.arch}/package.json`);
    const exe = path.join(path.dirname(pkg), 'lib', process.platform === 'win32' ? 'tsc.exe' : 'tsc').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
    if (!fs.existsSync(exe)) return null;
    return { id: 'typescript', command: exe, args: ['--lsp', '--stdio'], languages: ['typescript', 'javascript', 'typescriptreact', 'javascriptreact'] };
  } catch {
    return null;
  }
}

interface OpenDoc {
  server: string;
  version: number;
  languageId: string;
}

export class LspManager extends EventEmitter {
  private readonly clients = new Map<string, Promise<LspClient>>();
  private readonly docs = new Map<string, OpenDoc>();
  private readonly pullTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly specs: () => ServerSpec[], private readonly folders: () => string[]) {
    super();
  }

  serverFor(languageId: string): ServerSpec | undefined {
    return this.specs().find((s) => s.languages.includes(languageId));
  }

  private client(spec: ServerSpec): Promise<LspClient> {
    let c = this.clients.get(spec.id);
    if (!c) {
      const client = new LspClient(spec.command, spec.args);
      client.on('notification', (method: string, params: { uri: string; diagnostics: LspDiagnostic[] }) => {
        if (method === 'textDocument/publishDiagnostics') this.emit('diagnostics', fromUri(params.uri), params.diagnostics);
      });
      client.on('exit', () => this.clients.delete(spec.id));
      const folders = this.folders();
      c = client.start(folders[0] ?? process.cwd(), folders).then(() => client);
      c.catch(() => this.clients.delete(spec.id));
      this.clients.set(spec.id, c);
    }
    return c;
  }

  async open(file: string, languageId: string, text: string): Promise<boolean> {
    const spec = this.serverFor(languageId);
    if (!spec) return false;
    const key = path.resolve(file);
    const client = await this.client(spec);
    if (this.docs.has(key)) {
      await this.change(file, text);
      return true;
    }
    this.docs.set(key, { server: spec.id, version: 1, languageId });
    client.notify('textDocument/didOpen', { textDocument: { uri: toUri(key), languageId, version: 1, text } });
    this.schedulePull(key);
    return true;
  }

  async change(file: string, text: string): Promise<void> {
    const key = path.resolve(file);
    const doc = this.docs.get(key);
    if (!doc) return;
    doc.version++;
    const client = await this.clients.get(doc.server);
    client?.notify('textDocument/didChange', { textDocument: { uri: toUri(key), version: doc.version }, contentChanges: [{ text }] });
    this.schedulePull(key);
  }

  async close(file: string): Promise<void> {
    const key = path.resolve(file);
    const doc = this.docs.get(key);
    if (!doc) return;
    this.docs.delete(key);
    const client = await this.clients.get(doc.server);
    client?.notify('textDocument/didClose', { textDocument: { uri: toUri(key) } });
  }

  private async forDoc(file: string): Promise<LspClient | null> {
    const doc = this.docs.get(path.resolve(file));
    if (!doc) return null;
    return (await this.clients.get(doc.server)) ?? null;
  }

  async hover(file: string, line: number, character: number): Promise<string | null> {
    const c = await this.forDoc(file);
    if (!c) return null;
    const r = (await c.request('textDocument/hover', { textDocument: { uri: toUri(file) }, position: { line, character } })) as {
      contents?: string | { value: string } | Array<string | { value: string }>;
    } | null;
    if (!r?.contents) return null;
    const parts = Array.isArray(r.contents) ? r.contents : [r.contents];
    return parts.map((p) => (typeof p === 'string' ? p : p.value)).join('\n\n');
  }

  async completion(file: string, line: number, character: number): Promise<Array<{ label: string; kind?: number; detail?: string; insertText?: string }>> {
    const c = await this.forDoc(file);
    if (!c) return [];
    const r = (await c.request('textDocument/completion', { textDocument: { uri: toUri(file) }, position: { line, character } })) as
      | { items?: Array<{ label: string; kind?: number; detail?: string; insertText?: string; textEdit?: { newText: string } }> }
      | Array<{ label: string; kind?: number; detail?: string; insertText?: string }>
      | null;
    const items = Array.isArray(r) ? r : (r?.items ?? []);
    return items.slice(0, 300).map((i) => ({
      label: i.label,
      kind: i.kind,
      detail: i.detail,
      insertText: (i as { textEdit?: { newText: string } }).textEdit?.newText ?? i.insertText ?? i.label,
    }));
  }

  async definition(file: string, line: number, character: number): Promise<Array<{ file: string; line: number; character: number }>> {
    const c = await this.forDoc(file);
    if (!c) return [];
    const r = (await c.request('textDocument/definition', { textDocument: { uri: toUri(file) }, position: { line, character } })) as
      | { uri: string; range: LspDiagnostic['range'] }
      | Array<{ uri?: string; targetUri?: string; range?: LspDiagnostic['range']; targetSelectionRange?: LspDiagnostic['range'] }>
      | null;
    const list = r ? (Array.isArray(r) ? r : [r]) : [];
    return list.map((loc) => {
      const l = loc as { uri?: string; targetUri?: string; range?: LspDiagnostic['range']; targetSelectionRange?: LspDiagnostic['range'] };
      const range = l.targetSelectionRange ?? l.range!;
      return { file: fromUri((l.targetUri ?? l.uri)!), line: range.start.line, character: range.start.character };
    });
  }

  async references(file: string, line: number, character: number): Promise<LspLocation[]> {
    const c = await this.forDoc(file);
    if (!c) return [];
    const r = (await c.request('textDocument/references', { textDocument: { uri: toUri(file) }, position: { line, character }, context: { includeDeclaration: true } })) as
      | Array<{ uri: string; range: LspDiagnostic['range'] }>
      | null;
    return (r ?? []).map((l) => ({ file: fromUri(l.uri), range: l.range }));
  }

  async rename(file: string, line: number, character: number, newName: string): Promise<LspFileEdit[]> {
    const c = await this.forDoc(file);
    if (!c) return [];
    const r = (await c.request('textDocument/rename', { textDocument: { uri: toUri(file) }, position: { line, character }, newName })) as {
      changes?: Record<string, Array<{ range: LspDiagnostic['range']; newText: string }>>;
      documentChanges?: Array<{ textDocument?: { uri: string }; edits?: Array<{ range: LspDiagnostic['range']; newText: string }> }>;
    } | null;
    if (!r) return [];
    const out: LspFileEdit[] = [];
    for (const [uri, edits] of Object.entries(r.changes ?? {})) out.push({ file: fromUri(uri), edits });
    for (const dc of r.documentChanges ?? []) if (dc.textDocument && dc.edits) out.push({ file: fromUri(dc.textDocument.uri), edits: dc.edits });
    return out;
  }

  async workspaceSymbols(query: string): Promise<Array<{ name: string; kind: number; file: string; line: number; container?: string }>> {
    const out: Array<{ name: string; kind: number; file: string; line: number; container?: string }> = [];
    for (const c of this.clients.values()) {
      try {
        const client = await c;
        const r = (await client.request('workspace/symbol', { query })) as Array<{ name: string; kind: number; containerName?: string; location: { uri: string; range?: LspDiagnostic['range'] } }> | null;
        for (const s of r ?? []) out.push({ name: s.name, kind: s.kind, container: s.containerName, file: fromUri(s.location.uri), line: s.location.range?.start.line ?? 0 });
      } catch {
      }
    }
    return out;
  }

  private schedulePull(key: string): void {
    clearTimeout(this.pullTimers.get(key));
    this.pullTimers.set(
      key,
      setTimeout(async () => {
        const c = await this.forDoc(key);
        if (!c?.capabilities.diagnosticProvider) return;
        try {
          const r = (await c.request('textDocument/diagnostic', { textDocument: { uri: toUri(key) } })) as { items?: LspDiagnostic[] } | null;
          if (r?.items) this.emit('diagnostics', key, r.items);
        } catch {
        }
      }, 250),
    );
  }

  async stopAll(): Promise<void> {
    const all = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(all.map(async (c) => (await c.catch(() => null))?.stop()));
  }
}
