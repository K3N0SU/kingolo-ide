import * as monaco from 'monaco-editor';
import { api, basename, clear, h, icon } from './dom';

type Open = (file: string, line: number) => void;

function group<T>(list: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of list) m.set(key(x), [...(m.get(key(x)) ?? []), x]);
  return m;
}

function fileHead(file: string, count: number, rel: (f: string) => string): HTMLElement {
  return h('div', { class: 'list-file', title: file }, icon('file', 12), h('span', { class: 'name' }, basename(file)), h('span', { class: 'muted small' }, rel(file)), h('span', { class: 'count' }, String(count)));
}

export class ProblemsView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  onOpen: Open = () => {};
  onCount: (errors: number, warnings: number) => void = () => {};
  rel: (f: string) => string = (f) => f;

  constructor() {
    this.body = h('div', { class: 'list-body' });
    this.el = h('div', { class: 'list-panel' }, this.body);
    monaco.editor.onDidChangeMarkers(() => this.render());
    this.render();
  }

  render(): void {
    const markers = monaco.editor.getModelMarkers({}).filter((m) => m.resource.scheme === 'file');
    const errors = markers.filter((m) => m.severity === monaco.MarkerSeverity.Error).length;
    const warnings = markers.filter((m) => m.severity === monaco.MarkerSeverity.Warning).length;
    this.onCount(errors, warnings);
    clear(this.body);
    if (!markers.length) {
      this.body.append(h('div', { class: 'log-empty pad' }, 'No problems in open files.'));
      return;
    }
    for (const [file, list] of group(markers, (m) => m.resource.fsPath)) {
      this.body.append(fileHead(file, list.length, this.rel));
      for (const m of list.sort((a, b) => b.severity - a.severity || a.startLineNumber - b.startLineNumber)) {
        const sev = m.severity === monaco.MarkerSeverity.Error ? 'error' : m.severity === monaco.MarkerSeverity.Warning ? 'warning' : 'info';
        this.body.append(
          h('div', { class: `list-row problem ${sev}`, onclick: () => this.onOpen(file, m.startLineNumber) }, h('span', { class: `sev-dot ${sev}` }), h('span', { class: 'list-text' }, m.message), h('span', { class: 'muted small' }, `${m.source ?? ''} [${m.startLineNumber}, ${m.startColumn}]`)),
        );
      }
    }
  }
}

export class TodoView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  onOpen: Open = () => {};
  rel: (f: string) => string = (f) => f;

  constructor() {
    this.body = h('div', { class: 'list-body' });
    this.el = h('div', { class: 'list-panel' }, h('div', { class: 'list-toolbar' }, h('button', { class: 'btn ghost small', onclick: () => void this.refresh() }, icon('refresh', 12), 'Rescan')), this.body);
  }

  async refresh(): Promise<number> {
    clear(this.body);
    const hits = await api().search('\\b(TODO|FIXME|HACK|XXX)\\b', { regex: true, caseSensitive: true });
    if (!hits.length) this.body.append(h('div', { class: 'log-empty pad' }, 'No TODO, FIXME, HACK or XXX markers in the workspace.'));
    for (const [file, list] of group(hits, (x) => x.path)) {
      this.body.append(fileHead(file, list.length, this.rel));
      for (const hit of list) {
        const tag = /\b(TODO|FIXME|HACK|XXX)\b/.exec(hit.preview)?.[1] ?? 'TODO';
        this.body.append(h('div', { class: 'list-row', onclick: () => this.onOpen(file, hit.line) }, h('span', { class: `todo-tag ${tag.toLowerCase()}` }, tag), h('span', { class: 'list-text mono' }, hit.preview.trim()), h('span', { class: 'muted small' }, `${hit.line}`)));
      }
    }
    return hits.length;
  }
}

export class UsagesView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly title: HTMLElement;
  onOpen: Open = () => {};
  rel: (f: string) => string = (f) => f;

  constructor() {
    this.body = h('div', { class: 'list-body' });
    this.title = h('span', { class: 'muted small' }, 'Use Find usages (Shift+F12 or Alt+F7) in the editor.');
    this.el = h('div', { class: 'list-panel' }, h('div', { class: 'list-toolbar' }, this.title), this.body);
  }

  async show(symbol: string, refs: Array<{ file: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } }>): Promise<void> {
    clear(this.body);
    this.title.textContent = `${refs.length} usage${refs.length === 1 ? '' : 's'} of ${symbol}`;
    const cache = new Map<string, string[]>();
    for (const [file, list] of group(refs, (r) => r.file)) {
      this.body.append(fileHead(file, list.length, this.rel));
      if (!cache.has(file)) cache.set(file, (await api().fs.readFile(file).catch(() => '')).split('\n'));
      const lines = cache.get(file)!;
      for (const r of list.sort((a, b) => a.range.start.line - b.range.start.line)) {
        const text = lines[r.range.start.line] ?? '';
        const a = r.range.start.character;
        const b = r.range.start.line === r.range.end.line ? r.range.end.character : text.length;
        this.body.append(
          h(
            'div',
            { class: 'list-row', onclick: () => this.onOpen(file, r.range.start.line + 1) },
            h('span', { class: 'muted small ln' }, String(r.range.start.line + 1)),
            h('span', { class: 'list-text mono' }, text.slice(0, a).trimStart(), h('mark', {}, text.slice(a, b)), text.slice(b)),
          ),
        );
      }
    }
  }
}
