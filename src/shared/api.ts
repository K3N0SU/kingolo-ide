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
} from './types';

export interface WorkspaceFolderInfo {
  name: string;
  root: string;
}

export interface ClickScriptApi {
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
    setApiKey(key: string): Promise<PublicSettings>;
    clearApiKey(): Promise<PublicSettings>;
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
