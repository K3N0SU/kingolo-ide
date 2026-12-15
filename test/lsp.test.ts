import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyTextEdits, LspManager, typescriptServerSpec, type LspDiagnostic } from '../src/main/services/lsp';
import { tempDir } from './helpers';

const spec = typescriptServerSpec();
const dir = tempDir('kingolo-lsp-');
fs.writeFileSync(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'es2022', module: 'esnext' } }));
const aPath = path.join(dir, 'a.ts');
const bPath = path.join(dir, 'b.ts');
const aText = 'export function add(a: number, b: number): number {\n  return a + b;\n}\n';
const bText = "import { add } from './a';\nconst total: string = add(1, 2);\nexport { total };\n";
fs.writeFileSync(aPath, aText);
fs.writeFileSync(bPath, bText);

const manager = new LspManager(() => (spec ? [spec] : []), () => [dir]);
afterAll(() => manager.stopAll());

function waitForDiagnostics(file: string, predicate: (d: LspDiagnostic[]) => boolean, ms = 20_000): Promise<LspDiagnostic[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no diagnostics')), ms);
    const on = (f: string, diags: LspDiagnostic[]) => {
      if (path.resolve(f).toLowerCase() === path.resolve(file).toLowerCase() && predicate(diags)) {
        clearTimeout(timer);
        manager.off('diagnostics', on);
        resolve(diags);
      }
    };
    manager.on('diagnostics', on);
  });
}

describe.skipIf(!spec)('TypeScript language server', () => {
  it('reports a type error, then clears it after an edit', async () => {
    const errors = waitForDiagnostics(bPath, (d) => d.length > 0);
    expect(await manager.open(bPath, 'typescript', bText)).toBe(true);
    const diags = await errors;
    expect(diags[0].message).toMatch(/not assignable to type 'string'/);
    expect(diags[0].range.start.line).toBe(1);

    const cleared = waitForDiagnostics(bPath, (d) => d.length === 0);
    await manager.change(bPath, bText.replace('const total: string', 'const total: number'));
    await cleared;
  });

  it('answers hover, completion and go-to-definition', async () => {
    await manager.open(bPath, 'typescript', bText);
    const hover = await manager.hover(bPath, 1, 23);
    expect(hover).toContain('add(a: number, b: number): number');

    const defs = await manager.definition(bPath, 1, 23);
    expect(defs[0].file.toLowerCase()).toBe(aPath.toLowerCase());
    expect(defs[0].line).toBe(0);

    const items = await manager.completion(bPath, 0, 10);
    expect(items.map((i) => i.label)).toContain('add');
  });

  it('finds usages across files, renames a symbol everywhere, and lists workspace symbols', async () => {
    await manager.open(aPath, 'typescript', aText);
    await manager.open(bPath, 'typescript', bText);
    const refs = await manager.references(aPath, 0, 17);
    const files = [...new Set(refs.map((r) => path.basename(r.file)))].sort();
    expect(files).toEqual(['a.ts', 'b.ts']);
    expect(refs.length).toBeGreaterThanOrEqual(3);

    const edits = await manager.rename(aPath, 0, 17, 'sum');
    const byFile = new Map(edits.map((e) => [path.basename(e.file), e]));
    expect([...byFile.keys()].sort()).toEqual(['a.ts', 'b.ts']);
    expect(applyTextEdits(aText, byFile.get('a.ts')!.edits)).toContain('export function sum(a: number');
    expect(applyTextEdits(bText, byFile.get('b.ts')!.edits)).toContain("import { sum } from './a';");

    const syms = await manager.workspaceSymbols('add');
    expect(syms.some((s) => s.name === 'add' && path.basename(s.file) === 'a.ts')).toBe(true);
  });

  it('applies text edits from the end so offsets stay valid', () => {
    const text = 'let a = 1;\nlet b = a + a;\n';
    const r = (l: number, c1: number, c2: number) => ({ start: { line: l, character: c1 }, end: { line: l, character: c2 } });
    expect(applyTextEdits(text, [{ range: r(0, 4, 5), newText: 'x' }, { range: r(1, 8, 9), newText: 'x' }, { range: r(1, 12, 13), newText: 'x' }])).toBe('let x = 1;\nlet b = x + x;\n');
  });

  it('ignores languages without a configured server', async () => {
    expect(await manager.open(path.join(dir, 'x.py'), 'python', 'print(1)')).toBe(false);
  });
});
