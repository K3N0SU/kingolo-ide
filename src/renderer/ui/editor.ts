import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import type { LspDiagnostic } from '../../shared/api';
import { api, basename, clear, h, icon, toast } from './dom';

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    if (label === 'json') return new JsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker();
    if (label === 'typescript' || label === 'javascript') return new TsWorker();
    return new EditorWorker();
  },
};

monaco.editor.defineTheme('clickscript', {
  base: 'vs-dark',
  inherit: true,
  rules: [
    { token: 'comment', foreground: '5c6880', fontStyle: 'italic' },
    { token: 'keyword', foreground: 'c792ea' },
    { token: 'string', foreground: 'a5d6a7' },
    { token: 'number', foreground: 'f7a26b' },
    { token: 'type', foreground: '7fdbca' },
    { token: 'identifier', foreground: 'd5dbe7' },
    { token: 'delimiter', foreground: '8a93a6' },
  ],
  colors: {
    'editor.background': '#10141c',
    'editor.foreground': '#d5dbe7',
    'editorLineNumber.foreground': '#3a4356',
    'editorLineNumber.activeForeground': '#8a93a6',
    'editor.lineHighlightBackground': '#161b25',
    'editor.lineHighlightBorder': '#00000000',
    'editor.selectionBackground': '#2b3a5a',
    'editorCursor.foreground': '#7aa2ff',
    'editorIndentGuide.background1': '#1c2230',
    'editorWhitespace.foreground': '#262d3b',
    'editorGutter.background': '#10141c',
    'scrollbarSlider.background': '#2a314080',
    'editorWidget.background': '#151a24',
    'editorWidget.border': '#232a38',
    'diffEditor.insertedTextBackground': '#5fd38d22',
    'diffEditor.removedTextBackground': '#f7768e22',
    'diffEditor.insertedLineBackground': '#5fd38d12',
    'diffEditor.removedLineBackground': '#f7768e12',
  },
});

const LANGS: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  json: 'json', md: 'markdown', css: 'css', scss: 'scss', html: 'html', java: 'java', kt: 'kotlin', kts: 'kotlin',
  gradle: 'groovy', py: 'python', rs: 'rust', go: 'go', yml: 'yaml', yaml: 'yaml', toml: 'ini', xml: 'xml',
  sh: 'shell', ps1: 'powershell', bat: 'bat', c: 'c', h: 'c', cpp: 'cpp', cs: 'csharp', sql: 'sql',
};

export function languageFor(file: string): string {
  const ext = file.split('.').pop()?.toLowerCase() ?? '';
  return LANGS[ext] ?? 'plaintext';
}

const LSP_LANGS = ['typescript', 'javascript', 'java'];

interface FileTab {
  kind: 'file';
  key: string;
  path: string;
  model: monaco.editor.ITextModel;
  savedVersion: number;
  view?: monaco.editor.ICodeEditorViewState | null;
  lsp: boolean;
}

interface DiffTab {
  kind: 'diff';
  key: string;
  title: string;
  path: string;
  original: monaco.editor.ITextModel;
  modified: monaco.editor.ITextModel;
}

interface ViewTab {
  kind: 'view';
  key: string;
  title: string;
  icon: string;
  el: HTMLElement;
}

type Tab = FileTab | DiffTab | ViewTab;

const pathKey = (p: string) => p.replace(/\//g, '\\').toLowerCase();

export class EditorArea {
  readonly el: HTMLElement;
  private readonly tabsEl: HTMLElement;
  private readonly host: HTMLElement;
  private readonly diffHost: HTMLElement;
  private readonly viewHost: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly editor: monaco.editor.IStandaloneCodeEditor;
  private readonly diffEditor: monaco.editor.IStandaloneDiffEditor;
  private tabs: Tab[] = [];
  private active: Tab | null = null;
  private changeTimers = new Map<string, number>();
  lspState: 'off' | 'starting' | 'ready' = 'off';
  onActiveChange: (path: string | null, line?: number, col?: number) => void = () => {};
  onLspState: (state: string) => void = () => {};

  constructor() {
    this.tabsEl = h('div', { class: 'tabs' });
    this.host = h('div', { class: 'editor-host' });
    this.diffHost = h('div', { class: 'editor-host' });
    this.viewHost = h('div', { class: 'editor-host view-host' });
    this.empty = h(
      'div',
      { class: 'editor-empty' },
      h('div', { class: 'empty-mark' }, icon('agents', 40)),
      h('div', { class: 'empty-title' }, 'ClickScript'),
      h('div', { class: 'empty-sub' }, 'Open a file from the explorer, or describe a job in the Agents panel.'),
      h(
        'div',
        { class: 'kbd-row' },
        h('kbd', {}, 'Ctrl'), '+', h('kbd', {}, 'P'), h('span', {}, 'open file'),
        h('kbd', {}, 'Ctrl'), '+', h('kbd', {}, 'Shift'), '+', h('kbd', {}, 'P'), h('span', {}, 'commands'),
      ),
    );
    this.el = h('div', { class: 'editor-area' }, this.tabsEl, h('div', { class: 'editor-stack' }, this.host, this.diffHost, this.viewHost, this.empty));
    const shared: monaco.editor.IEditorOptions = {
      automaticLayout: true,
      fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: true,
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      padding: { top: 10 },
    };
    this.editor = monaco.editor.create(this.host, {
      ...shared,
      theme: 'clickscript',
      minimap: { enabled: true, scale: 1, renderCharacters: false },
      cursorBlinking: 'smooth',
      renderLineHighlight: 'all',
      bracketPairColorization: { enabled: true },
      guides: { indentation: true },
    });
    this.diffEditor = monaco.editor.createDiffEditor(this.diffHost, { ...shared, theme: 'clickscript', readOnly: true, renderSideBySide: true, minimap: { enabled: false } });
    this.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void this.save());
    this.editor.onDidChangeCursorPosition((e) => this.onActiveChange(this.active?.kind === 'file' ? this.active.path : null, e.position.lineNumber, e.position.column));
    this.setupLsp();
    this.render();
  }

  private setupLsp(): void {
    const off = { completionItems: false, hovers: false, diagnostics: false, definitions: false, references: false, signatureHelp: false, codeActions: false, inlayHints: false, documentHighlights: true, documentSymbols: true, rename: false, documentRangeFormattingEdits: true, onTypeFormattingEdits: true };
    const disableBuiltIn = () => {
      monaco.typescript.typescriptDefaults.setModeConfiguration(off);
      monaco.typescript.javascriptDefaults.setModeConfiguration(off);
    };
    const pos = (m: monaco.editor.ITextModel, p: monaco.Position) => [m.uri.fsPath, p.lineNumber - 1, p.column - 1] as const;
    const isLsp = (m: monaco.editor.ITextModel) => this.tabs.some((t) => t.kind === 'file' && t.model === m && t.lsp);

    for (const lang of LSP_LANGS) {
      monaco.languages.registerHoverProvider(lang, {
        provideHover: async (model, position) => {
          if (!isLsp(model)) return null;
          const text = await api().lsp.hover(...pos(model, position));
          return text ? { contents: [{ value: text }] } : null;
        },
      });
      monaco.languages.registerCompletionItemProvider(lang, {
        triggerCharacters: ['.', '"', "'", '/', '@', '<'],
        provideCompletionItems: async (model, position) => {
          if (!isLsp(model)) return { suggestions: [] };
          const word = model.getWordUntilPosition(position);
          const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
          const items = await api().lsp.completion(...pos(model, position));
          return {
            suggestions: items.map((i) => ({
              label: i.label,
              kind: lspKindToMonaco(i.kind),
              detail: i.detail,
              insertText: i.insertText ?? i.label,
              range,
            })),
          };
        },
      });
      monaco.languages.registerDefinitionProvider(lang, {
        provideDefinition: async (model, position) => {
          if (!isLsp(model)) return null;
          const defs = await api().lsp.definition(...pos(model, position));
          return defs.map((d) => ({ uri: monaco.Uri.file(d.file), range: new monaco.Range(d.line + 1, d.character + 1, d.line + 1, d.character + 1) }));
        },
      });
    }
    monaco.editor.registerEditorOpener({
      openCodeEditor: (_source, resource, selectionOrPosition) => {
        const line = selectionOrPosition && 'startLineNumber' in selectionOrPosition ? selectionOrPosition.startLineNumber : selectionOrPosition?.lineNumber;
        void this.open(resource.fsPath, line);
        return true;
      },
    });
    api().lsp.onDiagnostics((file, diags) => {
      const tab = this.tabs.find((t): t is FileTab => t.kind === 'file' && pathKey(t.path) === pathKey(file));
      if (!tab) return;
      monaco.editor.setModelMarkers(tab.model, 'lsp', diags.map(toMarker));
      if (this.lspState !== 'ready') this.setLspState('ready');
    });
    this.disableBuiltIn = disableBuiltIn;
  }

  private disableBuiltIn: () => void = () => {};

  private setLspState(s: EditorArea['lspState']): void {
    this.lspState = s;
    this.onLspState(s);
  }

  async open(file: string, line?: number): Promise<void> {
    let tab = this.tabs.find((t): t is FileTab => t.kind === 'file' && pathKey(t.path) === pathKey(file));
    if (!tab) {
      let text: string;
      try {
        text = await api().fs.readFile(file);
      } catch (err) {
        toast(`Cannot open ${basename(file)}: ${(err as Error).message}`, 'error');
        return;
      }
      const uri = monaco.Uri.file(file);
      const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(text, languageFor(file), uri);
      if (model.getValue() !== text) model.setValue(text);
      const newTab: FileTab = { kind: 'file', key: `file:${pathKey(file)}`, path: file, model, savedVersion: model.getAlternativeVersionId(), lsp: false };
      tab = newTab;
      model.onDidChangeContent(() => {
        this.renderTabs();
        if (!newTab.lsp) return;
        clearTimeout(this.changeTimers.get(newTab.key));
        this.changeTimers.set(newTab.key, window.setTimeout(() => void api().lsp.change(file, model.getValue()), 200));
      });
      this.tabs.push(tab);
      const lang = languageFor(file);
      if (LSP_LANGS.includes(lang)) {
        if (this.lspState === 'off') this.setLspState('starting');
        void api()
          .lsp.open(file, lang, text)
          .then((ok) => {
            newTab.lsp = ok;
            if (ok) {
              this.disableBuiltIn();
              if (this.lspState !== 'ready') this.setLspState('ready');
            } else if (this.lspState === 'starting') this.setLspState('off');
          });
      }
    }
    this.activate(tab);
    if (line) {
      this.editor.revealLineInCenter(line);
      this.editor.setPosition({ lineNumber: line, column: 1 });
    }
    this.editor.focus();
  }

  openDiff(file: string, original: string, modified: string, title = `${basename(file)} (diff)`): void {
    const key = `diff:${pathKey(file)}`;
    const old = this.tabs.find((t) => t.key === key);
    if (old) this.closeTab(old, true);
    const lang = languageFor(file);
    const tab: DiffTab = {
      kind: 'diff',
      key,
      title,
      path: file,
      original: monaco.editor.createModel(original, lang),
      modified: monaco.editor.createModel(modified, lang),
    };
    this.tabs.push(tab);
    this.activate(tab);
  }

  openView(key: string, title: string, ico: string, el: HTMLElement): void {
    let tab = this.tabs.find((t) => t.key === key) as ViewTab | undefined;
    if (tab) tab.el = el;
    else {
      tab = { kind: 'view', key, title, icon: ico, el };
      this.tabs.push(tab);
    }
    this.activate(tab);
  }

  closeView(key: string): void {
    const tab = this.tabs.find((t) => t.key === key);
    if (tab) this.closeTab(tab, true);
  }

  async save(): Promise<void> {
    const f = this.active;
    if (f?.kind !== 'file') return;
    try {
      await api().fs.writeFile(f.path, f.model.getValue());
      f.savedVersion = f.model.getAlternativeVersionId();
      this.renderTabs();
      toast(`Saved ${basename(f.path)}`);
    } catch (err) {
      toast(`Save failed: ${(err as Error).message}`, 'error');
    }
  }

  async refreshFromDisk(): Promise<void> {
    for (const f of this.tabs) {
      if (f.kind !== 'file' || f.model.getAlternativeVersionId() !== f.savedVersion) continue;
      try {
        const text = await api().fs.readFile(f.path);
        if (text !== f.model.getValue()) {
          f.model.setValue(text);
          f.savedVersion = f.model.getAlternativeVersionId();
        }
      } catch {
      }
    }
    this.renderTabs();
  }

  get activePath(): string | null {
    return this.active?.kind === 'file' ? this.active.path : null;
  }

  private activate(tab: Tab): void {
    if (this.active?.kind === 'file') this.active.view = this.editor.saveViewState();
    this.active = tab;
    if (tab.kind === 'file') {
      this.editor.setModel(tab.model);
      if (tab.view) this.editor.restoreViewState(tab.view);
      const pos = this.editor.getPosition();
      this.onActiveChange(tab.path, pos?.lineNumber, pos?.column);
    } else if (tab.kind === 'diff') {
      this.diffEditor.setModel({ original: tab.original, modified: tab.modified });
      this.onActiveChange(null);
    } else {
      this.viewHost.replaceChildren(tab.el);
      this.onActiveChange(null);
    }
    this.render();
  }

  private closeTab(tab: Tab, force = false): void {
    if (tab.kind === 'file' && !force) {
      const dirty = tab.model.getAlternativeVersionId() !== tab.savedVersion;
      if (dirty && !confirm(`${basename(tab.path)} has unsaved changes. Close anyway?`)) return;
    }
    const idx = this.tabs.indexOf(tab);
    this.tabs.splice(idx, 1);
    if (tab.kind === 'file') {
      if (tab.lsp) void api().lsp.close(tab.path);
      tab.model.dispose();
    } else if (tab.kind === 'diff') {
      if (this.active === tab) this.diffEditor.setModel(null);
      tab.original.dispose();
      tab.modified.dispose();
    }
    if (this.active === tab) {
      this.active = null;
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
      if (next) this.activate(next);
      else {
        this.editor.setModel(null);
        this.onActiveChange(null);
      }
    }
    this.render();
  }

  private render(): void {
    const kind = this.active?.kind;
    this.host.style.visibility = kind === 'file' ? 'visible' : 'hidden';
    this.diffHost.style.visibility = kind === 'diff' ? 'visible' : 'hidden';
    this.viewHost.style.display = kind === 'view' ? 'block' : 'none';
    this.empty.style.display = kind ? 'none' : 'flex';
    this.renderTabs();
  }

  private renderTabs(): void {
    clear(this.tabsEl);
    for (const t of this.tabs) {
      const dirty = t.kind === 'file' && t.model.getAlternativeVersionId() !== t.savedVersion;
      const label = t.kind === 'file' ? basename(t.path) : t.title;
      const lead =
        t.kind === 'file'
          ? h('span', { class: `file-dot lang-${languageFor(t.path)}` })
          : h('span', { class: 'tab-icon' }, icon(t.kind === 'diff' ? 'diff' : t.icon, 13));
      this.tabsEl.append(
        h(
          'div',
          { class: `tab${t === this.active ? ' active' : ''}${dirty ? ' dirty' : ''}`, title: t.kind === 'view' ? t.title : t.path, onclick: () => this.activate(t) },
          lead,
          h('span', { class: 'tab-name' }, label),
          h(
            'button',
            {
              class: 'tab-close',
              title: 'Close',
              onclick: (e: Event) => {
                e.stopPropagation();
                this.closeTab(t);
              },
            },
            icon('close', 12),
          ),
        ),
      );
    }
  }
}

function toMarker(d: LspDiagnostic): monaco.editor.IMarkerData {
  const sev = [monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Error, monaco.MarkerSeverity.Warning, monaco.MarkerSeverity.Info, monaco.MarkerSeverity.Hint][d.severity ?? 1];
  return {
    severity: sev,
    message: d.message,
    code: d.code === undefined ? undefined : String(d.code),
    startLineNumber: d.range.start.line + 1,
    startColumn: d.range.start.character + 1,
    endLineNumber: d.range.end.line + 1,
    endColumn: d.range.end.character + 1,
    source: 'lsp',
  };
}

function lspKindToMonaco(kind?: number): monaco.languages.CompletionItemKind {
  const k = monaco.languages.CompletionItemKind;
  const map: Record<number, monaco.languages.CompletionItemKind> = {
    1: k.Text, 2: k.Method, 3: k.Function, 4: k.Constructor, 5: k.Field, 6: k.Variable, 7: k.Class, 8: k.Interface, 9: k.Module,
    10: k.Property, 11: k.Unit, 12: k.Value, 13: k.Enum, 14: k.Keyword, 15: k.Snippet, 16: k.Color, 17: k.File, 18: k.Reference,
    19: k.Folder, 20: k.EnumMember, 21: k.Constant, 22: k.Struct, 23: k.Event, 24: k.Operator, 25: k.TypeParameter,
  };
  return map[kind ?? 1] ?? k.Text;
}
