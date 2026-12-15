
export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'blocked';

export type RunStatus = 'planning' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export type IsolationMode = 'none' | 'worktree';

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  calls: number;
  costUsd: number;
}

export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, calls: 0, costUsd: 0 });

export interface PlannedTask {
  id: string;
  title: string;
  repo: string;
  instructions: string;
  dependsOn: string[];
}

export interface TaskSnapshot extends PlannedTask {
  status: TaskStatus;
  attempts: number;
  error?: string;
  summary?: string;
  startedAt?: number;
  finishedAt?: number;
  usage?: Usage;
}

export interface RunSnapshot {
  id: string;
  request: string;
  status: RunStatus;
  provider: string;
  model: string;
  dryRun: boolean;
  createdAt: number;
  finishedAt?: number;
  error?: string;
  tasks: TaskSnapshot[];
  usage: Usage;
  isolation: IsolationMode;
  proposals: string[];
}

export interface DiffHunk {
  id: string;
  header: string;
  lines: string[];
  added: number;
  removed: number;
}

export interface FileDiff {
  path: string;
  oldPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'binary';
  header: string[];
  hunks: DiffHunk[];
}

export interface Proposal {
  id: string;
  runId: string;
  repo: string;
  repoRoot: string;
  baseCommit: string;
  createdAt: number;
  status: 'pending' | 'applied' | 'partially-applied' | 'discarded';
  files: FileDiff[];
}

export interface GitFileStatus {
  path: string;
  index: string;
  worktree: string;
}

export interface GitRepoStatus {
  repo: string;
  root: string;
  isRepo: boolean;
  branch: string;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
}

export interface Pricing {
  input: number;
  output: number;
}

export interface LogLine {
  runId: string;
  taskId: string;
  time: number;
  stream: 'agent' | 'tool' | 'stdout' | 'stderr' | 'system';
  text: string;
}

export type OrchestratorEvent =
  | { type: 'run'; run: RunSnapshot }
  | { type: 'log'; line: LogLine }
  | { type: 'proposal'; proposal: Proposal };

export type ApprovalKind = 'shell' | 'write' | 'read';

export interface ApprovalRequest {
  id: string;
  runId: string;
  taskId: string;
  kind: ApprovalKind;
  repo: string;
  detail: string;
}

export type ApprovalDecision = 'once' | 'always-repo' | 'deny';

export interface AuditEntry {
  time: number;
  runId: string;
  taskId: string;
  action: string;
  repo: string;
  detail: string;
  decision: 'allowed' | 'approved' | 'denied' | 'dry-run' | 'error';
  note?: string;
}

export type ProviderName = 'mock' | 'gemini';

export interface Settings {
  provider: ProviderName;
  model: string;
  concurrency: number;
  maxSteps: number;
  maxAttempts: number;
  dryRun: boolean;
  workspaceFolders: string[];
  alwaysAllowShell: string[];
  isolation: IsolationMode;
  pricing: Record<string, Pricing>;
  lspTypeScript: boolean;
  lspJavaCommand: string;
}

export interface PublicSettings extends Settings {
  hasApiKey: boolean;
  encryptionAvailable: boolean;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface SearchHit {
  path: string;
  line: number;
  column: number;
  preview: string;
}

export const GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-flash-latest',
] as const;

export const DEFAULT_SETTINGS: Settings = {
  provider: 'mock',
  model: 'gemini-3.8-flash',
  concurrency: 3,
  maxSteps: 12,
  maxAttempts: 1,
  dryRun: false,
  workspaceFolders: [],
  alwaysAllowShell: [],
  isolation: 'none',
  pricing: {
    'gemini-3.8-flash': { input: 0.75, output: 3.75 },
  },
  lspTypeScript: true,
  lspJavaCommand: '',
};
