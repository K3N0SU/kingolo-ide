import * as monaco from 'monaco-editor';
import { api, basename, clear, h, icon, toast } from './dom';
import { formatSize } from './binaryUtil';
import './deobf-extra.css';

const PASSES: Array<{ id: string; label: string; title: string }> = [
  { id: 'unpack', label: 'Unpack', title: 'Unpack eval and Function packers' },
  { id: 'normalize', label: 'Normalize', title: 'Hex and unicode escapes, !0/!1, computed members, sequence splitting' },
  { id: 'stringArray', label: 'String arrays', title: 'Decode obfuscator.io string arrays, rotation and base64/rc4 decoders' },
  { id: 'constantFold', label: 'Constant folding', title: 'Fold literal arithmetic and string concatenation, inline constant proxy objects' },
  { id: 'unflatten', label: 'Unflatten', title: 'Unflatten switch dispatchers' },
  { id: 'deadCode', label: 'Dead code', title: 'Remove opaque predicates and unreachable code' },
  { id: 'proxyFunctions', label: 'Proxy functions', title: 'Inline trivial wrapper functions' },
  { id: 'beautify', label: 'Beautify', title: 'Reprint with readable formatting' },
];

const errText = (err: unknown) => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

type BundleModule = { id: string; name: string; code: string; deps: string[] };
type BundleResult = { kind: 'webpack4' | 'webpack5' | 'browserify' | 'none'; modules: BundleModule[]; entry?: string };

const KIND_LABEL: Record<BundleResult['kind'], string> = { webpack4: 'webpack 4', webpack5: 'webpack 5', browserify: 'browserify', none: 'none' };

function busy(btn: HTMLButtonElement, label: string): () => void {
  const saved = [...btn.childNodes];
  btn.disabled = true;
  btn.classList.add('bundle-busy');
  clear(btn);
  btn.append(h('span', { class: 'spinner small' }), label);
  return () => {
    clear(btn);
    btn.append(...saved);
    btn.disabled = false;
    btn.classList.remove('bundle-busy');
  };
}

export class DeobfView {
  readonly el: HTMLElement;
  private readonly left: monaco.editor.IStandaloneCodeEditor;
  private readonly right: monaco.editor.IStandaloneCodeEditor;
  private readonly checks = new Map<string, HTMLInputElement>();
  private readonly report: HTMLElement;
  private readonly sources: HTMLElement;
  private readonly errorLine: HTMLElement;
  private readonly runBtn: HTMLButtonElement;
  private readonly renameBtn: HTMLButtonElement;
  private readonly splitBtn: HTMLButtonElement;
  private readonly backBtn: HTMLButtonElement;
  private readonly leftHost: HTMLElement;
  private readonly labels: HTMLElement;
  private readonly split: HTMLElement;
  private readonly bundlePane: HTMLElement;
  private readonly bundleList: HTMLElement;
  private readonly bundleSummary: HTMLElement;
  private readonly bundleFilter: HTMLInputElement;
  private result = '';
  private bundle: BundleResult | null = null;
  private bundleMode = false;
  private currentModule: BundleModule | null = null;
  private runToken = 0;
  onOpenText: (title: string, text: string) => void = () => {};

  constructor(private file: string, source: string) {
    this.leftHost = h('div', { class: 'deobf-editor' });
    const rightHost = h('div', { class: 'deobf-editor' });
    this.report = h('div', { class: 'deobf-report' });
    this.sources = h('div', { class: 'deobf-sources' });
    this.errorLine = h('div', { class: 'bundle-inline-error', style: { display: 'none' } });
    this.runBtn = h('button', { class: 'btn primary small', onclick: () => void this.run() }, icon('play', 11), 'Clean up');
    this.renameBtn = h('button', { class: 'btn ghost small', title: 'Suggested names are applied with Babel scope analysis so shadowed bindings stay correct', onclick: () => void this.rename() }, icon('agents', 12), 'Suggest names');
    this.splitBtn = h('button', { class: 'btn ghost small', title: 'List the modules of a webpack or browserify bundle', onclick: () => void this.splitBundle() }, icon('package', 12), 'Split bundle');
    this.backBtn = h('button', { class: 'btn ghost small', style: { display: 'none' }, onclick: () => this.exitBundle() }, icon('layers', 12), 'Back to result');
    const toggles = PASSES.map((p) => {
      const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
      box.checked = true;
      this.checks.set(p.id, box);
      return h('label', { class: 'check-row compact', title: p.title }, box, p.label);
    });
    this.bundleFilter = h('input', { class: 'input bundle-filter', placeholder: 'Filter by id, name or code', spellcheck: 'false' }) as HTMLInputElement;
    this.bundleFilter.addEventListener('input', () => this.renderModuleList());
    this.bundleSummary = h('div', { class: 'bundle-summary' });
    this.bundleList = h('div', { class: 'bundle-list' });
    this.bundlePane = h('div', { class: 'bundle-pane', style: { display: 'none' } }, h('div', { class: 'bundle-toolbar' }, this.bundleSummary, this.bundleFilter), this.bundleList);
    this.labels = h('div', { class: 'deobf-labels' });
    this.split = h('div', { class: 'deobf-split' }, this.leftHost, this.bundlePane, rightHost);
    this.el = h(
      'div',
      { class: 'deobf' },
      h(
        'div',
        { class: 'deobf-toolbar' },
        h('span', { class: 'deobf-title' }, icon('layers', 14), `Deobfuscate ${basename(file)}`),
        h('div', { class: 'deobf-passes' }, ...toggles),
        h('div', { class: 'grow' }),
        this.backBtn,
        this.splitBtn,
        this.renameBtn,
        h('button', { class: 'btn ghost small', onclick: () => this.openResult() }, icon('file', 12), 'Open result'),
        this.runBtn,
      ),
      this.labels,
      this.split,
      h('div', { class: 'deobf-foot' }, this.errorLine, this.report, this.sources),
    );
    this.renderLabels();
    const opts: monaco.editor.IStandaloneEditorConstructionOptions = {
      automaticLayout: true,
      theme: 'kingolo',
      language: 'javascript',
      fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 19,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      padding: { top: 8 },
    };
    this.left = monaco.editor.create(this.leftHost, { ...opts, value: source });
    this.right = monaco.editor.create(rightHost, { ...opts, value: '', readOnly: true, wordWrap: 'off' });
    void this.run();
    void this.loadSourceMap(source);
  }

  setSource(file: string, text: string): void {
    this.file = file;
    this.bundle = null;
    this.exitBundle();
    this.left.setValue(text);
    void this.run();
    void this.loadSourceMap(text);
  }

  get cleaned(): string {
    return this.bundleMode ? this.result : this.right.getValue();
  }

  private showError(message: string | null): void {
    clear(this.errorLine);
    if (!message) {
      this.errorLine.style.display = 'none';
      return;
    }
    this.errorLine.style.display = '';
    this.errorLine.append(icon('warning', 12), message);
  }

  private openResult(): void {
    if (this.bundleMode && this.currentModule) {
      const name = basename(this.currentModule.name || this.currentModule.id).replace(/[^\w.-]+/g, '_');
      this.onOpenText(/\.[cm]?[jt]sx?$/.test(name) ? name : `module-${name}.js`, this.right.getValue());
      return;
    }
    this.onOpenText(`${basename(this.file).replace(/\.js$/, '')}.clean.js`, this.cleaned);
  }

  private async run(): Promise<void> {
    const passes = [...this.checks].filter(([, b]) => b.checked).map(([id]) => id);
    const done = busy(this.runBtn, 'Cleaning…');
    const token = ++this.runToken;
    const started = performance.now();
    clear(this.report);
    this.report.append(h('span', { class: 'deobf-stat' }, 'Running passes…'));
    try {
      const res = await api().deobf.run(this.left.getValue(), passes);
      if (token !== this.runToken) return;
      this.result = res.code;
      this.bundle = null;
      if (this.bundleMode) void this.splitBundle();
      else this.right.setValue(res.code);
      this.showError(null);
      clear(this.report);
      const total = res.steps.reduce((n, s) => n + s.changes, 0);
      this.report.append(
        h('span', { class: 'deobf-stat' }, `${total} changes in ${Math.round(performance.now() - started)} ms`),
        ...summarize(res.steps).map(([pass, n]) => h('span', { class: 'pill' }, `${pass} ${n}`)),
        ...res.warnings.slice(0, 5).map((w) => h('span', { class: 'deobf-warn', title: w }, w.length > 80 ? w.slice(0, 80) + '…' : w)),
      );
    } catch (err) {
      if (token !== this.runToken) return;
      clear(this.report);
      this.showError(`Clean up failed: ${errText(err)}`);
      toast(`Clean up failed: ${errText(err)}`, 'error');
    } finally {
      done();
    }
  }

  private async rename(): Promise<void> {
    const done = busy(this.renameBtn, 'Renaming…');
    try {
      const res = await api().deobf.rename(this.result || this.left.getValue());
      this.result = res.code;
      this.bundle = null;
      this.exitBundle();
      this.right.setValue(res.code);
      this.showError(null);
      toast(`Renamed ${res.applied} identifier${res.applied === 1 ? '' : 's'}${res.skipped.length ? `, skipped ${res.skipped.length}` : ''}`);
    } catch (err) {
      this.showError(`Suggest names failed: ${errText(err)}`);
      toast(`Suggest names failed: ${errText(err)}`, 'error');
    } finally {
      done();
    }
  }

  private async splitBundle(): Promise<void> {
    if (this.bundle) {
      this.enterBundle();
      return;
    }
    const done = busy(this.splitBtn, 'Splitting…');
    this.currentModule = null;
    this.enterBundle();
    clear(this.bundleList);
    this.bundleSummary.textContent = '';
    this.bundleList.append(h('div', { class: 'bundle-state' }, h('span', { class: 'spinner' }), 'Looking for bundled modules…'));
    try {
      const res = await api().deobf.bundle(this.result || this.left.getValue());
      this.bundle = res;
      this.showError(null);
      this.bundleFilter.value = '';
      this.currentModule = null;
      this.renderModuleList();
      this.renderLabels();
      const first = res.modules.find((m) => m.id === res.entry) ?? res.modules[0];
      if (first) this.selectModule(first.id);
    } catch (err) {
      clear(this.bundleList);
      this.bundleList.append(h('div', { class: 'bundle-state error' }, icon('warning', 14), `Could not split the bundle: ${errText(err)}`));
      this.showError(`Split bundle failed: ${errText(err)}`);
      toast(`Split bundle failed: ${errText(err)}`, 'error');
    } finally {
      done();
    }
  }

  private enterBundle(): void {
    this.bundleMode = true;
    this.leftHost.style.display = 'none';
    this.bundlePane.style.display = '';
    this.backBtn.style.display = '';
    if (this.currentModule) this.right.setValue(this.currentModule.code);
    this.renderLabels();
  }

  private exitBundle(): void {
    if (!this.bundleMode) return;
    this.bundleMode = false;
    this.leftHost.style.display = '';
    this.bundlePane.style.display = 'none';
    this.backBtn.style.display = 'none';
    this.right.setValue(this.result);
    this.right.setScrollTop(0);
    this.renderLabels();
  }

  private renderLabels(): void {
    clear(this.labels);
    if (!this.bundleMode) {
      this.labels.append(h('span', {}, 'Original'), h('span', {}, 'Cleaned'));
      return;
    }
    const left = h('span', {}, 'Modules');
    const m = this.currentModule;
    if (!m) {
      this.labels.append(left, h('span', {}, 'Module'));
      return;
    }
    const deps = m.deps.length
      ? m.deps.flatMap((d, i) => {
          const known = this.bundle?.modules.some((x) => x.id === d);
          const link = h('button', { class: 'link bundle-dep', disabled: !known, title: known ? `Open module ${d}` : 'Not part of this bundle', onclick: () => this.selectModule(d, true) }, d);
          return i ? [', ', link] : [link];
        })
      : ['nothing'];
    this.labels.append(left, h('span', { class: 'bundle-module-head' }, `Module ${m.id}${m.name && m.name !== m.id ? ` · ${m.name}` : ''} · depends on `, ...deps));
  }

  private renderModuleList(): void {
    clear(this.bundleList);
    const b = this.bundle;
    if (!b) return;
    if (b.kind === 'none' || !b.modules.length) {
      this.bundleSummary.textContent = '';
      this.bundleFilter.style.display = 'none';
      this.bundleList.append(h('div', { class: 'bundle-state' }, icon('package', 16), 'This file is not a webpack or browserify bundle.'));
      return;
    }
    this.bundleFilter.style.display = '';
    const q = this.bundleFilter.value.trim().toLowerCase();
    const shown = q ? b.modules.filter((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.code.toLowerCase().includes(q)) : b.modules;
    this.bundleSummary.textContent = `${KIND_LABEL[b.kind]} · ${q ? `${shown.length} of ` : ''}${b.modules.length} module${b.modules.length === 1 ? '' : 's'}`;
    if (!shown.length) {
      this.bundleList.append(h('div', { class: 'bundle-state' }, `No modules match "${this.bundleFilter.value.trim()}".`));
      return;
    }
    this.bundleList.append(
      h('div', { class: 'bundle-row bundle-head' }, h('span', { class: 'bundle-id' }, 'Id'), h('span', { class: 'bundle-name' }, 'Name'), h('span', { class: 'bundle-size' }, 'Size'), h('span', { class: 'bundle-deps' }, 'Deps')),
      ...shown.map((m) =>
        h(
          'button',
          { class: `bundle-row${this.currentModule?.id === m.id ? ' active' : ''}`, 'data-id': m.id, title: m.name, onclick: () => this.selectModule(m.id) },
          h('span', { class: 'bundle-id' }, m.id),
          h('span', { class: 'bundle-name' }, m.name || '(unnamed)', m.id === b.entry ? h('span', { class: 'bundle-entry' }, 'entry') : null),
          h('span', { class: 'bundle-size' }, formatSize(new TextEncoder().encode(m.code).length)),
          h('span', { class: 'bundle-deps' }, String(m.deps.length)),
        ),
      ),
    );
  }

  private selectModule(id: string, reveal = false): void {
    const m = this.bundle?.modules.find((x) => x.id === id);
    if (!m) return;
    this.currentModule = m;
    if (reveal && this.bundleFilter.value && !this.bundleList.querySelector(`[data-id="${CSS.escape(id)}"]`)) {
      this.bundleFilter.value = '';
      this.renderModuleList();
    }
    this.bundleList.querySelectorAll('.bundle-row.active').forEach((n) => n.classList.remove('active'));
    const row = this.bundleList.querySelector(`[data-id="${CSS.escape(id)}"]`);
    row?.classList.add('active');
    if (reveal) row?.scrollIntoView({ block: 'nearest' });
    this.right.setValue(m.code);
    this.right.setScrollTop(0);
    this.renderLabels();
  }

  private async loadSourceMap(code: string): Promise<void> {
    clear(this.sources);
    try {
      const res = await api().deobf.sourceMap(this.file, code);
      if (!res.sources.length) return;
      this.sources.append(
        h('span', { class: 'muted small' }, `Source map${res.sourceMapUrl && !res.sourceMapUrl.startsWith('data:') ? ` (${res.sourceMapUrl})` : ''}:`),
        ...res.sources.slice(0, 40).map((s) =>
          h('button', { class: 'link', disabled: s.content === null, title: s.content === null ? 'No sourcesContent in the map' : 'Open original source', onclick: () => s.content !== null && this.onOpenText(basename(s.file), s.content) }, basename(s.file)),
        ),
      );
    } catch {
    }
  }
}

function summarize(steps: Array<{ pass: string; changes: number }>): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const s of steps) if (s.changes) m.set(s.pass, (m.get(s.pass) ?? 0) + s.changes);
  return [...m];
}
