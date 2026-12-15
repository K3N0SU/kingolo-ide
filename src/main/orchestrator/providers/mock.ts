import fs from 'node:fs';
import path from 'node:path';
import type { Workspace } from '../../services/workspace';
import type { ChatMessage, GenerateRequest, ModelProvider, ModelTurn, ToolResult } from '../provider';

export type MockStep =
  | { call: string; args?: Record<string, unknown>; text?: string; delayMs?: number }
  | { text: string; delayMs?: number }
  | { throw: string; delayMs?: number }
  | { hang: true }
  | ((ctx: { lastResults: ToolResult[]; attempt: number }) => MockStep);

type MockAction = Exclude<MockStep, (...args: never[]) => unknown>;

export interface RawPlanTask {
  id: string;
  title: string;
  repo: string;
  instructions: string;
  dependsOn?: string[];
}

export interface MockScript {
  planner?: MockStep[];
  plan?: (request: string) => RawPlanTask[];
  planDelayMs?: number;
  workers: Record<string, MockStep[] | ((attempt: number) => MockStep[])>;
  defaultWorker?: MockStep[];
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

export class MockProvider implements ModelProvider {
  readonly name = 'mock';
  readonly model = 'scripted';
  private inFlight = 0;
  maxInFlight = 0;
  readonly calls: Array<{ agent: string; taskId?: string }> = [];
  readonly systems = new Map<string, string>();
  private readonly attempts = new Map<string, number>();
  private callSeq = 0;

  constructor(private readonly script: MockScript) {}

  async generate(req: GenerateRequest): Promise<ModelTurn> {
    this.calls.push({ agent: req.agent, taskId: req.taskId });
    this.systems.set(req.taskId ?? 'plan', req.system);
    const modelTurns = req.messages.filter((m) => m.role === 'model').length;
    const lastResults = lastToolResults(req.messages);

    let steps: MockStep[];
    let attempt = 1;
    if (req.agent === 'planner') {
      steps = this.script.planner ?? [{ call: 'submit_plan', args: { tasks: this.script.plan?.(firstUserText(req.messages)) ?? [] }, delayMs: this.script.planDelayMs }];
    } else {
      const id = req.taskId ?? '';
      if (modelTurns === 0) this.attempts.set(id, (this.attempts.get(id) ?? 0) + 1);
      attempt = this.attempts.get(id) ?? 1;
      const entry = this.script.workers[id] ?? this.script.defaultWorker ?? [{ call: 'finish', args: { summary: 'nothing to do' } }];
      steps = typeof entry === 'function' ? entry(attempt) : entry;
    }

    const inputTokens = Math.ceil((req.system.length + JSON.stringify(req.messages).length + JSON.stringify(req.tools).length) / 4);
    const withUsage = (turn: ModelTurn): ModelTurn => ({ ...turn, usage: { inputTokens, outputTokens: Math.ceil(JSON.stringify(turn).length / 4) } });

    let picked: MockStep = steps[Math.min(modelTurns, steps.length - 1)];
    while (typeof picked === 'function') picked = picked({ lastResults, attempt });
    const step: MockAction = picked;

    if (req.agent === 'worker') {
      this.inFlight++;
      this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    }
    try {
      if ('hang' in step) {
        await new Promise<void>((_, reject) => {
          if (req.signal?.aborted) return reject(new Error('aborted'));
          req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      if ('delayMs' in step && step.delayMs) await sleep(step.delayMs, req.signal);
      if ('throw' in step) throw new Error(step.throw);
      if ('call' in step) {
        return withUsage({ text: step.text, toolCalls: [{ id: `mock-${++this.callSeq}`, name: step.call, args: step.args ?? {} }] });
      }
      return withUsage({ text: (step as { text: string }).text, toolCalls: [] });
    } finally {
      if (req.agent === 'worker') this.inFlight--;
    }
  }
}

function firstUserText(messages: ChatMessage[]): string {
  const m = messages.find((x) => x.role === 'user');
  return m && m.role === 'user' ? m.text : '';
}

function lastToolResults(messages: ChatMessage[]): ToolResult[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'tool') return m.results;
  }
  return [];
}

const TODO_FIXES: Array<[RegExp, string]> = [
  [
    /const TODO = 'load the cart from the API service instead of a constant';\n/,
    'export async function loadCart(fetchImpl = fetch) {\n' +
      "  const res = await fetchImpl('/cart');\n" +
      '  if (!res.ok) throw new Error(`GET /cart failed: ${res.status}`);\n' +
      '  cart.splice(0, cart.length, ...(await res.json()));\n' +
      '  return cart;\n' +
      '}\n\n',
  ],
  [
    /const TODO = 'add authentication before exposing \/cart';\n/,
    '',
  ],
  [/'GET \/cart': listCart,/, "'GET /cart': requireAuth(listCart),"],
  [
    /function health\(\) \{/,
    'function requireAuth(handler) {\n' +
      '  const named = { [handler.name](req = {}) {\n' +
      "    if (!req.headers?.authorization?.startsWith('Bearer ')) return { status: 401 };\n" +
      '    return handler(req);\n' +
      '  } };\n' +
      '  return named[handler.name];\n' +
      '}\n\n' +
      'function health() {',
  ],
];

function fixTodoSteps(repo: string, pace: number): MockStep[] {
  let file = '';
  return [
    { call: 'search', args: { repo, query: 'TODO' }, text: `Looking for TODO markers in ${repo}.`, delayMs: pace },
    ({ lastResults }) => {
      const hit = ((lastResults[0]?.output as { hits?: string[] })?.hits ?? [])[0];
      if (!hit) return { call: 'finish', args: { summary: 'No TODO markers found.' } };
      file = hit.slice(0, hit.search(/:\d+:/));
      return { call: 'read_file', args: { repo, path: file }, delayMs: pace };
    },
    ({ lastResults }) => {
      const text = (lastResults[0]?.output as { content?: string })?.content ?? '';
      let next = text;
      for (const [re, rep] of TODO_FIXES) next = next.replace(re, rep);
      if (next === text) next = text.replace(/^const TODO = .*\n/m, '');
      return { call: 'write_file', args: { repo, path: file, content: next }, text: 'Replacing the TODO with an implementation.', delayMs: pace };
    },
    { call: 'finish', args: { summary: `Resolved the TODO in ${repo}.` }, delayMs: pace },
  ];
}

function hasScript(root: string, name: string): boolean {
  try {
    return Boolean(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts?.[name]);
  } catch {
    return false;
  }
}

export function detectBuildCommand(root: string): string {
  const has = (f: string) => fs.existsSync(path.join(root, f));
  if (has('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (pkg.scripts?.build) return 'npm run build';
      if (pkg.scripts?.test) return 'npm test';
    } catch {
    }
  }
  if (has('gradlew.bat') && process.platform === 'win32') return 'gradlew.bat build --offline -q';
  if (has('gradlew')) return './gradlew build --offline -q';
  if (has('Cargo.toml')) return 'cargo build';
  if (has('Makefile')) return 'make';
  return 'node --version';
}

const finishOnExit =
  (what: string): MockStep =>
  ({ lastResults }) => {
    const out = (lastResults[0]?.output ?? {}) as { exitCode?: number | null; error?: string; dryRun?: boolean };
    if (out.error) return { call: 'fail', args: { reason: `${what}: ${out.error}` } };
    if (out.exitCode === 0) return { call: 'finish', args: { summary: `${what} succeeded${out.dryRun ? ' (dry run)' : ''}.` } };
    return { call: 'fail', args: { reason: `${what} exited with code ${out.exitCode}` } };
  };

export function createDemoScript(workspace: Workspace, pace = 350): MockScript {
  const workers: MockScript['workers'] = {};
  const plan = (request: string): RawPlanTask[] => {
    const fixTodos = /\b(fix|resolve|address)\b/i.test(request) && /todo/i.test(request);
    const tasks: RawPlanTask[] = [];
    const builds: string[] = [];
    for (const folder of workspace.list()) {
      const r = folder.name;
      const cmd = detectBuildCommand(folder.root);
      tasks.push({ id: `inspect-${r}`, title: `Inspect ${r}`, repo: r, instructions: `List the files in ${r} and look for TODO markers.` });
      if (fixTodos) {
        tasks.push({ id: `fix-${r}`, title: `Resolve TODO in ${r}`, repo: r, instructions: 'Replace the first TODO marker with working code.', dependsOn: [`inspect-${r}`] });
        workers[`fix-${r}`] = fixTodoSteps(r, pace);
      }
      tasks.push({
        id: `build-${r}`,
        title: `Build ${r}`,
        repo: r,
        instructions: `Run "${cmd}" and report the result.`,
        dependsOn: [fixTodos ? `fix-${r}` : `inspect-${r}`],
      });
      builds.push(`build-${r}`);
      workers[`inspect-${r}`] = [
        { call: 'list_dir', args: { repo: r, path: '.' }, text: `Looking at ${r}.`, delayMs: pace },
        { call: 'search', args: { repo: r, query: 'TODO' }, delayMs: pace },
        ({ lastResults }) => {
          const hits = ((lastResults[0]?.output as { hits?: string[] })?.hits ?? []).length;
          return { call: 'finish', args: { summary: `${r} scanned, ${hits} TODO marker(s).` }, delayMs: pace };
        },
      ];
      workers[`build-${r}`] = [{ call: 'run_command', args: { repo: r, command: cmd }, delayMs: pace }, finishOnExit(`"${cmd}"`)];
    }
    const tests: string[] = [];
    for (const folder of workspace.list()) {
      if (!hasScript(folder.root, 'test') || !hasScript(folder.root, 'build')) continue;
      const r = folder.name;
      const others = workspace.list().filter((f) => f.name !== r).map((f) => f.name);
      tasks.push({
        id: `test-${r}`,
        title: `Test ${r}${others.length ? ` against ${others.join(', ')}` : ''}`,
        repo: r,
        instructions: 'Run "npm test" after all builds finish and report the result.',
        dependsOn: builds,
      });
      tests.push(`test-${r}`);
      workers[`test-${r}`] = [{ call: 'run_command', args: { repo: r, command: 'npm test' }, delayMs: pace }, finishOnExit('"npm test"')];
    }
    const first = workspace.list()[0];
    if (first) {
      tasks.push({
        id: 'report',
        title: 'Write build report',
        repo: first.name,
        instructions: 'Write .clickscript/build-report.md summarising the builds.',
        dependsOn: [...builds, ...tests],
      });
      workers.report = [
        {
          call: 'write_file',
          args: {
            repo: first.name,
            path: '.clickscript/build-report.md',
            content: `# Build report\n\n${[...builds, ...tests].map((b) => `- ${b}: ok`).join('\n')}\n`,
          },
          delayMs: pace,
        },
        { call: 'finish', args: { summary: `Report written for ${builds.length} build(s) and ${tests.length} test run(s).` } },
      ];
    }
    return tasks;
  };
  return { plan, workers, planDelayMs: pace };
}
