import { describe, expect, it } from 'vitest';
import { PlanError, TaskScheduler, validatePlan } from '../src/main/orchestrator/scheduler';

type T = { id: string; dependsOn: string[] };
const t = (id: string, ...dependsOn: string[]): T => ({ id, dependsOn });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function abortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    });
  });
}

describe('validatePlan', () => {
  it('rejects unknown dependencies, duplicates, self references and cycles', () => {
    expect(() => validatePlan([t('a', 'x')])).toThrow(PlanError);
    expect(() => validatePlan([t('a'), t('a')])).toThrow(/duplicate/);
    expect(() => validatePlan([t('a', 'a')])).toThrow(/itself/);
    expect(() => validatePlan([t('a', 'c'), t('b', 'a'), t('c', 'b')])).toThrow(/cycle/);
    expect(() => validatePlan([t('a'), t('b', 'a'), t('c', 'a', 'b')])).not.toThrow();
  });
});

describe('TaskScheduler', () => {
  it('starts a task only after all of its dependencies are done', async () => {
    const order: string[] = [];
    const s = new TaskScheduler([t('c', 'a', 'b'), t('a'), t('b', 'a')], async (task) => {
      order.push(`start:${task.id}`);
      await sleep(10);
      order.push(`end:${task.id}`);
    }, { concurrency: 4 });
    await s.start();
    expect(order.indexOf('start:b')).toBeGreaterThan(order.indexOf('end:a'));
    expect(order.indexOf('start:c')).toBeGreaterThan(order.indexOf('end:b'));
    expect(s.list().every((x) => x.status === 'done')).toBe(true);
  });

  it('never runs more tasks at once than the concurrency limit, and does reach it', async () => {
    let active = 0;
    let peak = 0;
    const tasks = Array.from({ length: 8 }, (_, i) => t(`t${i}`));
    const s = new TaskScheduler(tasks, async () => {
      active++;
      peak = Math.max(peak, active);
      await sleep(20);
      active--;
    }, { concurrency: 3 });
    await s.start();
    expect(peak).toBe(3);
  });

  it('runs independent tasks in parallel', async () => {
    const started = Date.now();
    const s = new TaskScheduler([t('a'), t('b'), t('c')], () => sleep(100), { concurrency: 3 });
    await s.start();
    expect(Date.now() - started).toBeLessThan(250);
  });

  it('marks everything downstream of a failure as blocked and still runs unrelated tasks', async () => {
    const ran: string[] = [];
    const s = new TaskScheduler([t('a'), t('b', 'a'), t('c', 'b'), t('d')], async (task) => {
      ran.push(task.id);
      if (task.id === 'a') throw new Error('compile error');
    }, { concurrency: 2 });
    await s.start();
    expect(s.state('a')).toMatchObject({ status: 'failed', error: 'compile error' });
    expect(s.state('b').status).toBe('blocked');
    expect(s.state('c').status).toBe('blocked');
    expect(s.state('d').status).toBe('done');
    expect(ran.sort()).toEqual(['a', 'd']);
  });

  it('cancels a running task through its abort signal and blocks its dependents', async () => {
    let aborted = false;
    const s = new TaskScheduler([t('slow'), t('after', 'slow')], async (task, signal) => {
      if (task.id === 'slow') {
        try {
          await abortable(5000, signal);
        } catch (e) {
          aborted = true;
          throw e;
        }
      }
    }, { concurrency: 2 });
    const done = s.start();
    await sleep(20);
    expect(s.state('slow').status).toBe('running');
    expect(s.cancelTask('slow')).toBe(true);
    await done;
    expect(aborted).toBe(true);
    expect(s.state('slow').status).toBe('cancelled');
    expect(s.state('after').status).toBe('blocked');
  });

  it('cancelAll stops running and queued work', async () => {
    const started: string[] = [];
    const s = new TaskScheduler([t('a'), t('b'), t('c')], async (task, signal) => {
      started.push(task.id);
      await abortable(5000, signal);
    }, { concurrency: 1 });
    const done = s.start();
    await sleep(20);
    s.cancelAll();
    await done;
    expect(started).toEqual(['a']);
    expect(s.list().map((x) => x.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('retries automatically up to maxAttempts', async () => {
    let calls = 0;
    const s = new TaskScheduler([t('flaky')], async (_task, _signal, attempt) => {
      calls++;
      if (attempt < 3) throw new Error(`attempt ${attempt} failed`);
      return 'ok on 3';
    }, { concurrency: 1, maxAttempts: 3 });
    await s.start();
    expect(calls).toBe(3);
    expect(s.state('flaky')).toMatchObject({ status: 'done', attempts: 3, summary: 'ok on 3' });
  });

  it('manual retry re-queues a failed task and its blocked dependents', async () => {
    let fail = true;
    const s = new TaskScheduler([t('build'), t('deploy', 'build')], async (task) => {
      if (task.id === 'build' && fail) throw new Error('boom');
    }, { concurrency: 2 });
    await s.start();
    expect(s.state('deploy').status).toBe('blocked');
    expect(s.retry('deploy')).toBe(true);
    await s.whenIdle();
    expect(s.state('deploy').status).toBe('blocked');

    fail = false;
    expect(s.retry('build')).toBe(true);
    await s.whenIdle();
    expect(s.state('build')).toMatchObject({ status: 'done', attempts: 2 });
    expect(s.state('deploy').status).toBe('done');
    expect(s.retry('build')).toBe(false);
  });

  it('ignores the result of an attempt that was cancelled', async () => {
    const s = new TaskScheduler([t('a')], async () => {
      await sleep(50);
      return 'late';
    }, { concurrency: 1 });
    const done = s.start();
    await sleep(5);
    s.cancelTask('a');
    await done;
    await sleep(80);
    expect(s.state('a').status).toBe('cancelled');
    expect(s.runningCount).toBe(0);
  });
});
