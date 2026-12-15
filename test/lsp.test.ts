import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { LspManager, typescriptServerSpec, type LspDiagnostic } from '../src/main/services/lsp';
import { tempDir } from './helpers';

const spec = typescriptServerSpec();
const dir = tempDir('clickscript-lsp-');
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

  it('ignores languages without a configured server', async () => {
    expect(await manager.open(path.join(dir, 'x.py'), 'python', 'print(1)')).toBe(false);
  });
});
