import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AuditLog } from '../src/main/orchestrator/audit';
import { needsApproval, PermissionGate } from '../src/main/orchestrator/permissions';
import { executeTool, type ToolEnv } from '../src/main/orchestrator/tools';
import type { ApprovalDecision } from '../src/shared/types';
import { isInside, Workspace } from '../src/main/services/workspace';
import { makeRepos, tempDir } from './helpers';

describe('needsApproval', () => {
  it('requires approval for shell unless the repo is always-allowed', () => {
    expect(needsApproval('shell', { insideWorkspace: true, repoAlwaysAllowed: false })).toBe(true);
    expect(needsApproval('shell', { insideWorkspace: true, repoAlwaysAllowed: true })).toBe(false);
  });
  it('requires approval for reads and writes only outside the workspace', () => {
    expect(needsApproval('write', { insideWorkspace: true, repoAlwaysAllowed: false })).toBe(false);
    expect(needsApproval('write', { insideWorkspace: false, repoAlwaysAllowed: true })).toBe(true);
    expect(needsApproval('read', { insideWorkspace: true, repoAlwaysAllowed: false })).toBe(false);
    expect(needsApproval('read', { insideWorkspace: false, repoAlwaysAllowed: false })).toBe(true);
  });
});

describe('Workspace paths', () => {
  it('detects paths that escape a repo with ..', () => {
    const ws = new Workspace([path.resolve('/work/app')]);
    expect(ws.contains(ws.resolve('app', 'src/index.ts'))).toBe(true);
    expect(ws.contains(ws.resolve('app', '../secrets.txt'))).toBe(false);
    expect(ws.contains(ws.resolve('app', '../app-other/x'))).toBe(false);
    expect(isInside('/work/app', '/work/app')).toBe(true);
    expect(() => ws.resolve('missing', 'x')).toThrow(/unknown repo/);
  });

  it('gives duplicate folder names a suffix', () => {
    const ws = new Workspace([path.resolve('/a/app'), path.resolve('/b/app')]);
    expect(ws.list().map((f) => f.name)).toEqual(['app', 'app-2']);
  });
});

function env(roots: string[], decide: ApprovalDecision, opts: { dryRun?: boolean; always?: Set<string> } = {}) {
  const workspace = new Workspace(roots);
  const audit = new AuditLog();
  const asked: string[] = [];
  const persisted: string[] = [];
  const always = opts.always ?? new Set<string>();
  const gate = new PermissionGate(
    workspace,
    always,
    async (req) => {
      asked.push(`${req.kind}:${req.detail}`);
      return decide;
    },
    audit,
    (root) => persisted.push(root),
  );
  const toolEnv: ToolEnv = {
    workspace,
    gate,
    audit,
    dryRun: opts.dryRun ?? false,
    ctx: { runId: 'r1', taskId: 't1' },
    signal: new AbortController().signal,
    log: () => {},
  };
  return { toolEnv, audit, asked, persisted, always };
}

describe('tool permission checks', () => {
  it('denied writes outside the workspace do not touch the disk and are audited', async () => {
    const { roots, base } = makeRepos({ app: {} });
    const { toolEnv, audit, asked } = env(roots, 'deny');
    const outside = path.join(base, 'outside.txt');
    const res = await executeTool({ id: '1', name: 'write_file', args: { repo: 'app', path: '../outside.txt', content: 'x' } }, toolEnv);
    expect(res).toEqual({ error: 'denied by user' });
    expect(fs.existsSync(outside)).toBe(false);
    expect(asked).toEqual([`write:${outside}`]);
    expect(audit.list()[0]).toMatchObject({ decision: 'denied', action: 'approval:write' });
  });

  it('approved writes outside the workspace go through', async () => {
    const { roots, base } = makeRepos({ app: {} });
    const { toolEnv } = env(roots, 'once');
    await executeTool({ id: '1', name: 'write_file', args: { repo: 'app', path: '../ok.txt', content: 'fine' } }, toolEnv);
    expect(fs.readFileSync(path.join(base, 'ok.txt'), 'utf8')).toBe('fine');
  });

  it('writes inside the workspace need no approval', async () => {
    const { roots } = makeRepos({ app: {} });
    const { toolEnv, asked } = env(roots, 'deny');
    const res = await executeTool({ id: '1', name: 'write_file', args: { repo: 'app', path: 'src/new.ts', content: 'export {}' } }, toolEnv);
    expect(res).toMatchObject({ ok: true });
    expect(asked).toEqual([]);
  });

  it('denied shell commands are not executed', async () => {
    const { roots } = makeRepos({ app: {} });
    const marker = path.join(roots[0], 'ran.txt');
    const { toolEnv, asked } = env(roots, 'deny');
    const res = await executeTool({ id: '1', name: 'run_command', args: { repo: 'app', command: 'node -e "require(\'fs\').writeFileSync(\'ran.txt\',\'1\')"' } }, toolEnv);
    expect(res).toEqual({ error: 'denied by user' });
    expect(asked).toHaveLength(1);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('"always for this repo" is remembered and persisted', async () => {
    const { roots } = makeRepos({ app: {}, other: {} });
    const { toolEnv, asked, persisted, always } = env(roots, 'always-repo');
    await executeTool({ id: '1', name: 'run_command', args: { repo: 'app', command: 'node --version' } }, toolEnv);
    await executeTool({ id: '2', name: 'run_command', args: { repo: 'app', command: 'node --version' } }, toolEnv);
    expect(asked).toHaveLength(1);
    expect(persisted).toEqual([roots[0]]);
    expect(always.has(roots[0])).toBe(true);
    await executeTool({ id: '3', name: 'run_command', args: { repo: 'other', command: 'node --version' } }, toolEnv);
    expect(asked).toHaveLength(2);
  });

  it('dry-run mode records writes and commands without performing them', async () => {
    const { roots } = makeRepos({ app: {} });
    const { toolEnv, audit } = env(roots, 'once', { dryRun: true });
    const w = await executeTool({ id: '1', name: 'write_file', args: { repo: 'app', path: 'a.txt', content: 'x' } }, toolEnv);
    const c = await executeTool({ id: '2', name: 'run_command', args: { repo: 'app', command: 'node -e "process.exit(3)"' } }, toolEnv);
    expect(w).toMatchObject({ dryRun: true });
    expect(c).toMatchObject({ dryRun: true, exitCode: 0 });
    expect(fs.existsSync(path.join(roots[0], 'a.txt'))).toBe(false);
    expect(audit.list().filter((e) => e.decision === 'dry-run').map((e) => e.action)).toEqual(['write_file', 'run_command']);
  });

  it('reads outside the workspace ask first', async () => {
    const { roots } = makeRepos({ app: {} });
    const outsideDir = tempDir();
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'shh');
    const { toolEnv, asked } = env(roots, 'deny');
    const res = await executeTool({ id: '1', name: 'read_file', args: { repo: 'app', path: path.join(outsideDir, 'secret.txt') } }, toolEnv);
    expect(res).toEqual({ error: 'denied by user' });
    expect(asked[0]).toMatch(/^read:/);
  });

  it('writes the audit log to a JSONL file', () => {
    const file = path.join(tempDir(), 'logs', 'audit.jsonl');
    const audit = new AuditLog(file);
    audit.add({ runId: 'r', taskId: 't', action: 'run_command', repo: 'app', detail: 'npm test', decision: 'approved' });
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ action: 'run_command', detail: 'npm test' });
  });
});
