import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  emptyUsage,
  type IsolationMode,
  type LogLine,
  type OrchestratorEvent,
  type PlannedTask,
  type Pricing,
  type Proposal,
  type RunSnapshot,
  type TaskSnapshot,
  type Usage,
} from '../../shared/types';
import { packContext, repoMap } from '../services/context';
import * as git from '../services/git';
import type { RunStore, WorktreeInfo } from '../services/runStore';
import type { Workspace } from '../services/workspace';
import { CancelledError, runPlanner, runWorker, type AgentEnv } from './agents';
import type { AuditLog } from './audit';
import type { PermissionGate } from './permissions';
import type { ModelProvider } from './provider';
import { TaskScheduler, type TaskState } from './scheduler';

export const PLAN_TASK_ID = 'plan';
const MAX_LOG_LINES_PER_RUN = 5000;

export interface OrchestratorConfig {
  concurrency: number;
  maxSteps: number;
  maxAttempts: number;
  dryRun: boolean;
  isolation?: IsolationMode;
  pricing?: Record<string, Pricing>;
  contextBudget?: number;
}

export interface OrchestratorOptions {
  workspace: Workspace;
  audit: AuditLog;
  gate: PermissionGate;
  provider: () => ModelProvider;
  config: () => OrchestratorConfig;
  store?: RunStore;
  worktreeDir?: string;
}

interface RunState {
  snapshot: RunSnapshot;
  scheduler?: TaskScheduler<PlannedTask>;
  planController: AbortController;
  provider?: ModelProvider;
  cancelled: boolean;
  logs: LogLine[];
  done: Promise<RunSnapshot>;
  summaries: Map<string, string>;
  taskUsage: Map<string, Usage>;
  worktrees: Map<string, WorktreeInfo>;
  worktreesReady?: Promise<void>;
}

export function costOf(u: { inputTokens: number; outputTokens: number }, price?: Pricing): number {
  if (!price) return 0;
  return (u.inputTokens * price.input + u.outputTokens * price.output) / 1_000_000;
}

export class Orchestrator extends EventEmitter {
  private readonly runs = new Map<string, RunState>();
  private readonly proposals = new Map<string, Proposal>();

  constructor(private readonly opts: OrchestratorOptions) {
    super();
    if (opts.store) this.restore(opts.store);
  }

  startRun(request: string): string {
    const id = randomUUID().slice(0, 8);
    const cfg = this.opts.config();
    const provider = this.opts.provider();
    const isolation = cfg.isolation === 'worktree' && this.opts.worktreeDir ? 'worktree' : 'none';
    const snapshot: RunSnapshot = {
      id,
      request,
      status: 'planning',
      provider: provider.name,
      model: provider.model,
      dryRun: cfg.dryRun,
      createdAt: Date.now(),
      tasks: [this.planTask(request)],
      usage: emptyUsage(),
      isolation,
      proposals: [],
    };
    const state = this.newState(snapshot, provider);
    this.runs.set(id, state);
    state.done = this.execute(state);
    this.publish(state);
    return id;
  }

  waitForRun(runId: string): Promise<RunSnapshot> {
    const s = this.runs.get(runId);
    if (!s) return Promise.reject(new Error(`unknown run ${runId}`));
    return s.done;
  }

  getRun(runId: string): RunSnapshot | undefined {
    const s = this.runs.get(runId);
    return s ? structuredClone(s.snapshot) : undefined;
  }

  listRuns(): RunSnapshot[] {
    return [...this.runs.values()].map((s) => structuredClone(s.snapshot));
  }

  getLogs(runId: string, taskId?: string): LogLine[] {
    const logs = this.runs.get(runId)?.logs ?? [];
    return taskId ? logs.filter((l) => l.taskId === taskId) : [...logs];
  }

  cancelRun(runId: string): boolean {
    const s = this.runs.get(runId);
    if (!s || !['planning', 'running'].includes(s.snapshot.status)) return false;
    s.cancelled = true;
    s.planController.abort();
    s.scheduler?.cancelAll();
    this.log(s, 'system', PLAN_TASK_ID, 'run cancelled by user');
    return true;
  }

  cancelTask(runId: string, taskId: string): boolean {
    return this.runs.get(runId)?.scheduler?.cancelTask(taskId) ?? false;
  }

  retryTask(runId: string, taskId: string): boolean {
    const s = this.runs.get(runId);
    if (!s?.scheduler) return false;
    const ok = s.scheduler.retry(taskId);
    if (ok) {
      s.cancelled = false;
      s.snapshot.status = 'running';
      s.snapshot.finishedAt = undefined;
      this.log(s, 'system', taskId, 'retry requested');
      s.done = s.scheduler.whenIdle().then(() => this.settle(s));
      this.syncTasks(s);
    }
    return ok;
  }

  resumeRun(runId: string): boolean {
    const s = this.runs.get(runId);
    if (!s || ['planning', 'running'].includes(s.snapshot.status)) return false;
    if (s.scheduler) {
      const unfinished = s.scheduler.list().filter((t) => t.status !== 'done');
      if (!unfinished.length) return false;
      for (const t of unfinished) s.scheduler.retry(t.id);
      s.cancelled = false;
      s.snapshot.status = 'running';
      s.snapshot.finishedAt = undefined;
      s.done = s.scheduler.whenIdle().then(() => this.settle(s));
      this.syncTasks(s);
      return true;
    }
    s.provider = this.opts.provider();
    s.cancelled = false;
    s.planController = new AbortController();
    s.snapshot.error = undefined;
    s.snapshot.finishedAt = undefined;
    const planTask = s.snapshot.tasks[0];
    this.log(s, 'system', PLAN_TASK_ID, 'resuming run');
    if (planTask.status !== 'done') {
      s.snapshot.tasks = [this.planTask(s.snapshot.request)];
      s.snapshot.status = 'planning';
      s.done = this.execute(s);
    } else {
      const plan: PlannedTask[] = s.snapshot.tasks.slice(1).map(({ id, title, repo, instructions, dependsOn }) => ({ id, title, repo, instructions, dependsOn }));
      const initial: Record<string, Partial<TaskState>> = {};
      for (const t of s.snapshot.tasks.slice(1)) initial[t.id] = { status: t.status, attempts: t.attempts, summary: t.summary, startedAt: t.startedAt, finishedAt: t.finishedAt };
      s.snapshot.status = 'running';
      s.done = this.schedule(s, plan, initial);
    }
    this.publish(s);
    return true;
  }

  async finalizeRun(runId: string): Promise<Proposal[]> {
    const s = this.runs.get(runId);
    if (!s) throw new Error(`unknown run ${runId}`);
    if (['planning', 'running'].includes(s.snapshot.status)) throw new Error('run is still active');
    const made: Proposal[] = [];
    for (const [repo, wt] of s.worktrees) {
      try {
        if (fs.existsSync(wt.path)) {
          const diff = await git.worktreeDiff(wt.path, wt.base);
          const files = git.parseDiff(diff, `${runId}-${repo}-`);
          if (files.length) {
            const p: Proposal = {
              id: `${runId}-${repo}`,
              runId,
              repo,
              repoRoot: wt.root,
              baseCommit: wt.base,
              createdAt: Date.now(),
              status: 'pending',
              files,
            };
            this.proposals.set(p.id, p);
            this.opts.store?.saveProposal(p);
            s.snapshot.proposals.push(p.id);
            made.push(p);
            this.emit('event', { type: 'proposal', proposal: structuredClone(p) } satisfies OrchestratorEvent);
            this.log(s, 'system', PLAN_TASK_ID, `${repo}: ${files.length} changed file(s) ready for review`);
          } else {
            this.log(s, 'system', PLAN_TASK_ID, `${repo}: no changes in the worktree`);
          }
        }
      } finally {
        await git.removeWorktree(wt.root, wt.path);
      }
    }
    s.worktrees.clear();
    this.publish(s);
    return made;
  }

  listProposals(): Proposal[] {
    return [...this.proposals.values()].map((p) => structuredClone(p));
  }

  getProposal(id: string): Proposal | undefined {
    const p = this.proposals.get(id);
    return p ? structuredClone(p) : undefined;
  }

  async applyProposal(id: string, hunkIds: string[]): Promise<Proposal> {
    const p = this.proposals.get(id);
    if (!p) throw new Error(`unknown proposal ${id}`);
    if (p.status !== 'pending') throw new Error(`proposal is already ${p.status}`);
    const chosen = new Set(hunkIds);
    const patch = git.buildPatch(p.files, chosen);
    await git.applyPatch(p.repoRoot, patch);
    const total = p.files.reduce((n, f) => n + f.hunks.length, 0);
    p.status = chosen.size >= total ? 'applied' : 'partially-applied';
    this.opts.audit.add({ runId: p.runId, taskId: PLAN_TASK_ID, action: 'apply_proposal', repo: p.repo, detail: `${chosen.size}/${total} hunks`, decision: 'approved' });
    this.opts.store?.saveProposal(p);
    this.emit('event', { type: 'proposal', proposal: structuredClone(p) } satisfies OrchestratorEvent);
    return structuredClone(p);
  }

  discardProposal(id: string): void {
    const p = this.proposals.get(id);
    if (!p) return;
    p.status = 'discarded';
    this.opts.store?.saveProposal(p);
    this.emit('event', { type: 'proposal', proposal: structuredClone(p) } satisfies OrchestratorEvent);
  }

  private planTask(request: string): TaskSnapshot {
    return { id: PLAN_TASK_ID, title: 'Plan tasks', repo: '*', instructions: request, dependsOn: [], status: 'running', attempts: 1, startedAt: Date.now() };
  }

  private newState(snapshot: RunSnapshot, provider?: ModelProvider): RunState {
    return {
      snapshot,
      planController: new AbortController(),
      provider,
      cancelled: false,
      logs: [],
      done: Promise.resolve(snapshot),
      summaries: new Map(),
      taskUsage: new Map(),
      worktrees: new Map(),
    };
  }

  private async execute(s: RunState): Promise<RunSnapshot> {
    const cfg = this.opts.config();
    const planTask = s.snapshot.tasks[0];
    let plan: PlannedTask[];
    try {
      const outlines = cfg.contextBudget === 0 ? '' : await this.plannerContext(cfg.contextBudget ?? 6000);
      const env = { ...this.agentEnv(s, PLAN_TASK_ID, s.planController.signal, cfg.maxSteps), context: outlines };
      plan = await runPlanner(s.snapshot.request, env);
    } catch (err) {
      const cancelled = err instanceof CancelledError || s.cancelled;
      planTask.status = cancelled ? 'cancelled' : 'failed';
      planTask.error = err instanceof Error ? err.message : String(err);
      planTask.finishedAt = Date.now();
      s.snapshot.status = cancelled ? 'cancelled' : 'failed';
      s.snapshot.error = `planning failed: ${planTask.error}`;
      s.snapshot.finishedAt = Date.now();
      this.log(s, 'system', PLAN_TASK_ID, s.snapshot.error);
      this.publish(s);
      return structuredClone(s.snapshot);
    }

    planTask.status = 'done';
    planTask.finishedAt = Date.now();
    planTask.summary = `${plan.length} task(s): ${plan.map((t) => t.id).join(', ')}`;
    if (s.cancelled) {
      s.snapshot.status = 'cancelled';
      s.snapshot.finishedAt = Date.now();
      this.publish(s);
      return structuredClone(s.snapshot);
    }
    s.snapshot.status = 'running';
    return this.schedule(s, plan, {});
  }

  private async plannerContext(budget: number): Promise<string> {
    const folders = this.opts.workspace.list();
    if (!folders.length) return '';
    const per = Math.max(400, Math.floor(budget / folders.length));
    const parts = await Promise.all(folders.map(async (f) => `[${f.name}]\n${await repoMap(f.root, per)}`));
    return parts.join('\n\n');
  }

  private async schedule(s: RunState, plan: PlannedTask[], initial: Record<string, Partial<TaskState>>): Promise<RunSnapshot> {
    const cfg = this.opts.config();
    if (s.snapshot.isolation === 'worktree') s.worktreesReady = this.prepareWorktrees(s, plan);

    const scheduler = new TaskScheduler<PlannedTask>(
      plan,
      async (task, signal, attempt) => {
        await s.worktreesReady;
        if (attempt > 1) this.log(s, 'system', task.id, `attempt ${attempt}`);
        const deps = task.dependsOn.map((d) => `- ${d}: ${s.summaries.get(d) ?? '(no summary)'}`);
        const env = this.agentEnv(s, task.id, signal, cfg.maxSteps);
        if (cfg.contextBudget !== 0) {
          try {
            env.context = await packContext({ repoRoot: env.workspace.resolve(task.repo, '.'), text: `${task.title}\n${task.instructions}`, budget: cfg.contextBudget ?? 6000 });
          } catch {
          }
        }
        try {
          const summary = await runWorker(task, deps, env);
          s.summaries.set(task.id, summary);
          this.log(s, 'agent', task.id, `finished: ${summary}`);
          return summary;
        } catch (err) {
          if (!signal.aborted) this.log(s, 'system', task.id, `failed: ${err instanceof Error ? err.message : String(err)}`);
          throw err;
        }
      },
      { concurrency: cfg.concurrency, maxAttempts: cfg.maxAttempts, initial },
    );
    for (const [id, st] of Object.entries(initial)) if (st.status === 'done' && st.summary) s.summaries.set(id, st.summary);
    s.scheduler = scheduler;
    scheduler.on('change', () => this.syncTasks(s));
    this.syncTasks(s);
    await scheduler.start();
    return this.settle(s);
  }

  private async prepareWorktrees(s: RunState, plan: PlannedTask[]): Promise<void> {
    const base = path.join(this.opts.worktreeDir!, s.snapshot.id);
    for (const repo of new Set(plan.map((t) => t.repo))) {
      if (s.worktrees.has(repo) && fs.existsSync(s.worktrees.get(repo)!.path)) continue;
      const folder = this.opts.workspace.byName(repo);
      if (!folder) continue;
      if (!(await git.isRepo(folder.root))) {
        this.log(s, 'system', PLAN_TASK_ID, `${repo} is not a git repository, so its tasks run in place`);
        continue;
      }
      const dest = path.join(base, repo);
      try {
        const head = await git.addWorktree(folder.root, dest);
        s.worktrees.set(repo, { path: dest, base: head, root: folder.root });
        this.log(s, 'system', PLAN_TASK_ID, `${repo}: worktree at ${dest} (base ${head.slice(0, 8)})`);
      } catch (err) {
        this.log(s, 'system', PLAN_TASK_ID, `${repo}: could not create a worktree (${(err as Error).message}); running in place`);
      }
    }
    this.persist(s);
  }

  private async settle(s: RunState): Promise<RunSnapshot> {
    const tasks = s.scheduler?.list() ?? [];
    if (tasks.some((t) => t.status === 'queued' || t.status === 'running')) return structuredClone(s.snapshot);
    if (s.cancelled) s.snapshot.status = 'cancelled';
    else if (tasks.every((t) => t.status === 'done')) s.snapshot.status = 'done';
    else if (tasks.some((t) => t.status === 'failed' || t.status === 'blocked')) s.snapshot.status = 'failed';
    else s.snapshot.status = 'cancelled';
    s.snapshot.finishedAt = Date.now();
    this.syncTasks(s);
    if (s.worktrees.size && (s.snapshot.status === 'done' || s.snapshot.status === 'cancelled')) {
      await this.finalizeRun(s.snapshot.id).catch((err) => this.log(s, 'system', PLAN_TASK_ID, `could not collect changes: ${err.message}`));
    }
    return structuredClone(s.snapshot);
  }

  private syncTasks(s: RunState): void {
    if (!s.scheduler) return;
    const planTask = s.snapshot.tasks[0];
    const tasks: TaskSnapshot[] = s.scheduler.list().map((t) => ({
      id: t.id,
      title: t.title,
      repo: t.repo,
      instructions: t.instructions,
      dependsOn: t.dependsOn,
      status: t.status,
      attempts: t.attempts,
      error: t.error,
      summary: t.summary,
      startedAt: t.startedAt,
      finishedAt: t.finishedAt,
      usage: s.taskUsage.get(t.id) ?? s.snapshot.tasks.find((x) => x.id === t.id)?.usage,
    }));
    s.snapshot.tasks = [planTask, ...tasks];
    this.publish(s);
  }

  private agentEnv(s: RunState, taskId: string, signal: AbortSignal, maxSteps: number): AgentEnv {
    const overrides = new Map([...s.worktrees].map(([repo, wt]) => [repo, wt.path]));
    const workspace = overrides.size ? this.opts.workspace.withOverrides(overrides) : this.opts.workspace;
    return {
      provider: s.provider!,
      maxSteps,
      workspace,
      gate: this.opts.gate,
      audit: this.opts.audit,
      dryRun: s.snapshot.dryRun,
      ctx: { runId: s.snapshot.id, taskId, extraRoots: [...overrides.values()] },
      signal,
      log: (stream, text) => this.log(s, stream, taskId, text),
      onUsage: (u) => this.addUsage(s, taskId, u),
    };
  }

  private addUsage(s: RunState, taskId: string, u: { inputTokens: number; outputTokens: number }): void {
    const price = this.opts.config().pricing?.[s.snapshot.model];
    const cost = costOf(u, price);
    const add = (target: Usage) => {
      target.inputTokens += u.inputTokens;
      target.outputTokens += u.outputTokens;
      target.calls += 1;
      target.costUsd += cost;
    };
    const task = s.taskUsage.get(taskId) ?? s.snapshot.tasks.find((t) => t.id === taskId)?.usage ?? emptyUsage();
    add(task);
    s.taskUsage.set(taskId, task);
    if (taskId === PLAN_TASK_ID) s.snapshot.tasks[0].usage = task;
    add(s.snapshot.usage);
  }

  private log(s: RunState, stream: LogLine['stream'], taskId: string, text: string): void {
    const line: LogLine = { runId: s.snapshot.id, taskId, time: Date.now(), stream, text };
    s.logs.push(line);
    if (s.logs.length > MAX_LOG_LINES_PER_RUN) s.logs.splice(0, s.logs.length - MAX_LOG_LINES_PER_RUN);
    this.opts.store?.appendLog(line);
    this.emit('event', { type: 'log', line } satisfies OrchestratorEvent);
  }

  private publish(s: RunState): void {
    this.persist(s);
    this.emit('event', { type: 'run', run: structuredClone(s.snapshot) } satisfies OrchestratorEvent);
  }

  private persist(s: RunState): void {
    this.opts.store?.saveRun({ snapshot: s.snapshot, summaries: Object.fromEntries(s.summaries), worktrees: Object.fromEntries(s.worktrees) });
  }

  private restore(store: RunStore): void {
    for (const rec of store.loadRuns()) {
      const snap = rec.snapshot;
      snap.usage ??= emptyUsage();
      snap.proposals ??= [];
      snap.isolation ??= 'none';
      if (snap.status === 'planning' || snap.status === 'running') {
        snap.status = 'interrupted';
        snap.finishedAt = Date.now();
        for (const t of snap.tasks) {
          if (t.status === 'running' || t.status === 'queued') {
            if (t.status === 'running') t.finishedAt = snap.finishedAt;
            t.status = 'cancelled';
            t.error = 'interrupted by a restart';
          }
        }
      }
      const state = this.newState(snap);
      state.logs = store.loadLogs(snap.id).slice(-MAX_LOG_LINES_PER_RUN);
      state.summaries = new Map(Object.entries(rec.summaries ?? {}));
      state.worktrees = new Map(Object.entries(rec.worktrees ?? {}));
      for (const t of snap.tasks) if (t.usage) state.taskUsage.set(t.id, t.usage);
      this.runs.set(snap.id, state);
      store.saveRun({ snapshot: snap, summaries: rec.summaries ?? {}, worktrees: rec.worktrees ?? {} });
    }
    for (const p of store.loadProposals()) this.proposals.set(p.id, p);
  }
}
