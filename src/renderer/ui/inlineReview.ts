import * as monaco from 'monaco-editor';
import type { DiffHunk } from '../../shared/types';
import { h, icon } from './dom';
import { layoutHunk } from './hunkBlocks';
import './editor-extra.css';

export interface ReviewFile {
  hunks: DiffHunk[];
  onDisk: boolean;
}

export type HunkDecision = 'keep' | 'reject';

export function fitColumn(editor: monaco.editor.ICodeEditor, line: number, reserveChars: number): number {
  const model = editor.getModel();
  if (!model) return 1;
  const charW = editor.getOption(monaco.editor.EditorOption.fontInfo).typicalHalfwidthCharacterWidth || 8;
  const firstVisible = Math.floor(editor.getScrollLeft() / charW) + 1;
  const visibleCols = Math.floor(editor.getLayoutInfo().contentWidth / charW);
  const lastFit = firstVisible + Math.max(1, visibleCols - reserveChars);
  return Math.max(1, Math.min(model.getLineMaxColumn(line), lastFit));
}

export class InlineReview {
  private zones: string[] = [];
  private widgets: monaco.editor.IContentWidget[] = [];
  private readonly decos: monaco.editor.IEditorDecorationsCollection;
  private file: ReviewFile | null = null;
  onDecide: (hunkId: string, decision: HunkDecision | null) => void = () => {};
  decided: (hunkId: string) => HunkDecision | undefined = () => undefined;

  constructor(private readonly editor: monaco.editor.IStandaloneCodeEditor) {
    this.decos = editor.createDecorationsCollection();
    const relayout = () => {
      for (const w of this.widgets) editor.layoutContentWidget(w);
    };
    editor.onDidLayoutChange(relayout);
    editor.onDidScrollChange((e) => {
      if (e.scrollLeftChanged) relayout();
    });
  }

  get anchors(): number[] {
    const out: number[] = [];
    for (const hk of this.file?.hunks ?? []) {
      const l = layoutHunk(hk.header, hk.lines, this.file!.onDisk);
      if (l && !this.decided(hk.id)) out.push(l.anchorLine);
    }
    return out;
  }

  show(file: ReviewFile | null): void {
    this.clear();
    this.file = file;
    const model = this.editor.getModel();
    if (!file || !model) return;
    const max = model.getLineCount();
    const decos: monaco.editor.IModelDeltaDecoration[] = [];
    const zones: monaco.editor.IViewZone[] = [];
    for (const hk of file.hunks) {
      const layout = layoutHunk(hk.header, hk.lines, file.onDisk);
      if (!layout) continue;
      const decision = this.decided(hk.id);
      const markCls = file.onDisk ? 'ir-added' : 'ir-removed';
      if (!decision) {
        for (const ln of layout.marked) if (ln >= 1 && ln <= max) decos.push({ range: new monaco.Range(ln, 1, ln, 1), options: { isWholeLine: true, className: markCls, linesDecorationsClassName: `${markCls}-gutter` } });
        for (const z of layout.zones) {
          const dom = h('div', { class: file.onDisk ? 'ir-zone removed' : 'ir-zone added' }, ...z.lines.map((t) => h('div', { class: 'ir-zone-line' }, t || ' ')));
          zones.push({ afterLineNumber: Math.min(z.afterLine, max), heightInLines: z.lines.length, domNode: dom });
        }
      }
      const bar = h(
        'div',
        { class: `ir-bar${decision ? ` decided ${decision}` : ''}` },
        decision
          ? h('span', {}, decision === 'keep' ? 'Kept' : 'Rejected')
          : h('span', { class: 'ir-count' }, `+${hk.added} -${hk.removed}`),
        decision
          ? h('button', { class: 'ir-btn', title: 'Undo this decision', onclick: () => this.onDecide(hk.id, null) }, 'Undo')
          : h('button', { class: 'ir-btn reject', title: 'Reject this change (Ctrl+Alt+Backspace)', onclick: () => this.onDecide(hk.id, 'reject') }, icon('close', 11), 'Reject'),
        decision ? null : h('button', { class: 'ir-btn keep', title: 'Keep this change (Ctrl+Alt+Enter)', onclick: () => this.onDecide(hk.id, 'keep') }, icon('check', 11), 'Keep'),
      );
      const line = Math.min(Math.max(1, layout.anchorLine), max);
      const widget: monaco.editor.IContentWidget = {
        getId: () => `kingolo.ir.${hk.id}`,
        getDomNode: () => bar,
        getPosition: () => ({ position: { lineNumber: line, column: fitColumn(this.editor, line, decision ? 16 : 26) }, preference: [monaco.editor.ContentWidgetPositionPreference.EXACT] }),
        allowEditorOverflow: false,
      };
      this.widgets.push(widget);
      this.editor.addContentWidget(widget);
    }
    this.decos.set(decos);
    this.editor.changeViewZones((acc) => {
      for (const z of zones) this.zones.push(acc.addZone(z));
    });
  }

  hunkAt(line: number): string | null {
    if (!this.file) return null;
    let best: { id: string; dist: number } | null = null;
    for (const hk of this.file.hunks) {
      if (this.decided(hk.id)) continue;
      const l = layoutHunk(hk.header, hk.lines, this.file.onDisk);
      if (!l) continue;
      const lines = [l.anchorLine, ...l.marked, ...l.zones.map((z) => z.afterLine)];
      const dist = Math.min(...lines.map((x) => Math.abs(x - line)));
      if (!best || dist < best.dist) best = { id: hk.id, dist };
    }
    return best && best.dist <= 3 ? best.id : null;
  }

  clear(): void {
    this.decos.clear();
    const ids = this.zones;
    this.zones = [];
    this.editor.changeViewZones((acc) => {
      for (const id of ids) acc.removeZone(id);
    });
    for (const w of this.widgets) this.editor.removeContentWidget(w);
    this.widgets = [];
    this.file = null;
  }
}
