import * as monaco from 'monaco-editor';
import type { HexRowInfo } from '../../shared/api';
import { api, basename, clear, h, icon, toast } from './dom';
import {
  HEX_ROW_BYTES,
  describeClassVersion,
  formatSize,
  fromVirtualScroll,
  hexByte,
  hexOffset,
  pagesForRange,
  parseOffset,
  printableChar,
  rowForOffset,
  scrollTopForRow,
  spacerHeight,
  toVirtualScroll,
  totalRows,
  visibleRowRange,
} from './binaryUtil';
import './binary.css';

export { isBinaryPath, isClassFile } from './binaryUtil';

const ROW_HEIGHT = 20;
const PAGE_ROWS = 512;

const errText = (err: unknown) => String((err as Error)?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export class HexView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly status: HTMLElement;
  private readonly sizeLabel: HTMLElement;
  private readonly gotoInput: HTMLInputElement;
  private readonly gotoError: HTMLElement;
  private scroller: HTMLElement | null = null;
  private spacer: HTMLElement | null = null;
  private windowEl: HTMLElement | null = null;
  private size = 0;
  private rows = 0;
  private readonly pages = new Map<number, HexRowInfo[]>();
  private readonly pending = new Set<number>();
  private failed = false;
  private hovered = -1;
  private selected = -1;
  private frame = 0;
  private resizeObs: ResizeObserver | null = null;

  constructor(private readonly file: string) {
    this.sizeLabel = h('span', { class: 'hex-size' }, h('span', { class: 'spinner small' }));
    this.gotoInput = h('input', { class: 'input hex-goto-input', placeholder: '0x1f0 or 496', spellcheck: 'false', disabled: true }) as HTMLInputElement;
    this.gotoError = h('span', { class: 'hex-goto-error' });
    this.gotoInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.goto();
    });
    this.gotoInput.addEventListener('input', () => (this.gotoError.textContent = ''));
    this.body = h('div', { class: 'hex-body' }, h('div', { class: 'hex-state' }, h('span', { class: 'spinner' }), 'Reading file…'));
    this.status = h('div', { class: 'hex-status' }, 'Hover a byte to inspect it');
    this.el = h(
      'div',
      { class: 'hex-view' },
      h(
        'div',
        { class: 'hex-header' },
        h('span', { class: 'hex-title' }, icon('binary', 14), basename(file)),
        this.sizeLabel,
        h('div', { class: 'grow' }),
        h('label', { class: 'hex-goto' }, 'Go to offset', this.gotoInput),
        h('button', { class: 'btn ghost small', onclick: () => this.goto() }, 'Go'),
        this.gotoError,
      ),
      this.body,
      this.status,
    );
    void this.load();
  }

  dispose(): void {
    this.resizeObs?.disconnect();
    cancelAnimationFrame(this.frame);
  }

  private async load(): Promise<void> {
    try {
      const info = await api().deobf.binaryInfo(this.file);
      this.size = info.size;
      this.rows = totalRows(info.size);
      this.sizeLabel.textContent = `${formatSize(info.size)} (${info.size.toLocaleString()} bytes)`;
      clear(this.body);
      if (info.size === 0) {
        this.body.append(h('div', { class: 'hex-state' }, icon('file', 18), 'This file is empty.'));
        this.status.textContent = '';
        return;
      }
      this.gotoInput.disabled = false;
      this.buildGrid();
    } catch (err) {
      this.sizeLabel.textContent = '';
      clear(this.body);
      this.body.append(h('div', { class: 'hex-state error' }, icon('warning', 16), `Could not read ${basename(this.file)}: ${errText(err)}`));
      this.status.textContent = '';
    }
  }

  private buildGrid(): void {
    const cols = [h('span', { class: 'hex-off' }, 'Offset')];
    const head = h('div', { class: 'hex-row hex-colhead' }, ...cols, this.groupHead(0), this.groupHead(8), h('span', { class: 'hex-ascii' }, 'ASCII'));
    this.spacer = h('div', { class: 'hex-spacer' });
    this.windowEl = h('div', { class: 'hex-window' });
    this.scroller = h('div', { class: 'hex-scroller' }, this.spacer, this.windowEl);
    this.scroller.addEventListener('scroll', () => this.schedule());
    this.windowEl.addEventListener('mouseover', (e) => this.onHover(e));
    this.windowEl.addEventListener('mouseleave', () => this.setHover(-1));
    this.windowEl.addEventListener('click', (e) => {
      const off = this.offsetFromEvent(e);
      if (off >= 0) this.select(off);
    });
    this.body.append(head, this.scroller);
    this.resizeObs = new ResizeObserver(() => this.schedule());
    this.resizeObs.observe(this.scroller);
    this.schedule();
  }

  private groupHead(base: number): HTMLElement {
    const g = h('span', { class: 'hex-group' });
    for (let i = 0; i < 8; i++) g.append(h('span', { class: 'hex-b' }, hexByte(base + i)));
    return g;
  }

  private get contentPx(): number {
    return this.rows * ROW_HEIGHT;
  }

  private schedule(): void {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.render());
  }

  private render(): void {
    const sc = this.scroller;
    const win = this.windowEl;
    const spacer = this.spacer;
    if (!sc || !win || !spacer) return;
    const viewport = sc.clientHeight;
    const spacerPx = spacerHeight(this.contentPx);
    spacer.style.height = `${spacerPx}px`;
    const virtual = toVirtualScroll(sc.scrollTop, viewport, this.contentPx, spacerPx);
    const { start, end } = visibleRowRange(virtual, viewport, ROW_HEIGHT, this.rows);
    win.style.transform = `translateY(${sc.scrollTop}px)`;
    win.style.height = `${viewport}px`;
    clear(win);
    const missing = pagesForRange(start, end, PAGE_ROWS).filter((p) => !this.pages.has(p));
    for (let r = start; r < end; r++) {
      const row = this.rowAt(r);
      const el = this.renderRow(r, row);
      el.style.top = `${r * ROW_HEIGHT - virtual}px`;
      win.append(el);
    }
    for (const p of missing) void this.fetchPage(p);
  }

  private rowAt(r: number): HexRowInfo | null {
    const page = this.pages.get(Math.floor(r / PAGE_ROWS));
    return page ? page[r % PAGE_ROWS] ?? null : null;
  }

  private renderRow(r: number, row: HexRowInfo | null): HTMLElement {
    const base = r * HEX_ROW_BYTES;
    const groups = [h('span', { class: 'hex-group' }), h('span', { class: 'hex-group' })];
    const ascii = h('span', { class: 'hex-ascii' });
    const count = Math.min(HEX_ROW_BYTES, this.size - base);
    for (let i = 0; i < HEX_ROW_BYTES; i++) {
      const off = base + i;
      const g = groups[i < 8 ? 0 : 1];
      if (i >= count) {
        g.append(h('span', { class: 'hex-b blank' }));
        continue;
      }
      const b = row?.bytes[i];
      const cls = this.byteClass(off);
      if (b === undefined) {
        g.append(h('span', { class: 'hex-b loading' }, '··'));
        ascii.append(h('span', { class: 'hex-c loading' }, ' '));
        continue;
      }
      g.append(h('span', { class: `hex-b${b === 0 ? ' zero' : ''}${cls}`, 'data-off': off }, hexByte(b)));
      ascii.append(h('span', { class: `hex-c${b >= 0x20 && b < 0x7f ? '' : ' np'}${cls}`, 'data-off': off }, printableChar(b)));
    }
    return h('div', { class: 'hex-row' }, h('span', { class: 'hex-off' }, hexOffset(base)), groups[0], groups[1], ascii);
  }

  private byteClass(off: number): string {
    return `${off === this.hovered ? ' hover' : ''}${off === this.selected ? ' sel' : ''}`;
  }

  private async fetchPage(p: number): Promise<void> {
    if (this.pending.has(p) || this.pages.has(p)) return;
    this.pending.add(p);
    try {
      const rows = await api().deobf.hex(this.file, p * PAGE_ROWS, PAGE_ROWS);
      this.pages.set(p, rows);
      if (this.pages.size > 64) {
        const first = this.pages.keys().next().value;
        if (first !== undefined && first !== p) this.pages.delete(first);
      }
      this.schedule();
    } catch (err) {
      this.status.textContent = `Could not read bytes at ${hexOffset(p * PAGE_ROWS * HEX_ROW_BYTES)}: ${errText(err)}`;
      this.status.classList.add('error');
      if (!this.failed) toast(`Hex view: ${errText(err)}`, 'error');
      this.failed = true;
    } finally {
      this.pending.delete(p);
    }
  }

  private offsetFromEvent(e: Event): number {
    const t = (e.target as HTMLElement | null)?.closest?.('[data-off]') as HTMLElement | null;
    return t ? Number(t.dataset.off) : -1;
  }

  private onHover(e: MouseEvent): void {
    const off = this.offsetFromEvent(e);
    if (off >= 0) this.setHover(off);
  }

  private setHover(off: number): void {
    if (off === this.hovered) return;
    this.toggleClass(this.hovered, 'hover', false);
    this.hovered = off;
    this.toggleClass(off, 'hover', true);
    this.updateStatus();
  }

  private select(off: number): void {
    this.toggleClass(this.selected, 'sel', false);
    this.selected = off;
    this.toggleClass(off, 'sel', true);
    this.updateStatus();
  }

  private toggleClass(off: number, cls: string, on: boolean): void {
    if (off < 0 || !this.windowEl) return;
    this.windowEl.querySelectorAll(`[data-off="${off}"]`).forEach((n) => n.classList.toggle(cls, on));
  }

  private byteAt(off: number): number | undefined {
    return this.rowAt(rowForOffset(off))?.bytes[off % HEX_ROW_BYTES];
  }

  private describe(off: number, label: string): string {
    const b = this.byteAt(off);
    const pos = `${label} 0x${hexOffset(off)} (${off.toLocaleString()})`;
    if (b === undefined) return pos;
    const ch = b >= 0x20 && b < 0x7f ? `'${String.fromCharCode(b)}'` : 'non-printable';
    return `${pos} · byte 0x${hexByte(b)} · ${b} · ${ch}`;
  }

  private updateStatus(): void {
    this.status.classList.remove('error');
    const parts: string[] = [];
    if (this.hovered >= 0) parts.push(this.describe(this.hovered, 'Offset'));
    if (this.selected >= 0 && this.selected !== this.hovered) parts.push(this.describe(this.selected, 'Selected'));
    this.status.textContent = parts.join('   |   ') || 'Hover a byte to inspect it';
  }

  private goto(): void {
    const raw = this.gotoInput.value;
    const off = parseOffset(raw);
    if (off === null) {
      this.gotoError.textContent = 'Enter a hex offset like 0x1f0 or a decimal number';
      return;
    }
    if (off >= this.size) {
      this.gotoError.textContent = `Offset is past the end of the file (${formatSize(this.size)})`;
      return;
    }
    this.gotoError.textContent = '';
    this.scrollToOffset(off);
    this.select(off);
  }

  scrollToOffset(off: number): void {
    const sc = this.scroller;
    if (!sc) return;
    const viewport = sc.clientHeight;
    const virtual = scrollTopForRow(rowForOffset(off), ROW_HEIGHT, viewport);
    sc.scrollTop = fromVirtualScroll(virtual, viewport, this.contentPx, spacerHeight(this.contentPx));
    this.render();
  }
}

let bytecodeLanguageReady = false;

function ensureBytecodeLanguage(): void {
  if (bytecodeLanguageReady) return;
  bytecodeLanguageReady = true;
  monaco.languages.register({ id: 'jvm-bytecode' });
  monaco.languages.setMonarchTokensProvider('jvm-bytecode', {
    keywords: ['public', 'private', 'protected', 'static', 'final', 'abstract', 'synchronized', 'native', 'class', 'interface', 'enum', 'extends', 'implements', 'throws', 'void', 'int', 'long', 'float', 'double', 'boolean', 'byte', 'char', 'short', 'transient', 'volatile', 'strictfp', 'default'],
    tokenizer: {
      root: [
        [/\/\/.*$/, 'comment'],
        [/^\s*\d+:/, 'number'],
        [/^\s*(Code|LineNumberTable|Exception table|Compiled from)\b.*$/, 'type'],
        [/#\d+/, 'variable'],
        [/"([^"\\]|\\.)*"/, 'string'],
        [/\b-?\d+(\.\d+)?\b/, 'number'],
        [/[a-zA-Z_$][\w$]*/, { cases: { '@keywords': 'keyword', '[a-z][a-z0-9_]*': 'identifier', '@default': 'type' } }],
      ],
    },
  });
}

type JcvTab = 'bytecode' | 'decompiled' | 'hex';

export class JavaClassView {
  readonly el: HTMLElement;
  private readonly header: HTMLElement;
  private readonly tabBar: HTMLElement;
  private readonly content: HTMLElement;
  private readonly tabButtons = new Map<JcvTab, HTMLButtonElement>();
  private readonly panes = new Map<JcvTab, HTMLElement>();
  private readonly editors: monaco.editor.IStandaloneCodeEditor[] = [];
  private data: { name: string; superName: string | null; version: string; disassembly: string; decompiled: string | null } | null = null;
  private hex: HexView | null = null;

  constructor(private readonly file: string) {
    this.header = h('div', { class: 'jcv-header' }, h('span', { class: 'jcv-title' }, icon('coffee', 14), basename(file)));
    this.tabBar = h('div', { class: 'jcv-tabs' });
    this.content = h('div', { class: 'jcv-content' }, h('div', { class: 'jcv-state' }, h('span', { class: 'spinner' }), 'Reading class file…'));
    this.el = h('div', { class: 'jcv' }, this.header, this.tabBar, this.content);
    void this.load();
  }

  dispose(): void {
    for (const e of this.editors) e.dispose();
    this.hex?.dispose();
  }

  private async load(): Promise<void> {
    try {
      const data = await api().deobf.javaClass(this.file);
      this.data = data;
      this.renderHeader();
      this.renderTabs();
      clear(this.content);
      this.show(data.decompiled !== null ? 'decompiled' : 'bytecode');
    } catch (err) {
      clear(this.content);
      this.content.append(
        h(
          'div',
          { class: 'jcv-state error' },
          icon('warning', 16),
          `Not a valid class file: ${errText(err)}`,
          h('button', { class: 'btn ghost small', onclick: () => this.show('hex') }, icon('binary', 12), 'View bytes'),
        ),
      );
    }
  }

  private renderHeader(): void {
    const d = this.data!;
    const dotted = (s: string) => s.replace(/\//g, '.');
    clear(this.header);
    this.header.append(
      h('span', { class: 'jcv-title' }, icon('coffee', 14), dotted(d.name)),
      ...(d.superName ? [h('span', { class: 'jcv-meta' }, 'extends ', h('code', {}, dotted(d.superName)))] : []),
      h('span', { class: 'jcv-meta jcv-version' }, describeClassVersion(d.version)),
      h('div', { class: 'grow' }),
      h('span', { class: 'jcv-meta faint' }, basename(this.file)),
    );
  }

  private renderTabs(): void {
    const d = this.data!;
    const noDecompiler = 'No decompiler found. Put cfr.jar or a Procyon jar in a "tools" folder in the workspace, or set KINGOLO_DECOMPILER to its path, then reopen this file.';
    const defs: Array<[JcvTab, string, string, string | null]> = [
      ['bytecode', 'Bytecode', 'log', null],
      ['decompiled', 'Decompiled', 'file', d.decompiled === null ? noDecompiler : null],
      ['hex', 'Hex', 'binary', null],
    ];
    clear(this.tabBar);
    for (const [id, label, ic, disabledReason] of defs) {
      const btn = h('button', { class: 'jcv-tab', title: disabledReason ?? undefined, disabled: disabledReason !== null, onclick: () => this.show(id) }, icon(ic, 12), label) as HTMLButtonElement;
      this.tabButtons.set(id, btn);
      this.tabBar.append(disabledReason ? h('span', { class: 'jcv-tab-wrap', title: disabledReason }, btn) : btn);
    }
  }

  private show(tab: JcvTab): void {
    for (const [id, b] of this.tabButtons) b.classList.toggle('active', id === tab);
    for (const [id, p] of this.panes) p.style.display = id === tab ? '' : 'none';
    if (!this.content.querySelector('.jcv-pane')) {
      for (const n of [...this.content.children]) if (!n.classList.contains('jcv-pane')) n.remove();
    }
    if (this.panes.has(tab)) return;
    const pane = h('div', { class: 'jcv-pane' });
    this.panes.set(tab, pane);
    this.content.append(pane);
    if (tab === 'hex') {
      this.hex = new HexView(this.file);
      pane.append(this.hex.el);
      return;
    }
    const d = this.data;
    if (!d) return;
    if (tab === 'bytecode') ensureBytecodeLanguage();
    this.editors.push(
      monaco.editor.create(pane, {
        value: tab === 'bytecode' ? d.disassembly : d.decompiled ?? '',
        language: tab === 'bytecode' ? 'jvm-bytecode' : 'java',
        readOnly: true,
        automaticLayout: true,
        fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
        fontSize: 12.5,
        lineHeight: 19,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        padding: { top: 8 },
      }),
    );
  }
}
