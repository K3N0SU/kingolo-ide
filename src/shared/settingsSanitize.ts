import { DEFAULT_SETTINGS, PROVIDERS, type McpServerSetting, type RecentWorkspace, type Settings, type ThemeName } from './types';

const THEMES: ThemeName[] = ['midnight', 'glass', 'daylight', 'contrast'];

const str = (v: unknown, d: string) => (typeof v === 'string' ? v.trim() : d);
const nonEmpty = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d);
const oneOf = <T extends string>(v: unknown, list: readonly T[], d: T): T => (list.includes(v as T) ? (v as T) : d);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map((x) => x.trim()) : []);

function clamp(v: unknown, lo: number, hi: number, d: number, round = true): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  const c = Math.min(hi, Math.max(lo, n));
  return round ? Math.round(c) : c;
}

export function sanitizeMcpServers(v: unknown): McpServerSetting[] {
  if (!Array.isArray(v)) return [];
  const seen = new Set<string>();
  const out: McpServerSetting[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const name = str(r.name, '').replace(/[^A-Za-z0-9_-]/g, '-');
    const command = str(r.command, '');
    if (!name || !command || seen.has(name)) continue;
    seen.add(name);
    const env: Record<string, string> = {};
    if (r.env && typeof r.env === 'object') for (const [k, val] of Object.entries(r.env as Record<string, unknown>)) if (k.trim() && typeof val === 'string') env[k.trim()] = val;
    out.push({ name, command, args: Array.isArray(r.args) ? r.args.filter((x): x is string => typeof x === 'string') : [], env, enabled: r.enabled !== false });
  }
  return out;
}

export function sanitizeRecent(v: unknown): RecentWorkspace[] {
  if (!Array.isArray(v)) return [];
  const out: RecentWorkspace[] = [];
  const keys = new Set<string>();
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue;
    const roots = strings((raw as RecentWorkspace).roots);
    if (!roots.length) continue;
    const key = roots.map((r) => r.toLowerCase()).sort().join('|');
    if (keys.has(key)) continue;
    keys.add(key);
    out.push({ roots, openedAt: clamp((raw as RecentWorkspace).openedAt, 0, Number.MAX_SAFE_INTEGER, 0) });
  }
  return out.sort((a, b) => b.openedAt - a.openedAt).slice(0, 12);
}

export function pushRecent(list: RecentWorkspace[], roots: string[], now = Date.now()): RecentWorkspace[] {
  if (!roots.length) return list;
  return sanitizeRecent([{ roots, openedAt: now }, ...list]);
}

function sanitizeModels(m: unknown): Settings['models'] {
  const out: Settings['models'] = {};
  if (!m || typeof m !== 'object') return out;
  for (const p of PROVIDERS) {
    const v = (m as Record<string, unknown>)[p.id];
    if (typeof v === 'string' && v.trim()) out[p.id] = v.trim();
  }
  return out;
}

function sanitizePricing(p: unknown): Settings['pricing'] {
  const out: Settings['pricing'] = {};
  if (!p || typeof p !== 'object') return { ...DEFAULT_SETTINGS.pricing };
  for (const [model, v] of Object.entries(p as Record<string, { input?: unknown; output?: unknown }>)) {
    const input = Number(v?.input);
    const output = Number(v?.output);
    if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0) out[model] = { input, output };
  }
  return out;
}

export function sanitizeSettings(raw: Partial<Settings>): Settings {
  const s = { ...DEFAULT_SETTINGS, ...raw } as Settings;
  const d = DEFAULT_SETTINGS;
  return {
    provider: PROVIDERS.some((p) => p.id === s.provider) ? s.provider : 'mock',
    model: nonEmpty(s.model, d.model),
    concurrency: clamp(s.concurrency, 1, 16, d.concurrency),
    maxSteps: clamp(s.maxSteps, 2, 60, d.maxSteps),
    maxAttempts: clamp(s.maxAttempts, 1, 5, d.maxAttempts),
    dryRun: Boolean(s.dryRun),
    workspaceFolders: Array.isArray(s.workspaceFolders) ? s.workspaceFolders.filter((f) => typeof f === 'string') : [],
    alwaysAllowShell: Array.isArray(s.alwaysAllowShell) ? s.alwaysAllowShell.filter((f) => typeof f === 'string') : [],
    isolation: s.isolation === 'worktree' ? 'worktree' : 'none',
    pricing: sanitizePricing(s.pricing),
    lspTypeScript: s.lspTypeScript !== false,
    lspJavaCommand: str(s.lspJavaCommand, ''),
    models: sanitizeModels(s.models),
    openaiBaseUrl: nonEmpty(s.openaiBaseUrl, d.openaiBaseUrl),
    ollamaBaseUrl: nonEmpty(s.ollamaBaseUrl, d.ollamaBaseUrl),
    inlineCompletions: s.inlineCompletions !== false,
    completionModel: str(s.completionModel, ''),
    sshHosts: strings(s.sshHosts),
    lspPythonCommand: str(s.lspPythonCommand, ''),
    autoVerify: s.autoVerify !== false,
    verifyRounds: clamp(s.verifyRounds, 0, 5, d.verifyRounds),
    semanticSearch: s.semanticSearch !== false,
    useEmbeddings: Boolean(s.useEmbeddings),
    embeddingModel: str(s.embeddingModel, ''),
    webFetch: s.webFetch !== false,
    mcpServers: sanitizeMcpServers(s.mcpServers),
    theme: oneOf(s.theme, THEMES, d.theme),
    uiScale: clamp(s.uiScale, 80, 150, d.uiScale),
    fontSize: clamp(s.fontSize, 9, 28, d.fontSize, false),
    fontFamily: nonEmpty(s.fontFamily, d.fontFamily),
    minimap: s.minimap !== false,
    wordWrap: Boolean(s.wordWrap),
    lineNumbers: oneOf(s.lineNumbers, ['on', 'relative', 'off'] as const, d.lineNumbers),
    renderWhitespace: oneOf(s.renderWhitespace, ['none', 'boundary', 'all'] as const, d.renderWhitespace),
    stickyScroll: s.stickyScroll !== false,
    bracketGuides: s.bracketGuides !== false,
    formatOnSave: Boolean(s.formatOnSave),
    autoSave: oneOf(s.autoSave, ['off', 'afterDelay', 'onFocusChange'] as const, d.autoSave),
    inlayHints: s.inlayHints !== false,
    nextEditPredictions: s.nextEditPredictions !== false,
    completionDelayMs: clamp(s.completionDelayMs, 100, 2000, d.completionDelayMs),
    testWatch: Boolean(s.testWatch),
    flakyReruns: clamp(s.flakyReruns, 0, 10, d.flakyReruns),
    coverageOverlay: s.coverageOverlay !== false,
    nodeRuntime: nonEmpty(s.nodeRuntime, d.nodeRuntime),
    recentWorkspaces: sanitizeRecent(s.recentWorkspaces),
    showWelcome: s.showWelcome !== false,
    terminalFontSize: clamp(s.terminalFontSize, 9, 24, d.terminalFontSize, false),
    terminalShell: str(s.terminalShell, ''),
  };
}
