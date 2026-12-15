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
  ChatEvent,
  ChatMode,
  Mention,
  ProviderName,
  SymbolHit,
  TestFramework,
  TestItem,
  TestProject,
  TestRunResult,
} from './types';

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
  };
  tests: {
    discover(): Promise<{ projects: TestProject[]; items: TestItem[] }>;
    run(runId: string, framework: TestFramework, root: string, scope: { file?: string; test?: { fullName: string; name: string; segments?: string[] } }): Promise<TestRunResult>;
    cancel(runId: string): void;
    onOutput(cb: (runId: string, text: string) => void): () => void;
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
    onData(cb: (id: number, data: string) => void): () => void;
    onExit(cb: (id: number, code: number | null) => void): () => void;
  };
  settings: {
    get(): Promise<PublicSettings>;
    update(patch: Partial<Settings>): Promise<PublicSettings>;
    setApiKey(key: string, provider?: ProviderName): Promise<PublicSettings>;
    clearApiKey(provider?: ProviderName): Promise<PublicSettings>;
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
