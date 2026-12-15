import * as monaco from 'monaco-editor';
import type { CallItem } from '../../shared/api';
import { api, basename, clear, h, icon } from './dom';
import { enclosingSymbols } from './editorFeatures';
import './code-views.css';

type Open = (file: string, line: number) => void;

const KIND_NAMES: Record<number, string> = { 2: 'module', 3: 'namespace', 5: 'class', 6: 'method', 7: 'property', 8: 'field', 9: 'constructor', 10: 'enum', 11: 'interface', 12: 'function', 13: 'variable', 14: 'constant', 22: 'member', 23: 'struct', 26: 'type' };
const KIND_CLASS: Record<number, string> = { 5: 'k-class', 11: 'k-class', 23: 'k-class', 10: 'k-class', 6: 'k-fn', 9: 'k-fn', 12: 'k-fn', 7: 'k-prop', 8: 'k-prop', 13: 'k-var', 14: 'k-var', 22: 'k-prop' };

export function kindName(k: number): string {
  return KIND_NAMES[k] ?? 'symbol';
}

function kindBadge(k: number): HTMLElement {
  const n = kindName(k);
  return h('span', { class: `sym-kind ${KIND_CLASS[k] ?? 'k-var'}`, title: n }, n[0].toUpperCase());
}

interface OutlineEntry {
  name: string;
  kind: number;
  detail?: string;
  line: number;
  endLine: number;
  depth: number;
}

export class OutlineView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly filter: HTMLInputElement;
  private readonly sub: HTMLElement;
  private entries: OutlineEntry[] = [];
  private file: string | null = null;
  private seq = 0;
  private cursorLine = 0;
  onOpen: Open = () => {};

  constructor() {
    this.filter = h('input', { class: 'input search-input', placeholder: 'Filter symbols', spellcheck: 'false' });
    this.filter.addEventListener('input', () => this.render());
    this.sub = h('div', { class: 'cv-sub muted small' });
    this.body = h('div', { class: 'cv-body' });
    this.el = h(
      'div',
      { class: 'side-view cv-view' },
      h('div', { class: 'side-header' }, 'Outline', h('span', { class: 'side-actions' }, h('button', { class: 'icon-btn', title: 'Refresh outline', onclick: () => void this.refresh() }, icon('refresh', 13)))),
      h('div', { class: 'search-box' }, this.filter),
      this.sub,
      this.body,
    );
    this.render();
  }

  async update(file: string | null, model: monaco.editor.ITextModel | null, lsp: boolean): Promise<void> {
    this.file = file;
    const id = ++this.seq;
    if (!file || !model) {
      this.entries = [];
      this.render();
      return;
    }
    this.sub.textContent = basename(file);
    this.body.replaceChildren(h('div', { class: 'cv-state' }, h('span', { class: 'spinner' }), 'Reading symbols'));
    let entries: OutlineEntry[] = [];
    try {
      if (lsp) {
        const syms = await api().lsp.documentSymbols(file);
        entries = syms.map((s) => ({ name: s.name, kind: s.kind, detail: s.detail, line: s.range.start.line + 1, endLine: s.range.end.line + 1, depth: s.depth }));
      }
      if (!entries.length) {
        const lines = model.getLineCount();
        const seen = new Set<string>();
        for (let l = 1; l <= lines; l++) {
          for (const [depth, s] of enclosingSymbols(model, l).entries()) {
            const key = `${s.name}:${s.line}`;
            if (seen.has(key)) continue;
            seen.add(key);
            entries.push({ name: s.name, kind: /^[A-Z]/.test(s.name) ? 5 : 12, line: s.line, endLine: s.line, depth });
          }
        }
        entries.sort((a, b) => a.line - b.line);
      }
    } catch (err) {
      if (id !== this.seq) return;
      this.body.replaceChildren(h('div', { class: 'cv-state error' }, icon('warning', 13), `Could not read symbols: ${(err as Error).message}`));
      return;
    }
    if (id !== this.seq) return;
    this.entries = entries;
    this.render();
  }

  refresh(): Promise<void> {
    const model = this.file ? monaco.editor.getModel(monaco.Uri.file(this.file)) : null;
    return this.update(this.file, model, true);
  }

  setCursor(line: number): void {
    this.cursorLine = line;
    let best: HTMLElement | null = null;
    for (const row of this.body.querySelectorAll<HTMLElement>('.cv-row')) {
      const a = Number(row.dataset.line);
      const b = Number(row.dataset.end);
      row.classList.remove('current');
      if (a <= line && line <= Math.max(a, b)) best = row;
    }
    best?.classList.add('current');
  }

  private render(): void {
    clear(this.body);
    if (!this.file) {
      this.sub.textContent = '';
      this.body.append(h('div', { class: 'cv-state' }, 'Open a file to see its classes, functions and fields.'));
      return;
    }
    const q = this.filter.value.trim().toLowerCase();
    const list = q ? this.entries.filter((e) => e.name.toLowerCase().includes(q)) : this.entries;
    if (!list.length) {
      this.body.append(h('div', { class: 'cv-state' }, q ? `No symbols match "${this.filter.value.trim()}"` : 'No symbols found in this file.'));
      return;
    }
    for (const e of list) {
      const row = h(
        'div',
        { class: 'cv-row', title: `${kindName(e.kind)} ${e.name}, line ${e.line}`, onclick: () => this.onOpen(this.file!, e.line) },
        kindBadge(e.kind),
        h('span', { class: 'cv-name' }, e.name),
        e.detail ? h('span', { class: 'cv-detail' }, e.detail) : null,
        h('span', { class: 'cv-line' }, String(e.line)),
      );
      row.dataset.line = String(e.line);
      row.dataset.end = String(e.endLine);
      row.style.paddingLeft = `${12 + (q ? 0 : e.depth) * 14}px`;
      this.body.append(row);
    }
    this.setCursor(this.cursorLine);
  }
}

export class CallHierarchyView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly title: HTMLElement;
  private readonly dirBtns: Record<'incoming' | 'outgoing', HTMLButtonElement>;
  private direction: 'incoming' | 'outgoing' = 'incoming';
  private last: { file: string; line: number; ch: number } | null = null;
  onOpen: Open = () => {};
  rel: (f: string) => string = (f) => f;

  constructor() {
    this.dirBtns = {
      incoming: h('button', { class: 'seg-btn', title: 'Who calls this', onclick: () => this.setDirection('incoming') }, 'Callers'),
      outgoing: h('button', { class: 'seg-btn', title: 'What this calls', onclick: () => this.setDirection('outgoing') }, 'Callees'),
    };
    this.title = h('span', { class: 'cv-title' });
    this.body = h('div', { class: 'cv-body tree' });
    this.el = h('div', { class: 'list-panel cv-calls' }, h('div', { class: 'list-toolbar' }, h('div', { class: 'seg' }, this.dirBtns.incoming, this.dirBtns.outgoing), this.title), this.body);
    this.setDirection('incoming', false);
    this.body.append(h('div', { class: 'cv-state' }, 'Put the cursor on a function and press Ctrl+Alt+H to see who calls it and what it calls.'));
  }

  setDirection(d: 'incoming' | 'outgoing', reload = true): void {
    this.direction = d;
    this.dirBtns.incoming.classList.toggle('active', d === 'incoming');
    this.dirBtns.outgoing.classList.toggle('active', d === 'outgoing');
    if (reload && this.last) void this.show(this.last.file, this.last.line, this.last.ch);
  }

  async show(file: string, line: number, ch: number): Promise<void> {
    this.last = { file, line, ch };
    this.body.replaceChildren(h('div', { class: 'cv-state' }, h('span', { class: 'spinner' }), 'Looking up calls'));
    try {
      const res = await api().lsp.callHierarchy(file, line, ch, this.direction);
      clear(this.body);
      if (!res.root) {
        this.title.textContent = '';
        this.body.append(h('div', { class: 'cv-state' }, 'No function or method at the cursor, or no language server for this file.'));
        return;
      }
      this.title.textContent = `${this.direction === 'incoming' ? 'Callers of' : 'Calls made by'} ${/[\\/]/.test(res.root.name) ? basename(res.root.name) : res.root.name}`;
      const rootRow = this.row(res.root, 0, null);
      this.body.append(rootRow.el);
      rootRow.fill(res.calls);
    } catch (err) {
      this.body.replaceChildren(h('div', { class: 'cv-state error' }, icon('warning', 13), `Call hierarchy failed: ${(err as Error).message}`));
    }
  }

  private row(item: CallItem, depth: number, count: number | null): { el: HTMLElement; fill: (calls: Array<{ item: CallItem }>) => void } {
    const kids = h('div', { class: 'cv-kids' });
    const twist = h('span', { class: 'cv-twist' }, icon('chevron', 10));
    let loaded = false;
    let open = false;
    const fill = (calls: Array<{ item: CallItem }>) => {
      loaded = true;
      open = true;
      twist.classList.add('open');
      clear(kids);
      if (!calls.length) kids.append(h('div', { class: 'cv-none', style: { paddingLeft: `${32 + (depth + 1) * 16}px` } }, this.direction === 'incoming' ? 'No callers found' : 'No calls found'));
      for (const c of calls) kids.append(this.row(c.item, depth + 1, null).el);
    };
    const toggle = async () => {
      if (open) {
        open = false;
        twist.classList.remove('open');
        kids.style.display = 'none';
        return;
      }
      kids.style.display = '';
      if (!loaded) {
        kids.replaceChildren(h('div', { class: 'cv-none', style: { paddingLeft: `${32 + (depth + 1) * 16}px` } }, h('span', { class: 'spinner' }), 'Loading'));
        try {
          fill(await api().lsp.callsFor(item, this.direction));
        } catch (err) {
          kids.replaceChildren(h('div', { class: 'cv-none error', style: { paddingLeft: `${32 + (depth + 1) * 16}px` } }, (err as Error).message));
        }
      } else {
        open = true;
        twist.classList.add('open');
      }
    };
    twist.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggle();
    });
    const head = h(
      'div',
      { class: 'cv-row', style: { paddingLeft: `${8 + depth * 16}px` }, title: `${this.rel(item.file)}:${item.selectionRange.start.line + 1}`, onclick: () => this.onOpen(item.file, item.selectionRange.start.line + 1), ondblclick: () => void toggle() },
      twist,
      kindBadge(item.kind),
      h('span', { class: 'cv-name' }, /[\\/]/.test(item.name) ? `${basename(item.name)} (top level)` : item.name),
      h('span', { class: 'cv-detail' }, `${basename(item.file)}:${item.selectionRange.start.line + 1}`),
      count === null ? null : h('span', { class: 'count' }, String(count)),
    );
    return { el: h('div', {}, head, kids), fill };
  }
}
