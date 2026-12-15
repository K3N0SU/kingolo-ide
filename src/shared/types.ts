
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

export type ProviderName = 'mock' | 'gemini' | 'anthropic' | 'openai' | 'ollama' | 'claude-code' | 'codex';

export type CliProviderName = 'claude-code' | 'codex';

export const PROVIDERS: Array<{ id: ProviderName; label: string; needsKey: boolean }> = [
  { id: 'mock', label: 'Scripted (offline demo)', needsKey: false },
  { id: 'gemini', label: 'Google Gemini', needsKey: true },
  { id: 'anthropic', label: 'Anthropic Claude', needsKey: true },
  { id: 'openai', label: 'OpenAI-compatible endpoint', needsKey: false },
  { id: 'ollama', label: 'Ollama (local)', needsKey: false },
  { id: 'claude-code', label: 'Claude Code (your Claude plan)', needsKey: false },
  { id: 'codex', label: 'Codex CLI (your ChatGPT plan)', needsKey: false },
];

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
  models: Partial<Record<ProviderName, string>>;
  openaiBaseUrl: string;
  ollamaBaseUrl: string;
  inlineCompletions: boolean;
  completionModel: string;
  sshHosts: string[];
  lspPythonCommand: string;
  autoVerify: boolean;
  verifyRounds: number;
  semanticSearch: boolean;
  useEmbeddings: boolean;
  embeddingModel: string;
  webFetch: boolean;
  mcpServers: McpServerSetting[];
  theme: ThemeName;
  uiScale: number;
  fontSize: number;
  fontFamily: string;
  minimap: boolean;
  wordWrap: boolean;
  lineNumbers: 'on' | 'relative' | 'off';
  renderWhitespace: 'none' | 'boundary' | 'all';
  stickyScroll: boolean;
  bracketGuides: boolean;
  formatOnSave: boolean;
  autoSave: 'off' | 'afterDelay' | 'onFocusChange';
  inlayHints: boolean;
  nextEditPredictions: boolean;
  completionDelayMs: number;
  testWatch: boolean;
  flakyReruns: number;
  coverageOverlay: boolean;
  nodeRuntime: string;
  recentWorkspaces: RecentWorkspace[];
  showWelcome: boolean;
  terminalFontSize: number;
  terminalShell: string;
}

export type ThemeName = 'midnight' | 'glass' | 'daylight' | 'contrast';

export interface McpServerSetting {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  enabled: boolean;
}

export interface RecentWorkspace {
  roots: string[];
  openedAt: number;
}

export interface PublicSettings extends Settings {
  hasApiKey: boolean;
  keys: Record<ProviderName, boolean>;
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

export const ANTHROPIC_MODELS = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'] as const;

export const GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-flash-latest',
] as const;

export const MODEL_SUGGESTIONS: Record<ProviderName, readonly string[]> = {
  mock: ['scripted'],
  gemini: GEMINI_MODELS,
  anthropic: ANTHROPIC_MODELS,
  openai: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o-mini'],
  ollama: ['qwen2.5-coder', 'qwen3-coder', 'llama3.1', 'codellama'],
  'claude-code': ['sonnet', 'opus', 'haiku', ...ANTHROPIC_MODELS],
  codex: ['default'],
};

export const DEFAULT_MODELS: Record<ProviderName, string> = {
  mock: 'scripted',
  gemini: 'gemini-3.8-flash',
  anthropic: 'claude-sonnet-5-5',
  openai: 'gpt-4.1-mini',
  ollama: 'qwen2.5-coder',
  'claude-code': 'sonnet',
  codex: 'default',
};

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
  models: {},
  openaiBaseUrl: 'https://api.openai.com/v1',
  ollamaBaseUrl: 'http://localhost:11434',
  inlineCompletions: true,
  completionModel: '',
  sshHosts: [],
  lspPythonCommand: '',
  autoVerify: true,
  verifyRounds: 2,
  semanticSearch: true,
  useEmbeddings: false,
  embeddingModel: '',
  webFetch: true,
  mcpServers: [],
  theme: 'midnight',
  uiScale: 100,
  fontSize: 13,
  fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
  minimap: true,
  wordWrap: false,
  lineNumbers: 'on',
  renderWhitespace: 'boundary',
  stickyScroll: true,
  bracketGuides: true,
  formatOnSave: false,
  autoSave: 'off',
  inlayHints: true,
  nextEditPredictions: true,
  completionDelayMs: 350,
  testWatch: false,
  flakyReruns: 2,
  coverageOverlay: true,
  nodeRuntime: 'node',
  recentWorkspaces: [],
  showWelcome: true,
  terminalFontSize: 12.5,
  terminalShell: '',
};

export type ChatMode = 'ask' | 'plan' | 'agent';

export interface ChatCheckpoint {
  id: string;
  label: string;
  time: number;
  files: string[];
}

export interface Mention {
  kind: 'file' | 'folder' | 'symbol';
  value: string;
  label: string;
}

export interface ChatStep {
  id: string;
  kind: 'user' | 'assistant' | 'tool' | 'edit' | 'error' | 'status';
  text: string;
  tool?: string;
  detail?: string;
  ok?: boolean;
  time: number;
}

export type ChatEvent =
  | { type: 'step'; sessionId: string; step: ChatStep }
  | { type: 'state'; sessionId: string; running: boolean }
  | { type: 'edits'; sessionId: string; proposal: Proposal | null }
  | { type: 'checkpoints'; sessionId: string; checkpoints: ChatCheckpoint[] };

export interface SymbolHit {
  name: string;
  kind: string;
  file: string;
  line: number;
  repo: string;
}

export type TestFramework = 'vitest' | 'jest' | 'mocha' | 'node' | 'pytest' | 'cargo' | 'go' | 'gradle' | 'maven';

export interface TestProject {
  repo: string;
  root: string;
  framework: TestFramework;
}

export interface TestItem {
  id: string;
  framework: TestFramework;
  root: string;
  file: string;
  name: string;
  fullName: string;
  segments?: string[];
  line: number;
}

export type TestStatus = 'passed' | 'failed' | 'skipped';

export interface TestResult {
  fullName: string;
  file?: string;
  status: TestStatus;
  message?: string;
  durationMs?: number;
}

export interface TestRunResult {
  framework: TestFramework;
  root: string;
  command: string;
  exitCode: number | null;
  results: TestResult[];
  output: string;
  cancelled: boolean;
  coverage?: FileCoverage[];
}

export interface FileCoverage {
  file: string;
  covered: number[];
  uncovered: number[];
  partial: number[];
}
