import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CodeIndex } from '../src/main/services/codeIndex';
import { makeRepos, tempDir } from './helpers';

describe('workspace code index', () => {
  it('indexes text files, skips lockfiles and binaries, and picks up edits and deletions', async () => {
    const { roots } = makeRepos({
      app: {
        'src/auth/session.ts': 'export function createSession(userId: string) {\n  return { userId, token: crypto.randomUUID() };\n}\n',
        'src/cart/total.ts': 'export function cartTotal(items: { price: number; qty: number }[]) {\n  return items.reduce((s, i) => s + i.price * i.qty, 0);\n}\n',
        'package-lock.json': '{"name":"x","packages":{"session":"cart"}}',
        'logo.png': 'not text',
      },
    });
    fs.writeFileSync(path.join(roots[0], 'src', 'blob.ts'), Buffer.from([0x65, 0, 0x66]));
    const idx = new CodeIndex({ roots: () => roots, cacheDir: tempDir(), embedder: () => null, refreshMs: 0 });
    const hits = await idx.search('where is the login session token created', 3);
    expect(path.basename(hits[0].file)).toBe('session.ts');
    expect(idx.stats()).toMatchObject({ files: 2, mode: 'bm25' });
    const totalFile = path.join(roots[0], 'src/cart/total.ts');
    fs.writeFileSync(totalFile, 'export function sumInvoiceLines(lines: number[]) {\n  return lines.reduce((a, b) => a + b, 0);\n}\n');
    fs.utimesSync(totalFile, new Date(), new Date(Date.now() + 5000));
    const after = await idx.search('invoice lines sum', 1);
    expect(after[0].text).toContain('sumInvoiceLines');
    fs.rmSync(path.join(roots[0], 'src/auth/session.ts'));
    await idx.refresh(true);
    expect(idx.stats().files).toBe(1);
    expect(idx.relative(totalFile).replace(/\\/g, '/')).toBe('src/cart/total.ts');
  });
});
