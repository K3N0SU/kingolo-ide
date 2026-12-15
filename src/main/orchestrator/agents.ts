import type { LogLine, PlannedTask } from '../../shared/types';
import type { Workspace } from '../services/workspace';
import { PlanError, validatePlan } from './scheduler';
import { executeTool, WORKER_TOOLS, type ToolEnv } from './tools';
import type { ChatMessage, ModelProvider, ToolResult, ToolSpec } from './provider';

export class AgentFailure extends Error {}
export class CancelledError extends Error {
  constructor() {
    super('cancelled');
  }
}

const READ_ONLY = new Set(['list_dir', 'read_file', 'search', 'find_symbol', 'repo_map']);

export const SUBMIT_PLAN_TOOL: ToolSpec = {
  name: 'submit_plan',
  description:
    'Submit the task plan. Each task is done by a separate worker agent. Tasks without dependencies on each other run in parallel.',
  parameters: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Short unique id, e.g. "build-api".' },
            title: { type: 'string' },
            repo: { type: 'string', description: 'Workspace folder name the task runs in.' },
            instructions: { type: 'string', description: 'What the worker should do and how to tell it is finished.' },
            dependsOn: { type: 'array', items: { type: 'string' }, description: 'Ids of tasks that must finish first.' },
          },
          required: ['id', 'title', 'repo', 'instructions'],
        },
      },
    },
    required: ['tasks'],
  },
};

export const PLANNER_TOOLS: ToolSpec[] = [...WORKER_TOOLS.filter((t) => READ_ONLY.has(t.name)), SUBMIT_PLAN_TOOL];

function repoSummary(workspace: Workspace): string {
  return workspace
    .list()
    .map((f) => `- ${f.name}: ${f.root}`)
    .join('\n');
}

export function plannerSystemPrompt(workspace: Workspace, context?: string): string {
  return [
    'You are the planning agent of ClickScript, a desktop IDE. Break the user request into a small set of concrete tasks for worker agents.',
    'Workers can list directories, read, write and search files, and run shell commands (builds, tests) in one repo each.',
    'Use the read-only tools first if you need to look at the repos. Then call submit_plan exactly once.',
    'Keep tasks independent where possible so they run in parallel; use dependsOn only for real ordering needs.',
    'Tasks may depend on tasks in other repos, for example building one repo before running the tests of another repo against it.',
    'Workspace repos:',
    repoSummary(workspace),
    context ? `\nRepository outlines:\n${context}` : '',
  ].join('\n');
}

export function workerSystemPrompt(workspace: Workspace, task: PlannedTask, depSummaries: string[], context?: string): string {
  return [
    'You are a worker agent in ClickScript. Complete exactly one task using the tools, then call finish.',
    'Call fail if the task cannot be done. Shell commands and writes outside the workspace may be denied by the user; if so, report it with fail.',
    `Task id: ${task.id}`,
    `Title: ${task.title}`,
    `Repo: ${task.repo}`,
    `Instructions: ${task.instructions}`,
    depSummaries.length ? `Results of earlier tasks:\n${depSummaries.join('\n')}` : '',
    'Workspace repos:',
    repoSummary(workspace),
    context ? `\nRepository context (an outline and code locations related to this task):\n${context}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export function normalizePlan(raw: unknown, workspace: Workspace): PlannedTask[] {
  const list = (raw as { tasks?: unknown })?.tasks;
  if (!Array.isArray(list) || list.length === 0) throw new PlanError('tasks must be a non-empty array');
  const tasks = list.map((t: Record<string, unknown>, i): PlannedTask => {
    const id = String(t.id ?? `task-${i + 1}`).trim();
    const repo = String(t.repo ?? '').trim();
    if (!workspace.byName(repo)) throw new PlanError(`task "${id}" uses unknown repo "${repo}"`);
    return {
      id,
      title: String(t.title ?? id),
      repo,
      instructions: String(t.instructions ?? ''),
      dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn.map(String) : [],
    };
  });
  validatePlan(tasks);
  return tasks;
}

export interface AgentEnv extends Omit<ToolEnv, 'log'> {
  provider: ModelProvider;
  maxSteps: number;
  context?: string;
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void;
  log: (stream: LogLine['stream'], text: string) => void;
}

function short(v: unknown, n = 300): string {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

export async function runPlanner(request: string, env: AgentEnv): Promise<PlannedTask[]> {
  const messages: ChatMessage[] = [{ role: 'user', text: request }];
  const system = plannerSystemPrompt(env.workspace, env.context);
  for (let step = 0; step < env.maxSteps; step++) {
    if (env.signal.aborted) throw new CancelledError();
    const turn = await env.provider.generate({ agent: 'planner', system, messages, tools: PLANNER_TOOLS, signal: env.signal });
    if (turn.usage) env.onUsage?.(turn.usage);
    if (turn.text) env.log('agent', turn.text);
    messages.push({ role: 'model', text: turn.text, toolCalls: turn.toolCalls, raw: turn.raw });
    if (turn.toolCalls.length === 0) {
      messages.push({ role: 'user', text: 'Call submit_plan with the task list.' });
      continue;
    }
    const results: ToolResult[] = [];
    for (const call of turn.toolCalls) {
      if (call.name === 'submit_plan') {
        try {
          const plan = normalizePlan(call.args, env.workspace);
          env.log('agent', `plan accepted: ${plan.length} task(s)`);
          return plan;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          env.log('system', `plan rejected: ${msg}`);
          results.push({ id: call.id, name: call.name, output: { error: `invalid plan: ${msg}` } });
        }
        continue;
      }
      const output = READ_ONLY.has(call.name)
        ? await safeExecute(call, env)
        : { error: `the planner may only use read-only tools and submit_plan, not ${call.name}` };
      results.push({ id: call.id, name: call.name, output });
    }
    messages.push({ role: 'tool', results });
  }
  throw new AgentFailure(`planner did not submit a valid plan within ${env.maxSteps} steps`);
}

async function safeExecute(call: { id: string; name: string; args: Record<string, unknown> }, env: AgentEnv): Promise<unknown> {
  env.log('tool', `${call.name} ${short(call.args, 200)}`);
  try {
    const out = await executeTool(call, env);
    return out;
  } catch (err) {
    if (env.signal.aborted) throw new CancelledError();
    const msg = err instanceof Error ? err.message : String(err);
    env.log('tool', `${call.name} error: ${msg}`);
    return { error: msg };
  }
}

export async function runWorker(task: PlannedTask, depSummaries: string[], env: AgentEnv): Promise<string> {
  const system = workerSystemPrompt(env.workspace, task, depSummaries, env.context);
  const messages: ChatMessage[] = [{ role: 'user', text: `Start task "${task.id}": ${task.title}` }];
  for (let step = 0; step < env.maxSteps; step++) {
    if (env.signal.aborted) throw new CancelledError();
    const turn = await env.provider.generate({
      agent: 'worker',
      taskId: task.id,
      system,
      messages,
      tools: WORKER_TOOLS,
      signal: env.signal,
    });
    if (env.signal.aborted) throw new CancelledError();
    if (turn.usage) env.onUsage?.(turn.usage);
    if (turn.text) env.log('agent', turn.text);
    messages.push({ role: 'model', text: turn.text, toolCalls: turn.toolCalls, raw: turn.raw });
    if (turn.toolCalls.length === 0) {
      return turn.text?.trim() || 'finished without a summary';
    }
    const results: ToolResult[] = [];
    for (const call of turn.toolCalls) {
      if (call.name === 'finish') return String(call.args.summary ?? 'done');
      if (call.name === 'fail') throw new AgentFailure(String(call.args.reason ?? 'agent reported failure'));
      const output = await safeExecute(call, env);
      if (env.signal.aborted) throw new CancelledError();
      results.push({ id: call.id, name: call.name, output });
    }
    messages.push({ role: 'tool', results });
  }
  throw new AgentFailure(`task did not finish within ${env.maxSteps} steps`);
}
