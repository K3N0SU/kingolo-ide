import { EventEmitter } from 'node:events';
import type { TaskStatus } from '../../shared/types';

export interface SchedulableTask {
  id: string;
  dependsOn: string[];
}

export interface TaskState {
  status: TaskStatus;
  attempts: number;
  error?: string;
  summary?: string;
  startedAt?: number;
  finishedAt?: number;
}

export type TaskRunner<T> = (task: T, signal: AbortSignal, attempt: number) => Promise<string | void>;

export interface SchedulerOptions {
  concurrency: number;
  maxAttempts?: number;
  initial?: Record<string, Partial<TaskState>>;
}

export class PlanError extends Error {}

export function validatePlan(tasks: SchedulableTask[]): void {
  const ids = new Set<string>();
  for (const t of tasks) {
    if (!t.id) throw new PlanError('task without id');
    if (ids.has(t.id)) throw new PlanError(`duplicate task id "${t.id}"`);
    ids.add(t.id);
  }
  for (const t of tasks) {
    for (const d of t.dependsOn) {
      if (!ids.has(d)) throw new PlanError(`task "${t.id}" depends on unknown task "${d}"`);
      if (d === t.id) throw new PlanError(`task "${t.id}" depends on itself`);
    }
  }
  const indegree = new Map(tasks.map((t) => [t.id, t.dependsOn.length]));
  const dependents = new Map<string, string[]>();
  for (const t of tasks) for (const d of t.dependsOn) dependents.set(d, [...(dependents.get(d) ?? []), t.id]);
  const ready = tasks.filter((t) => t.dependsOn.length === 0).map((t) => t.id);
  let seen = 0;
  while (ready.length) {
    const id = ready.pop()!;
    seen++;
    for (const n of dependents.get(id) ?? []) {
      const left = indegree.get(n)! - 1;
      indegree.set(n, left);
      if (left === 0) ready.push(n);
    }
  }
  if (seen !== tasks.length) {
    const stuck = [...indegree].filter(([, n]) => n > 0).map(([id]) => id);
    throw new PlanError(`dependency cycle between: ${stuck.join(', ')}`);
  }
}

export class TaskScheduler<T extends SchedulableTask> extends EventEmitter {
  private readonly tasks: T[];
  private readonly states = new Map<string, TaskState>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly idleWaiters: Array<() => void> = [];
  private running = 0;
  private stopped = false;
  private readonly concurrency: number;
  private readonly maxAttempts: number;

  constructor(tasks: T[], private readonly runner: TaskRunner<T>, opts: SchedulerOptions) {
    super();
    validatePlan(tasks);
    this.tasks = tasks;
    this.concurrency = Math.max(1, Math.floor(opts.concurrency));
    this.maxAttempts = Math.max(1, Math.floor(opts.maxAttempts ?? 1));
    for (const t of tasks) {
      const prev = opts.initial?.[t.id];
      if (prev?.status === 'done') this.states.set(t.id, { ...prev, status: 'done', attempts: prev.attempts ?? 1 });
      else this.states.set(t.id, { status: 'queued', attempts: prev?.attempts ?? 0 });
    }
  }

  start(): Promise<void> {
    const idle = this.whenIdle();
    this.pump();
    return idle;
  }

  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  get runningCount(): number {
    return this.running;
  }

  state(id: string): TaskState {
    const s = this.states.get(id);
    if (!s) throw new Error(`unknown task ${id}`);
    return { ...s };
  }

  list(): Array<T & TaskState> {
    return this.tasks.map((t) => ({ ...t, ...this.states.get(t.id)! }));
  }

  cancelTask(id: string): boolean {
    const s = this.states.get(id);
    if (!s) return false;
    if (s.status === 'queued') {
      this.finish(id, 'cancelled', { error: 'cancelled' });
      this.pump();
      return true;
    }
    if (s.status === 'running') {
      this.controllers.get(id)?.abort();
      this.finish(id, 'cancelled', { error: 'cancelled' });
      this.running--;
      this.pump();
      return true;
    }
    return false;
  }

  cancelAll(): void {
    this.stopped = true;
    for (const t of this.tasks) {
      const s = this.states.get(t.id)!;
      if (s.status === 'running') {
        this.controllers.get(t.id)?.abort();
        this.finish(t.id, 'cancelled', { error: 'cancelled' });
        this.running--;
      } else if (s.status === 'queued') {
        this.finish(t.id, 'cancelled', { error: 'cancelled' });
      }
    }
    this.checkIdle();
  }

  retry(id: string): boolean {
    const s = this.states.get(id);
    if (!s || !['failed', 'cancelled', 'blocked'].includes(s.status)) return false;
    this.stopped = false;
    const reset = (taskId: string) => {
      const st = this.states.get(taskId)!;
      this.states.set(taskId, { status: 'queued', attempts: st.attempts });
      this.emit('change', taskId);
    };
    reset(id);
    const visit = (parent: string) => {
      for (const t of this.tasks) {
        if (!t.dependsOn.includes(parent)) continue;
        const st = this.states.get(t.id)!;
        if (st.status === 'blocked' || st.status === 'cancelled') {
          reset(t.id);
          visit(t.id);
        }
      }
    };
    visit(id);
    this.pump();
    return true;
  }

  private isIdle(): boolean {
    return [...this.states.values()].every((s) => s.status !== 'queued' && s.status !== 'running');
  }

  private checkIdle(): void {
    if (!this.isIdle()) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  private finish(id: string, status: TaskStatus, extra: Partial<TaskState> = {}): void {
    const prev = this.states.get(id)!;
    this.states.set(id, { ...prev, ...extra, status, finishedAt: Date.now() });
    this.controllers.delete(id);
    this.emit('change', id);
  }

  private pump(): void {
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of this.tasks) {
        const s = this.states.get(t.id)!;
        if (s.status !== 'queued') continue;
        const bad = t.dependsOn.find((d) => {
          const ds = this.states.get(d)!.status;
          return ds === 'failed' || ds === 'cancelled' || ds === 'blocked';
        });
        if (bad) {
          this.finish(t.id, 'blocked', { error: `dependency "${bad}" did not complete` });
          changed = true;
        }
      }
    }

    if (!this.stopped) {
      for (const t of this.tasks) {
        if (this.running >= this.concurrency) break;
        const s = this.states.get(t.id)!;
        if (s.status !== 'queued') continue;
        if (!t.dependsOn.every((d) => this.states.get(d)!.status === 'done')) continue;
        this.launch(t);
      }
    }
    this.checkIdle();
  }

  private launch(task: T): void {
    const prev = this.states.get(task.id)!;
    const attempt = prev.attempts + 1;
    const controller = new AbortController();
    this.controllers.set(task.id, controller);
    this.states.set(task.id, { status: 'running', attempts: attempt, startedAt: Date.now() });
    this.running++;
    this.emit('change', task.id);

    const settle = (ok: boolean, value: unknown) => {
      if (this.controllers.get(task.id) !== controller || controller.signal.aborted) return;
      this.running--;
      if (ok) {
        this.finish(task.id, 'done', { summary: typeof value === 'string' ? value : undefined, error: undefined });
      } else {
        const message = value instanceof Error ? value.message : String(value);
        if (attempt < this.maxAttempts && !this.stopped) {
          this.controllers.delete(task.id);
          this.states.set(task.id, { status: 'queued', attempts: attempt, error: message });
          this.emit('change', task.id);
        } else {
          this.finish(task.id, 'failed', { error: message });
        }
      }
      this.pump();
    };

    let result: Promise<string | void>;
    try {
      result = Promise.resolve(this.runner(task, controller.signal, attempt));
    } catch (err) {
      result = Promise.reject(err);
    }
    result.then(
      (v) => settle(true, v),
      (e) => settle(false, e),
    );
  }
}
