import fs from 'node:fs';
import path from 'node:path';
import { safeStorage } from 'electron';
import { sanitizeSettings as sanitize } from '../../shared/settingsSanitize';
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

