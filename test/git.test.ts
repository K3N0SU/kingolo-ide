import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as g from '../src/main/services/git';
import { initRepo, tempDir } from './helpers';

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

describe('git service', () => {
  it('reports status, stages, unstages and commits', async () => {
    const root = await initRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    fs.writeFileSync(path.join(root, 'a.txt'), 'a changed\n');
    fs.writeFileSync(path.join(root, 'new.txt'), 'new\n');
    let st = await g.status('repo', root);
    expect(st).toMatchObject({ isRepo: true, branch: 'main' });
    expect(st.files).toEqual(
      expect.arrayContaining([
        { path: 'a.txt', index: ' ', worktree: 'M' },
        { path: 'new.txt', index: '?', worktree: '?' },
      ]),
    );

    await g.stage(root, [path.join(root, 'a.txt'), 'new.txt']);
    st = await g.status('repo', root);
    expect(st.files.find((f) => f.path === 'a.txt')).toMatchObject({ index: 'M', worktree: ' ' });
    expect(st.files.find((f) => f.path === 'new.txt')).toMatchObject({ index: 'A' });
    expect(await g.diffFile(root, 'a.txt', true)).toContain('+a changed');

    await g.unstage(root, ['new.txt']);
    expect((await g.status('repo', root)).files.find((f) => f.path === 'new.txt')?.index).toBe('?');

    const sha = await g.commit(root, 'change a');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(await g.showHead(root, 'a.txt')).toBe('a changed\n');
    expect(await g.showHead(root, 'missing.txt')).toBe('');
  });

  it('lists, creates and switches branches', async () => {
    const root = await initRepo({ 'x.txt': 'x\n' });
    await g.checkout(root, 'feature/login', true);
    let b = await g.branches(root);
    expect(b.current).toBe('feature/login');
    expect(b.all.sort()).toEqual(['feature/login', 'main']);
    await g.checkout(root, 'main', false);
    b = await g.branches(root);
    expect(b.current).toBe('main');
    await expect(g.checkout(root, '--force', true)).rejects.toThrow(/invalid branch/);
  });

  it('a non-repo folder reports isRepo false', async () => {
    expect((await g.status('plain', tempDir())).isRepo).toBe(false);
  });

  it('parses a multi-file diff into hunks', async () => {
    const root = await initRepo({ 'f.txt': numbered(40), 'gone.txt': 'bye\n' });
    const lines = numbered(40).split('\n');
    lines[2] = 'line 3 edited';
    lines[30] = 'line 31 edited';
    fs.writeFileSync(path.join(root, 'f.txt'), lines.join('\n'));
    fs.rmSync(path.join(root, 'gone.txt'));
    fs.writeFileSync(path.join(root, 'added.txt'), 'hello\n');
    await g.git(root, ['add', '-A']);
    const diff = (await g.git(root, ['diff', '--cached', 'HEAD'])).stdout;
    const files = g.parseDiff(diff);
    expect(files.map((f) => [f.path, f.status, f.hunks.length])).toEqual([
      ['added.txt', 'added', 1],
      ['f.txt', 'modified', 2],
      ['gone.txt', 'deleted', 1],
    ]);
    expect(files[1].hunks[0]).toMatchObject({ added: 1, removed: 1 });
  });

  it('applies only the selected hunks, shifting later hunk positions', async () => {
    const root = await initRepo({ 'f.txt': numbered(60) });
    const work = numbered(60).split('\n');
    work.splice(2, 0, 'new A', 'new B', 'new C');
    work[32] = 'line 30 edited';
    work.splice(57, 1);
    const edited = work.join('\n');

    const scratch = await initRepo({ 'f.txt': numbered(60) });
    fs.writeFileSync(path.join(scratch, 'f.txt'), edited);
    const files = g.parseDiff((await g.git(scratch, ['diff'])).stdout);
    const hunks = files[0].hunks;
    expect(hunks).toHaveLength(3);

    const patch = g.buildPatch(files, new Set([hunks[1].id, hunks[2].id]));
    await g.applyPatch(root, patch);
    const result = fs.readFileSync(path.join(root, 'f.txt'), 'utf8').split('\n');
    expect(result).not.toContain('new A');
    expect(result[29]).toBe('line 30 edited');
    expect(result).not.toContain('line 55');
    expect(result).toHaveLength(60);

    await expect(g.applyPatch(root, '')).rejects.toThrow(/nothing selected/);
  });

  it('creates a worktree, diffs its changes and removes it', async () => {
    const root = await initRepo({ 'src/app.ts': 'export const a = 1;\n' });
    const wt = path.join(tempDir('clickscript-wt-'), 'repo');
    const base = await g.addWorktree(root, wt);
    fs.writeFileSync(path.join(wt, 'src/app.ts'), 'export const a = 2;\n');
    fs.writeFileSync(path.join(wt, 'src/extra.ts'), 'export {};\n');
    const files = g.parseDiff(await g.worktreeDiff(wt, base));
    expect(files.map((f) => f.path).sort()).toEqual(['src/app.ts', 'src/extra.ts']);
    expect(fs.readFileSync(path.join(root, 'src/app.ts'), 'utf8')).toBe('export const a = 1;\n');
    await g.removeWorktree(root, wt);
    expect(fs.existsSync(wt)).toBe(false);
    expect((await g.git(root, ['worktree', 'list'])).stdout.trim().split('\n')).toHaveLength(1);
  });
});
