import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDemoScript, MockProvider } from '../src/main/orchestrator/providers/mock';
import { Workspace } from '../src/main/services/workspace';
import { runCommand } from '../src/main/services/shell';
import { harness, initRepo, makeRepos, statusOf, tempDir } from './helpers';

const examples = path.resolve(__dirname, '../examples');

function copyExamples(): string[] {
  const base = tempDir('clickscript-e2e-');
  return ['web-app', 'api-service'].map((name) => {
    const dest = path.join(base, name);
    fs.cpSync(path.join(examples, name), dest, {
      recursive: true,
      filter: (src) => !/[\\/](dist|\.clickscript)([\\/]|$)/.test(src),
    });
    return dest;
  });
}

describe('end to end with real shell commands', () => {
  it('builds two repos in parallel, tests one against the other, and writes a report', async () => {
    const roots = copyExamples();
    const workspace = new Workspace(roots);
    const provider = new MockProvider(createDemoScript(workspace, 0));
    const h = harness(roots, provider, { concurrency: 3, decide: () => 'always-repo' });
    const logs: string[] = [];
    h.orchestrator.on('event', (e) => e.type === 'log' && logs.push(e.line.text));

    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('Build every repo and write a report'));

    expect(run.status).toBe('done');
    expect(statusOf(run)).toEqual({
      plan: 'done',
      'inspect-web-app': 'done',
      'build-web-app': 'done',
      'inspect-api-service': 'done',
      'build-api-service': 'done',
      'test-web-app': 'done',
      report: 'done',
    });
    expect(run.tasks.find((t) => t.id === 'test-web-app')?.dependsOn.sort()).toEqual(['build-api-service', 'build-web-app']);
    expect(run.tasks.find((t) => t.id === 'test-web-app')?.title).toBe('Test web-app against api-service');
    expect(fs.existsSync(path.join(roots[0], 'dist', 'bundle.js'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(roots[1], 'dist', 'routes.json'), 'utf8'))).toHaveLength(2);
    expect(fs.readFileSync(path.join(roots[0], '.clickscript', 'build-report.md'), 'utf8')).toContain('test-web-app: ok');
    expect(logs.join('')).toContain('bundled 2 file(s)');
    expect(logs.join('')).toContain('compiled 2 route(s)');
    expect(logs.join('')).toContain('contract ok: 2 routes served by api-service');
    expect(h.approvals.map((a) => a.kind)).toEqual(['shell', 'shell']);
    expect(h.audit.list().filter((e) => e.action === 'run_command').every((e) => e.note?.startsWith('exit 0'))).toBe(true);
    expect(run.tasks.find((t) => t.id === 'inspect-web-app')?.summary).toContain('1 TODO');
  });

  it('runs npm --version as a build task and fails the task on a non-zero exit', async () => {
    const { roots } = makeRepos({ tool: {} });
    const provider = new MockProvider({
      plan: () => [
        { id: 'npm-version', title: 'npm --version', repo: 'tool', instructions: '' },
        { id: 'broken', title: 'broken build', repo: 'tool', instructions: '' },
        { id: 'deploy', title: 'deploy', repo: 'tool', instructions: '', dependsOn: ['broken'] },
      ],
      workers: {
        'npm-version': [
          { call: 'run_command', args: { repo: 'tool', command: 'npm --version' } },
          ({ lastResults }) => {
            const out = lastResults[0].output as { exitCode: number; output: string };
            return out.exitCode === 0
              ? { call: 'finish', args: { summary: `npm ${out.output.trim()}` } }
              : { call: 'fail', args: { reason: 'npm missing' } };
          },
        ],
        broken: [
          { call: 'run_command', args: { repo: 'tool', command: 'node -e "console.error(\'type error\'); process.exit(2)"' } },
          ({ lastResults }) => ({ call: 'fail', args: { reason: `exit ${(lastResults[0].output as { exitCode: number }).exitCode}` } }),
        ],
        deploy: [{ call: 'finish', args: { summary: 'should not run' } }],
      },
    });
    const h = harness(roots, provider, { decide: () => 'once' });
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('check npm'));
    expect(statusOf(run)).toMatchObject({ 'npm-version': 'done', broken: 'failed', deploy: 'blocked' });
    expect(run.tasks.find((t) => t.id === 'npm-version')?.summary).toMatch(/^npm \d+\.\d+\.\d+/);
    expect(run.tasks.find((t) => t.id === 'broken')?.error).toBe('exit 2');
    expect(h.orchestrator.getLogs(run.id, 'broken').map((l) => l.text).join('')).toContain('type error');
  });

  it('cancelling a run kills a long-running shell command', async () => {
    const { roots } = makeRepos({ tool: {} });
    const provider = new MockProvider({
      plan: () => [{ id: 'long', title: 'long build', repo: 'tool', instructions: '' }],
      workers: { long: [{ call: 'run_command', args: { repo: 'tool', command: 'node -e "setTimeout(() => {}, 60000)"' } }] },
    });
    const h = harness(roots, provider, { decide: () => 'once' });
    const id = h.orchestrator.startRun('long');
    await new Promise((r) => setTimeout(r, 800));
    const started = Date.now();
    h.orchestrator.cancelRun(id);
    const run = await h.orchestrator.waitForRun(id);
    expect(run.status).toBe('cancelled');
    expect(Date.now() - started).toBeLessThan(5000);
    await new Promise((r) => setTimeout(r, 1500));
    const entry = h.audit.list().find((e) => e.action === 'run_command');
    expect(entry?.note).toContain('cancelled');
  });

  it('resolves TODOs in isolated worktrees, builds and tests there, and proposes reviewable diffs', async () => {
    const roots = copyExamples();
    for (const r of roots) await initRepo({}, r);
    const workspace = new Workspace(roots);
    const provider = new MockProvider(createDemoScript(workspace, 0));
    const h = harness(roots, provider, { concurrency: 3, decide: () => 'always-repo', isolation: 'worktree', worktreeDir: tempDir('clickscript-wts-') });
    const run = await h.orchestrator.waitForRun(h.orchestrator.startRun('Fix the TODOs in every repo, then build and test'));

    expect(run.status).toBe('done');
    expect(statusOf(run)).toMatchObject({ 'fix-web-app': 'done', 'fix-api-service': 'done', 'test-web-app': 'done', 'build-api-service': 'done' });
    for (const r of roots) expect((await runCommand('git status --porcelain', { cwd: r })).output.trim()).toBe('');
    expect(fs.existsSync(path.join(roots[1], 'dist'))).toBe(false);

    const proposals = run.proposals.map((id) => h.orchestrator.getProposal(id)!);
    expect(proposals.map((p) => p.repo).sort()).toEqual(['api-service', 'web-app']);
    const api = proposals.find((p) => p.repo === 'api-service')!;
    expect(api.files.map((f) => f.path)).toEqual(['src/routes.js']);
    expect(api.files[0].hunks.length).toBeGreaterThanOrEqual(1);

    for (const p of proposals) await h.orchestrator.applyProposal(p.id, p.files.flatMap((f) => f.hunks.map((x) => x.id)));
    expect(fs.readFileSync(path.join(roots[1], 'src', 'routes.js'), 'utf8')).toContain("'GET /cart': requireAuth(listCart)");
    expect(fs.readFileSync(path.join(roots[0], 'src', 'app.js'), 'utf8')).toContain('export async function loadCart');
    for (const [i, cmd] of [[1, 'npm run build'], [0, 'npm run build'], [0, 'npm test']] as const) {
      const res = await runCommand(cmd, { cwd: roots[i] });
      expect(res.exitCode, `${cmd} in ${roots[i]}: ${res.output}`).toBe(0);
    }
  });
});
