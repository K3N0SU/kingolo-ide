import { DEFAULT_MODELS, MODEL_SUGGESTIONS, PROVIDERS, type McpServerSetting, type ProviderName, type PublicSettings, type Settings, type ThemeName } from '../../shared/types';
import type { IndexStatsInfo, McpStatusInfo } from '../../shared/api';
import { api, basename, clear, h, icon, toast } from './dom';
import { formatEnv, joinArgs, matchesSetting, parseEnv, splitArgs } from './pageUtil';
import { THEMES, applyTheme } from './themes';
import './pages.css';

type Key = keyof Settings;

interface SectionDef {
  id: string;
  title: string;
  icon: string;
  description: string;
}

const SECTIONS: SectionDef[] = [
  { id: 'models', title: 'Models', icon: 'sparkle', description: 'Which provider and model the chat, agents and completions use.' },
  { id: 'agent', title: 'Agent', icon: 'agents', description: 'How far the agent goes on its own and which tools it may use.' },
  { id: 'jobs', title: 'Jobs', icon: 'layers', description: 'Parallel runs across repositories and what they cost.' },
  { id: 'editor', title: 'Editor', icon: 'file', description: 'Typing, layout and save behaviour of the code editor.' },
  { id: 'appearance', title: 'Appearance', icon: 'palette', description: 'Colour theme and overall size of the interface.' },
  { id: 'testing', title: 'Testing', icon: 'flask', description: 'Test explorer behaviour.' },
  { id: 'debugging', title: 'Debugging', icon: 'bug', description: 'Runtime used when you start a debug session.' },
  { id: 'lsp', title: 'Language servers', icon: 'hierarchy', description: 'Servers that provide hover, go to definition, rename and diagnostics.' },
  { id: 'terminal', title: 'Terminal', icon: 'terminal', description: 'Shell and remote hosts for the integrated terminal.' },
  { id: 'mcp', title: 'MCP servers', icon: 'plug', description: 'External tool servers the agent can call over the Model Context Protocol.' },
  { id: 'index', title: 'Code index', icon: 'search', description: 'The search index behind semantic search and @-mentions.' },
  { id: 'startup', title: 'Startup', icon: 'home', description: 'What you see when the app opens.' },
];

const KEYED_PROVIDERS: ProviderName[] = ['gemini', 'anthropic', 'openai'];

interface RowEntry {
  el: HTMLElement;
  section: string;
  label: string;
  description: string;
  keys: Key[];
  error: HTMLElement;
}

interface McpDraft {
  name: string;
  command: string;
  args: string;
  env: string;
  enabled: boolean;
  open: boolean;
}

export class SettingsPage {
  readonly el: HTMLElement;
  onSaved: (s: PublicSettings) => void = () => {};

  private s: PublicSettings;
  private readonly rows: RowEntry[] = [];
  private readonly refreshers: Array<() => void> = [];
  private readonly sectionEls = new Map<string, HTMLElement>();
  private readonly navEls = new Map<string, HTMLElement>();
  private readonly search: HTMLInputElement;
  private readonly content: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly savedEl: HTMLElement;
  private pending: Partial<Settings> = {};
  private timer: ReturnType<typeof setTimeout> | null = null;
  private savedTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private mcpDrafts: McpDraft[] = [];
  private mcpStatus: McpStatusInfo[] = [];
  private mcpHost!: HTMLElement;
  private mcpLogs = new Map<string, string>();
  private indexHost!: HTMLElement;
  private indexStats: IndexStatsInfo | null = null;
  private indexBusy = false;
  private indexPoll: ReturnType<typeof setTimeout> | null = null;
  private lspHost!: HTMLElement;
  private approvedHost!: HTMLElement;
  private readonly disposers: Array<() => void> = [];

  constructor(initial: PublicSettings) {
    this.s = initial;
    this.search = h('input', { class: 'input set-search-input', type: 'search', placeholder: 'Search settings', spellcheck: 'false', 'aria-label': 'Search settings' });
    this.savedEl = h('span', { class: 'set-saved', 'aria-live': 'polite' });
    this.content = h('div', { class: 'set-content' });
    this.empty = h('div', { class: 'set-empty', hidden: true }, icon('search', 22), h('div', { class: 'set-empty-title' }, 'No settings match'), h('div', { class: 'set-empty-hint' }, 'Try a shorter word, such as "font" or "model".'));
    const nav = h('nav', { class: 'set-nav' });
    for (const sec of SECTIONS) {
      const btn = h('button', { class: 'set-nav-item', 'data-section': sec.id, onclick: () => this.reveal(sec.id) }, icon(sec.icon, 15), h('span', {}, sec.title));
      this.navEls.set(sec.id, btn);
      nav.append(btn);
    }
    const body = h('div', { class: 'set-body' }, nav, h('div', { class: 'set-scroll' }, this.content, this.empty));
    this.el = h(
      'div',
      { class: 'set-page' },
      h('header', { class: 'set-head' }, h('div', { class: 'set-title' }, icon('settings', 18), 'Settings'), h('div', { class: 'set-search' }, icon('search', 14), this.search), this.savedEl),
      body,
    );
    this.search.addEventListener('input', () => this.filter());
    this.search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.search.value) {
        e.stopPropagation();
        this.search.value = '';
        this.filter();
      }
    });
    const scroller = body.querySelector('.set-scroll') as HTMLElement;
    scroller.addEventListener('scroll', () => this.syncNav(scroller));
    this.build();
    this.refreshAll();
    this.setActiveNav(SECTIONS[0].id);
    this.disposers.push(
      api().mcp.onStatus((st) => {
        this.mcpStatus = st;
        this.renderMcpStatus();
      }),
    );
    void api()
      .mcp.status()
      .then((st) => {
        this.mcpStatus = st;
        this.renderMcpStatus();
      })
      .catch(() => {});
    void this.loadIndex();
    void this.loadLsp();
  }

  update(s: PublicSettings): void {
    this.s = s;
    this.refreshAll();
  }

  focusSearch(): void {
    this.search.focus();
    this.search.select();
  }

  reveal(section: string): void {
    const id = SECTIONS.find((x) => x.id === section || x.title.toLowerCase() === section.toLowerCase())?.id;
    if (!id) return;
    if (this.search.value) {
      this.search.value = '';
      this.filter();
    }
    const el = this.sectionEls.get(id);
    if (!el) return;
    const jump = () => {
      const scroller = el.closest<HTMLElement>('.set-scroll');
      if (!scroller) return;
      scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 4;
      this.setActiveNav(id);
    };
    jump();
    requestAnimationFrame(jump);
    el.classList.remove('set-flash');
    void el.offsetWidth;
    el.classList.add('set-flash');
  }

  dispose(): void {
    for (const d of this.disposers.splice(0)) d();
    if (this.indexPoll) clearTimeout(this.indexPoll);
    if (this.timer) {
      clearTimeout(this.timer);
      void this.flush();
    }
  }

  private setActiveNav(id: string): void {
    for (const [k, el] of this.navEls) el.classList.toggle('active', k === id);
  }

  private syncNav(scroller: HTMLElement): void {
    if (this.search.value) return;
    const top = scroller.getBoundingClientRect().top + 24;
    let current = SECTIONS[0].id;
    for (const sec of SECTIONS) {
      const el = this.sectionEls.get(sec.id);
      if (el && el.getBoundingClientRect().top <= top) current = sec.id;
    }
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) current = SECTIONS[SECTIONS.length - 1].id;
    this.setActiveNav(current);
  }

  private filter(): void {
    const q = this.search.value.trim();
    let any = false;
    const visibleSections = new Set<string>();
    for (const r of this.rows) {
      const sec = SECTIONS.find((x) => x.id === r.section)!;
      const show = !q || matchesSetting(q, r.label, `${r.description} ${sec.title}`);
      r.el.hidden = !show;
      if (show) {
        any = true;
        visibleSections.add(r.section);
      }
    }
    for (const [id, el] of this.sectionEls) el.hidden = !visibleSections.has(id);
    for (const sub of Array.from(this.content.querySelectorAll<HTMLElement>('.set-sub'))) sub.hidden = Boolean(q);
    for (const [id, el] of this.navEls) el.classList.toggle('dim', Boolean(q) && !visibleSections.has(id));
    this.empty.hidden = any;
    const title = this.empty.querySelector('.set-empty-title');
    if (title) title.textContent = q ? `No settings match "${q}"` : 'No settings match';
  }

  private refreshAll(): void {
    for (const r of this.refreshers) r();
  }

  private patch(p: Partial<Settings>, delay = 0): void {
    this.pending = { ...this.pending, ...p };
    for (const k of Object.keys(p) as Key[]) this.setError(k, '');
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delay);
  }

  private flush(): Promise<void> {
    const p = this.pending;
    this.pending = {};
    if (!Object.keys(p).length) return this.saving;
    this.setSaved('saving');
    this.saving = this.saving.then(async () => {
      try {
        const s = await api().settings.update(p);
        this.s = s;
        this.refreshAll();
        this.setSaved('saved');
        if (p.theme !== undefined || p.uiScale !== undefined) applyTheme(s.theme, s.uiScale);
        this.onSaved(s);
      } catch (err) {
        const msg = (err as Error).message || 'Could not save this setting.';
        for (const k of Object.keys(p) as Key[]) this.setError(k, msg);
        this.setSaved('error');
        toast(`Settings not saved: ${msg}`, 'error');
      }
    });
    return this.saving;
  }

  private setSaved(state: 'saving' | 'saved' | 'error'): void {
    if (this.savedTimer) clearTimeout(this.savedTimer);
    this.savedEl.className = `set-saved ${state}`;
    clear(this.savedEl);
    if (state === 'saving') this.savedEl.append('Saving…');
    else if (state === 'saved') {
      this.savedEl.append(icon('check', 13), 'Saved');
      this.savedTimer = setTimeout(() => this.savedEl.classList.add('fade'), 1600);
    } else this.savedEl.append(icon('warning', 13), 'Not saved');
  }

  private setError(key: Key, message: string): void {
    for (const r of this.rows) {
      if (!r.keys.includes(key)) continue;
      r.error.textContent = message;
      r.error.hidden = !message;
      r.el.classList.toggle('has-error', Boolean(message));
    }
  }

  private section(id: string, ...children: Array<Node | null>): HTMLElement {
    const def = SECTIONS.find((x) => x.id === id)!;
    const el = h('section', { class: 'set-section', 'data-section': id }, h('div', { class: 'set-section-head' }, h('h2', { class: 'set-section-title' }, def.title), h('p', { class: 'set-section-desc' }, def.description)), ...children);
    this.sectionEls.set(id, el);
    this.content.append(el);
    return el;
  }

  private row(section: string, label: string, description: string, control: Node | null, keys: Key[] = [], opts: { wide?: boolean; extra?: string } = {}): HTMLElement {
    const error = h('div', { class: 'set-error', hidden: true });
    const el = h(
      'div',
      { class: `set-row${opts.wide ? ' wide' : ''}` },
      h('div', { class: 'set-label-col' }, h('div', { class: 'set-label' }, label), description ? h('div', { class: 'set-desc' }, description) : null),
      h('div', { class: 'set-control' }, control, error),
    );
    this.rows.push({ el, section, label, description: `${description} ${opts.extra ?? ''}`, keys, error });
    return el;
  }

  private toggle(section: string, key: Key, label: string, description: string, disabled?: () => boolean): HTMLElement {
    const input = h('input', { type: 'checkbox', 'aria-label': label });
    input.addEventListener('change', () => this.patch({ [key]: input.checked } as Partial<Settings>));
    this.refreshers.push(() => {
      input.checked = Boolean(this.s[key]);
      if (disabled) input.disabled = disabled();
    });
    return this.row(section, label, description, h('label', { class: 'set-switch' }, input, h('span', { class: 'set-switch-track' })), [key]);
  }

  private number(section: string, key: Key, label: string, description: string, min: number, max: number, step = 1, unit?: string, disabled?: () => boolean): HTMLElement {
    const input = h('input', { class: 'input set-num', type: 'number', min, max, step, 'aria-label': label });
    const rowEl = this.row(section, label, description, h('div', { class: 'set-inline' }, input, unit ? h('span', { class: 'set-unit' }, unit) : null), [key]);
    input.addEventListener('input', () => {
      const n = Number(input.value);
      if (input.value.trim() === '' || !Number.isFinite(n) || n < min || n > max) {
        this.setError(key, `Enter a number from ${min} to ${max}.`);
        return;
      }
      this.patch({ [key]: n } as Partial<Settings>, 300);
    });
    input.addEventListener('blur', () => {
      if (!rowEl.classList.contains('has-error')) return;
      input.value = String(this.s[key]);
      this.setError(key, '');
    });
    this.refreshers.push(() => {
      if (document.activeElement !== input) input.value = String(this.s[key]);
      if (disabled) input.disabled = disabled();
    });
    return rowEl;
  }

  private text(section: string, key: Key, label: string, description: string, opts: { placeholder?: string; mono?: boolean; list?: string; disabled?: () => boolean; allowEmpty?: boolean } = {}): HTMLElement {
    const input = h('input', { class: `input${opts.mono ? ' mono' : ''}`, spellcheck: 'false', placeholder: opts.placeholder, list: opts.list, 'aria-label': label });
    input.addEventListener('input', () => {
      const v = input.value.trim();
      if (!v && opts.allowEmpty === false) {
        this.setError(key, 'This cannot be empty.');
        return;
      }
      this.patch({ [key]: v } as Partial<Settings>, 300);
    });
    input.addEventListener('blur', () => {
      if (!input.value.trim() && opts.allowEmpty === false) {
        input.value = String(this.s[key] ?? '');
        this.setError(key, '');
      }
    });
    this.refreshers.push(() => {
      if (document.activeElement !== input) input.value = String(this.s[key] ?? '');
      input.title = input.value;
      if (opts.disabled) input.disabled = opts.disabled();
    });
    return this.row(section, label, description, input, [key]);
  }

  private select(section: string, key: Key, label: string, description: string, options: Array<[string, string]>): HTMLElement {
    const sel = h('select', { class: 'input', 'aria-label': label }, ...options.map(([v, l]) => h('option', { value: v }, l)));
    sel.addEventListener('change', () => this.patch({ [key]: sel.value } as Partial<Settings>));
    this.refreshers.push(() => {
      sel.value = String(this.s[key]);
    });
    return this.row(section, label, description, sel, [key]);
  }

  private lines(section: string, key: 'sshHosts', label: string, description: string, placeholder: string): HTMLElement {
    const ta = h('textarea', { class: 'input mono set-textarea', rows: 3, spellcheck: 'false', placeholder, 'aria-label': label });
    ta.addEventListener('input', () => this.patch({ [key]: ta.value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean) }, 300));
    this.refreshers.push(() => {
      if (document.activeElement !== ta) ta.value = this.s[key].join('\n');
    });
    return this.row(section, label, description, ta, [key], { wide: true });
  }

  private build(): void {
    this.buildModels();
    this.buildAgent();
    this.buildJobs();
    this.buildEditor();
    this.buildAppearance();
    this.section(
      'testing',
      this.toggle('testing', 'testWatch', 'Watch mode', 'Re-run affected tests when you save a file.'),
      this.number('testing', 'flakyReruns', 'Flaky test reruns', 'How many times a failing test is retried before it counts as failed. Tests that pass on a retry are marked flaky.', 0, 10),
      this.toggle('testing', 'coverageOverlay', 'Coverage overlay', 'Colour covered and uncovered lines in the editor after a coverage run.'),
    );
    this.section('debugging', this.text('debugging', 'nodeRuntime', 'Node runtime', 'Executable used to launch Node programs under the debugger. Use a full path to pick a specific version.', { placeholder: 'node', mono: true, allowEmpty: false }));
    this.buildLsp();
    this.section(
      'terminal',
      this.text('terminal', 'terminalShell', 'Shell', 'Program started for new terminals. Leave empty to use the system default.', { placeholder: 'Default system shell', mono: true }),
      this.lines('terminal', 'sshHosts', 'SSH hosts', 'Offered when you open a new terminal. One per line.', 'user@host or user@host:2222'),
    );
    this.buildMcp();
    this.buildIndex();
    this.section('startup', this.toggle('startup', 'showWelcome', 'Show welcome page on startup', 'Open the welcome page with recent folders and common actions when the app starts.'));
  }

  private buildModels(): void {
    const provider = h('select', { class: 'input', 'aria-label': 'Provider' }, ...PROVIDERS.map((p) => h('option', { value: p.id }, p.label)));
    provider.addEventListener('change', () => {
      const p = provider.value as ProviderName;
      this.patch({ provider: p, model: this.s.models[p] ?? DEFAULT_MODELS[p] });
    });
    const datalist = h('datalist', { id: 'set-model-options' });
    const model = h('input', { class: 'input mono', list: 'set-model-options', spellcheck: 'false', 'aria-label': 'Model' });
    const modelRow = this.row('models', 'Model', '', h('div', {}, model, datalist), ['model', 'provider']);
    const modelDesc = h('div', { class: 'set-desc' });
    modelRow.querySelector('.set-label-col')!.append(modelDesc);
    model.addEventListener('input', () => {
      if (!model.value.trim()) {
        this.setError('model', 'Enter a model id.');
        return;
      }
      this.patch({ model: model.value.trim() }, 300);
    });
    model.addEventListener('blur', () => {
      if (!model.value.trim()) {
        model.value = this.s.model;
        this.setError('model', '');
      }
    });
    this.refreshers.push(() => {
      const p = this.s.provider;
      provider.value = p;
      if (document.activeElement !== model) model.value = this.s.model;
      datalist.replaceChildren(...MODEL_SUGGESTIONS[p].map((m) => h('option', { value: m })));
      modelDesc.textContent =
        p === 'mock'
          ? 'The scripted provider replays canned answers and ignores the model.'
          : p === 'anthropic'
            ? 'Model id, for example claude-sonnet-5-5.'
            : p === 'claude-code'
              ? 'sonnet, opus, haiku or a full model id. Your Claude plan decides which models you can use.'
              : p === 'codex'
                ? 'Leave as default to use the model Codex picks for your ChatGPT plan, or type a model id.'
                : 'Any model id the provider accepts. Pick from the list or type your own.';
    });

    const keyRows = KEYED_PROVIDERS.map((p) => this.keyRow(p));
    const encryption = h('div', { class: 'set-note warn', hidden: true }, icon('warning', 14), 'OS encryption is not available on this machine, so API keys cannot be stored.');
    this.refreshers.push(() => {
      encryption.hidden = this.s.encryptionAvailable;
    });

    this.section(
      'models',
      this.row('models', 'Provider', 'Used for chat, agents and inline completions. Switching restores the model you last used with that provider.', provider, ['provider']),
      modelRow,
      h('div', { class: 'set-sub' }, 'Subscriptions'),
      this.cliRow('claude-code'),
      this.cliRow('codex'),
      h('div', { class: 'set-sub' }, 'API keys'),
      encryption,
      ...keyRows,
      this.text('models', 'openaiBaseUrl', 'OpenAI-compatible base URL', 'OpenAI, OpenRouter (https://openrouter.ai/api/v1), LM Studio (http://localhost:1234/v1) or any server with a /chat/completions endpoint.', { placeholder: 'https://api.openai.com/v1', mono: true, allowEmpty: false }),
      this.text('models', 'ollamaBaseUrl', 'Ollama URL', 'Address of the local Ollama server. Pull a model first with "ollama pull <model>".', { placeholder: 'http://localhost:11434', mono: true, allowEmpty: false }),
      h('div', { class: 'set-sub' }, 'Completions'),
      this.toggle('models', 'inlineCompletions', 'Inline completions', 'Show grey suggested text while you type. Press Tab to accept.'),
      this.text('models', 'completionModel', 'Completion model', 'Optional. A smaller, faster model from the same provider works well. Leave empty to use the chat model.', { placeholder: 'Same as the chat model', mono: true, list: 'set-model-options' }),
      this.number('models', 'completionDelayMs', 'Completion delay', 'How long to wait after you stop typing before asking for a suggestion.', 100, 2000, 50, 'ms', () => !this.s.inlineCompletions),
      this.toggle('models', 'nextEditPredictions', 'Next edit predictions', 'Suggest the next change elsewhere in the file after you make an edit.'),
    );
  }

  private cliRow(p: 'claude-code' | 'codex'): HTMLElement {
    const info = PROVIDERS.find((x) => x.id === p)!;
    const status = h('span', { class: 'set-chip' }, 'Not checked');
    const check = h('button', { class: 'btn small' }, 'Check sign-in');
    const desc =
      p === 'claude-code'
        ? 'Runs your installed Claude Code with your own sign-in, so usage comes out of your Claude Pro or Max plan instead of an API bill. Install with "npm install -g @anthropic-ai/claude-code" and sign in by running "claude". Anthropic\u2019s terms limit using consumer plans through other apps, so this is at your own risk.'
        : 'Runs your installed Codex CLI with your own sign-in, so usage comes out of your ChatGPT plan. Install with "npm install -g @openai/codex" and sign in with "codex login".';
    const rowEl = this.row('models', info.label, desc, h('div', { class: 'set-inline' }, check), [], { extra: 'subscription plan login sign in cli' });
    rowEl.querySelector('.set-label')!.append(status);
    check.addEventListener('click', async () => {
      check.disabled = true;
      status.textContent = 'Checking\u2026';
      try {
        const r = await api().settings.cliStatus(p);
        status.textContent = r.ok ? 'Signed in' : 'Not ready';
        status.classList.toggle('ok', r.ok);
        status.title = r.detail;
        toast(r.detail);
      } finally {
        check.disabled = false;
      }
    });
    return rowEl;
  }

  private keyRow(p: ProviderName): HTMLElement {
    const info = PROVIDERS.find((x) => x.id === p)!;
    const status = h('span', { class: 'set-chip' });
    const input = h('input', { class: 'input mono', type: 'password', autocomplete: 'off', spellcheck: 'false', 'aria-label': `${info.label} API key` });
    const save = h('button', { class: 'btn small' }, 'Save key');
    const remove = h('button', { class: 'btn ghost small danger' }, icon('trash', 12), 'Remove');
    const rowEl = this.row('models', `${info.label} key`, p === 'openai' ? 'Needed for hosted endpoints. Local servers usually work without one.' : `Required to use ${info.label}.`, h('div', { class: 'set-inline' }, input, save, remove), [], { extra: 'api key secret token' });
    rowEl.classList.add('key');
    rowEl.querySelector('.set-label')!.append(status);
    const err = rowEl.querySelector('.set-error') as HTMLElement;
    const showErr = (m: string) => {
      err.textContent = m;
      err.hidden = !m;
      rowEl.classList.toggle('has-error', Boolean(m));
    };
    const submit = async () => {
      const key = input.value.trim();
      if (!key) {
        showErr('Paste a key first.');
        return;
      }
      save.disabled = true;
      try {
        const s = await api().settings.setApiKey(key, p);
        input.value = '';
        showErr('');
        this.s = s;
        this.refreshAll();
        this.setSaved('saved');
        this.onSaved(s);
        toast(`${info.label} key saved`);
      } catch (e) {
        showErr((e as Error).message);
        toast((e as Error).message, 'error');
      } finally {
        save.disabled = false;
      }
    };
    save.addEventListener('click', () => void submit());
    input.addEventListener('keydown', (e) => e.key === 'Enter' && void submit());
    input.addEventListener('input', () => showErr(''));
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        const s = await api().settings.clearApiKey(p);
        this.s = s;
        this.refreshAll();
        this.setSaved('saved');
        this.onSaved(s);
        toast(`${info.label} key removed`);
      } catch (e) {
        showErr((e as Error).message);
        toast((e as Error).message, 'error');
        remove.disabled = false;
      }
    });
    this.refreshers.push(() => {
      const has = Boolean(this.s.keys?.[p]);
      status.className = `set-chip ${has ? 'ok' : ''}`;
      status.textContent = has ? 'Stored, encrypted' : 'Not set';
      remove.disabled = !has;
      input.placeholder = has ? 'Paste a new key to replace the stored one' : `Paste your ${info.label} key`;
      input.disabled = save.disabled = !this.s.encryptionAvailable;
    });
    return rowEl;
  }

  private buildAgent(): void {
    this.approvedHost = h('div', { class: 'set-list' });
    this.refreshers.push(() => this.renderApproved());
    this.section(
      'agent',
      this.number('agent', 'maxSteps', 'Max steps', 'Upper limit on tool calls the agent makes for one request before it stops and reports.', 2, 60),
      this.toggle('agent', 'autoVerify', 'Verify changes', 'After editing, run the project checks (type check, tests) and fix what fails.'),
      this.number('agent', 'verifyRounds', 'Verify rounds', 'How many fix-and-recheck rounds to try before handing back.', 0, 5, 1, undefined, () => !this.s.autoVerify),
      this.toggle('agent', 'semanticSearch', 'Semantic code search', 'Let the agent search the code index by meaning, not just exact text.'),
      this.toggle('agent', 'useEmbeddings', 'Use embeddings', 'Add vector embeddings to the index for better semantic matches. Uses the provider’s embedding API.'),
      this.text('agent', 'embeddingModel', 'Embedding model', 'Leave empty to use the provider default.', { placeholder: 'Provider default', mono: true, disabled: () => !this.s.useEmbeddings }),
      this.toggle('agent', 'webFetch', 'Web fetch', 'Allow the agent to download public web pages, such as documentation.'),
      this.row('agent', 'Approved shell commands', 'Repositories where you chose "Always allow". Shell commands there run without asking. Remove one to be asked again.', this.approvedHost, ['alwaysAllowShell'], { wide: true, extra: 'always allow permissions approvals' }),
    );
  }

  private renderApproved(): void {
    const list = this.s.alwaysAllowShell;
    clear(this.approvedHost);
    if (!list.length) {
      this.approvedHost.append(h('div', { class: 'set-list-empty' }, 'Nothing approved yet. Commands always ask before they run.'));
      return;
    }
    for (const item of list) {
      this.approvedHost.append(
        h(
          'div',
          { class: 'set-list-row' },
          icon('folder', 14),
          h('span', { class: 'set-list-name' }, basename(item)),
          h('span', { class: 'set-list-path mono', title: item }, item),
          h('button', { class: 'icon-btn', title: 'Remove approval', 'aria-label': `Remove approval for ${item}`, onclick: () => this.patch({ alwaysAllowShell: this.s.alwaysAllowShell.filter((x) => x !== item) }) }, icon('close', 13)),
        ),
      );
    }
  }

  private buildJobs(): void {
    const priceIn = h('input', { class: 'input set-num', type: 'number', min: 0, step: 0.01, placeholder: 'USD', 'aria-label': 'Input price per million tokens' });
    const priceOut = h('input', { class: 'input set-num', type: 'number', min: 0, step: 0.01, placeholder: 'USD', 'aria-label': 'Output price per million tokens' });
    const modelName = h('span', { class: 'mono' });
    const rowEl = this.row(
      'jobs',
      'Pricing',
      '',
      h('div', { class: 'set-price' }, h('label', {}, h('span', { class: 'set-mini' }, 'Input / 1M tokens'), priceIn), h('label', {}, h('span', { class: 'set-mini' }, 'Output / 1M tokens'), priceOut)),
      ['pricing'],
      { extra: 'cost price tokens usd dollars' },
    );
    rowEl.querySelector('.set-label-col')!.append(h('div', { class: 'set-desc' }, 'Used to estimate the cost of runs with ', modelName, '. Check the provider’s current rates. Clear both to stop estimating.'));
    const onPrice = () => {
      const a = priceIn.value.trim();
      const b = priceOut.value.trim();
      const pricing = { ...this.s.pricing };
      if (!a && !b) delete pricing[this.s.model];
      else {
        const i = Number(a);
        const o = Number(b);
        if (!a || !b || !Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) {
          this.setError('pricing', 'Enter both prices as numbers of 0 or more.');
          return;
        }
        pricing[this.s.model] = { input: i, output: o };
      }
      this.patch({ pricing }, 300);
    };
    priceIn.addEventListener('input', onPrice);
    priceOut.addEventListener('input', onPrice);
    this.refreshers.push(() => {
      const p = this.s.pricing[this.s.model];
      modelName.textContent = this.s.model;
      if (document.activeElement !== priceIn && document.activeElement !== priceOut) {
        priceIn.value = p ? String(p.input) : '';
        priceOut.value = p ? String(p.output) : '';
      }
    });
    this.section(
      'jobs',
      this.number('jobs', 'concurrency', 'Parallel workers', 'How many tasks run at the same time.', 1, 16),
      this.number('jobs', 'maxAttempts', 'Attempts per task', 'A failed task is retried until it reaches this many attempts.', 1, 5),
      this.select('jobs', 'isolation', 'Where jobs work', 'Worktree mode gives each run its own checkout, and you review the diff hunk by hunk before applying.', [
        ['none', 'Directly in the repositories'],
        ['worktree', 'In git worktrees, review before applying'],
      ]),
      this.toggle('jobs', 'dryRun', 'Dry run', 'Plan and log every step without writing files or running commands.'),
      rowEl,
    );
  }

  private buildEditor(): void {
    this.section(
      'editor',
      this.number('editor', 'fontSize', 'Font size', 'Size of code text in the editor.', 9, 28, 0.5, 'px'),
      this.text('editor', 'fontFamily', 'Font family', 'A CSS font list. The first installed font is used.', { mono: true, allowEmpty: false, placeholder: '"Cascadia Code", Consolas, monospace' }),
      this.toggle('editor', 'minimap', 'Minimap', 'Show a zoomed-out view of the file along the right edge.'),
      this.toggle('editor', 'wordWrap', 'Word wrap', 'Wrap long lines to the width of the editor.'),
      this.select('editor', 'lineNumbers', 'Line numbers', 'How line numbers appear in the gutter.', [
        ['on', 'Absolute'],
        ['relative', 'Relative to the cursor'],
        ['off', 'Hidden'],
      ]),
      this.select('editor', 'renderWhitespace', 'Render whitespace', 'Show dots for spaces and arrows for tabs.', [
        ['none', 'Never'],
        ['boundary', 'Only between words'],
        ['all', 'Always'],
      ]),
      this.toggle('editor', 'stickyScroll', 'Sticky scroll', 'Keep the enclosing function or class header pinned while you scroll.'),
      this.toggle('editor', 'bracketGuides', 'Bracket guides', 'Draw coloured guides between matching brackets.'),
      this.toggle('editor', 'formatOnSave', 'Format on save', 'Run the language server’s formatter each time you save.'),
      this.select('editor', 'autoSave', 'Auto save', 'Save files without pressing Ctrl+S.', [
        ['off', 'Off'],
        ['afterDelay', 'After a short delay'],
        ['onFocusChange', 'When the editor loses focus'],
      ]),
      this.toggle('editor', 'inlayHints', 'Inlay hints', 'Show parameter names and inferred types inline, when the language server provides them.'),
    );
  }

  private buildAppearance(): void {
    const cards = h('div', { class: 'set-themes', role: 'radiogroup', 'aria-label': 'Theme' });
    const cardEls = new Map<ThemeName, HTMLElement>();
    for (const t of THEMES) {
      const card = h(
        'button',
        {
          class: `set-theme theme-${t.id}`,
          role: 'radio',
          title: t.description,
          onclick: () => {
            applyTheme(t.id, this.s.uiScale);
            this.patch({ theme: t.id });
            for (const [k, el] of cardEls) el.classList.toggle('active', k === t.id);
          },
        },
        h(
          'div',
          { class: 'set-theme-preview', style: { background: t.swatch[0] } },
          h('div', { class: 'set-theme-side', style: { background: t.swatch[1] } }),
          h(
            'div',
            { class: 'set-theme-main', style: { background: t.swatch[2] } },
            h('span', { class: 'set-theme-line', style: { background: t.swatch[3], width: '42%' } }),
            h('span', { class: 'set-theme-line', style: { background: t.swatch[4], width: '68%', opacity: '0.75' } }),
            h('span', { class: 'set-theme-line', style: { background: t.swatch[4], width: '54%', opacity: '0.5' } }),
          ),
        ),
        h('div', { class: 'set-theme-meta' }, h('span', { class: 'set-theme-name' }, t.label, h('span', { class: 'set-theme-check' }, icon('check', 12))), h('span', { class: 'set-theme-desc' }, t.description)),
      );
      cardEls.set(t.id, card);
      cards.append(card);
    }
    this.refreshers.push(() => {
      for (const [k, el] of cardEls) {
        el.classList.toggle('active', k === this.s.theme);
        el.setAttribute('aria-checked', String(k === this.s.theme));
      }
    });

    const range = h('input', { type: 'range', class: 'set-range', min: 80, max: 150, step: 5, 'aria-label': 'Interface scale' });
    const out = h('span', { class: 'set-range-value mono' });
    const reset = h('button', { class: 'btn ghost small' }, 'Reset');
    range.addEventListener('input', () => {
      out.textContent = `${range.value}%`;
    });
    range.addEventListener('change', () => {
      const v = Number(range.value);
      applyTheme(this.s.theme, v);
      this.patch({ uiScale: v });
    });
    reset.addEventListener('click', () => {
      range.value = '100';
      out.textContent = '100%';
      applyTheme(this.s.theme, 100);
      this.patch({ uiScale: 100 });
    });
    this.refreshers.push(() => {
      if (document.activeElement !== range) range.value = String(this.s.uiScale);
      out.textContent = `${range.value}%`;
      reset.disabled = this.s.uiScale === 100;
    });

    this.section(
      'appearance',
      this.row('appearance', 'Theme', 'Applies to the whole window, the editor and the terminal.', cards, ['theme'], { wide: true, extra: 'colour color dark light glass contrast midnight daylight' }),
      this.row('appearance', 'Interface scale', 'Makes every part of the window larger or smaller.', h('div', { class: 'set-inline' }, range, out, reset), ['uiScale'], { extra: 'zoom size' }),
      this.number('appearance', 'terminalFontSize', 'Terminal font size', 'Size of text in the integrated terminal.', 9, 24, 0.5, 'px'),
    );
  }

  private buildLsp(): void {
    this.lspHost = h('div', { class: 'set-list' });
    const refresh = h('button', { class: 'btn ghost small', onclick: () => void this.loadLsp() }, icon('refresh', 12), 'Refresh');
    this.section(
      'lsp',
      this.toggle('lsp', 'lspTypeScript', 'TypeScript and JavaScript', 'Use the bundled TypeScript language server for .ts, .tsx, .js and .jsx files.'),
      this.text('lsp', 'lspPythonCommand', 'Python server command', 'Leave empty to find one automatically. Set a command to force a specific server.', { placeholder: 'Auto: pyright-langserver, basedpyright, pylsp or jedi-language-server', mono: true }),
      this.text('lsp', 'lspJavaCommand', 'Java server command', 'Optional. A stdio language server such as Eclipse JDT LS.', { placeholder: 'jdtls -data C:\\jdtls-workspace', mono: true }),
      this.row('lsp', 'Running servers', 'Servers started for the files you have open.', h('div', { class: 'set-stack' }, this.lspHost, h('div', {}, refresh)), [], { wide: true, extra: 'status active' }),
    );
  }

  private async loadLsp(): Promise<void> {
    let ids: string[] = [];
    try {
      ids = await api().lsp.running();
    } catch {
      ids = [];
    }
    clear(this.lspHost);
    if (!ids.length) {
      this.lspHost.append(h('div', { class: 'set-list-empty' }, 'No language servers are running. They start when you open a matching file.'));
      return;
    }
    for (const id of ids) this.lspHost.append(h('div', { class: 'set-list-row' }, h('span', { class: 'set-dot ready' }), h('span', { class: 'set-list-name mono' }, id)));
  }

  private buildMcp(): void {
    this.mcpHost = h('div', { class: 'set-mcp' });
    const add = h('button', { class: 'btn small' }, icon('plus', 12), 'Add server');
    add.addEventListener('click', () => {
      this.mcpDrafts.push({ name: '', command: '', args: '', env: '', enabled: true, open: false });
      this.renderMcp();
      (this.mcpHost.querySelector('.set-mcp-card:last-of-type input') as HTMLInputElement | null)?.focus();
    });
    this.refreshers.push(() => {
      if (this.mcpHost.contains(document.activeElement) || this.mcpDrafts.some((d) => !this.validDraft(d))) return;
      this.mcpDrafts = this.s.mcpServers.map((m) => ({ name: m.name, command: m.command, args: joinArgs(m.args), env: formatEnv(m.env), enabled: m.enabled, open: this.mcpDrafts.find((d) => d.name === m.name)?.open ?? false }));
      this.renderMcp();
    });
    this.section('mcp', this.row('mcp', 'Servers', 'Each server is started with the command below and its tools become available to the agent. Changes restart the server.', h('div', { class: 'set-stack' }, this.mcpHost, h('div', {}, add)), ['mcpServers'], { wide: true, extra: 'model context protocol tools command args env' }));
  }

  private validDraft(d: McpDraft): boolean {
    return Boolean(d.name.trim() && d.command.trim());
  }

  private saveMcp(): void {
    const names = new Set<string>();
    const out: McpServerSetting[] = [];
    for (const d of this.mcpDrafts) {
      if (!this.validDraft(d)) continue;
      const name = d.name.trim().replace(/[^A-Za-z0-9_-]/g, '-');
      if (names.has(name)) continue;
      names.add(name);
      out.push({ name, command: d.command.trim(), args: splitArgs(d.args), env: parseEnv(d.env), enabled: d.enabled });
    }
    this.patch({ mcpServers: out }, 400);
  }

  private renderMcp(): void {
    clear(this.mcpHost);
    if (!this.mcpDrafts.length) {
      this.mcpHost.append(h('div', { class: 'set-list-empty' }, 'No MCP servers. Add one to give the agent extra tools.'));
      return;
    }
    this.mcpHost.append(
      h('div', { class: 'set-mcp-head' }, h('span', {}, 'Name'), h('span', {}, 'Command'), h('span', {}, 'Arguments'), h('span', { class: 'right' }, 'Enabled'), h('span', {})),
    );
    this.mcpDrafts.forEach((d, i) => {
      const name = h('input', { class: 'input mono', value: d.name, placeholder: 'files', spellcheck: 'false', 'aria-label': 'Server name' });
      const command = h('input', { class: 'input mono', value: d.command, placeholder: 'npx', spellcheck: 'false', 'aria-label': 'Command', title: d.command });
      const args = h('input', { class: 'input mono', value: d.args, placeholder: '-y @modelcontextprotocol/server-filesystem "C:\\My Files"', spellcheck: 'false', 'aria-label': 'Arguments', title: d.args });
      const env = h('textarea', { class: 'input mono set-textarea', rows: 2, placeholder: 'KEY=VALUE, one per line', spellcheck: 'false', 'aria-label': 'Environment variables' });
      env.value = d.env;
      const enabled = h('input', { type: 'checkbox', 'aria-label': 'Enabled' });
      enabled.checked = d.enabled;
      const hint = h('div', { class: 'set-error', hidden: true });
      const statusEl = h('div', { class: 'set-mcp-status', 'data-name': d.name.trim() });
      const dup = () => this.mcpDrafts.some((o, j) => j !== i && o.name.trim() && o.name.trim().replace(/[^A-Za-z0-9_-]/g, '-') === d.name.trim().replace(/[^A-Za-z0-9_-]/g, '-'));
      const check = () => {
        const msg = !d.name.trim() && !d.command.trim() ? 'Needs a name and a command before it can start.' : !d.name.trim() ? 'Needs a name.' : !d.command.trim() ? 'Needs a command.' : dup() ? 'Another server already uses this name. Only the first one is kept.' : /[^A-Za-z0-9_-]/.test(d.name.trim()) ? `Saved as "${d.name.trim().replace(/[^A-Za-z0-9_-]/g, '-')}". Names can use letters, digits, - and _.` : '';
        hint.textContent = msg;
        hint.hidden = !msg;
      };
      check();
      const changed = () => {
        check();
        this.saveMcp();
      };
      name.addEventListener('input', () => {
        d.name = name.value;
        statusEl.dataset.name = d.name.trim();
        changed();
      });
      command.addEventListener('input', () => {
        d.command = command.value;
        command.title = command.value;
        changed();
      });
      args.addEventListener('input', () => {
        d.args = args.value;
        args.title = args.value;
        changed();
      });
      env.addEventListener('input', () => {
        d.env = env.value;
        changed();
      });
      enabled.addEventListener('change', () => {
        d.enabled = enabled.checked;
        changed();
      });
      const remove = h('button', {
        class: 'icon-btn',
        title: 'Remove server',
        'aria-label': 'Remove server',
        onclick: () => {
          this.mcpDrafts.splice(i, 1);
          this.renderMcp();
          this.saveMcp();
        },
      }, icon('trash', 13));
      const logBtn = h('button', { class: 'btn ghost small' }, icon('log', 12), d.open ? 'Hide log' : 'Show log');
      const logPre = h('pre', { class: 'set-log', hidden: !d.open });
      const loadLog = async () => {
        logPre.textContent = 'Loading…';
        try {
          const text = await api().mcp.stderr(d.name.trim());
          this.mcpLogs.set(d.name.trim(), text);
          logPre.textContent = text.trim() ? text : 'The server has not written anything to its error output.';
          logPre.scrollTop = logPre.scrollHeight;
        } catch (e) {
          logPre.textContent = `Could not read the log: ${(e as Error).message}`;
        }
      };
      logBtn.addEventListener('click', () => {
        d.open = !d.open;
        logPre.hidden = !d.open;
        logBtn.replaceChildren(icon('log', 12), d.open ? 'Hide log' : 'Show log');
        if (d.open) void loadLog();
      });
      if (d.open) void loadLog();
      this.mcpHost.append(
        h(
          'div',
          { class: 'set-mcp-card' },
          h('div', { class: 'set-mcp-grid' }, name, command, args, h('label', { class: 'set-switch right' }, enabled, h('span', { class: 'set-switch-track' })), remove),
          h('label', { class: 'set-mcp-env' }, h('span', { class: 'set-mini' }, 'Environment'), env),
          hint,
          h('div', { class: 'set-mcp-foot' }, statusEl, h('span', { class: 'grow' }), logBtn),
          logPre,
        ),
      );
    });
    this.renderMcpStatus();
  }

  private renderMcpStatus(): void {
    if (!this.mcpHost) return;
    for (const el of Array.from(this.mcpHost.querySelectorAll<HTMLElement>('.set-mcp-status'))) {
      const name = el.dataset.name ?? '';
      const st = this.mcpStatus.find((x) => x.name === name);
      const draft = this.mcpDrafts.find((d) => d.name.trim() === name);
      clear(el);
      if (!name || !draft || !this.validDraft(draft)) {
        el.append(h('span', { class: 'set-dot' }), h('span', { class: 'set-dim' }, 'Not started'));
        continue;
      }
      if (!draft.enabled) {
        el.append(h('span', { class: 'set-dot stopped' }), h('span', { class: 'set-dim' }, 'Disabled'));
        continue;
      }
      if (!st) {
        el.append(h('span', { class: 'set-dot' }), h('span', { class: 'set-dim' }, 'Waiting to start'));
        continue;
      }
      const label = st.state === 'ready' ? 'Running' : st.state === 'starting' ? 'Starting' : st.state === 'error' ? 'Failed' : 'Stopped';
      el.append(h('span', { class: `set-dot ${st.state}` }), h('span', {}, label));
      if (st.state === 'ready') el.append(h('span', { class: 'set-dim' }, `${st.toolCount} ${st.toolCount === 1 ? 'tool' : 'tools'}`));
      if (st.error) el.append(h('span', { class: 'set-mcp-err', title: st.error }, st.error));
    }
  }

  private buildIndex(): void {
    this.indexHost = h('div', { class: 'set-index' });
    this.section('index', this.row('index', 'Index status', 'Files are split into chunks and indexed for keyword search, plus vectors when embeddings are on.', this.indexHost, [], { wide: true, extra: 'rebuild search semantic embeddings chunks' }));
    this.renderIndex();
  }

  private async loadIndex(): Promise<void> {
    try {
      this.indexStats = await api().index.stats();
    } catch (e) {
      this.indexStats = { files: 0, chunks: 0, embedded: 0, mode: 'bm25', indexing: null, error: (e as Error).message };
    }
    this.renderIndex();
    this.scheduleIndexPoll();
  }

  private scheduleIndexPoll(): void {
    if (this.indexPoll) clearTimeout(this.indexPoll);
    this.indexPoll = null;
    if (this.indexStats?.indexing && !this.indexBusy) this.indexPoll = setTimeout(() => (this.el.isConnected ? void this.loadIndex() : this.scheduleIndexPoll()), 1500);
  }

  private renderIndex(): void {
    const st = this.indexStats;
    clear(this.indexHost);
    const stat = (label: string, value: string) => h('div', { class: 'set-stat' }, h('div', { class: 'set-stat-value' }, value), h('div', { class: 'set-stat-label' }, label));
    if (st) {
      this.indexHost.append(
        h(
          'div',
          { class: 'set-stats' },
          stat('Files', st.files.toLocaleString()),
          stat('Chunks', st.chunks.toLocaleString()),
          stat('With vectors', st.embedded.toLocaleString()),
          stat('Search mode', st.mode === 'hybrid' ? 'Keyword + vectors' : 'Keyword'),
        ),
      );
      if (st.embedder) this.indexHost.append(h('div', { class: 'set-desc' }, 'Embeddings from ', h('span', { class: 'mono' }, st.embedder)));
      if (st.indexing) {
        const pct = st.indexing.total ? Math.round((st.indexing.done / st.indexing.total) * 100) : 0;
        this.indexHost.append(
          h(
            'div',
            { class: 'set-progress' },
            h('div', { class: 'set-progress-label' }, st.indexing.phase === 'embed' ? 'Computing vectors' : 'Reading files', h('span', { class: 'mono' }, `${st.indexing.done.toLocaleString()} / ${st.indexing.total.toLocaleString()}`)),
            h('div', { class: 'set-progress-bar' }, h('div', { class: 'set-progress-fill', style: { width: `${pct}%` } })),
          ),
        );
      }
      if (st.error) this.indexHost.append(h('div', { class: 'set-note error' }, icon('warning', 14), h('span', {}, st.error)));
    } else this.indexHost.append(h('div', { class: 'set-dim' }, 'Loading index status…'));
    const btn = h('button', { class: 'btn small', disabled: this.indexBusy || Boolean(st?.indexing) }, this.indexBusy ? h('span', { class: 'spinner small' }) : icon('refresh', 12), this.indexBusy ? 'Rebuilding…' : 'Rebuild index');
    btn.addEventListener('click', async () => {
      this.indexBusy = true;
      this.renderIndex();
      try {
        this.indexStats = await api().index.rebuild();
        toast('Index rebuilt');
      } catch (e) {
        this.indexStats = { ...(this.indexStats ?? { files: 0, chunks: 0, embedded: 0, mode: 'bm25', indexing: null }), error: (e as Error).message };
        toast(`Index rebuild failed: ${(e as Error).message}`, 'error');
      } finally {
        this.indexBusy = false;
        this.renderIndex();
        this.scheduleIndexPoll();
      }
    });
    this.indexHost.append(h('div', {}, btn));
  }
}

export function openSettings(current: PublicSettings, onSaved: (s: PublicSettings) => void, section?: string): SettingsPage {
  const page = new SettingsPage(current);
  page.onSaved = onSaved;
  const backdrop = h('div', { class: 'modal-backdrop set-modal-backdrop' });
  const close = () => {
    page.dispose();
    backdrop.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement && e.target.type === 'search' && e.target.value)) {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener('keydown', onKey, true);
  backdrop.addEventListener('mousedown', (e) => e.target === backdrop && close());
  backdrop.append(h('div', { class: 'set-modal' }, h('button', { class: 'icon-btn set-modal-close', title: 'Close', 'aria-label': 'Close settings', onclick: close }, icon('close', 14)), page.el));
  document.body.append(backdrop);
  if (section) page.reveal(section);
  else page.focusSearch();
  return page;
}
