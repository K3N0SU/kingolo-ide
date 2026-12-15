import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyTextEdits, findOnPath, LspManager, pythonServerSpec, typescriptServerSpec, type LspDiagnostic } from '../src/main/services/lsp';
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

const dir2 = tempDir('kingolo-lsp2-');
fs.writeFileSync(path.join(dir2, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'es2022', module: 'esnext' } }));
const a2Path = path.join(dir2, 'a.ts');
fs.writeFileSync(a2Path, aText);
const b2Path = path.join(dir2, 'b.ts');
fs.writeFileSync(b2Path, bText);
const manager2 = new LspManager(() => (spec ? [spec] : []), () => [dir2]);
afterAll(() => manager2.stopAll());
const cPath = path.join(dir2, 'c.ts');
const cText = "import { add } from './a';\nexport function twice(x: number) {\n  return add(x, x);\n}\nexport function four() {\n  return twice(2);\n}\nexport const unused = (n: number) => n;\nconst list = [1, 2, 3];\nexport const mapped = list.map((v) => v * 2);\n";
fs.writeFileSync(cPath, cText);

function waitFor2(file: string, predicate: (d: LspDiagnostic[]) => boolean, ms = 20_000): Promise<LspDiagnostic[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no diagnostics')), ms);
    const on = (f: string, diags: LspDiagnostic[]) => {
      if (path.resolve(f).toLowerCase() === path.resolve(file).toLowerCase() && predicate(diags)) {
        clearTimeout(timer);
        manager2.off('diagnostics', on);
        resolve(diags);
      }
    };
    manager2.on('diagnostics', on);
  });
}

describe.skipIf(!spec)('TypeScript language server, refactoring features', () => {
  it('builds incoming and outgoing call hierarchies', async () => {
    await manager2.open(cPath, 'typescript', cText);
    const incoming = await manager2.callHierarchy(cPath, 1, 17, 'incoming');
    expect(incoming.root?.name).toBe('twice');
    expect(incoming.calls.map((c) => c.item.name)).toEqual(['four']);
    const outgoing = await manager2.callHierarchy(cPath, 1, 17, 'outgoing');
    expect(outgoing.calls.map((c) => c.item.name)).toEqual(['add']);
    expect(path.resolve(outgoing.calls[0].item.file).toLowerCase()).toBe(path.resolve(a2Path).toLowerCase());
    const deeper = await manager2.callsFor(incoming.calls[0].item, 'outgoing');
    expect(deeper.map((c) => c.item.name)).toEqual(['twice']);
  });

  it('offers quick fixes for a diagnostic and their edits apply cleanly', async () => {
    const broken = 'export const three = add(1, 2);\n';
    const dPath = path.join(dir2, 'd.ts');
    fs.writeFileSync(dPath, broken);
    const diagsP = waitFor2(dPath, (d) => d.some((x) => /Cannot find name 'add'/.test(x.message)));
    await manager2.open(dPath, 'typescript', broken);
    const diags = await diagsP;
    const target = diags.find((x) => /Cannot find name 'add'/.test(x.message))!;
    const actions = await manager2.codeActions(dPath, target.range, [target]);
    const fix = actions.find((a) => /import/i.test(a.title) && /a/.test(a.title));
    expect(fix, JSON.stringify(actions.map((a) => a.title))).toBeTruthy();
    let edits = fix!.edits;
    if (!edits.length) edits = await manager2.resolveCodeAction(dPath, fix!.raw);
    const mine = edits.find((e) => path.resolve(e.file).toLowerCase() === path.resolve(dPath).toLowerCase())!;
    expect(applyTextEdits(broken, mine.edits)).toMatch(/import \{ add \} from ".\/a"|import \{ add \} from '.\/a'/);
  });

  it('answers signature help, document symbols and formatting', async () => {
    await manager2.open(b2Path, 'typescript', bText);
    const sig = await manager2.signatureHelp(b2Path, 1, 27);
    expect(sig?.signatures[0].label).toContain('add(a: number, b: number)');
    const syms = await manager2.documentSymbols(cPath);
    expect(syms.map((s) => s.name)).toEqual(expect.arrayContaining(['twice', 'four', 'unused', 'mapped']));
    const ugly = 'export   const  x={a:1,b:2}\n';
    const ePath = path.join(dir2, 'e.ts');
    fs.writeFileSync(ePath, ugly);
    await manager2.open(ePath, 'typescript', ugly);
    const fmt = await manager2.format(ePath);
    expect(applyTextEdits(ugly, fmt)).toBe('export const x = { a: 1, b: 2 }\n');
  });
});

describe('language server discovery', () => {
  it('finds executables on PATH with Windows extensions', () => {
    const seen = new Set([path.join('/opt/bin', process.platform === 'win32' ? 'pylsp.EXE' : 'pylsp').toLowerCase()]);
    const hit = findOnPath(['pyright-langserver', 'pylsp'], { PATH: ['/usr/bin', '/opt/bin'].join(path.delimiter), PATHEXT: '.EXE;.CMD' }, (p) => seen.has(p.toLowerCase()));
    expect(hit?.toLowerCase()).toBe([...seen][0]);
  });

  it('prefers pyright, then pylsp, and honours an explicit command', () => {
    expect(pythonServerSpec('', (n) => (n.includes('pyright-langserver') ? 'C:/x/pyright-langserver.cmd' : null))).toMatchObject({ command: 'C:/x/pyright-langserver.cmd', args: ['--stdio'], languages: ['python'] });
    expect(pythonServerSpec('', (n) => (n.includes('pylsp') ? '/usr/bin/pylsp' : null))).toMatchObject({ command: '/usr/bin/pylsp', args: [] });
    expect(pythonServerSpec('', () => null)).toBeNull();
    expect(pythonServerSpec('pylsp -v', () => null)).toMatchObject({ command: 'pylsp', args: ['-v'] });
  });
});
