export interface LspDiagnostic {
  severity: number;
  message: string;
  code?: string | number;
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
}

import type {
  ApprovalDecision,
  ApprovalRequest,
  AuditEntry,
  DirEntry,
  LogLine,
  OrchestratorEvent,
  GitRepoStatus,
  Proposal,
  PublicSettings,
  RunSnapshot,
  SearchHit,
  Settings,
  ChatCheckpoint,
  ChatEvent,
  ChatMode,
  Mention,
  ProviderName,
  SymbolHit,
  TestFramework,
  TestItem,
  TestProject,
  TestRunResult, CliProviderName } from './types';

export interface Range0 {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface FileEdits {
  file: string;
  edits: Array<{ range: Range0; newText: string }>;
}

export interface DeobfRunResult {
  code: string;
  steps: Array<{ pass: string; changes: number }>;
  warnings: string[];
}

export interface DevContainerInfo {
  repo: string;
  root: string;
  name: string;
  configFile: string | null;
  image: string | null;
  dockerFile: string | null;
}

export interface TerminalHandle {
  id: number;
  backend: 'pty' | 'pipe';
}

export interface CallItem {
  name: string;
  kind: number;
  detail?: string;
  file: string;
  range: Range0;
  selectionRange: Range0;
  raw: unknown;
}

export interface CodeActionInfo {
  title: string;
  kind?: string;
  isPreferred?: boolean;
  edits: FileEdits[];
  raw: unknown;
}

export interface DebugFrameInfo {
  id: string;
  name: string;
  file: string | null;
  line: number;
  column: number;
}

export type DebugEvent =
  | { type: 'started'; program: string; breakpoints: Record<string, Array<{ line: number; verified: boolean }>> }
  | { type: 'stopped'; reason: string; frames: DebugFrameInfo[]; hitBreakpoints: string[]; description?: string }
  | { type: 'continued' }
  | { type: 'output'; category: 'stdout' | 'stderr' | 'console'; text: string }
  | { type: 'exited'; code: number | null };

export interface DebugVariableInfo {
  name: string;
  value: string;
  type: string;
  variablesRef?: string;
}

export interface McpStatusInfo {
  name: string;
  state: 'starting' | 'ready' | 'error' | 'stopped';
  error?: string;
  toolCount: number;
}

export interface IndexStatsInfo {
  files: number;
  chunks: number;
  embedded: number;
  mode: 'bm25' | 'hybrid';
  embedder?: string;
  error?: string;
  indexing: { phase: 'chunk' | 'embed'; done: number; total: number } | null;
}

export interface HexRowInfo {
  offset: number;
  bytes: number[];
  ascii: string;
}

export interface WorkspaceFolderInfo {
  name: string;
  root: string;
}

export interface KingoloApi {
  platform: string;
  workspace: {
    folders(): Promise<WorkspaceFolderInfo[]>;
    addFolder(): Promise<WorkspaceFolderInfo[]>;
    removeFolder(root: string): Promise<WorkspaceFolderInfo[]>;
    open(roots: string[]): Promise<WorkspaceFolderInfo[]>;
    addPath(root: string): Promise<WorkspaceFolderInfo[]>;
  };
  memory: {
    path(root: string): Promise<string>;
  };
  index: {
    stats(): Promise<IndexStatsInfo>;
    rebuild(): Promise<IndexStatsInfo>;
    search(query: string, k: number): Promise<Array<{ file: string; startLine: number; endLine: number; text: string; score: number; via: string }>>;
  };
  mcp: {
    status(): Promise<McpStatusInfo[]>;
    stderr(name: string): Promise<string>;
    tools(): Promise<Array<{ server: string; name: string; description: string }>>;
    onStatus(cb: (s: McpStatusInfo[]) => void): () => void;
  };
  debug: {
    launch(program: string, opts?: { args?: string[]; stopOnEntry?: boolean; cwd?: string }): Promise<boolean>;
    setBreakpoints(file: string, specs: Array<{ line: number; condition?: string; logMessage?: string }>): Promise<Array<{ line: number; verified: boolean }>>;
    control(action: 'continue' | 'pause' | 'stepOver' | 'stepInto' | 'stepOut' | 'stop'): Promise<void>;
    scopes(frameId: string): Promise<Array<{ name: string; type: string; variablesRef: string }>>;
    variables(ref: string): Promise<DebugVariableInfo[]>;
    evaluate(expression: string, frameId?: string): Promise<{ value: string; type: string; variablesRef?: string }>;
    exceptions(state: 'none' | 'uncaught' | 'all'): Promise<void>;
    onEvent(cb: (e: DebugEvent) => void): () => void;
  };
  fs: {
    readDir(dir: string): Promise<DirEntry[]>;
    readFile(file: string): Promise<string>;
    writeFile(file: string, content: string): Promise<void>;
    applyEdits(edits: FileEdits[]): Promise<void>;
  };
  history: {
    list(file: string): Promise<Array<{ id: string; time: number; size: number; label?: string }>>;
    read(file: string, id: string): Promise<string>;
  };
  chat: {
    send(id: string, text: string, mode: ChatMode, mentions: Mention[]): Promise<void>;
    stop(id: string): Promise<boolean>;
    reset(id: string): Promise<void>;
    proposal(id: string): Promise<Proposal | null>;
    apply(id: string, hunks: string[]): Promise<Proposal>;
    discard(id: string): Promise<void>;
    checkpoints(id: string): Promise<ChatCheckpoint[]>;
    rollback(id: string, checkpointId: string): Promise<string[]>;
    onEvent(cb: (e: ChatEvent) => void): () => void;
  };
  symbols(query: string): Promise<SymbolHit[]>;
  ai: {
    complete(reqId: number, req: { file: string; language: string; prefix: string; suffix: string }): Promise<string>;
    cancel(reqId: number): void;
    inlineEdit(req: { file: string; language: string; before: string; selection: string; after: string; instruction: string }): Promise<string>;
  };
  deobf: {
    run(code: string, passes?: string[]): Promise<DeobfRunResult>;
    rename(code: string): Promise<{ code: string; renames: Record<string, string>; applied: number; skipped: string[] }>;
    sourceMap(file: string, code: string): Promise<{ sources: Array<{ file: string; content: string | null }>; sourceMapUrl: string | null }>;
    bundle(code: string): Promise<{ kind: 'webpack4' | 'webpack5' | 'browserify' | 'none'; modules: Array<{ id: string; name: string; code: string; deps: string[] }>; entry?: string }>;
    binaryInfo(file: string): Promise<{ size: number }>;
    hex(file: string, startRow: number, rows: number): Promise<HexRowInfo[]>;
    javaClass(file: string): Promise<{ name: string; superName: string | null; version: string; disassembly: string; decompiled: string | null }>;
  };
  tests: {
    discover(): Promise<{ projects: TestProject[]; items: TestItem[] }>;
    run(runId: string, framework: TestFramework, root: string, scope: { file?: string; test?: { fullName: string; name: string; segments?: string[] } }): Promise<TestRunResult>;
    cancel(runId: string): void;
    onOutput(cb: (runId: string, text: string) => void): () => void;
    coverageSupported(framework: TestFramework, root: string): Promise<boolean>;
    rerun(runId: string, item: TestItem): Promise<{ verdict: 'passed' | 'failed' | 'flaky'; statuses: Array<string | undefined> }>;
    affected(saved: string, files: string[]): Promise<string[]>;
  };
  dev: {
    detect(): Promise<DevContainerInfo[]>;
    open(root: string, cols: number, rows: number): Promise<TerminalHandle & { container: string }>;
    ssh(host: string, cols: number, rows: number): Promise<TerminalHandle>;
    onLog(cb: (line: string) => void): () => void;
  };
  search(query: string, opts: { regex?: boolean; caseSensitive?: boolean }): Promise<SearchHit[]>;
  terminal: {
    create(cwd: string, cols: number, rows: number): Promise<{ id: number; backend: 'pty' | 'pipe' }>;
    write(id: number, data: string): void;
    resize(id: number, cols: number, rows: number): void;
    kill(id: number): void;
    focus(id: number): void;
    onData(cb: (id: number, data: string) => void): () => void;
    onExit(cb: (id: number, code: number | null) => void): () => void;
  };
  settings: {
    get(): Promise<PublicSettings>;
    update(patch: Partial<Settings>): Promise<PublicSettings>;
    setApiKey(key: string, provider?: ProviderName): Promise<PublicSettings>;
    clearApiKey(provider?: ProviderName): Promise<PublicSettings>;
    cliStatus(provider: CliProviderName): Promise<{ ok: boolean; detail: string }>;
  };
  orchestrator: {
    start(request: string): Promise<string>;
    cancelRun(runId: string): Promise<boolean>;
    cancelTask(runId: string, taskId: string): Promise<boolean>;
    retryTask(runId: string, taskId: string): Promise<boolean>;
    runs(): Promise<RunSnapshot[]>;
    logs(runId: string): Promise<LogLine[]>;
    onEvent(cb: (e: OrchestratorEvent) => void): () => void;
    resume(runId: string): Promise<boolean>;
    finalize(runId: string): Promise<Proposal[]>;
  };
  proposals: {
    list(): Promise<Proposal[]>;
    apply(id: string, hunkIds: string[]): Promise<Proposal>;
    discard(id: string): Promise<void>;
  };
  git: {
    status(): Promise<GitRepoStatus[]>;
    showHead(root: string, file: string): Promise<string>;
    stage(root: string, files: string[]): Promise<void>;
    unstage(root: string, files: string[]): Promise<void>;
    commit(root: string, message: string): Promise<string>;
    branches(root: string): Promise<{ current: string; all: string[] }>;
    checkout(root: string, branch: string, create: boolean): Promise<void>;
  };
  files: {
    list(): Promise<string[]>;
  };
  lsp: {
    open(file: string, languageId: string, text: string): Promise<boolean>;
    change(file: string, text: string): Promise<void>;
    close(file: string): Promise<void>;
    hover(file: string, line: number, character: number): Promise<string | null>;
    completion(file: string, line: number, character: number): Promise<Array<{ label: string; kind?: number; detail?: string; insertText?: string }>>;
    definition(file: string, line: number, character: number): Promise<Array<{ file: string; line: number; character: number }>>;
    references(file: string, line: number, character: number): Promise<Array<{ file: string; range: Range0 }>>;
    rename(file: string, line: number, character: number, newName: string): Promise<FileEdits[]>;
    workspaceSymbols(query: string): Promise<Array<{ name: string; kind: number; file: string; line: number; container?: string }>>;
    onDiagnostics(cb: (file: string, diags: LspDiagnostic[]) => void): () => void;
    callHierarchy(file: string, line: number, character: number, direction: 'incoming' | 'outgoing'): Promise<{ root: CallItem | null; calls: Array<{ item: CallItem; ranges: Range0[] }> }>;
    callsFor(item: CallItem, direction: 'incoming' | 'outgoing'): Promise<Array<{ item: CallItem; ranges: Range0[] }>>;
    codeActions(file: string, range: Range0, diagnostics: LspDiagnostic[], only?: string[]): Promise<CodeActionInfo[]>;
    resolveCodeAction(file: string, raw: unknown): Promise<FileEdits[]>;
    signatureHelp(file: string, line: number, character: number): Promise<{ signatures: Array<{ label: string; documentation?: string; parameters: Array<{ label: string | [number, number]; documentation?: string }> }>; activeSignature: number; activeParameter: number } | null>;
    format(file: string, tabSize: number, insertSpaces: boolean): Promise<Array<{ range: Range0; newText: string }>>;
    documentSymbols(file: string): Promise<Array<{ name: string; kind: number; detail?: string; range: Range0; depth: number }>>;
    locations(kind: 'implementation' | 'typeDefinition', file: string, line: number, character: number): Promise<Array<{ file: string; range: Range0 }>>;
    inlayHints(file: string, range: Range0): Promise<Array<{ line: number; character: number; label: string; kind?: number; paddingLeft?: boolean; paddingRight?: boolean }>>;
    highlights(file: string, line: number, character: number): Promise<Array<{ range: Range0; kind?: number }>>;
    running(): Promise<string[]>;
  };
  approvals: {
    onRequest(cb: (req: ApprovalRequest) => void): () => void;
    respond(id: string, decision: ApprovalDecision): void;
  };
  audit: {
    list(): Promise<AuditEntry[]>;
    onEntry(cb: (e: AuditEntry) => void): () => void;
  };
}
