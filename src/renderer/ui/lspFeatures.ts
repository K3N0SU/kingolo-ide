import * as monaco from 'monaco-editor';
import type { FileEdits, LspDiagnostic, Range0 } from '../../shared/api';
import { api, toast } from './dom';

export interface LspFeatureHost {
  isLsp(model: monaco.editor.ITextModel): boolean;
  applyFileEdits(edits: FileEdits[]): Promise<void>;
  inlayHints(): boolean;
}

const toRange = (r: Range0) => new monaco.Range(r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1);
const fromRange = (r: monaco.IRange): Range0 => ({ start: { line: r.startLineNumber - 1, character: r.startColumn - 1 }, end: { line: r.endLineNumber - 1, character: r.endColumn - 1 } });
const pos = (m: monaco.editor.ITextModel, p: monaco.IPosition) => [m.uri.fsPath, p.lineNumber - 1, p.column - 1] as const;

const SYMBOL_KINDS: Record<number, monaco.languages.SymbolKind> = {
  1: monaco.languages.SymbolKind.File,
  2: monaco.languages.SymbolKind.Module,
  3: monaco.languages.SymbolKind.Namespace,
  4: monaco.languages.SymbolKind.Package,
  5: monaco.languages.SymbolKind.Class,
  6: monaco.languages.SymbolKind.Method,
  7: monaco.languages.SymbolKind.Property,
  8: monaco.languages.SymbolKind.Field,
  9: monaco.languages.SymbolKind.Constructor,
  10: monaco.languages.SymbolKind.Enum,
  11: monaco.languages.SymbolKind.Interface,
  12: monaco.languages.SymbolKind.Function,
  13: monaco.languages.SymbolKind.Variable,
  14: monaco.languages.SymbolKind.Constant,
  22: monaco.languages.SymbolKind.EnumMember,
  23: monaco.languages.SymbolKind.Struct,
  26: monaco.languages.SymbolKind.TypeParameter,
};

export function symbolKind(k: number): monaco.languages.SymbolKind {
  return SYMBOL_KINDS[k] ?? monaco.languages.SymbolKind.Variable;
}

function markerToDiag(m: monaco.editor.IMarkerData): LspDiagnostic {
  return {
    severity: m.severity === monaco.MarkerSeverity.Error ? 1 : m.severity === monaco.MarkerSeverity.Warning ? 2 : m.severity === monaco.MarkerSeverity.Info ? 3 : 4,
    message: m.message,
    code: typeof m.code === 'object' ? m.code?.value : m.code,
    range: fromRange(m),
  };
}

export function installLspFeatures(langs: string[], host: LspFeatureHost): monaco.IDisposable {
  const subs: monaco.IDisposable[] = [];
  const hintsChanged = new monaco.Emitter<void>();
  subs.push(
    monaco.editor.registerCommand('kingolo.applyCodeAction', async (_acc, file: string, raw: unknown, edits: FileEdits[]) => {
      try {
        const all = edits.length ? edits : await api().lsp.resolveCodeAction(file, raw);
        if (!all.length) return toast('That fix has no edits to apply');
        await host.applyFileEdits(all);
      } catch (err) {
        toast(`Could not apply the fix: ${(err as Error).message}`, 'error');
      }
    }),
  );
  for (const lang of langs) {
    subs.push(
      monaco.languages.registerCodeActionProvider(
        lang,
        {
          provideCodeActions: async (model, range, context) => {
            if (!host.isLsp(model)) return { actions: [], dispose: () => {} };
            const diags = context.markers.map(markerToDiag);
            const only = context.only ? [context.only] : undefined;
            const actions = await api().lsp.codeActions(model.uri.fsPath, fromRange(range), diags, only);
            return {
              actions: actions.map((a) => ({
                title: a.title,
                kind: a.kind ?? 'quickfix',
                isPreferred: a.isPreferred,
                diagnostics: a.kind?.startsWith('quickfix') ? context.markers : undefined,
                command: { id: 'kingolo.applyCodeAction', title: a.title, arguments: [model.uri.fsPath, a.raw, a.edits] },
              })),
              dispose: () => {},
            };
          },
        },
        { providedCodeActionKinds: ['quickfix', 'refactor', 'source.organizeImports', 'source.fixAll', 'source.removeUnusedImports', 'source.sortImports'] },
      ),
      monaco.languages.registerSignatureHelpProvider(lang, {
        signatureHelpTriggerCharacters: ['(', ','],
        signatureHelpRetriggerCharacters: [','],
        provideSignatureHelp: async (model, position) => {
          if (!host.isLsp(model)) return null;
          const sh = await api().lsp.signatureHelp(...pos(model, position));
          if (!sh || !sh.signatures.length) return null;
          return {
            value: {
              signatures: sh.signatures.map((s) => ({ label: s.label, documentation: s.documentation, parameters: s.parameters.map((p) => ({ label: p.label, documentation: p.documentation })) })),
              activeSignature: sh.activeSignature,
              activeParameter: sh.activeParameter,
            },
            dispose: () => {},
          };
        },
      }),
      monaco.languages.registerDocumentFormattingEditProvider(lang, {
        displayName: 'Language server',
        provideDocumentFormattingEdits: async (model, options) => {
          if (!host.isLsp(model)) return [];
          const edits = await api().lsp.format(model.uri.fsPath, options.tabSize, options.insertSpaces);
          return edits.map((e) => ({ range: toRange(e.range), text: e.newText }));
        },
      }),
      monaco.languages.registerDocumentHighlightProvider(lang, {
        provideDocumentHighlights: async (model, position) => {
          if (!host.isLsp(model)) return [];
          const hl = await api().lsp.highlights(...pos(model, position));
          return hl.map((x) => ({ range: toRange(x.range), kind: x.kind === 3 ? monaco.languages.DocumentHighlightKind.Write : x.kind === 2 ? monaco.languages.DocumentHighlightKind.Read : monaco.languages.DocumentHighlightKind.Text }));
        },
      }),
      monaco.languages.registerImplementationProvider(lang, {
        provideImplementation: async (model, position) => {
          if (!host.isLsp(model)) return [];
          const locs = await api().lsp.locations('implementation', ...pos(model, position));
          return locs.map((l) => ({ uri: monaco.Uri.file(l.file), range: toRange(l.range) }));
        },
      }),
      monaco.languages.registerTypeDefinitionProvider(lang, {
        provideTypeDefinition: async (model, position) => {
          if (!host.isLsp(model)) return [];
          const locs = await api().lsp.locations('typeDefinition', ...pos(model, position));
          return locs.map((l) => ({ uri: monaco.Uri.file(l.file), range: toRange(l.range) }));
        },
      }),
      monaco.languages.registerReferenceProvider(lang, {
        provideReferences: async (model, position) => {
          if (!host.isLsp(model)) return [];
          const refs = await api().lsp.references(...pos(model, position));
          return refs.map((r) => ({ uri: monaco.Uri.file(r.file), range: toRange(r.range) }));
        },
      }),
      monaco.languages.registerInlayHintsProvider(lang, {
        onDidChangeInlayHints: hintsChanged.event,
        provideInlayHints: async (model, range) => {
          if (!host.inlayHints() || !host.isLsp(model)) return { hints: [], dispose: () => {} };
          const hints = await api().lsp.inlayHints(model.uri.fsPath, fromRange(range));
          return {
            hints: hints.map((x) => ({
              label: x.label,
              position: { lineNumber: x.line + 1, column: x.character + 1 },
              kind: x.kind === 1 ? monaco.languages.InlayHintKind.Type : monaco.languages.InlayHintKind.Parameter,
              paddingLeft: x.paddingLeft,
              paddingRight: x.paddingRight,
            })),
            dispose: () => {},
          };
        },
      }),
      monaco.languages.registerDocumentSymbolProvider(lang, {
        displayName: 'Language server',
        provideDocumentSymbols: async (model) => {
          if (!host.isLsp(model)) return [];
          const syms = await api().lsp.documentSymbols(model.uri.fsPath);
          return syms.map((s) => ({ name: s.name, detail: s.detail ?? '', kind: symbolKind(s.kind), tags: [], range: toRange(s.range), selectionRange: toRange(s.range) }));
        },
      }),
    );
  }
  return {
    dispose: () => {
      for (const s of subs) s.dispose();
      hintsChanged.dispose();
    },
  };
}
