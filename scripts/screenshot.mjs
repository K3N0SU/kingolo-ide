import { _electron as electron } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const docs = path.join(root, 'docs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'clickscript-shot-'));
const userData = path.join(tmp, 'profile');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString();
const repos = ['web-app', 'api-service'].map((name) => {
  const dest = path.join(tmp, 'workspace', name);
  fs.cpSync(path.join(root, 'examples', name), dest, {
    recursive: true,
    filter: (src) => !/[\\/](dist|\.clickscript)([\\/]|$)/.test(src),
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
  JSON.stringify({ provider: 'mock', concurrency: 3, workspaceFolders: repos, alwaysAllowShell: repos, isolation: 'worktree' }, null, 2),
);
fs.mkdirSync(docs, { recursive: true });

const results = {};
async function launch() {
  const app = await electron.launch({ args: [root], cwd: root, env: { ...process.env, CLICKSCRIPT_USER_DATA: userData } });
  const page = await app.firstWindow();
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    w.setSize(1680, 1050);
    w.center();
  });
  await page.waitForSelector('.tree-row.root');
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
  await page.evaluate((f) => window.clickscript.open(f), path.join(repos[1], 'src', 'routes.js'));
  await page.evaluate((f) => window.clickscript.open(f, 8), appJs);
  await page.evaluate(() => window.clickscript.terminalRun('git log --oneline; node --version'));
  await page.evaluate(() => window.clickscript.prompt('Fix the TODOs in every repo, then build both and test web-app against api-service'));
  await page.evaluate(() => window.clickscript.run());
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

  await page.evaluate(() => window.clickscript.view('scm'));
  await page.waitForSelector('.scm-file');
  await page.evaluate(() => window.clickscript.diff('api-service', 'src/routes.js'));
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

  await page.evaluate(() => window.clickscript.prompt('Build every repo and write a report'));
  await page.evaluate(() => window.clickscript.run());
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
  crash(app);
  console.log(JSON.stringify(results, null, 2));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch (err) {
    console.log(`could not remove ${tmp}: ${err.code}`);
  }
}
