import * as monaco from 'monaco-editor';
import type { DebugView } from './debug';
import { quickPick } from './palette';
import { samePath } from './debugState';
import { toast } from './dom';

interface Drawn {
  file: string;
  model: monaco.editor.ITextModel;
  ids: string[];
  lines: number[];
}

export function installDebugGutter(
  editor: monaco.editor.IStandaloneCodeEditor,
  view: DebugView,
  pathOf: (model: monaco.editor.ITextModel) => string | null,
): { refresh(): void; dispose(): void } {
  let drawn: Drawn | null = null;
  const paused = editor.createDecorationsCollection();
  const hover = editor.createDecorationsCollection();
  let hoverLine = 0;

  const current = (): { model: monaco.editor.ITextModel; file: string } | null => {
    const model = editor.getModel();
    if (!model) return null;
    const file = pathOf(model);
    return file ? { model, file } : null;
  };

  const clearDrawn = () => {
    if (drawn && !drawn.model.isDisposed()) drawn.model.deltaDecorations(drawn.ids, []);
    drawn = null;
  };

  const refresh = () => {
    const cur = current();
    if (!cur) {
      clearDrawn();
      paused.clear();
      return;
    }
    if (drawn && drawn.model !== cur.model) clearDrawn();
    const live = view.state !== 'idle';
    const maxLine = cur.model.getLineCount();
    const bps = view.breakpointsFor(cur.file).filter((b) => b.line <= maxLine);
    const decos: monaco.editor.IModelDeltaDecoration[] = bps.map((b) => {
      const classes = ['dbg-glyph'];
      if (!b.enabled) classes.push('disabled');
      else if (b.logMessage) classes.push('log');
      else if (b.condition) classes.push('conditional');
      if (live && b.enabled && !b.verified) classes.push('unverified');
      const what = b.logMessage ? `Log point: ${b.logMessage}` : b.condition ? `Breakpoint when ${b.condition}` : 'Breakpoint';
      const state = !b.enabled ? ' (disabled)' : live && !b.verified ? ' (not bound)' : '';
      return {
        range: new monaco.Range(b.line, 1, b.line, 1),
        options: {
          glyphMarginClassName: classes.join(' '),
          glyphMarginHoverMessage: { value: `${what}${state}. Click to remove.` },
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
          overviewRuler: b.enabled ? { color: '#f7768e', position: monaco.editor.OverviewRulerLane.Left } : undefined,
        },
      };
    });
    const ids = cur.model.deltaDecorations(drawn?.ids ?? [], decos);
    drawn = { file: cur.file, model: cur.model, ids, lines: bps.map((b) => b.line) };

    const at = view.pausedAt;
    if (at && samePath(at.file, cur.file, true) && at.line <= maxLine) {
      paused.set([
        {
          range: new monaco.Range(at.line, 1, at.line, 1),
          options: {
            isWholeLine: true,
            className: 'dbg-paused-line',
            glyphMarginClassName: 'dbg-glyph-paused',
            glyphMarginHoverMessage: { value: 'Paused here' },
            overviewRuler: { color: '#e5b567', position: monaco.editor.OverviewRulerLane.Full },
            stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
          },
        },
      ]);
    } else {
      paused.clear();
    }
    if (hoverLine && bps.some((b) => b.line === hoverLine)) setHover(0);
  };

  const setHover = (line: number) => {
    if (line === hoverLine) return;
    hoverLine = line;
    if (!line) {
      hover.clear();
      return;
    }
    hover.set([{ range: new monaco.Range(line, 1, line, 1), options: { glyphMarginClassName: 'dbg-glyph-hint' } }]);
  };

  const hasTestGlyph = (model: monaco.editor.ITextModel, line: number) =>
    (model.getLineDecorations(line) ?? []).some((d) => d.options.glyphMarginClassName?.startsWith('test-glyph'));

  const hasBreakpoint = (file: string, line: number) => view.breakpointsFor(file).some((b) => b.line === line);

  const toggleAt = (line: number) => {
    const cur = current();
    if (!cur) {
      toast('Breakpoints can only be set in files saved on disk');
      return;
    }
    view.toggleBreakpoint(cur.file, line);
  };

  const editCondition = async (line: number) => {
    const cur = current();
    if (!cur) {
      toast('Breakpoints can only be set in files saved on disk');
      return;
    }
    const existing = view.breakpointsFor(cur.file).find((b) => b.line === line);
    const items = [] as Array<{ label: string; detail?: string; value: string }>;
    if (existing?.condition) items.push({ label: existing.condition, detail: 'Keep the current condition', value: existing.condition });
    if (existing?.condition) items.push({ label: 'Remove condition', detail: 'Always pause on this line', value: '' });
    const value = await quickPick({
      placeholder: `Pause on line ${line} only when this expression is true, e.g. count > 3`,
      items,
      allowCustom: true,
      customLabel: (t) => `Pause when ${t}`,
    });
    if (value === null) return;
    view.setCondition(cur.file, line, value);
    editor.focus();
  };

  const disposables: monaco.IDisposable[] = [];

  disposables.push(
    editor.onMouseDown((e) => {
      if (e.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) return;
      if (!e.event.leftButton) return;
      const line = e.target.position?.lineNumber;
      const model = editor.getModel();
      if (!line || !model) return;
      if (hasTestGlyph(model, line)) return;
      toggleAt(line);
    }),
  );

  disposables.push(
    editor.onMouseMove((e) => {
      const cur = current();
      if (!cur || e.target.type !== monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) {
        setHover(0);
        return;
      }
      const line = e.target.position?.lineNumber ?? 0;
      if (!line || hasBreakpoint(cur.file, line) || hasTestGlyph(cur.model, line)) setHover(0);
      else setHover(line);
    }),
  );

  disposables.push(editor.onMouseLeave(() => setHover(0)));

  disposables.push(
    editor.onDidChangeModel(() => {
      setHover(0);
      refresh();
    }),
  );

  disposables.push(
    editor.onDidChangeModelContent(() => {
      const cur = current();
      if (!cur || !drawn || drawn.model !== cur.model) return;
      const moves: Array<{ from: number; to: number }> = [];
      drawn.ids.forEach((id, i) => {
        const range = cur.model.getDecorationRange(id);
        const from = drawn!.lines[i];
        if (range && range.startLineNumber !== from) moves.push({ from, to: range.startLineNumber });
      });
      if (moves.length) {
        drawn.lines = drawn.ids.map((id, i) => cur.model.getDecorationRange(id)?.startLineNumber ?? drawn!.lines[i]);
        view.relocateBreakpoints(cur.file, moves);
      }
    }),
  );

  disposables.push(
    editor.addAction({
      id: 'kingolo.toggleBreakpoint',
      label: 'Toggle breakpoint',
      keybindings: [monaco.KeyCode.F9],
      contextMenuGroupId: 'debug',
      contextMenuOrder: 1,
      run: (ed) => {
        const line = ed.getPosition()?.lineNumber;
        if (line) toggleAt(line);
      },
    }),
  );

  disposables.push(
    editor.addAction({
      id: 'kingolo.breakpointCondition',
      label: 'Edit breakpoint condition',
      contextMenuGroupId: 'debug',
      contextMenuOrder: 2,
      run: (ed) => {
        const line = ed.getPosition()?.lineNumber;
        if (line) void editCondition(line);
      },
    }),
  );

  const unsubscribe = view.onChange(() => refresh());
  refresh();

  return {
    refresh,
    dispose() {
      unsubscribe();
      for (const d of disposables) d.dispose();
      clearDrawn();
      paused.clear();
      hover.clear();
    },
  };
}
