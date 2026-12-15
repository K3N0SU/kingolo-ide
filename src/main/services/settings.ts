import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { DEFAULT_SETTINGS, type PublicSettings, type Settings } from '../../shared/types';

export class SettingsStore {
  private settings: Settings;
  private readonly file: string;
  private readonly keyFile: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'settings.json');
    this.keyFile = path.join(dir, 'key.bin');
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

  getPublic(): PublicSettings {
    return { ...this.get(), hasApiKey: fs.existsSync(this.keyFile), encryptionAvailable: safeStorage.isEncryptionAvailable() };
  }

  update(patch: Partial<Settings>): Settings {
    this.settings = sanitize({ ...this.settings, ...patch });
    fs.writeFileSync(this.file, JSON.stringify(this.settings, null, 2));
    return this.get();
  }

  setApiKey(key: string): void {
    const trimmed = key.trim();
    if (!trimmed) throw new Error('API key is empty');
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('OS-level encryption is not available, so the key was not stored.');
    }
    fs.writeFileSync(this.keyFile, safeStorage.encryptString(trimmed));
  }

  getApiKey(): string | undefined {
    if (!fs.existsSync(this.keyFile)) return undefined;
    try {
      return safeStorage.decryptString(fs.readFileSync(this.keyFile));
    } catch {
      return undefined;
    }
  }

  clearApiKey(): void {
    fs.rmSync(this.keyFile, { force: true });
  }
}

function sanitize(s: Settings): Settings {
  const clamp = (v: unknown, lo: number, hi: number, d: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
  };
  return {
    provider: s.provider === 'gemini' ? 'gemini' : 'mock',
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
  };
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
