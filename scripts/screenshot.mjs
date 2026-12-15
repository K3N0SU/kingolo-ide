import { _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const docs = path.join(root, 'docs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kingolo-shot-'));
const userData = path.join(tmp, 'profile');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
const repos = ['web-app', 'api-service'].map((name) => {
  const dest = path.join(tmp, 'workspace', name);
  fs.cpSync(path.join(root, 'examples', name), dest, {
    recursive: true,
    filter: (src) => !/[\\/](dist|\.kingolo)([\\/]|$)/.test(src),
  });
  git(dest, 'init', '-q', '-b', 'main');
  git(dest, 'config', 'user.name', 'Demo');
  git(dest, 'config', 'user.email', 'demo@example.com');
  git(dest, 'config', 'core.autocrlf', 'false');
  git(dest, 'add', '-A');
  git(dest, 'commit', '-q', '-m', 'Initial import');
  return dest;
});
fs.mkdirSync(userData, { recursive: true });
fs.writeFileSync(
  path.join(userData, 'settings.json'),
  JSON.stringify({ provider: 'mock', concurrency: 3, workspaceFolders: repos, alwaysAllowShell: repos, isolation: 'worktree', showWelcome: false }, null, 2),
);
fs.mkdirSync(docs, { recursive: true });

const results = {};
async function launch() {
  const app = await electron.launch({ args: [root], cwd: root, env: { ...process.env, KINGOLO_USER_DATA: userData } });
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.setSize(1680, 1050);
    w.center();
  });
  await page.waitForSelector('.tree-row.root');
  await page.evaluate(() => window.kingolo.right('jobs'));
  await page.waitForTimeout(600);
  return { app, page };
}
const shot = (page, name) => page.screenshot({ path: path.join(docs, name) });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
function crash(app) {
  const pid = app.process().pid;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGKILL');
  } catch {
  }
  return pid;
}

let { app, page } = await launch();
try {
  const appJs = path.join(repos[0], 'src', 'app.js');
  await page.evaluate((f) => window.kingolo.open(f), path.join(repos[1], 'src', 'routes.js'));
  await page.evaluate((f) => window.kingolo.open(f, 8), appJs);
  await page.evaluate(() => window.kingolo.terminalRun('git log --oneline; node --version'));
  await page.evaluate(() => window.kingolo.prompt('Fix the TODOs in every repo, then build both and test web-app against api-service'));
  await page.evaluate(() => window.kingolo.run());
  await page.waitForSelector('.run-header .pill.status-done, .run-header .pill.status-failed', { timeout: 90_000 });
  results.run = (await page.textContent('.run-header .pill'))?.trim();
  results.tasks = await page.$$eval('.task-row', (rows) => rows.map((r) => `${r.querySelector('.task-title')?.textContent} = ${r.className.match(/status-(\w+)/)?.[1]}`));
  results.usage = (await page.textContent('.usage-strip'))?.replace(/\s+/g, ' ').trim();
  await page.waitForSelector('.proposal-card');
  results.proposals = await page.$$eval('.proposal-card', (c) => c.map((x) => x.textContent?.trim()));
  results.realReposClean = repos.map((r) => git(r, 'status', '--porcelain').trim() === '');

  results.lspStatus = await page
    .waitForFunction(() => /Language server/.test(document.querySelector('.statusbar')?.textContent ?? ''), null, { timeout: 30_000 })
    .then(() => 'ready', () => 'not ready');
  results.lspHover = await page.evaluate((f) => window.api.lsp.hover(f, 0, 11), appJs);

  await page.locator('.task-row', { hasText: 'Test web-app' }).dispatchEvent('click');
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15_000 });
  await page.waitForTimeout(300);
  await shot(page, 'screenshot.png');

  await page.locator('.proposal-card', { hasText: 'api-service' }).dispatchEvent('click');
  await page.waitForSelector('.review-hunk');
  results.hunks = await page.$$eval('.review-hunk', (h) => h.length);
  await page.locator('.review-hunk .hunk-head input').last().uncheck();
  await page.waitForTimeout(200);
  await shot(page, 'review.png');
  await page.locator('.review-actions .btn.primary').click();
  await page.waitForSelector('.review .pill.proposal-partially-applied, .review .pill.proposal-applied', { timeout: 15_000 });
  results.applied = (await page.textContent('.review .pill'))?.trim();
  results.afterApply = git(repos[1], 'status', '--porcelain').trim();

  await page.evaluate(() => window.kingolo.view('scm'));
  await page.waitForSelector('.scm-file');
  await page.evaluate(() => window.kingolo.diff('api-service', 'src/routes.js'));
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15_000 });
  await page.waitForTimeout(900);
  await shot(page, 'source-control.png');

  await page.keyboard.press('Control+Shift+P');
  await page.waitForSelector('.palette-item');
  await page.keyboard.type('agents');
  await page.waitForTimeout(200);
  await shot(page, 'palette.png');
  results.palette = await page.$$eval('.palette-item .palette-label', (l) => l.map((x) => x.textContent));
  await page.keyboard.press('Escape');

  await page.evaluate(() => window.kingolo.prompt('Build every repo and write a report'));
  await page.evaluate(() => window.kingolo.run());
  await page.waitForFunction(
    () => {
      if (!document.querySelector('.run-header .run-request')?.textContent?.startsWith('Build every repo')) return false;
      const rows = [...document.querySelectorAll('.task-row')];
      return rows.some((r) => r.classList.contains('status-done') && /Inspect/.test(r.textContent ?? '')) && rows.some((r) => r.classList.contains('status-running') && /Build/.test(r.textContent ?? ''));
    },
    null,
    { timeout: 30_000 },
  );
  results.tasksBeforeCrash = await page.$$eval('.task-row', (rows) => rows.map((r) => `${r.querySelector('.task-title')?.textContent} = ${r.className.match(/status-(\w+)/)?.[1]}`));
} finally {
  const pid = crash(app);
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 250));
  results.killedInstanceGone = !alive(pid);
}

({ app, page } = await launch());
try {
  await page.waitForSelector('.run-header .pill');
  results.afterRestart = (await page.textContent('.run-header .pill'))?.trim();
  await page.waitForTimeout(500);
  results.tasksAfterRestart = await page.$$eval('.task-row', (rows) => rows.map((r) => `${r.querySelector('.task-title')?.textContent} = ${r.className.match(/status-(\w+)/)?.[1]}`));
  await page.locator('.run-header .btn', { hasText: 'Resume' }).click();
  await page.waitForSelector('.run-header .pill.status-done, .run-header .pill.status-failed', { timeout: 90_000 });
  results.afterResume = (await page.textContent('.run-header .pill'))?.trim();
  results.tasksAfterResume = await page.$$eval('.task-row', (rows) => rows.map((r) => `${r.querySelector('.task-title')?.textContent} = ${r.className.match(/status-(\w+)/)?.[1]}`));
} catch (err) {
  results.error = String(err).slice(0, 400);
  process.exitCode = 1;
} finally {
  const pid = crash(app);
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 250));
}

const utils = path.join(root, '.shots', 'utils');
fs.mkdirSync(path.join(utils, 'src'), { recursive: true });
fs.mkdirSync(path.join(utils, 'test'), { recursive: true });
fs.writeFileSync(path.join(utils, 'package.json'), JSON.stringify({ name: 'utils', private: true, type: 'module', scripts: { test: 'vitest run' }, devDependencies: { vitest: '*' } }, null, 2) + '\n');
fs.writeFileSync(
  path.join(utils, 'src', 'money.js'),
  ['export function formatCents(cents) {', "  const sign = cents < 0 ? '-' : '';", '  const abs = Math.abs(cents);', '  return `${sign}$${Math.floor(abs / 100)}.${abs % 100}`;', '}', '', 'export function sum(values) {', '  return values.reduce((a, b) => a + b, 0);', '}', ''].join('\n'),
);
fs.writeFileSync(
  path.join(utils, 'test', 'money.test.js'),
  [
    "import { describe, expect, it } from 'vitest';",
    "import { formatCents, sum } from '../src/money.js';",
    '',
    "describe('formatCents', () => {",
    "  it('formats whole dollars', () => {",
    "    expect(formatCents(1200)).toBe('$12.00');",
    '  });',
    '',
    "  it('keeps two decimal places', () => {",
    "    expect(formatCents(1205)).toBe('$12.05');",
    '  });',
    '',
    "  it('handles negative amounts', () => {",
    "    expect(formatCents(-250)).toBe('-$2.50');",
    '  });',
    '});',
    '',
    "describe('sum', () => {",
    "  it('adds values', () => {",
    '    expect(sum([1, 2, 3])).toBe(6);',
    '  });',
    '',
    "  it('returns 0 for an empty list', () => {",
    '    expect(sum([])).toBe(0);',
    '  });',
    '});',
    '',
  ].join('\n'),
);
if (!fs.existsSync(path.join(utils, '.git'))) {
  git(utils, 'init', '-q', '-b', 'main');
  git(utils, 'config', 'user.name', 'Demo');
  git(utils, 'config', 'user.email', 'demo@example.com');
  git(utils, 'add', '-A');
  git(utils, 'commit', '-q', '-m', 'Initial import');
}

const { default: Obfuscator } = await import('javascript-obfuscator');
const clean = fs.readFileSync(path.join(repos[0], 'src', 'format.js'), 'utf8').replace(/^export /gm, '');
const vendor = path.join(repos[0], 'vendor');
fs.mkdirSync(vendor, { recursive: true });
fs.writeFileSync(
  path.join(vendor, 'widget.min.js'),
  Obfuscator.obfuscate(clean, { seed: 7, compact: true, stringArray: true, stringArrayThreshold: 1, stringArrayEncoding: ['base64'], stringArrayRotate: true, stringArrayShuffle: true, splitStrings: true, splitStringsChunkLength: 6, deadCodeInjection: true, deadCodeInjectionThreshold: 0.5, transformObjectKeys: true }).getObfuscatedCode(),
);
const calc = path.join(root, '.shots', 'calc');
fs.mkdirSync(path.join(calc, 'src'), { recursive: true });
fs.mkdirSync(path.join(calc, 'test'), { recursive: true });
fs.writeFileSync(path.join(calc, 'package.json'), JSON.stringify({ name: 'calc', private: true, type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
fs.writeFileSync(
  path.join(calc, 'src', 'calc.js'),
  ['export function add(a, b) {', '  return a + b;', '}', '', 'export function divide(a, b) {', '  if (b === 0) {', "    throw new Error('divide by zero');", '  }', '  return a / b;', '}', '', 'export function clamp(v, lo, hi) {', '  if (v < lo) return lo;', '  if (v > hi) return hi;', '  return v;', '}', ''].join('\n'),
);
fs.writeFileSync(
  path.join(calc, 'src', 'total.js'),
  ["import { add } from './calc.js';", '', 'const prices = [12, 7, 30];', 'let total = 0;', 'for (const p of prices) {', '  total = add(total, p);', '}', "console.log('total', total);", ''].join('\n'),
);
fs.writeFileSync(
  path.join(calc, 'test', 'calc.test.js'),
  ["import { test } from 'node:test';", "import assert from 'node:assert/strict';", "import { add, divide } from '../src/calc.js';", '', "test('adds numbers', () => {", '  assert.equal(add(2, 3), 5);', '});', '', "test('divides numbers', () => {", '  assert.equal(divide(6, 3), 2);', '});', ''].join('\n'),
);
if (!fs.existsSync(path.join(calc, '.git'))) {
  git(calc, 'init', '-q', '-b', 'main');
  git(calc, 'config', 'user.name', 'Demo');
  git(calc, 'config', 'user.email', 'demo@example.com');
  git(calc, 'add', '-A');
  git(calc, 'commit', '-q', '-m', 'Initial import');
}
const saved = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
saved.workspaceFolders = [...repos, utils, calc];
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(saved, null, 2));

({ app, page } = await launch());
try {
  await page.evaluate(() => window.kingolo.right('chat'));
  const formatJs = path.join(repos[0], 'src', 'format.js');
  const before = git(repos[0], 'status', '--porcelain').trim();
  await page.evaluate((f) => window.kingolo.open(f), formatJs);
  await page.evaluate((f) => window.kingolo.chat('Fix the TODO in web-app and keep the existing behaviour for everything else.', 'ask', [f]), formatJs);
  await page.waitForSelector('.chat-edits-actions', { timeout: 30_000 });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-working')).display === 'none', null, { timeout: 30_000 });
  await page.evaluate((f) => window.kingolo.open(f, 6), path.join(repos[0], 'src', 'app.js'));
  await page.waitForSelector('.ir-bar', { timeout: 10_000 });
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot(page, 'inline-review.png');
  results.inlineReviewBars = await page.$$eval('.ir-bar', (b) => b.length);
  results.chatSteps = await page.$$eval('.chat-step .step-text', (s) => s.map((x) => x.textContent));
  results.chatAnswer = (await page.$$eval('.chat-msg.assistant', (m) => m.map((x) => x.textContent))).pop()?.slice(0, 240);
  results.chatDiskUntouched = git(repos[0], 'status', '--porcelain').trim() === before;
  await page.locator('.chat-edits-actions .btn', { hasText: 'Review hunks' }).click();
  await page.waitForSelector('.review-hunk');
  results.chatHunks = await page.$$eval('.review-hunk', (h) => h.length);
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15_000 });
  await shot(page, 'chat.png');
  await page.locator('.review-actions .btn.primary').click();
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-edits')).display === 'none', null, { timeout: 15_000 });
  results.chatApplied = git(repos[0], 'status', '--porcelain').trim();

  await page.evaluate(() => window.kingolo.chat('Fix the remaining TODO, then run the tests to check nothing broke', 'agent'));
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.chat-working')).display === 'none' && document.querySelectorAll('.chat-msg.assistant').length >= 2, null, { timeout: 90_000 });
  results.agentSteps = await page.$$eval('.chat-step .step-text', (s) => s.map((x) => x.textContent));
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15_000 });
  await shot(page, 'agent.png');

  const testFile = path.join(utils, 'test', 'money.test.js');
  await page.evaluate(() => window.kingolo.view('tests'));
  await page.waitForSelector('.test-tree .test-row', { timeout: 30_000 });
  results.discovered = await page.$$eval('.test-tree .test-row .name', (n) => n.map((x) => x.textContent));
  await page.evaluate((f) => window.kingolo.open(f, 9), testFile);
  await page.evaluate(() => window.kingolo.runAllTests());
  await page.waitForFunction(() => document.querySelectorAll('.test-row .test-status.passed, .test-row .test-status.failed').length >= 5, null, { timeout: 120_000 });
  results.testStatuses = await page.$$eval('.test-row', (rows) => rows.map((r) => `${r.querySelector('.name')?.textContent} = ${r.querySelector('.test-status')?.className.replace('test-status ', '')}`));
  results.gutterMarks = await page.$$eval('.test-glyph', (g) => g.map((x) => x.className.replace(/\s+/g, ' ').trim()));
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15_000 });
  await page.waitForTimeout(300);
  await shot(page, 'tests.png');

  await page.evaluate((f) => window.kingolo.deobf(f), path.join(vendor, 'widget.min.js'));
  await page.waitForFunction(() => /changes in/.test(document.querySelector('.deobf-report')?.textContent ?? ''), null, { timeout: 30_000 });
  await page.waitForTimeout(800);
  results.deobfReport = (await page.textContent('.deobf-report'))?.replace(/\s+/g, ' ').trim();
  await page.evaluate(() => window.kingolo.view('explorer'));
  await page.waitForTimeout(300);
  await shot(page, 'deobfuscate.png');

  await page.evaluate((f) => window.kingolo.open(f, 1), formatJs);
  await page.evaluate(() => window.kingolo.select(1, 1, 3, 2));
  await page.evaluate(() => window.kingolo.inlineEdit());
  await page.waitForSelector('.inline-edit-input');
  await page.locator('.inline-edit-input').fill('convert this to an arrow function');
  await page.locator('.inline-edit-input').press('Enter');
  await page.waitForSelector('.inline-edit-box .btn.primary', { timeout: 15_000 });
  await page.waitForTimeout(300);
  await shot(page, 'inline-edit.png');
  results.inlineEdit = await page.evaluate(() => document.querySelectorAll('.inline-edit-removed-line').length);
  await page.locator('.inline-edit-box .btn.ghost').dispatchEvent('click');
  results.inlineEditReverted = await page.evaluate(() => !document.querySelector('.inline-edit-box'));

  await page.evaluate(() => window.kingolo.view('tests'));
  await page.evaluate((f) => window.kingolo.open(f, 1), path.join(calc, 'src', 'calc.js'));
  await page.evaluate(() => window.kingolo.runAllTests());
  await page.waitForFunction(() => document.querySelectorAll('.cov-miss').length > 0, null, { timeout: 120_000 });
  results.coverage = await page.evaluate(() => ({ hit: document.querySelectorAll('.cov-hit').length, miss: document.querySelectorAll('.cov-miss').length }));
  await page.evaluate(() => window.kingolo.panel('tests'));
  await page.waitForFunction(() => !document.querySelector('.toast'), null, { timeout: 15_000 });
  await page.waitForTimeout(400);
  await shot(page, 'coverage.png');

  const totalJs = path.join(calc, 'src', 'total.js');
  await page.evaluate((f) => window.kingolo.open(f, 6), totalJs);
  await page.evaluate((f) => window.kingolo.toggleBreakpoint(f, 6), totalJs);
  await page.evaluate((f) => window.kingolo.debugStart(f), totalJs);
  await page.waitForFunction(() => /Paused/.test(document.querySelector('.statusbar')?.textContent ?? ''), null, { timeout: 30_000 });
  await page.evaluate(() => window.kingolo.debugControl('continue'));
  await page.waitForTimeout(700);
  await page.evaluate(() => window.kingolo.panel('debug'));
  await page.waitForTimeout(700);
  results.debugger = (await page.textContent('.statusbar'))?.includes('Paused');
  await shot(page, 'debugger.png');
  await page.evaluate(() => window.kingolo.debugControl('stop'));
  await page.waitForTimeout(800);

  await page.evaluate(() => window.kingolo.view('outline'));
  await page.evaluate((f) => window.kingolo.open(f, 1), path.join(calc, 'src', 'calc.js'));
  await page.evaluate(() => window.kingolo.cursor(1, 18));
  await page.waitForTimeout(1500);
  await page.evaluate(() => window.kingolo.callHierarchy());
  await page.waitForSelector('.cv-calls .cv-row', { timeout: 15_000 });
  await page.waitForTimeout(500);
  await shot(page, 'outline.png');

  await page.evaluate(() => window.kingolo.theme('glass'));
  await page.evaluate(() => window.kingolo.panel('terminal'));
  await page.evaluate(() => window.kingolo.view('explorer'));
  await page.waitForTimeout(900);
  await shot(page, 'theme-glass.png');
  await page.evaluate(() => window.kingolo.theme('daylight'));
  await page.evaluate(() => window.kingolo.settings('appearance'));
  await page.waitForTimeout(900);
  await shot(page, 'settings.png');
  await page.evaluate(() => window.kingolo.theme('midnight'));
  await page.evaluate(() => window.kingolo.welcome());
  await page.waitForTimeout(700);
  await shot(page, 'welcome.png');
  await page.evaluate(() => window.kingolo.shortcuts());
  await page.waitForTimeout(500);
  await shot(page, 'shortcuts.png');
} catch (err) {
  results.error2 = String(err).slice(0, 600);
  process.exitCode = 1;
} finally {
  crash(app);
  console.log(JSON.stringify(results, null, 2));

  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (err) {
    console.log(`could not remove ${tmp}: ${err.code}`);
  }
}
