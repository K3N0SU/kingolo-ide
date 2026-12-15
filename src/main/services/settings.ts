import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { DEFAULT_SETTINGS, PROVIDERS, type ProviderName, type PublicSettings, type Settings } from '../../shared/types';

export class SettingsStore {
  private settings: Settings;
  private readonly file: string;
  private readonly dir: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'settings.json');
    this.dir = dir;
    this.settings = { ...DEFAULT_SETTINGS };
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.settings = sanitize({ ...DEFAULT_SETTINGS, ...raw });
    } catch {
    }
  }

  get(): Settings {
    return structuredClone(this.settings);
  }

  keyFile(provider: ProviderName = this.settings.provider): string {
    return path.join(this.dir, provider === 'gemini' ? 'key.bin' : `key-${provider}.bin`);
  }

  getPublic(): PublicSettings {
    const keys = Object.fromEntries(PROVIDERS.map((p) => [p.id, fs.existsSync(this.keyFile(p.id))])) as Record<ProviderName, boolean>;
    return { ...this.get(), hasApiKey: keys[this.settings.provider], keys, encryptionAvailable: safeStorage.isEncryptionAvailable() };
  }

  update(patch: Partial<Settings>): Settings {
    this.settings = sanitize({ ...this.settings, ...patch });
    this.settings.models = { ...this.settings.models, [this.settings.provider]: this.settings.model };
    fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 2));
    return this.get();
  }

  setApiKey(key: string, provider: ProviderName = this.settings.provider): void {
    const trimmed = key.trim();
    if (!trimmed) throw new Error('API key is empty');
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('OS-level encryption is not available, so the key was not stored.');
    }
    fs.writeFileSync(this.keyFile(provider), safeStorage.encryptString(trimmed));
  }

  getApiKey(provider: ProviderName = this.settings.provider): string | undefined {
    const file = this.keyFile(provider);
    if (!fs.existsSync(file)) return undefined;
    try {
      return safeStorage.decryptString(fs.readFileSync(file));
    } catch {
      return undefined;
    }
  }

  clearApiKey(provider: ProviderName = this.settings.provider): void {
    fs.rmSync(this.keyFile(provider), { force: true });
  }
}

function sanitize(s: Settings): Settings {
  const clamp = (v: unknown, lo: number, hi: number, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
  };
  return {
    provider: PROVIDERS.some((p) => p.id === s.provider) ? s.provider : 'mock',
    model: typeof s.model === 'string' && s.model.trim() ? s.model.trim() : DEFAULT_SETTINGS.model,
    concurrency: clamp(s.concurrency, 1, 16, DEFAULT_SETTINGS.concurrency),
    maxSteps: clamp(s.maxSteps, 2, 60, DEFAULT_SETTINGS.maxSteps),
    maxAttempts: clamp(s.maxAttempts, 1, 5, DEFAULT_SETTINGS.maxAttempts),
    dryRun: Boolean(s.dryRun),
    workspaceFolders: Array.isArray(s.workspaceFolders) ? s.workspaceFolders.filter((f) => typeof f === 'string') : [],
    alwaysAllowShell: Array.isArray(s.alwaysAllowShell) ? s.alwaysAllowShell.filter((f) => typeof f === 'string') : [],
    isolation: s.isolation === 'worktree' ? 'worktree' : 'none',
    pricing: sanitizePricing(s.pricing),
    lspTypeScript: s.lspTypeScript !== false,
    lspJavaCommand: typeof s.lspJavaCommand === 'string' ? s.lspJavaCommand.trim() : '',
    models: sanitizeModels(s.models),
    openaiBaseUrl: typeof s.openaiBaseUrl === 'string' && s.openaiBaseUrl.trim() ? s.openaiBaseUrl.trim() : DEFAULT_SETTINGS.openaiBaseUrl,
    ollamaBaseUrl: typeof s.ollamaBaseUrl === 'string' && s.ollamaBaseUrl.trim() ? s.ollamaBaseUrl.trim() : DEFAULT_SETTINGS.ollamaBaseUrl,
    inlineCompletions: s.inlineCompletions !== false,
    completionModel: typeof s.completionModel === 'string' ? s.completionModel.trim() : '',
    sshHosts: Array.isArray(s.sshHosts) ? s.sshHosts.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [],
  };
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
