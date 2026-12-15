import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockProvider, type MockStep } from '../src/main/orchestrator/providers/mock';
import { harness, makeRepos, statusOf } from './helpers';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const finish = (summary: string, delayMs = 0): MockStep => ({ call: 'finish', args: { summary }, delayMs });

describe('Orchestrator with the mock provider', () => {
  it('plans, runs workers in dependency order and collects summaries', async () => {
    const { roots } = makeRepos({ alpha: { 'a.txt': 'hello alpha' }, beta: { 'b.txt': 'hello beta' } });
    const provider = new MockProvider({
      plan: () => [
        { id: 'read-a', title: 'Read alpha', repo: 'alpha', instructions: 'read a.txt' },
        { id: 'read-b', title: 'Read beta', repo: 'beta', instructions: 'read b.txt' },
        { id: 'combine', title: 'Combine', repo: 'alpha', instructions: 'write out.txt', dependsOn: ['read-a', 'read-b'] },
      ],
      workers: {
        'read-a': [{ call: 'read_file', args: { repo: 'alpha', path: 'a.txt' } }, finish('alpha says hello')],
        'read-b': [{ call: 'read_file', args: { repo: 'beta', path: 'b.txt' } }, finish('beta says hello')],
        combine: [{ call: 'write_file', args: { repo: 'alpha', path: 'out/combined.txt', content: 'both' } }, finish('written')],
      },
    });
    const h = harness(roots, provider);
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('combine the files'));

    expect(run.status).toBe('done');
    expect(statusOf(run)).toEqual({ plan: 'done', 'read-a': 'done', 'read-b': 'done', combine: 'done' });
    expect(run.tasks.find((t) => t.id === 'read-a')?.summary).toBe('alpha says hello');
    expect(fs.readFileSync(path.join(roots[0], 'out/combined.txt'), 'utf8')).toBe('both');
    expect(h.approvals).toHaveLength(0);
    const combineCalls = provider.calls.filter((c) => c.taskId === 'combine');
    expect(combineCalls.length).toBeGreaterThan(0);
    const actions = h.audit.list().map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['read_file', 'write_file']));
  });

  it('respects the concurrency limit across worker agents', async () => {
    const { roots } = makeRepos({ repo: {} });
    const ids = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'];
    const provider = new MockProvider({
      plan: () => ids.map((id) => ({ id, title: id, repo: 'repo', instructions: '' })),
      workers: Object.fromEntries(ids.map((id) => [id, [finish(id, 40)]])),
    });
    const h = harness(roots, provider, { concurrency: 2 });
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('six tasks'));
    expect(run.status).toBe('done');
    expect(provider.maxInFlight).toBe(2);
  });

  it('propagates a worker failure to dependents and fails the run', async () => {
    const { roots } = makeRepos({ repo: {} });
    const provider = new MockProvider({
      plan: () => [
        { id: 'compile', title: 'Compile', repo: 'repo', instructions: '' },
        { id: 'test', title: 'Test', repo: 'repo', instructions: '', dependsOn: ['compile'] },
        { id: 'lint', title: 'Lint', repo: 'repo', instructions: '' },
      ],
      workers: {
        compile: [{ call: 'fail', args: { reason: 'syntax error in main.ts' } }],
        test: [finish('tests pass')],
        lint: [finish('clean')],
      },
    });
    const h = harness(roots, provider);
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('ci'));
    expect(run.status).toBe('failed');
    expect(statusOf(run)).toMatchObject({ compile: 'failed', test: 'blocked', lint: 'done' });
    expect(run.tasks.find((t) => t.id === 'compile')?.error).toContain('syntax error');
    expect(provider.calls.some((c) => c.taskId === 'test')).toBe(false);
  });

  it('a provider error fails the task, and retry runs it again', async () => {
    const { roots } = makeRepos({ repo: {} });
    const provider = new MockProvider({
      plan: () => [
        { id: 'flaky', title: 'Flaky', repo: 'repo', instructions: '' },
        { id: 'after', title: 'After', repo: 'repo', instructions: '', dependsOn: ['flaky'] },
      ],
      workers: {
        flaky: (attempt) => (attempt === 1 ? [{ throw: 'HTTP 503 from model' }] : [finish('worked on retry')]),
        after: [finish('ran after retry')],
      },
    });
    const h = harness(roots, provider);
    const id = h.orchestrator.startRun('flaky');
    let run = await h.orchestrator.waitForRun(id);
    expect(run.status).toBe('failed');
    expect(statusOf(run)).toMatchObject({ flaky: 'failed', after: 'blocked' });

    expect(h.orchestrator.retryTask(id, 'flaky')).toBe(true);
    run = await h.orchestrator.waitForRun(id);
    expect(run.status).toBe('done');
    expect(run.tasks.find((t) => t.id === 'flaky')).toMatchObject({ status: 'done', attempts: 2, summary: 'worked on retry' });
    expect(statusOf(run).after).toBe('done');
  });

  it('automatic retries via maxAttempts', async () => {
    const { roots } = makeRepos({ repo: {} });
    const provider = new MockProvider({
      plan: () => [{ id: 'x', title: 'x', repo: 'repo', instructions: '' }],
      workers: { x: (attempt) => (attempt < 2 ? [{ throw: 'rate limited' }] : [finish('ok')]) },
    });
    const h = harness(roots, provider, { maxAttempts: 2 });
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('x'));
    expect(run.status).toBe('done');
    expect(run.tasks[1].attempts).toBe(2);
  });

  it('cancels a whole run, aborting agents that are waiting on the model', async () => {
    const { roots } = makeRepos({ repo: {} });
    const provider = new MockProvider({
      plan: () => [
        { id: 'a', title: 'a', repo: 'repo', instructions: '' },
        { id: 'b', title: 'b', repo: 'repo', instructions: '' },
        { id: 'c', title: 'c', repo: 'repo', instructions: '', dependsOn: ['a'] },
      ],
      workers: { a: [{ hang: true }], b: [{ hang: true }], c: [finish('never')] },
    });
    const h = harness(roots, provider);
    const id = h.orchestrator.startRun('hang');
    await sleep(50);
    expect(h.orchestrator.getRun(id)?.status).toBe('running');
    expect(h.orchestrator.cancelRun(id)).toBe(true);
    const run = await h.orchestrator.waitForRun(id);
    expect(run.status).toBe('cancelled');
    expect(statusOf(run)).toMatchObject({ a: 'cancelled', b: 'cancelled', c: 'cancelled' });
  });

  it('cancelling a single task leaves the others running', async () => {
    const { roots } = makeRepos({ repo: {} });
    const provider = new MockProvider({
      plan: () => [
        { id: 'stuck', title: 'stuck', repo: 'repo', instructions: '' },
        { id: 'fine', title: 'fine', repo: 'repo', instructions: '' },
      ],
      workers: { stuck: [{ hang: true }], fine: [finish('ok', 80)] },
    });
    const h = harness(roots, provider);
    const id = h.orchestrator.startRun('one stuck');
    await sleep(30);
    expect(h.orchestrator.cancelTask(id, 'stuck')).toBe(true);
    const run = await h.orchestrator.waitForRun(id);
    expect(statusOf(run)).toMatchObject({ stuck: 'cancelled', fine: 'done' });
    expect(run.status).toBe('cancelled');
  });

  it('sends an invalid plan back to the planner and accepts the corrected one', async () => {
    const { roots } = makeRepos({ repo: {} });
    const provider = new MockProvider({
      planner: [
        { call: 'submit_plan', args: { tasks: [{ id: 'a', title: 'a', repo: 'repo', instructions: '', dependsOn: ['a'] }] } },
        ({ lastResults }) => {
          expect(JSON.stringify(lastResults[0].output)).toContain('invalid plan');
          return { call: 'submit_plan', args: { tasks: [{ id: 'a', title: 'a', repo: 'repo', instructions: '' }] } };
        },
      ],
      workers: { a: [finish('fine')] },
    });
    const h = harness(roots, provider);
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('fix your plan'));
    expect(run.status).toBe('done');
    expect(provider.calls.filter((c) => c.agent === 'planner')).toHaveLength(2);
  });

  it('fails the run when the planner never produces a valid plan', async () => {
    const { roots } = makeRepos({ repo: {} });
    const provider = new MockProvider({
      planner: [{ call: 'submit_plan', args: { tasks: [{ id: 'a', title: 'a', repo: 'nope', instructions: '' }] } }],
      workers: {},
    });
    const h = harness(roots, provider, { maxSteps: 3 });
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('bad'));
    expect(run.status).toBe('failed');
    expect(run.error).toMatch(/planning failed/);
    expect(statusOf(run).plan).toBe('failed');
  });

  it('streams log lines tagged with run and task ids', async () => {
    const { roots } = makeRepos({ repo: { 'x.txt': 'TODO: one' } });
    const provider = new MockProvider({
      plan: () => [{ id: 's', title: 's', repo: 'repo', instructions: '' }],
      workers: { s: [{ call: 'search', args: { query: 'TODO' }, text: 'searching' }, finish('found it')] },
    });
    const h = harness(roots, provider);
    const lines: string[] = [];
    h.orchestrator.on('event', (e) => {
      if (e.type === 'log' && e.line.taskId === 's') lines.push(e.line.text);
    });
    const id = h.orchestrator.startRun('search');
    await h.orchestrator.waitForRun(id);
    expect(lines).toEqual(expect.arrayContaining(['searching', 'finished: found it']));
    expect(h.orchestrator.getLogs(id, 's').length).toBe(lines.length);
  });
});
