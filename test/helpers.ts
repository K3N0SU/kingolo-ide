import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApprovalDecision, ApprovalRequest } from '../src/shared/types';
import { AuditLog } from '../src/main/orchestrator/audit';
import { Orchestrator } from '../src/main/orchestrator/orchestrator';
import { PermissionGate } from '../src/main/orchestrator/permissions';
import type { ModelProvider } from '../src/main/orchestrator/provider';
import * as git from '../src/main/services/git';
import type { RunStore } from '../src/main/services/runStore';
import { Workspace } from '../src/main/services/workspace';
import type { IsolationMode, Pricing } from '../src/shared/types';

const created: string[] = [];

export function tempDir(prefix = 'clickscript-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  for (const dir of created.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
    }
  }
}

export function makeRepos(files: Record<string, Record<string, string>>): { base: string; roots: string[] } {
  const base = tempDir();
  const roots: string[] = [];
  for (const [repo, entries] of Object.entries(files)) {
    const root = path.join(base, repo);
    fs.mkdirSync(root, { recursive: true });
    for (const [rel, content] of Object.entries(entries)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    roots.push(root);
  }
  return { base, roots };
}

export interface Harness {
  orchestrator: Orchestrator;
  workspace: Workspace;
  audit: AuditLog;
  approvals: Array<Omit<ApprovalRequest, 'id'>>;
  alwaysAllow: Set<string>;
}

export function harness(
  roots: string[],
  provider: ModelProvider,
  opts: {
    concurrency?: number;
    maxAttempts?: number;
    maxSteps?: number;
    dryRun?: boolean;
    decide?: (req: Omit<ApprovalRequest, 'id'>) => ApprovalDecision;
    store?: RunStore;
    isolation?: IsolationMode;
    worktreeDir?: string;
    pricing?: Record<string, Pricing>;
    contextBudget?: number;
    provider?: () => ModelProvider;
  } = {},
): Harness {
  const workspace = new Workspace(roots);
  const audit = new AuditLog();
  const approvals: Harness['approvals'] = [];
  const alwaysAllow = new Set<string>();
  const gate = new PermissionGate(
    workspace,
    alwaysAllow,
    async (req) => {
      approvals.push(req);
      return opts.decide ? opts.decide(req) : 'once';
    },
    audit,
  );
  const orchestrator = new Orchestrator({
    workspace,
    audit,
    gate,
    provider: opts.provider ?? (() => provider),
    config: () => ({
      concurrency: opts.concurrency ?? 2,
      maxSteps: opts.maxSteps ?? 8,
      maxAttempts: opts.maxAttempts ?? 1,
      dryRun: opts.dryRun ?? false,
      isolation: opts.isolation,
      pricing: opts.pricing,
      contextBudget: opts.contextBudget ?? 0,
    }),
    store: opts.store,
    worktreeDir: opts.worktreeDir,
  });
  return { orchestrator, workspace, audit, approvals, alwaysAllow };
}

export const statusOf = (run: { tasks: Array<{ id: string; status: string }> }) =>
  Object.fromEntries(run.tasks.map((t) => [t.id, t.status]));

export async function initRepo(files: Record<string, string>, dir = tempDir('clickscript-git-')): Promise<string> {
  fs.mkdirSync(dir, { recursive: true });
  await git.git(dir, ['init', '-q', '-b', 'main']);
  await git.git(dir, ['config', 'user.name', 'Test']);
  await git.git(dir, ['config', 'user.email', 'test@example.com']);
  await git.git(dir, ['config', 'core.autocrlf', 'false']);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  await git.git(dir, ['add', '-A']);
  await git.git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}
