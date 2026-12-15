import * as monaco from 'monaco-editor';
import { api, basename, clear, h, icon, toast } from './dom';

const PASSES: Array<{ id: string; label: string; title: string }> = [
  { id: 'normalize', label: 'Normalize', title: 'Hex and unicode escapes, !0/!1, computed members, sequence splitting' },
  { id: 'stringArray', label: 'String arrays', title: 'Decode obfuscator.io string arrays, rotation and base64/rc4 decoders' },
  { id: 'proxyFunctions', label: 'Proxy functions', title: 'Inline trivial wrapper functions' },
  { id: 'constantFold', label: 'Constant folding', title: 'Fold literal arithmetic and string concatenation, inline constant proxy objects' },
  { id: 'deadCode', label: 'Dead code', title: 'Remove opaque predicates and unreachable code, flatten switch dispatchers' },
  { id: 'beautify', label: 'Beautify', title: 'Reprint with readable formatting' },
];

const errText = (err: unknown) => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export class DeobfView {
  readonly el: HTMLElement;
  private readonly left: monaco.editor.IStandaloneCodeEditor;
  private readonly right: monaco.editor.IStandaloneCodeEditor;
  private readonly checks = new Map<string, HTMLInputElement>();
  private readonly report: HTMLElement;
  private readonly sources: HTMLElement;
  private readonly runBtn: HTMLButtonElement;
  private readonly renameBtn: HTMLButtonElement;
  onOpenText: (title: string, text: string) => void = () => {};

  constructor(private file: string, source: string) {
    const leftHost = h('div', { class: 'deobf-editor' });
    const rightHost = h('div', { class: 'deobf-editor' });
    this.report = h('div', { class: 'deobf-report' });
    this.sources = h('div', { class: 'deobf-sources' });
    this.runBtn = h('button', { class: 'btn primary small', onclick: () => void this.run() }, icon('play', 11), 'Clean up');
    this.renameBtn = h('button', { class: 'btn ghost small', title: 'The model suggests names; Babel scope analysis applies them so shadowed bindings stay correct', onclick: () => void this.rename() }, icon('agents', 12), 'Suggest names');
    const toggles = PASSES.map((p) => {
      const box = h('input', { type: 'checkbox' }) as HTMLInputElement;
      box.checked = true;
      this.checks.set(p.id, box);
      return h('label', { class: 'check-row compact', title: p.title }, box, p.label);
    });
    this.el = h(
      'div',
      { class: 'deobf' },
      h(
        'div',
        { class: 'deobf-toolbar' },
        h('span', { class: 'deobf-title' }, icon('layers', 14), `Deobfuscate ${basename(file)}`),
        h('div', { class: 'deobf-passes' }, ...toggles),
        h('div', { class: 'grow' }),
        this.renameBtn,
        h('button', { class: 'btn ghost small', onclick: () => this.onOpenText(`${basename(file).replace(/\.js$/, '')}.clean.js`, this.right.getValue()) }, icon('file', 12), 'Open result'),
        this.runBtn,
      ),
      h('div', { class: 'deobf-labels' }, h('span', {}, 'Original'), h('span', {}, 'Cleaned')),
      h('div', { class: 'deobf-split' }, leftHost, rightHost),
      h('div', { class: 'deobf-foot' }, this.report, this.sources),
    );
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
    this.left = monaco.editor.create(leftHost, { ...opts, value: source });
    this.right = monaco.editor.create(rightHost, { ...opts, value: '', readOnly: true, wordWrap: 'off' });
    void this.run();
    void this.loadSourceMap(source);
  }

  setSource(file: string, text: string): void {
    this.file = file;
    this.left.setValue(text);
    void this.run();
    void this.loadSourceMap(text);
  }

  get cleaned(): string {
    return this.right.getValue();
  }

  private async run(): Promise<void> {
    const passes = [...this.checks].filter(([, b]) => b.checked).map(([id]) => id);
    this.runBtn.disabled = true;
    const started = performance.now();
    try {
      const res = await api().deobf.run(this.left.getValue(), passes);
      this.right.setValue(res.code);
      clear(this.report);
      const total = res.steps.reduce((n, s) => n + s.changes, 0);
      this.report.append(
        h('span', { class: 'deobf-stat' }, `${total} changes in ${Math.round(performance.now() - started)} ms`),
        ...summarize(res.steps).map(([pass, n]) => h('span', { class: 'pill' }, `${pass} ${n}`)),
        ...res.warnings.slice(0, 5).map((w) => h('span', { class: 'deobf-warn', title: w }, w.length > 80 ? w.slice(0, 80) + '…' : w)),
      );
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      this.runBtn.disabled = false;
    }
  }

  private async rename(): Promise<void> {
    this.renameBtn.disabled = true;
    try {
      const res = await api().deobf.rename(this.right.getValue() || this.left.getValue());
      this.right.setValue(res.code);
      toast(`Renamed ${res.applied} identifier${res.applied === 1 ? '' : 's'}${res.skipped.length ? `, skipped ${res.skipped.length}` : ''}`);
    } catch (err) {
      toast(errText(err), 'error');
    } finally {
      this.renameBtn.disabled = false;
    }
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
