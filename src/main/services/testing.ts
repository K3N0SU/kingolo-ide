import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestFramework, TestItem, TestResult, TestRunResult } from '../../shared/types';
import { walk } from './search';
import { runCommand } from './shell';

const exists = (root: string, f: string) => fs.existsSync(path.join(root, f));

function readJson(file: string): Record<string, any> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function detectFrameworks(root: string): TestFramework[] {
  const out: TestFramework[] = [];
  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg) {
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) } as Record<string, string>;
    const scripts = Object.values(pkg.scripts ?? {}).join(' ');
    if (deps.vitest || /\bvitest\b/.test(scripts)) out.push('vitest');
    if (deps.jest || deps['ts-jest'] || /\bjest\b/.test(scripts) || pkg.jest) out.push('jest');
    if (deps.mocha || /\bmocha\b/.test(scripts)) out.push('mocha');
  }
  const pyproject = exists(root, 'pyproject.toml') ? fs.readFileSync(path.join(root, 'pyproject.toml'), 'utf8') : '';
  const setupCfg = exists(root, 'setup.cfg') ? fs.readFileSync(path.join(root, 'setup.cfg'), 'utf8') : '';
  const requirements = ['requirements.txt', 'requirements-dev.txt'].map((f) => (exists(root, f) ? fs.readFileSync(path.join(root, f), 'utf8') : '')).join('\n');
  if (exists(root, 'pytest.ini') || exists(root, 'conftest.py') || /\[tool\.pytest/.test(pyproject) || /\[tool:pytest\]/.test(setupCfg) || /^pytest/m.test(requirements) || /pytest/.test(pyproject)) out.push('pytest');
  if (exists(root, 'Cargo.toml')) out.push('cargo');
  if (exists(root, 'go.mod')) out.push('go');
  if (exists(root, 'build.gradle') || exists(root, 'build.gradle.kts')) out.push('gradle');
  else if (exists(root, 'pom.xml')) out.push('maven');
  return out;
}

export function isTestFile(framework: TestFramework, file: string): boolean {
  const base = path.basename(file);
  const norm = file.replace(/\\/g, '/');
  switch (framework) {
    case 'vitest':
    case 'jest':
      return /\.(test|spec)\.[cm]?[jt]sx?$/.test(base) || (/\/__tests__\//.test(norm) && /\.[cm]?[jt]sx?$/.test(base));
    case 'mocha':
      return /\.(test|spec)\.[cm]?[jt]s$/.test(base) || (/\/test\//.test(norm) && /\.[cm]?js$/.test(base));
    case 'pytest':
      return /^test_.*\.py$/.test(base) || /_test\.py$/.test(base);
    case 'cargo':
      return base.endsWith('.rs');
    case 'go':
      return base.endsWith('_test.go');
    case 'gradle':
    case 'maven':
      return /\/src\/test\//.test(norm) && /\.(java|kt)$/.test(base);
  }
}

interface Found {
  name: string;
  fullName: string;
  segments?: string[];
  line: number;
}

function unquote(s: string): string {
  return s.replace(/\\(['"`])/g, '$1');
}

export function parseTestSource(framework: TestFramework, text: string, file = ''): Found[] {
  const lines = text.split(/\r?\n/);
  const out: Found[] = [];
  if (framework === 'vitest' || framework === 'jest' || framework === 'mocha') {
    const stack: Array<{ indent: number; name: string }> = [];
    const re = /^(\s*)(describe|suite|context|it|test|specify)(?:\.(?:only|skip|concurrent|each\([^)]*\)|todo))?\s*\(\s*(['"`])((?:\\.|(?!\3).)*)\3/;
    lines.forEach((l, i) => {
      const m = re.exec(l);
      if (!m) return;
      const indent = m[1].length;
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      const name = unquote(m[4]);
      if (['describe', 'suite', 'context'].includes(m[2])) stack.push({ indent, name });
      else {
        const segments = [...stack.map((s) => s.name), name];
        out.push({ name, fullName: segments.join(' '), segments, line: i + 1 });
      }
    });
  } else if (framework === 'pytest') {
    let cls: { name: string; indent: number } | null = null;
    lines.forEach((l, i) => {
      const c = /^(\s*)class\s+(Test\w*)/.exec(l);
      if (c) {
        cls = { name: c[2], indent: c[1].length };
        return;
      }
      const f = /^(\s*)(?:async\s+)?def\s+(test\w*)\s*\(/.exec(l);
      if (!f) return;
      const indent = f[1].length;
      if (cls && indent <= cls.indent) cls = null;
      out.push({ name: f[2], fullName: cls ? `${cls.name}::${f[2]}` : f[2], line: i + 1 });
    });
  } else if (framework === 'go') {
    lines.forEach((l, i) => {
      const m = /^func\s+(Test\w*)\s*\(\s*\w+\s+\*testing\.T\s*\)/.exec(l);
      if (m) out.push({ name: m[1], fullName: m[1], line: i + 1 });
    });
  } else if (framework === 'cargo') {
    const mods: Array<{ name: string; depth: number }> = [];
    let depth = 0;
    let pending = false;
    lines.forEach((l, i) => {
      const mod = /^\s*(?:pub\s+)?mod\s+(\w+)\s*\{/.exec(l);
      if (/#\[(tokio::)?test\]/.test(l)) pending = true;
      const fn = /^\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/.exec(l);
      if (pending && fn) {
        out.push({ name: fn[1], fullName: [...mods.map((m) => m.name), fn[1]].join('::'), line: i + 1 });
        pending = false;
      }
      if (mod) mods.push({ name: mod[1], depth });
      for (const ch of l.replace(/"(?:\\.|[^"\\])*"/g, '')) {
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          while (mods.length && mods[mods.length - 1].depth >= depth) mods.pop();
        }
      }
    });
  } else {
    const cls = path.basename(file).replace(/\.(java|kt)$/, '');
    let pending = false;
    lines.forEach((l, i) => {
      if (/@(Test|ParameterizedTest|RepeatedTest)\b/.test(l)) pending = true;
      const m = /(?:void|fun)\s+`?([\w ]+?)`?\s*\(/.exec(l);
      if (pending && m) {
        out.push({ name: m[1], fullName: `${cls}.${m[1]}`, line: i + 1 });
        pending = false;
      }
    });
  }
  return out;
}

export async function discoverTests(root: string, framework: TestFramework, limit = 3000): Promise<TestItem[]> {
  const items: TestItem[] = [];
  for await (const file of walk(root)) {
    if (!isTestFile(framework, file)) continue;
    let text: string;
    try {
      text = await fsp.readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (framework === 'cargo' && !/#\[(tokio::)?test\]/.test(text)) continue;
    for (const t of parseTestSource(framework, text, file)) {
      items.push({ id: `${framework}:${file}:${t.fullName}`, framework, root, file, ...t });
      if (items.length >= limit) return items;
    }
  }
  return items;
}

export function localBin(root: string, name: string): string {
  const file = process.platform === 'win32' ? `${name}.cmd` : name;
  for (let dir = path.resolve(root); ; dir = path.dirname(dir)) {
    const bin = path.join(dir, 'node_modules', '.bin', file);
    if (fs.existsSync(bin)) return `"${bin}"`;
    if (path.dirname(dir) === dir) return `npx --no-install ${name}`;
  }
}

const q = (s: string) => `"${s.replace(/"/g, '\\"')}"`;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface TestScope {
  file?: string;
  test?: { fullName: string; name: string; segments?: string[] };
}

export function buildTestCommand(framework: TestFramework, root: string, scope: TestScope, report: string): string {
  const rel = scope.file ? path.relative(root, scope.file).replace(/\\/g, '/') : '';
  const t = scope.test;
  switch (framework) {
    case 'vitest':
      return [localBin(root, 'vitest'), 'run', rel && q(rel), t && `-t ${q(`${(t.segments ?? [t.fullName]).map(escapeRe).join('(?: > | )')}$`)}`, '--reporter=json', `--outputFile=${q(report)}`].filter(Boolean).join(' ');
    case 'jest':
      return [localBin(root, 'jest'), rel && q(rel), t && `-t ${q(`^${escapeRe(t.fullName)}$`)}`, '--json', `--outputFile=${q(report)}`].filter(Boolean).join(' ');
    case 'mocha':
      return [localBin(root, 'mocha'), rel && q(rel), t && `-g ${q(escapeRe(t.fullName))}`, '--reporter json', `--reporter-option output=${q(report)}`].filter(Boolean).join(' ');
    case 'pytest': {
      const target = rel ? q(t ? `${rel}::${t.fullName}` : rel) : '';
      return ['python -m pytest', target, '-q', `--junitxml=${q(report)}`].filter(Boolean).join(' ');
    }
    case 'cargo':
      return ['cargo test', t && q(t.fullName), t && '-- --exact'].filter(Boolean).join(' ');
    case 'go': {
      const pkg = rel ? `./${path.posix.dirname(rel)}` : './...';
      return ['go test -json', pkg, t && `-run ${q(`^${t.name}$`)}`].filter(Boolean).join(' ');
    }
    case 'gradle': {
      const wrapper = fs.existsSync(path.join(root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'));
      const cmd = wrapper ? (process.platform === 'win32' ? 'gradlew.bat' : './gradlew') : 'gradle';
      const cls = rel ? path.basename(rel).replace(/\.(java|kt)$/, '') : '';
      const filter = t ? t.fullName : cls ? `*${cls}` : '';
      return [cmd, 'test', filter && `--tests ${q(filter)}`].filter(Boolean).join(' ');
    }
    case 'maven': {
      const cls = rel ? path.basename(rel).replace(/\.(java|kt)$/, '') : '';
      const filter = t ? t.fullName.replace(/\.([^.]+)$/, '#$1') : cls;
      return ['mvn -q test', filter && `-Dtest=${q(filter)}`].filter(Boolean).join(' ');
    }
  }
}

function jestStatus(s: string): TestResult['status'] {
  return s === 'passed' ? 'passed' : s === 'failed' ? 'failed' : 'skipped';
}

export function parseJestJson(text: string): TestResult[] {
  const j = JSON.parse(text) as { testResults?: Array<{ name?: string; message?: string; assertionResults?: Array<Record<string, any>> }> };
  const out: TestResult[] = [];
  for (const file of j.testResults ?? []) {
    for (const a of file.assertionResults ?? []) {
      const fullName = a.fullName ?? [...(a.ancestorTitles ?? []), a.title].join(' ');
      out.push({
        fullName,
        file: file.name,
        status: jestStatus(a.status),
        message: (a.failureMessages ?? []).join('\n') || undefined,
        durationMs: typeof a.duration === 'number' ? a.duration : undefined,
      });
    }
    if (!file.assertionResults?.length && file.message) out.push({ fullName: path.basename(file.name ?? 'suite'), file: file.name, status: 'failed', message: file.message });
  }
  return out;
}

export function parseMochaJson(text: string): TestResult[] {
  const start = text.indexOf('{');
  const j = JSON.parse(text.slice(start)) as { tests?: Array<Record<string, any>>; pending?: Array<Record<string, any>> };
  const pending = new Set((j.pending ?? []).map((p) => p.fullTitle));
  return (j.tests ?? []).map((t) => ({
    fullName: t.fullTitle ?? t.title,
    file: t.file,
    status: pending.has(t.fullTitle) ? 'skipped' : t.err && Object.keys(t.err).length ? 'failed' : 'passed',
    message: t.err?.message ? `${t.err.message}${t.err.stack ? `\n${t.err.stack}` : ''}` : undefined,
    durationMs: t.duration,
  }));
}

const xmlDecode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#10;/g, '\n').replace(/&amp;/g, '&');

function attr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? xmlDecode(m[1]) : undefined;
}

export function parseJunitXml(xml: string, style: 'pytest' | 'java'): TestResult[] {
  const out: TestResult[] = [];
  const re = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const head = m[1];
    const body = m[3] ?? '';
    const name = attr(head, 'name') ?? '';
    const classname = attr(head, 'classname') ?? '';
    let fullName: string;
    if (style === 'pytest') {
      const cls = classname.split('.').pop() ?? '';
      fullName = /^Test/.test(cls) ? `${cls}::${name}` : name;
    } else fullName = `${classname.split('.').pop()}.${name.replace(/\(\)$/, '')}`;
    const fail = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    const skipped = /<skipped\b/.test(body);
    out.push({
      fullName,
      status: fail ? 'failed' : skipped ? 'skipped' : 'passed',
      message: fail ? xmlDecode(`${attr(fail[2], 'message') ?? ''}\n${fail[3] ?? ''}`.trim()) : undefined,
      durationMs: attr(head, 'time') ? Math.round(Number(attr(head, 'time')) * 1000) : undefined,
    });
  }
  return out;
}

export function parseCargoOutput(text: string): TestResult[] {
  const out: TestResult[] = [];
  const failures = new Map<string, string>();
  const sec = /^---- (\S+) stdout ----\r?\n([\s\S]*?)(?=^---- |^failures:|^test result:)/gm;
  let f: RegExpExecArray | null;
  while ((f = sec.exec(text))) failures.set(f[1], f[2].trim());
  for (const m of text.matchAll(/^test (\S+) \.\.\. (ok|FAILED|ignored)/gm)) {
    out.push({ fullName: m[1], status: m[2] === 'ok' ? 'passed' : m[2] === 'FAILED' ? 'failed' : 'skipped', message: failures.get(m[1]) });
  }
  return out;
}

export function parseGoJson(text: string): TestResult[] {
  const output = new Map<string, string>();
  const out: TestResult[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let e: { Action?: string; Test?: string; Output?: string; Elapsed?: number; Package?: string };
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e.Test) continue;
    if (e.Action === 'output') output.set(e.Test, (output.get(e.Test) ?? '') + (e.Output ?? ''));
    if (e.Action === 'pass' || e.Action === 'fail' || e.Action === 'skip') {
      out.push({ fullName: e.Test, status: e.Action === 'pass' ? 'passed' : e.Action === 'fail' ? 'failed' : 'skipped', message: e.Action === 'fail' ? output.get(e.Test) : undefined, durationMs: e.Elapsed !== undefined ? Math.round(e.Elapsed * 1000) : undefined });
    }
  }
  return out;
}

async function readReports(dir: string, since: number): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const f of await fsp.readdir(dir)) {
      if (!f.endsWith('.xml')) continue;
      const full = path.join(dir, f);
      if ((await fsp.stat(full)).mtimeMs >= since - 2000) out.push(await fsp.readFile(full, 'utf8'));
    }
  } catch {
  }
  return out;
}

export interface RunTestsOptions {
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
  timeoutMs?: number;
}

export async function runTests(framework: TestFramework, root: string, scope: TestScope, opts: RunTestsOptions = {}): Promise<TestRunResult> {
  const reportDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'kingolo-tests-'));
  const report = path.join(reportDir, framework === 'pytest' ? 'report.xml' : 'report.json');
  const command = buildTestCommand(framework, root, scope, report);
  const started = Date.now();
  opts.onOutput?.(`$ ${command}\n`);
  const res = await runCommand(command, {
    cwd: root,
    signal: opts.signal,
    timeoutMs: opts.timeoutMs ?? 15 * 60_000,
    maxOutput: 200_000,
    onData: (_s, t) => opts.onOutput?.(t),
  });
  let results: TestResult[] = [];
  try {
    if (framework === 'vitest' || framework === 'jest') results = parseJestJson(await fsp.readFile(report, 'utf8'));
    else if (framework === 'mocha') results = parseMochaJson(fs.existsSync(report) ? await fsp.readFile(report, 'utf8') : res.output);
    else if (framework === 'pytest') results = parseJunitXml(await fsp.readFile(report, 'utf8'), 'pytest');
    else if (framework === 'cargo') results = parseCargoOutput(res.output);
    else if (framework === 'go') results = parseGoJson(res.output);
    else {
      const dir = framework === 'gradle' ? path.join(root, 'build', 'test-results', 'test') : path.join(root, 'target', 'surefire-reports');
      for (const xml of await readReports(dir, started)) results.push(...parseJunitXml(xml, 'java'));
    }
  } catch {
  }
  await fsp.rm(reportDir, { recursive: true, force: true }).catch(() => {});
  return { framework, root, command, exitCode: res.exitCode, results, output: res.output, cancelled: res.cancelled };
}

export function matchResult(item: TestItem, results: TestResult[]): TestResult | undefined {
  const sameFile = (r: TestResult) => !r.file || path.resolve(r.file).toLowerCase() === path.resolve(item.file).toLowerCase();
  return (
    results.find((r) => r.fullName === item.fullName && sameFile(r)) ??
    results.find((r) => (r.fullName.endsWith(`::${item.fullName}`) || r.fullName.endsWith(`.${item.fullName}`)) && sameFile(r))
  );
}
