import fs from 'node:fs/promises';
import path from 'node:path';
import type { LogLine } from '../../shared/types';
import { runCommand } from '../services/shell';
import { findSymbols, repoMap, symbolIndex } from '../services/context';
import { searchFiles, IGNORED_DIRS } from '../services/search';
import type { Workspace } from '../services/workspace';
import type { AuditLog } from './audit';
import type { GateContext, PermissionGate } from './permissions';
import type { ToolCall, ToolSpec } from './provider';

const MAX_READ_CHARS = 60_000;

const repoProp = { type: 'string', description: 'Workspace folder name the action applies to.' };
const pathProp = { type: 'string', description: 'Path relative to the repo root (absolute paths are allowed but need approval when outside the workspace).' };

export const WORKER_TOOLS: ToolSpec[] = [
  {
    name: 'list_dir',
    description: 'List files and folders in a directory of a repo.',
    parameters: { type: 'object', properties: { repo: repoProp, path: pathProp }, required: ['repo'] },
  },
  {
    name: 'read_file',
    description: 'Read a text file from a repo.',
    parameters: { type: 'object', properties: { repo: repoProp, path: pathProp }, required: ['repo', 'path'] },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file in a repo. Parent folders are created.',
    parameters: {
      type: 'object',
      properties: { repo: repoProp, path: pathProp, content: { type: 'string', description: 'Full new file content.' } },
      required: ['repo', 'path', 'content'],
    },
  },
  {
    name: 'search',
    description: 'Search file contents across the workspace or one repo. Returns matching lines.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        repo: { type: 'string', description: 'Optional repo to limit the search to.' },
        regex: { type: 'boolean', description: 'Treat query as a regular expression.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'find_symbol',
    description: 'Find where a function, class, method or type is defined, using the symbol index of the workspace.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string' }, repo: { type: 'string', description: 'Optional repo to limit the lookup to.' } },
      required: ['name'],
    },
  },
  {
    name: 'repo_map',
    description: 'Outline of a repo: every file with the symbols it defines.',
    parameters: { type: 'object', properties: { repo: repoProp }, required: ['repo'] },
  },
  {
    name: 'run_command',
    description: 'Run a shell command (for example a build or test) with the repo root as working directory. Needs user approval.',
    parameters: {
      type: 'object',
      properties: {
        repo: repoProp,
        command: { type: 'string' },
        timeout_sec: { type: 'number', description: 'Optional timeout, default 600.' },
      },
      required: ['repo', 'command'],
    },
  },
  {
    name: 'finish',
    description: 'Call once the task is complete, with a one or two sentence summary of what was done.',
    parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
  },
  {
    name: 'fail',
    description: 'Call when the task cannot be completed, with the reason.',
    parameters: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'] },
  },
];

export interface ToolEnv {
  workspace: Workspace;
  gate: PermissionGate;
  audit: AuditLog;
  dryRun: boolean;
  ctx: GateContext;
  signal: AbortSignal;
  log: (stream: LogLine['stream'], text: string) => void;
}

function str(args: Record<string, unknown>, key: string, required = true): string {
  const v = args[key];
  if (typeof v === 'string') return v;
  if (v === undefined && !required) return '';
  throw new Error(`argument "${key}" must be a string`);
}

export async function executeTool(call: ToolCall, env: ToolEnv): Promise<unknown> {
  const { workspace, gate, audit, ctx } = env;
  const who = { runId: ctx.runId, taskId: ctx.taskId };
  const a = call.args ?? {};

  switch (call.name) {
    case 'list_dir': {
      const repo = str(a, 'repo');
      const target = workspace.resolve(repo, str(a, 'path', false));
      const verdict = await gate.check(ctx, 'read', repo, target, target);
      if (verdict === 'denied') return { error: 'denied by user' };
      const entries = await fs.readdir(target, { withFileTypes: true });
      audit.add({ ...who, action: 'list_dir', repo, detail: target, decision: verdict });
      return {
        entries: entries
          .filter((e) => !IGNORED_DIRS.has(e.name))
          .slice(0, 300)
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name)),
      };
    }

    case 'read_file': {
      const repo = str(a, 'repo');
      const target = workspace.resolve(repo, str(a, 'path'));
      const verdict = await gate.check(ctx, 'read', repo, target, target);
      if (verdict === 'denied') return { error: 'denied by user' };
      const text = await fs.readFile(target, 'utf8');
      audit.add({ ...who, action: 'read_file', repo, detail: target, decision: verdict });
      return text.length > MAX_READ_CHARS ? { content: text.slice(0, MAX_READ_CHARS), truncated: true } : { content: text };
    }

    case 'write_file': {
      const repo = str(a, 'repo');
      const target = workspace.resolve(repo, str(a, 'path'));
      const content = str(a, 'content');
      const verdict = await gate.check(ctx, 'write', repo, target, target);
      if (verdict === 'denied') return { error: 'denied by user' };
      if (env.dryRun) {
        audit.add({ ...who, action: 'write_file', repo, detail: target, decision: 'dry-run', note: `${content.length} chars` });
        env.log('tool', `[dry-run] would write ${content.length} chars to ${target}`);
        return { ok: true, dryRun: true };
      }
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
      audit.add({ ...who, action: 'write_file', repo, detail: target, decision: verdict, note: `${content.length} chars` });
      return { ok: true, bytes: Buffer.byteLength(content) };
    }

    case 'search': {
      const query = str(a, 'query');
      const repo = str(a, 'repo', false);
      const roots = repo ? [workspace.resolve(repo, '.')] : workspace.list().map((f) => f.root);
      const hits = await searchFiles(roots, query, { regex: a.regex === true, maxResults: 100 });
      audit.add({ ...who, action: 'search', repo: repo || '*', detail: query, decision: 'allowed', note: `${hits.length} hits` });
      return { hits: hits.map((h) => `${h.path}:${h.line}: ${h.preview}`) };
    }

    case 'run_command': {
      const repo = str(a, 'repo');
      const command = str(a, 'command');
      const cwd = workspace.resolve(repo, '.');
      const verdict = await gate.check(ctx, 'shell', repo, command);
      if (verdict === 'denied') return { error: 'denied by user' };
      if (env.dryRun) {
        audit.add({ ...who, action: 'run_command', repo, detail: command, decision: 'dry-run' });
        env.log('tool', `[dry-run] would run in ${cwd}: ${command}`);
        return { exitCode: 0, dryRun: true, output: '' };
      }
      env.log('system', `$ ${command}   (in ${cwd})`);
      const timeoutSec = typeof a.timeout_sec === 'number' ? a.timeout_sec : 600;
      const result = await runCommand(command, {
        cwd,
        signal: env.signal,
        timeoutMs: timeoutSec * 1000,
        onData: (stream, text) => env.log(stream, text),
      });
      audit.add({
        ...ctx,
        action: 'run_command',
        repo,
        detail: command,
        decision: verdict,
        note: `exit ${result.exitCode}${result.timedOut ? ' (timeout)' : ''}${result.cancelled ? ' (cancelled)' : ''} in ${result.durationMs} ms`,
      });
      return {
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        cancelled: result.cancelled,
        output: result.output.slice(-6000),
      };
    }

    case 'find_symbol': {
      const name = str(a, 'name');
      const repo = str(a, 'repo', false);
      const folders = repo ? [{ name: repo, root: workspace.resolve(repo, '.') }] : workspace.list();
      const matches: string[] = [];
      for (const f of folders) {
        for (const sym of findSymbols(await symbolIndex(f.root), name, 20)) matches.push(`${f.name}/${sym.file}:${sym.line} ${sym.kind} ${sym.name}`);
      }
      audit.add({ ...who, action: 'find_symbol', repo: repo || '*', detail: name, decision: 'allowed', note: `${matches.length} matches` });
      return { matches: matches.slice(0, 40) };
    }

    case 'repo_map': {
      const repo = str(a, 'repo');
      const root = workspace.resolve(repo, '.');
      audit.add({ ...who, action: 'repo_map', repo, detail: root, decision: 'allowed' });
      return { outline: await repoMap(root, 6000) };
    }

    default:
      throw new Error(`unknown tool "${call.name}"`);
  }
}
