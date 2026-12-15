import * as monaco from 'monaco-editor';
import { api, h, icon, toast } from './dom';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface CompletionState {
  enabled: boolean;
  delayMs?: number;
}

export function registerInlineCompletions(state: CompletionState, languageOf: (m: monaco.editor.ITextModel) => string): monaco.IDisposable {
  let seq = 0;
  return monaco.languages.registerInlineCompletionsProvider('*', {
    provideInlineCompletions: async (model, position, _ctx, token) => {
      if (!state.enabled || model.uri.scheme !== 'file') return { items: [] };
      await sleep(state.delayMs ?? 350);
      if (token.isCancellationRequested) return { items: [] };
      const id = ++seq;
      const sub = token.onCancellationRequested(() => api().ai.cancel(id));
      try {
        const last = model.getLineCount();
        const prefix = model.getValueInRange(new monaco.Range(Math.max(1, position.lineNumber - 200), 1, position.lineNumber, position.column));
        const suffix = model.getValueInRange(new monaco.Range(position.lineNumber, position.column, Math.min(last, position.lineNumber + 60), model.getLineMaxColumn(Math.min(last, position.lineNumber + 60))));
        const text = await api().ai.complete(id, { file: model.uri.fsPath, language: languageOf(model), prefix, suffix });
        if (token.isCancellationRequested || !text) return { items: [] };
        return { items: [{ insertText: text, range: new monaco.Range(position.lineNumber, position.column, position.lineNumber, position.column) }] };
      } finally {
        sub.dispose();
      }
    },
    disposeInlineCompletions: () => {},
  });
}

const ENCLOSING = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:public|private|protected|static|async|override|\s)*([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  /^\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/,
  /^\s*func\s+(?:\([^)]*\)\s*)?(\w+)/,
];

const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'function']);

export function enclosingSymbols(model: monaco.editor.ITextModel, line: number): Array<{ name: string; line: number }> {
  const out: Array<{ name: string; line: number }> = [];
  let indent = Infinity;
  for (let l = line; l >= 1 && out.length < 4; l--) {
    const text = model.getLineContent(l);
    if (!text.trim()) continue;
    const ind = text.length - text.trimStart().length;
    if (ind >= indent) continue;
    for (const re of ENCLOSING) {
      const m = re.exec(text);
      if (m && !NOT_NAMES.has(m[1])) {
        out.unshift({ name: m[1], line: l });
        indent = ind;
        break;
      }
    }
    if (ind === 0 && out.length) break;
  }
  return out;
}

export function installInlineEdit(editor: monaco.editor.IStandaloneCodeEditor, languageOf: (m: monaco.editor.ITextModel) => string): void {
  let active: { dispose: () => void } | null = null;

  const run = async () => {
    const model = editor.getModel();
    if (!model) return;
    active?.dispose();
    let sel = editor.getSelection()!;
    if (sel.isEmpty()) sel = new monaco.Selection(sel.startLineNumber, 1, sel.startLineNumber, model.getLineMaxColumn(sel.startLineNumber));
    const range = new monaco.Range(sel.startLineNumber, 1, sel.endLineNumber, model.getLineMaxColumn(sel.endLineNumber));
    const original = model.getValueInRange(range);

    const input = h('input', { class: 'inline-edit-input', placeholder: 'Edit the selection: e.g. "convert to async/await"', spellcheck: 'false' });
    const status = h('span', { class: 'inline-edit-status' });
    const box = h('div', { class: 'inline-edit-box' }, icon('agents', 13), input, status);
    const widgetId = `kingolo.inlineEdit.${Date.now()}`;
    const promptWidget: monaco.editor.IContentWidget = {
      allowEditorOverflow: true,
      getId: () => widgetId,
      getDomNode: () => box,
      getPosition: () => ({ position: { lineNumber: range.startLineNumber, column: 1 }, preference: [monaco.editor.ContentWidgetPositionPreference.ABOVE, monaco.editor.ContentWidgetPositionPreference.BELOW] }),
    };
    editor.addContentWidget(promptWidget);
    let decorations: monaco.editor.IEditorDecorationsCollection | null = null;
    let zoneId: string | null = null;
    let tracker: string[] = [];
    const cleanup = () => {
      editor.removeContentWidget(promptWidget);
      decorations?.clear();
      if (zoneId) editor.changeViewZones((a) => a.removeZone(zoneId!));
      if (tracker.length) model.deltaDecorations(tracker, []);
      active = null;
      editor.focus();
    };
    active = { dispose: cleanup };
    setTimeout(() => input.focus(), 0);

    const finish = (accept: boolean) => {
      const r = tracker.length ? model.getDecorationRange(tracker[0]) : null;
      if (!accept && r) {
        editor.pushUndoStop();
        editor.executeEdits('kingolo-inline-edit', [{ range: r, text: original }]);
        editor.pushUndoStop();
      }
      cleanup();
    };

    input.addEventListener('keydown', async (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
        return;
      }
      if (e.key !== 'Enter' || tracker.length) return;
      e.preventDefault();
      const instruction = input.value.trim();
      if (!instruction) return;
      input.disabled = true;
      status.textContent = 'Generating';
      let replacement: string;
      try {
        replacement = await api().ai.inlineEdit({
          file: model.uri.fsPath,
          language: languageOf(model),
          before: model.getValueInRange(new monaco.Range(Math.max(1, range.startLineNumber - 80), 1, range.startLineNumber, 1)),
          selection: original,
          after: model.getValueInRange(new monaco.Range(range.endLineNumber, model.getLineMaxColumn(range.endLineNumber), Math.min(model.getLineCount(), range.endLineNumber + 40), 1)),
          instruction,
        });
      } catch (err) {
        toast((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
        cleanup();
        return;
      }
      replacement = replacement.replace(/\n$/, '');
      if (replacement === original) {
        status.textContent = 'No change';
        input.disabled = false;
        return;
      }
      editor.pushUndoStop();
      editor.executeEdits('kingolo-inline-edit', [{ range, text: replacement }]);
      editor.pushUndoStop();
      const lines = replacement.split('\n');
      const endLine = range.startLineNumber + lines.length - 1;
      const newRange = new monaco.Range(range.startLineNumber, 1, endLine, model.getLineMaxColumn(endLine));
      tracker = model.deltaDecorations([], [{ range: newRange, options: { stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } }]);
      decorations = editor.createDecorationsCollection([{ range: newRange, options: { isWholeLine: true, className: 'inline-edit-added', linesDecorationsClassName: 'inline-edit-added-gutter' } }]);
      const removed = h('div', { class: 'inline-edit-removed' }, ...original.split('\n').map((l) => h('div', { class: 'inline-edit-removed-line' }, l || ' ')));
      editor.changeViewZones((a) => {
        zoneId = a.addZone({ afterLineNumber: range.startLineNumber - 1, heightInLines: original.split('\n').length, domNode: removed });
      });
      clearChildren(box);
      box.append(
        icon('diff', 13),
        h('span', { class: 'inline-edit-label' }, instruction),
        h('button', { class: 'btn primary small', onclick: () => finish(true) }, icon('check', 11), 'Accept'),
        h('button', { class: 'btn ghost small', onclick: () => finish(false) }, 'Reject'),
        h('span', { class: 'muted small' }, 'Esc rejects'),
      );
      editor.layoutContentWidget(promptWidget);
      editor.focus();
    });

    const keySub = editor.onKeyDown((e) => {
      if (!tracker.length) return;
      if (e.keyCode === monaco.KeyCode.Escape) {
        e.preventDefault();
        finish(false);
        keySub.dispose();
      }
    });
  };

  editor.addAction({ id: 'kingolo.inlineEdit', label: 'Edit selection with AI', keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyK], run: () => void run() });
}

function clearChildren(el: HTMLElement): void {
  while (el.firstChild) el.firstChild.remove();
}
