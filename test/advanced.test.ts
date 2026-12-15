import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { costOf } from '../src/main/orchestrator/orchestrator';
import { MockProvider, type MockStep } from '../src/main/orchestrator/providers/mock';
import { executeTool } from '../src/main/orchestrator/tools';
import { findSymbols, keywords, packContext, repoMap, symbolIndex } from '../src/main/services/context';
import { RunStore } from '../src/main/services/runStore';
import { Workspace } from '../src/main/services/workspace';
import type { LogLine } from '../src/shared/types';
import { harness, initRepo, makeRepos, statusOf, tempDir } from './helpers';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const finish = (summary: string): MockStep => ({ call: 'finish', args: { summary } });

describe('token and cost accounting', () => {
  it('sums usage per task and per run and prices it per model', async () => {
    const { roots } = makeRepos({ repo: { 'a.txt': 'x' } });
    const provider = new MockProvider({
      plan: () => [
        { id: 'a', title: 'a', repo: 'repo', instructions: '' },
        { id: 'b', title: 'b', repo: 'repo', instructions: '' },
      ],
      workers: { a: [{ call: 'read_file', args: { repo: 'repo', path: 'a.txt' } }, finish('a')], b: [finish('b')] },
    });
    const pricing = { scripted: { input: 2, output: 10 } };
    const h = harness(roots, provider, { pricing });
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('count tokens'));
    const byId = Object.fromEntries(run.tasks.map((t) => [t.id, t.usage]));
    expect(byId.plan?.calls).toBe(1);
    expect(byId.a?.calls).toBe(2);
    expect(byId.b?.calls).toBe(1);
    const sum = (k: 'inputTokens' | 'outputTokens' | 'calls') => run.tasks.reduce((n, t) => n + (t.usage?.[k] ?? 0), 0);
    expect(run.usage.calls).toBe(4);
    expect(run.usage.inputTokens).toBe(sum('inputTokens'));
    expect(run.usage.outputTokens).toBe(sum('outputTokens'));
    expect(run.usage.inputTokens).toBeGreaterThan(100);
    expect(run.usage.costUsd).toBeCloseTo(costOf(run.usage, pricing.scripted), 10);
    expect(run.usage.costUsd).toBeGreaterThan(0);
  });

  it('costs nothing when the model has no price', () => {
    expect(costOf({ inputTokens: 1000, outputTokens: 1000 })).toBe(0);
    expect(costOf({ inputTokens: 1_000_000, outputTokens: 2_000_000 }, { input: 0.75, output: 3.75 })).toBeCloseTo(8.25);
  });
});

class CrashableStore extends RunStore {
  dead = false;
  override saveRun(r: Parameters<RunStore['saveRun']>[0]): void {
    if (!this.dead) super.saveRun(r);
  }
  override appendLog(l: LogLine): void {
    if (!this.dead) super.appendLog(l);
  }
}

describe('crash-safe job persistence', () => {
  it('restores an interrupted run after a restart and resumes only the unfinished tasks', async () => {
    const { roots } = makeRepos({ repo: {} });
    const dir = tempDir('clickscript-store-');
    const store = new CrashableStore(dir);
    const first = new MockProvider({
      plan: () => [
        { id: 'compile', title: 'Compile', repo: 'repo', instructions: '' },
        { id: 'package', title: 'Package', repo: 'repo', instructions: '', dependsOn: ['compile'] },
        { id: 'lint', title: 'Lint', repo: 'repo', instructions: '' },
      ],
      workers: { compile: [finish('compiled 12 files')], package: [{ hang: true }], lint: [{ hang: true }] },
    });
    const h1 = harness(roots, first, { store });
    const id = h1.orchestrator.startRun('ship it');
    for (let i = 0; i < 50 && h1.orchestrator.getRun(id)?.tasks.find((t) => t.id === 'package')?.status !== 'running'; i++) await sleep(20);
    store.flush();

    store.dead = true;
    h1.orchestrator.cancelRun(id);

    const second = new MockProvider({ plan: () => [], workers: { package: [finish('packaged')], lint: [finish('clean')] } });
    const h2 = harness(roots, second, { store: new RunStore(dir) });
    const restored = h2.orchestrator.getRun(id)!;
    expect(restored.status).toBe('interrupted');
    expect(statusOf(restored)).toMatchObject({ plan: 'done', compile: 'done', package: 'cancelled', lint: 'cancelled' });
    expect(restored.tasks.find((t) => t.id === 'package')?.finishedAt).toBeTypeOf('number');
    expect(h2.orchestrator.getLogs(id, 'compile').some((l) => l.text.includes('compiled 12 files'))).toBe(true);

    expect(h2.orchestrator.resumeRun(id)).toBe(true);
    const run = await h2.orchestrator.waitForRun(id);
    expect(run.status).toBe('done');
    expect(statusOf(run)).toMatchObject({ compile: 'done', package: 'done', lint: 'done' });
    expect(second.calls.some((c) => c.taskId === 'compile' || c.agent === 'planner')).toBe(false);
    expect(second.systems.get('package')).toContain('compile: compiled 12 files');

    const reloaded = harness(roots, second, { store: new RunStore(dir) }).orchestrator.getRun(id)!;
    expect(reloaded.status).toBe('done');
  });

  it('re-plans when the restart happened during planning', async () => {
    const { roots } = makeRepos({ repo: {} });
    const dir = tempDir('clickscript-store-');
    const store = new CrashableStore(dir);
    const h1 = harness(roots, new MockProvider({ planner: [{ hang: true }], workers: {} }), { store });
    const id = h1.orchestrator.startRun('plan slowly');
    await sleep(30);
    store.dead = true;
    h1.orchestrator.cancelRun(id);

    const p2 = new MockProvider({ plan: () => [{ id: 'x', title: 'x', repo: 'repo', instructions: '' }], workers: { x: [finish('ok')] } });
    const h2 = harness(roots, p2, { store: new RunStore(dir) });
    expect(h2.orchestrator.getRun(id)?.status).toBe('interrupted');
    h2.orchestrator.resumeRun(id);
    const run = await h2.orchestrator.waitForRun(id);
    expect(run.status).toBe('done');
    expect(statusOf(run)).toEqual({ plan: 'done', x: 'done' });
  });
});

describe('isolated worktrees and hunk review', () => {
  it('runs agents in a worktree, builds there, and applies only the accepted hunks', async () => {
    const original = Array.from({ length: 30 }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
    const root = await initRepo({ 'src/values.js': original, 'package.json': '{"name":"lib"}\n', '.gitignore': 'dist/\n' }, path.join(tempDir(), 'lib'));
    const edited = original.replace('const v2 = 2;', 'const v2 = 200;').replace('const v25 = 25;', 'const v25 = 2500;');
    const provider = new MockProvider({
      plan: () => [
        { id: 'edit', title: 'Edit values', repo: 'lib', instructions: '' },
        { id: 'build', title: 'Build', repo: 'lib', instructions: '', dependsOn: ['edit'] },
      ],
      workers: {
        edit: [
          { call: 'write_file', args: { repo: 'lib', path: 'src/values.js', content: edited } },
          { call: 'write_file', args: { repo: 'lib', path: 'src/new.js', content: 'export const added = true;\n' } },
          finish('edited'),
        ],
        build: [
          { call: 'run_command', args: { repo: 'lib', command: `node -e "const t=require('fs').readFileSync('src/values.js','utf8'); require('fs').mkdirSync('dist',{recursive:true}); require('fs').writeFileSync('dist/out.txt', t); process.exit(t.includes('v2 = 200')?0:3)"` } },
          ({ lastResults }) => ((lastResults[0].output as { exitCode: number }).exitCode === 0 ? finish('built') : { call: 'fail', args: { reason: 'build saw old files' } }),
        ],
      },
    });
    const worktreeDir = tempDir('clickscript-wts-');
    const h = harness([root], provider, { isolation: 'worktree', worktreeDir, decide: () => 'once' });
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('bump values'));
    expect(run.status).toBe('done');
    expect(run.isolation).toBe('worktree');
    expect(h.approvals.map((a) => a.kind)).toEqual(['shell']);

    expect(fs.readFileSync(path.join(root, 'src/values.js'), 'utf8')).toBe(original);
    expect(fs.existsSync(path.join(root, 'dist'))).toBe(false);
    expect(fs.existsSync(path.join(worktreeDir, run.id, 'lib'))).toBe(false);

    expect(run.proposals).toEqual([`${run.id}-lib`]);
    const proposal = h.orchestrator.getProposal(run.proposals[0])!;
    expect(proposal.files.map((f) => [f.path, f.status]).sort()).toEqual([
      ['src/new.js', 'added'],
      ['src/values.js', 'modified'],
    ]);
    const values = proposal.files.find((f) => f.path === 'src/values.js')!;
    expect(values.hunks).toHaveLength(2);

    const accepted = [values.hunks[1].id, ...proposal.files.find((f) => f.path === 'src/new.js')!.hunks.map((x) => x.id)];
    const applied = await h.orchestrator.applyProposal(proposal.id, accepted);
    expect(applied.status).toBe('partially-applied');
    const now = fs.readFileSync(path.join(root, 'src/values.js'), 'utf8');
    expect(now).toContain('const v2 = 2;');
    expect(now).toContain('const v25 = 2500;');
    expect(fs.readFileSync(path.join(root, 'src/new.js'), 'utf8')).toBe('export const added = true;\n');
    await expect(h.orchestrator.applyProposal(proposal.id, accepted)).rejects.toThrow(/already/);
    expect(h.audit.list().some((e) => e.action === 'apply_proposal' && e.detail === '2/3 hunks')).toBe(true);
  });

  it('keeps worktrees of a failed run so a retry continues there', async () => {
    const root = await initRepo({ 'a.txt': 'a\n' }, path.join(tempDir(), 'app'));
    const provider = new MockProvider({
      plan: () => [{ id: 'edit', title: 'edit', repo: 'app', instructions: '' }],
      workers: {
        edit: (attempt) =>
          attempt === 1
            ? [{ call: 'write_file', args: { repo: 'app', path: 'a.txt', content: 'half done\n' } }, { call: 'fail', args: { reason: 'flaky' } }]
            : [{ call: 'write_file', args: { repo: 'app', path: 'a.txt', content: 'done\n' } }, finish('ok')],
      },
    });
    const worktreeDir = tempDir('clickscript-wts-');
    const h = harness([root], provider, { isolation: 'worktree', worktreeDir });
    const id = h.orchestrator.startRun('edit');
    let run = await h.orchestrator.waitForRun(id);
    expect(run.status).toBe('failed');
    expect(fs.existsSync(path.join(worktreeDir, id, 'app', 'a.txt'))).toBe(true);
    expect(run.proposals).toEqual([]);

    h.orchestrator.retryTask(id, 'edit');
    run = await h.orchestrator.waitForRun(id);
    expect(run.status).toBe('done');
    const p = h.orchestrator.getProposal(run.proposals[0])!;
    await h.orchestrator.applyProposal(p.id, p.files.flatMap((f) => f.hunks.map((x) => x.id)));
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('done\n');
  });
});

describe('cross-repo jobs', () => {
  it('builds repo A, then runs repo B tests against A inside sibling worktrees', async () => {
    const base = tempDir('clickscript-xrepo-');
    const a = await initRepo(
      { 'build.js': "require('fs').mkdirSync('dist',{recursive:true}); require('fs').writeFileSync('dist/api.json', JSON.stringify({routes:['GET /cart']}));\n", '.gitignore': 'dist/\n' },
      path.join(base, 'api'),
    );
    const b = await initRepo(
      { 'check.js': "const api=require('../api/dist/api.json'); if(!api.routes.includes('GET /cart')) process.exit(1); console.log('contract ok');\n" },
      path.join(base, 'web'),
    );
    const run = (repo: string, command: string, id: string): MockStep[] => [
      { call: 'run_command', args: { repo, command } },
      ({ lastResults }) => ((lastResults[0].output as { exitCode: number }).exitCode === 0 ? finish(`${id} ok`) : { call: 'fail', args: { reason: `${id} failed` } }),
    ];
    const provider = new MockProvider({
      plan: () => [
        { id: 'build-api', title: 'Build api', repo: 'api', instructions: '' },
        { id: 'test-web', title: 'Contract test web against api', repo: 'web', instructions: '', dependsOn: ['build-api'] },
      ],
      workers: { 'build-api': run('api', 'node build.js', 'build'), 'test-web': run('web', 'node check.js', 'test') },
    });
    const h = harness([a, b], provider, { isolation: 'worktree', worktreeDir: tempDir('clickscript-wts-'), decide: () => 'always-repo' });
    const res = await h.orchestrator.waitForRun(h.orchestrator.startRun('build api then test web'));
    expect(statusOf(res)).toMatchObject({ 'build-api': 'done', 'test-web': 'done' });
    expect(h.orchestrator.getLogs(res.id, 'test-web').map((l) => l.text).join('')).toContain('contract ok');
    expect(fs.existsSync(path.join(a, 'dist'))).toBe(false);
  });
});

describe('repository context packing', () => {
  const examples = path.resolve(__dirname, '../examples');

  it('indexes symbols and finds them by name', async () => {
    const syms = await symbolIndex(path.join(examples, 'web-app'), 0);
    expect(findSymbols(syms, 'formatPrice')[0]).toMatchObject({ name: 'formatPrice', kind: 'function', file: 'src/format.js', line: 1 });
    expect(findSymbols(syms, 'render')[0]).toMatchObject({ file: 'src/app.js' });
  });

  it('indexes Java, Python, Rust and Go', async () => {
    const { roots } = makeRepos({
      poly: {
        'Main.java': 'public class Main {\n    public static void main(String[] args) {\n    }\n}\n',
        'tool.py': 'class Parser:\n    def parse(self):\n        pass\n',
        'lib.rs': 'pub struct Config {}\npub fn load() {}\n',
        'main.go': 'type Server struct {}\nfunc (s *Server) Start() {}\n',
      },
    });
    const names = (await symbolIndex(roots[0], 0)).map((s) => `${s.kind}:${s.name}`);
    expect(names).toEqual(expect.arrayContaining(['class:Main', 'method:main', 'class:Parser', 'def:parse', 'struct:Config', 'fn:load', 'struct:Server', 'func:Start']));
  });

  it('builds a repo map and a packed context within budget', async () => {
    const map = await repoMap(path.join(examples, 'api-service'), 2000);
    expect(map).toContain('src/routes.js: listCart(function), health(function)');
    expect(keywords('Rename formatPrice to formatMoney in the cart view')).toEqual(expect.arrayContaining(['formatPrice', 'formatMoney']));
    const ctx = await packContext({ repoRoot: path.join(examples, 'web-app'), text: 'Change formatPrice to show euros', budget: 1500 });
    expect(ctx.length).toBeLessThanOrEqual(1504);
    expect(ctx).toContain('formatPrice (function) src/format.js:1');
    expect(ctx).toMatch(/src\/app\.js:\d+: import \{ formatPrice \}/);
  });

  it('exposes find_symbol and repo_map as agent tools', async () => {
    const ws = new Workspace([path.join(examples, 'web-app'), path.join(examples, 'api-service')]);
    const h = harness([], new MockProvider({ workers: {} }));
    const env = { workspace: ws, gate: { check: async () => 'allowed' } as never, audit: h.audit, dryRun: false, ctx: { runId: 'r', taskId: 't' }, signal: new AbortController().signal, log: () => {} };
    const found = (await executeTool({ id: '1', name: 'find_symbol', args: { name: 'listCart' } }, env)) as { matches: string[] };
    expect(found.matches[0]).toBe('api-service/src/routes.js:1 function listCart');
    const map = (await executeTool({ id: '2', name: 'repo_map', args: { repo: 'web-app' } }, env)) as { outline: string };
    expect(map.outline).toContain('src/format.js: formatPrice(function)');
  });

  it('puts packed context into worker prompts', async () => {
    const { roots } = makeRepos({ shop: { 'src/cart.ts': 'export function totalPrice(items: number[]) {\n  return items.reduce((a, b) => a + b, 0);\n}\n' } });
    const provider = new MockProvider({
      plan: () => [{ id: 'fix', title: 'Round totalPrice to cents', repo: 'shop', instructions: 'Make totalPrice round to two decimals.' }],
      workers: { fix: [finish('done')] },
    });
    const h = harness(roots, provider, { contextBudget: 3000 });
    await h.orchestrator.waitForRun(h.orchestrator.startRun('round prices'));
    expect(provider.systems.get('fix')).toContain('totalPrice (function) src/cart.ts:1');
    expect(provider.systems.get('plan')).toContain('src/cart.ts: totalPrice(function)');
  });
});
