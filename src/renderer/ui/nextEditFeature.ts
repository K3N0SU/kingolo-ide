import * as monaco from 'monaco-editor';
import { fitColumn } from './inlineReview';
import { composeChanges, predictNextEdits, type PredictedEdit, type TextChange } from '../../shared/nextEdit';
import { toBaseCoords } from './nextEditCoords';

const MAX_CHARS = 400_000;

export function installNextEdit(editor: monaco.editor.IStandaloneCodeEditor, enabled: () => boolean): monaco.IDisposable {
  const ctx = editor.createContextKey<boolean>('kingolo.nextEdit', false);
  const decorations = editor.createDecorationsCollection();
  let changes: TextChange[] = [];
  let lastText = editor.getModel()?.getValue() ?? '';
  let current: PredictedEdit | null = null;
  let applying = false;
  let timer = 0;
  const hint = document.createElement('div');
  hint.className = 'next-edit-hint';
  hint.textContent = 'Tab';
  let hintPos: monaco.IPosition | null = null;
  const widget: monaco.editor.IContentWidget = {
    getId: () => 'kingolo.nextEditHint',
    getDomNode: () => hint,
    getPosition: () => (hintPos ? { position: { lineNumber: hintPos.lineNumber, column: fitColumn(editor, hintPos.lineNumber, 10 + Math.min(60, current?.newText.length ?? 0)) }, preference: [monaco.editor.ContentWidgetPositionPreference.EXACT] } : null),
  };
  editor.addContentWidget(widget);

  const clear = () => {
    current = null;
    ctx.set(false);
    decorations.clear();
    hintPos = null;
    editor.layoutContentWidget(widget);
  };
  const reset = () => {
    changes = [];
    clear();
  };
  const show = () => {
    const model = editor.getModel();
    clear();
    if (!model || !enabled() || !changes.length || model.getValueLength() > MAX_CHARS) return;
    const text = model.getValue();
    const pos = editor.getPosition();
    const preds = predictNextEdits(text, changes, pos ? model.getOffsetAt(pos) : 0, { language: model.getLanguageId(), maxResults: 20 });
    const next = preds[0];
    if (!next) return;
    current = next;
    const start = model.getPositionAt(next.startOffset);
    const end = model.getPositionAt(next.endOffset);
    const range = monaco.Range.fromPositions(start, end);
    const others = preds.slice(1).map((p) => ({ range: monaco.Range.fromPositions(model.getPositionAt(p.startOffset), model.getPositionAt(p.endOffset)), options: { inlineClassName: 'next-edit-more', stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } }));
    decorations.set([
      {
        range,
        options: {
          inlineClassName: next.endOffset > next.startOffset ? 'next-edit-old' : undefined,
          after: { content: next.newText.replace(/\n/g, '⏎ '), inlineClassName: 'next-edit-new' },
          overviewRuler: { color: '#7aa2ff', position: monaco.editor.OverviewRulerLane.Center },
          hoverMessage: { value: `Suggested follow-up edit (${next.reason}). Tab applies it, Esc dismisses.` },
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      },
      ...others,
    ]);
    hintPos = end;
    editor.layoutContentWidget(widget);
    ctx.set(true);
  };

  const subs: monaco.IDisposable[] = [
    editor.onDidChangeModel(() => {
      lastText = editor.getModel()?.getValue() ?? '';
      reset();
    }),
    editor.onDidChangeModelContent((e) => {
      const model = editor.getModel();
      if (!model) return;
      const prev = lastText;
      lastText = model.getValueLength() > MAX_CHARS ? '' : model.getValue();
      if (applying) return;
      if (e.changes.length !== 1 || e.isUndoing || e.isRedoing || !prev) {
        reset();
        return;
      }
      const c = e.changes[0];
      const change: TextChange = { startOffset: c.rangeOffset, endOffset: c.rangeOffset + c.rangeLength, oldText: prev.slice(c.rangeOffset, c.rangeOffset + c.rangeLength), newText: c.text };
      const composed = changes.length === 1 ? composeChanges(changes[0], change) : null;
      changes = [composed ?? change];
      clear();
      clearTimeout(timer);
      timer = window.setTimeout(show, 160);
    }),
    editor.onDidBlurEditorText(() => clear()),
  ];

  editor.addCommand(
    monaco.KeyCode.Tab,
    () => {
      const model = editor.getModel();
      const pred = current;
      if (!model || !pred) return;
      const text = model.getValue();
      const base = toBaseCoords(pred, text, changes);
      const range = monaco.Range.fromPositions(model.getPositionAt(pred.startOffset), model.getPositionAt(pred.endOffset));
      applying = true;
      editor.pushUndoStop();
      editor.executeEdits('kingolo.nextEdit', [{ range, text: pred.newText }]);
      editor.pushUndoStop();
      applying = false;
      const endPos = model.getPositionAt(pred.startOffset + pred.newText.length);
      editor.setPosition(endPos);
      editor.revealPositionInCenterIfOutsideViewport(endPos);
      if (base) changes = [...changes, base];
      else changes = [];
      show();
    },
    'kingolo.nextEdit && !inlineSuggestionVisible && !suggestWidgetVisible && !inSnippetMode',
  );
  editor.addCommand(monaco.KeyCode.Escape, () => reset(), 'kingolo.nextEdit && !suggestWidgetVisible');

  return {
    dispose: () => {
      for (const s of subs) s.dispose();
      editor.removeContentWidget(widget);
      decorations.clear();
      clearTimeout(timer);
    },
  };
}
