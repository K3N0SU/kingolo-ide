import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DiffHunk, FileDiff, GitFileStatus, GitRepoStatus } from '../../shared/types';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function git(cwd: string, args: string[], opts: { input?: string; allowFail?: boolean } = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=off', '-c', 'color.ui=false', ...args], {
      cwd,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    child.on('error', reject);
    child.on('close', (code) => {
      const res = { code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
      if (res.code !== 0 && !opts.allowFail) reject(new Error(`git ${args.join(' ')} failed: ${res.stderr.trim() || res.stdout.trim()}`));
      else resolve(res);
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

export async function isRepo(root: string): Promise<boolean> {
  if (!fs.existsSync(root)) return false;
  const r = await git(root, ['rev-parse', '--is-inside-work-tree'], { allowFail: true }).catch(() => null);
  return r?.code === 0 && r.stdout.trim() === 'true';
}

export async function headCommit(root: string): Promise<string | null> {
  const r = await git(root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

export async function status(repo: string, root: string): Promise<GitRepoStatus> {
  const base: GitRepoStatus = { repo, root, isRepo: false, branch: '', ahead: 0, behind: 0, files: [] };
  if (!(await isRepo(root))) return base;
  const r = await git(root, ['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all']);
  const parts = r.stdout.split('\0');
  const files: GitFileStatus[] = [];
  let branch = '';
  let ahead = 0;
  let behind = 0;
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry) continue;
    if (entry.startsWith('## ')) {
      const head = entry.slice(3);
      branch = head.replace(/^No commits yet on /, '').split('...')[0].trim();
      ahead = Number(/ahead (\d+)/.exec(head)?.[1] ?? 0);
      behind = Number(/behind (\d+)/.exec(head)?.[1] ?? 0);
      continue;
    }
    const index = entry[0];
    const worktree = entry[1];
    const file = entry.slice(3);
    files.push({ path: file, index, worktree });
    if (index === 'R' || index === 'C') i++;
  }
  return { ...base, isRepo: true, branch, ahead, behind, files };
}

export async function showHead(root: string, file: string): Promise<string> {
  const rel = toRel(root, file);
  const r = await git(root, ['show', `HEAD:${rel}`], { allowFail: true });
  return r.code === 0 ? r.stdout : '';
}

export async function diffFile(root: string, file: string, staged: boolean): Promise<string> {
  const rel = toRel(root, file);
  const r = await git(root, ['diff', '--no-ext-diff', ...(staged ? ['--cached'] : []), '--', rel]);
  return r.stdout;
}

export async function stage(root: string, files: string[]): Promise<void> {
  await git(root, ['add', '-A', '--', ...files.map((f) => toRel(root, f))]);
}

export async function unstage(root: string, files: string[]): Promise<void> {
  const rels = files.map((f) => toRel(root, f));
  if (await headCommit(root)) await git(root, ['restore', '--staged', '--', ...rels]);
  else await git(root, ['rm', '--cached', '-q', '-r', '--', ...rels]);
}

export async function commit(root: string, message: string): Promise<string> {
  if (!message.trim()) throw new Error('Commit message is empty');
  await git(root, ['commit', '-q', '-F', '-'], { input: message });
  return (await headCommit(root)) ?? '';
}

export async function branches(root: string): Promise<{ current: string; all: string[] }> {
  const r = await git(root, ['branch', '--format=%(HEAD) %(refname:short)'], { allowFail: true });
  let current = '';
  const all: string[] = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const name = line.slice(2).trim();
    if (line.startsWith('*')) current = name;
    all.push(name);
  }
  if (!current) current = (await git(root, ['branch', '--show-current'], { allowFail: true })).stdout.trim();
  return { current, all };
}

export async function checkout(root: string, branch: string, create: boolean): Promise<void> {
  if (!/^[\w./-]+$/.test(branch) || branch.startsWith('-')) throw new Error(`invalid branch name "${branch}"`);
  await git(root, create ? ['switch', '-c', branch] : ['switch', branch]);
}

function toRel(root: string, file: string): string {
  const rel = path.isAbsolute(file) ? path.relative(root, file) : file;
  return rel.split(path.sep).join('/');
}

export async function addWorktree(root: string, dest: string): Promise<string> {
  const head = await headCommit(root);
  if (!head) throw new Error('repository has no commits, so a worktree cannot be created');
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  await git(root, ['worktree', 'add', '--detach', '-q', dest, head]);
  return head;
}

export async function worktreeDiff(worktree: string, base: string): Promise<string> {
  await git(worktree, ['add', '-A']);
  const r = await git(worktree, ['diff', '--cached', '--no-ext-diff', '--no-renames', '--unified=1', base]);
  return r.stdout;
}

export async function removeWorktree(root: string, dest: string): Promise<void> {
  await git(root, ['worktree', 'remove', '--force', dest], { allowFail: true });
  await git(root, ['worktree', 'prune'], { allowFail: true });
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseDiff(text: string, idPrefix = 'h'): FileDiff[] {
  const files: FileDiff[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let file: FileDiff | null = null;
  let hunk: DiffHunk | null = null;
  let n = 0;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      file = { path: m?.[2] ?? line.slice(11), status: 'modified', header: [line], hunks: [] };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (line.startsWith('@@')) {
      hunk = { id: `${idPrefix}${n++}`, header: line, lines: [], added: 0, removed: 0 };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      file.header.push(line);
      if (line.startsWith('new file mode')) file.status = 'added';
      else if (line.startsWith('deleted file mode')) file.status = 'deleted';
      else if (line.startsWith('rename from ')) {
        file.status = 'renamed';
        file.oldPath = line.slice(12);
      } else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) file.status = 'binary';
      continue;
    }
    if (line === '' ) {
      continue;
    }
    hunk.lines.push(line);
    if (line.startsWith('+')) hunk.added++;
    else if (line.startsWith('-')) hunk.removed++;
  }
  return files;
}

export function buildPatch(files: FileDiff[], selected: Set<string>): string {
  const out: string[] = [];
  for (const f of files) {
    const chosen = f.hunks.filter((h) => selected.has(h.id));
    if (chosen.length === 0) continue;
    out.push(...f.header);
    let delta = 0;
    for (const h of chosen) {
      const m = HUNK_RE.exec(h.header);
      if (!m) throw new Error(`bad hunk header: ${h.header}`);
      const oldStart = Number(m[1]);
      const oldLen = m[2] === undefined ? 1 : Number(m[2]);
      const newLen = m[4] === undefined ? 1 : Number(m[4]);
      const newStart = oldLen === 0 && oldStart === 0 ? Number(m[3]) : oldStart + delta + (oldLen === 0 ? 1 : 0);
      out.push(`@@ -${m[1]}${m[2] === undefined ? '' : ',' + m[2]} +${newStart}${m[4] === undefined ? '' : ',' + newLen} @@${m[5]}`);
      out.push(...h.lines);
      delta += newLen - oldLen;
    }
  }
  return out.length ? out.join('\n') + '\n' : '';
}

export async function applyPatch(root: string, patch: string): Promise<void> {
  if (!patch.trim()) throw new Error('nothing selected');
  await git(root, ['apply', '--check', '--whitespace=nowarn', '-'], { input: patch });
  await git(root, ['apply', '--whitespace=nowarn', '-'], { input: patch });
}
