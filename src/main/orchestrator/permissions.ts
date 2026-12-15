import type { ApprovalDecision, ApprovalKind, ApprovalRequest } from '../../shared/types';
import { isInside, type Workspace } from '../services/workspace';
import type { AuditLog } from './audit';

export type Verdict = 'allowed' | 'approved' | 'denied';

export function needsApproval(kind: ApprovalKind, opts: { insideWorkspace: boolean; repoAlwaysAllowed: boolean }): boolean {
  if (kind === 'shell') return !opts.repoAlwaysAllowed;
  return !opts.insideWorkspace;
}

export type AskFn = (req: Omit<ApprovalRequest, 'id'>) => Promise<ApprovalDecision>;

export interface GateContext {
  runId: string;
  taskId: string;
  extraRoots?: string[];
}

export class PermissionGate {
  constructor(
    private readonly workspace: Workspace,
    private readonly alwaysAllowShell: Set<string>,
    private readonly ask: AskFn,
    private readonly audit: AuditLog,
    private readonly onAlwaysAllow?: (repoRoot: string) => void,
  ) {}

  isAlwaysAllowed(repoRoot: string): boolean {
    return this.alwaysAllowShell.has(repoRoot);
  }

  async check(ctx: GateContext, kind: ApprovalKind, repo: string, detail: string, targetPath?: string): Promise<Verdict> {
    const folder = this.workspace.byName(repo);
    const repoRoot = folder?.root ?? '';
    const insideWorkspace = targetPath
      ? this.workspace.contains(targetPath) || (ctx.extraRoots ?? []).some((r) => isInside(r, targetPath))
      : Boolean(folder);
    const required = needsApproval(kind, { insideWorkspace, repoAlwaysAllowed: this.alwaysAllowShell.has(repoRoot) });
    if (!required) return 'allowed';

    const decision = await this.ask({ runId: ctx.runId, taskId: ctx.taskId, kind, repo, detail });
    const who = { runId: ctx.runId, taskId: ctx.taskId };
    if (decision === 'deny') {
      this.audit.add({ ...who, action: `approval:${kind}`, repo, detail, decision: 'denied' });
      return 'denied';
    }
    if (decision === 'always-repo' && repoRoot) {
      this.alwaysAllowShell.add(repoRoot);
      this.onAlwaysAllow?.(repoRoot);
    }
    this.audit.add({ ...who, action: `approval:${kind}`, repo, detail, decision: 'approved', note: decision });
    return 'approved';
  }
}
