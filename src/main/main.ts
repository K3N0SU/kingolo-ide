import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ApprovalDecision, ApprovalRequest, ChatMode, DirEntry, Mention, ProviderName, TestFramework, TestItem, TestProject } from '../shared/types';
import { completeCode, inlineEdit, suggestRenames, type CompletionRequest, type InlineEditRequest } from './chat/assist';
import { ChatService } from './chat/chatService';
import { workspaceSymbols } from './chat/context';
import { deobfuscate, findSourceMapUrl, resolveSourceMap, type DeobfPass } from './deobf';
import { AuditLog } from './orchestrator/audit';
import { Orchestrator } from './orchestrator/orchestrator';
import { PermissionGate } from './orchestrator/permissions';
import type { ModelProvider } from './orchestrator/provider';
import { createProvider } from './orchestrator/providers';
import { ensureContainer, execArgs, readDevContainer, sshArgs } from './services/devcontainer';
import * as git from './services/git';
import { LocalHistory } from './services/history';
import { applyTextEdits, LspManager, typescriptServerSpec, type LspFileEdit, type ServerSpec } from './services/lsp';
import { detectFrameworks, discoverTests, runTests, type TestScope } from './services/testing';
import { RunStore } from './services/runStore';
import { IGNORED_DIRS, searchFiles, walk } from './services/search';
import { SettingsStore } from './services/settings';
import { TerminalManager } from './services/terminal';
import { Workspace } from './services/workspace';

if (process.env.KINGOLO_USER_DATA) app.setPath('userData', path.resolve(process.env.KINGOLO_USER_DATA));

let win: BrowserWindow | null = null;
const pendingApprovals = new Map<string, (d: ApprovalDecision) => void>();

function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1520,
    height: 940,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#0d1017',
    title: 'Kingolo IDE',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0d1017', symbolColor: '#aab3c5', height: 38 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.once('ready-to-show', () => win?.show());
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
  win.on('closed', () => {
    win = null;
    for (const [id, resolve] of pendingApprovals) {
      resolve('deny');
      pendingApprovals.delete(id);
    }
  });
}

if (!app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(() => {
  const userData = app.getPath('userData');
  const settings = new SettingsStore(userData);

  if (process.env.KINGOLO_DEMO && settings.get().workspaceFolders.length === 0) {
    const examples = path.resolve(__dirname, '../../examples');
    settings.update({ workspaceFolders: ['web-app', 'api-service'].map((n) => path.join(examples, n)) });
  }

  const workspace = new Workspace(settings.get().workspaceFolders);
  const audit = new AuditLog(path.join(userData, 'audit.jsonl'));
  const alwaysAllow = new Set(settings.get().alwaysAllowShell);

  const gate = new PermissionGate(
    workspace,
    alwaysAllow,
    (req) =>
      new Promise<ApprovalDecision>((resolve) => {
        if (!win) return resolve('deny');
        const full: ApprovalRequest = { id: randomUUID(), ...req };
        pendingApprovals.set(full.id, resolve);
        send('approval:request', full);
      }),
    audit,
    () => settings.update({ alwaysAllowShell: [...alwaysAllow] }),
  );

  const providerDeps = { workspace, getKey: (p: ProviderName) => settings.getApiKey(p) };
  const makeProvider = (): ModelProvider => createProvider(settings.get(), providerDeps);
  const history = new LocalHistory(path.join(userData, 'history'));

  const store = new RunStore(userData);
  const orchestrator = new Orchestrator({
    workspace,
    audit,
    gate,
    provider: makeProvider,
    config: () => ({ ...settings.get(), contextBudget: 6000 }),
    store,
    worktreeDir: path.join(userData, 'worktrees'),
  });
  app.on('before-quit', () => store.flush());

  const lsp = new LspManager(
    () => {
      const s = settings.get();
      const specs: ServerSpec[] = [];
      const ts = s.lspTypeScript ? typescriptServerSpec() : null;
      if (ts) specs.push(ts);
      if (s.lspJavaCommand) {
        const [command, ...args] = s.lspJavaCommand.split(/\s+/);
        specs.push({ id: 'java', command, args, languages: ['java'] });
      }
      return specs;
    },
    () => workspace.list().map((f) => f.root),
  );
  lsp.on('diagnostics', (file: string, diags: unknown) => send('lsp:diagnostics', file, diags));
  app.on('before-quit', () => void lsp.stopAll());
  orchestrator.on('event', (e) => send('orch:event', e));
  const chat = new ChatService({ workspace, gate, audit, provider: makeProvider, maxSteps: () => settings.get().maxSteps });
  chat.on('event', (e) => send('chat:event', e));
  audit.on('entry', (e) => send('audit:entry', e));

  const terminals = new TerminalManager({
    onData: (id, data) => send('term:data', id, data),
    onExit: (id, code) => send('term:exit', id, code),
  });

  const folders = () => workspace.list();
  const setFolders = (roots: string[]) => {
    settings.update({ workspaceFolders: roots });
    workspace.setRoots(roots);
    return folders();
  };

  ipcMain.handle('workspace:folders', () => folders());
  ipcMain.handle('workspace:add', async () => {
    if (!win) return folders();
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'multiSelections'] });
    if (res.canceled) return folders();
    const roots = [...settings.get().workspaceFolders];
    for (const p of res.filePaths) if (!roots.includes(p)) roots.push(p);
    return setFolders(roots);
  });
  ipcMain.handle('workspace:remove', (_e, root: string) => setFolders(settings.get().workspaceFolders.filter((r) => path.resolve(r) !== path.resolve(root))));

  ipcMain.handle('fs:readDir', async (_e, dir: string): Promise<DirEntry[]> => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !(e.isDirectory() && IGNORED_DIRS.has(e.name) && e.name !== 'dist'))
      .map((e) => ({ name: e.name, path: path.join(dir, e.name), isDir: e.isDirectory() }))
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
  });
  ipcMain.handle('fs:readFile', async (_e, file: string) => {
    const st = await fs.promises.stat(file);
    if (st.size > 5_000_000) throw new Error('File is larger than 5 MB');
    return fs.promises.readFile(file, 'utf8');
  });
  ipcMain.handle('fs:writeFile', async (_e, file: string, content: string) => {
    if (!history.list(file).length) history.recordFromDisk(file, 'before first save');
    await fs.promises.writeFile(file, content, 'utf8');
    history.record(file, content);
  });
  ipcMain.handle('fs:applyEdits', async (_e, edits: LspFileEdit[]) => {
    for (const fe of edits) {
      if (!workspace.contains(fe.file)) throw new Error(`${fe.file} is outside the workspace`);
      const text = await fs.promises.readFile(fe.file, 'utf8');
      history.record(fe.file, text, 'before rename');
      const next = applyTextEdits(text, fe.edits);
      await fs.promises.writeFile(fe.file, next, 'utf8');
      history.record(fe.file, next);
    }
  });
  ipcMain.handle('history:list', (_e, file: string) => history.list(file));
  ipcMain.handle('history:read', (_e, file: string, id: string) => history.read(file, id));
  ipcMain.handle('search', (_e, query: string, opts) => searchFiles(folders().map((f) => f.root), query, opts));

  ipcMain.handle('term:create', (_e, cwd: string, cols: number, rows: number) => ({ id: terminals.create(cwd, cols, rows), backend: terminals.backend }));
  ipcMain.handle('term:ssh', (_e, host: string, cols: number, rows: number) => ({ id: terminals.create('', cols, rows, { command: 'ssh', args: sshArgs(host) }), backend: terminals.backend }));
  ipcMain.handle('dev:detect', () =>
    folders().flatMap((f) => {
      try {
        const c = readDevContainer(f.root);
        return c ? [{ repo: f.name, root: f.root, name: c.name, configFile: c.configFile, image: c.image ?? null, dockerFile: c.dockerFile ?? null }] : [];
      } catch {
        return [];
      }
    }),
  );
  ipcMain.handle('dev:open', async (_e, root: string, cols: number, rows: number) => {
    const cfg = readDevContainer(rootOf(root));
    if (!cfg) throw new Error('No .devcontainer/devcontainer.json or Dockerfile in this folder');
    const id = await ensureContainer(cfg, undefined, (line) => send('dev:log', line));
    return { id: terminals.create(cfg.root, cols, rows, { command: 'docker', args: execArgs(cfg, id) }), backend: terminals.backend, container: id };
  });
  ipcMain.on('term:write', (_e, id: number, data: string) => terminals.write(id, data));
  ipcMain.on('term:resize', (_e, id: number, cols: number, rows: number) => terminals.resize(id, cols, rows));
  ipcMain.on('term:kill', (_e, id: number) => terminals.kill(id));

  ipcMain.handle('settings:get', () => settings.getPublic());
  ipcMain.handle('settings:update', (_e, patch) => {
    settings.update(patch);
    return settings.getPublic();
  });
  ipcMain.handle('settings:setKey', (_e, key: string, provider?: ProviderName) => {
    settings.setApiKey(key, provider);
    return settings.getPublic();
  });
  ipcMain.handle('settings:clearKey', (_e, provider?: ProviderName) => {
    settings.clearApiKey(provider);
    return settings.getPublic();
  });

  ipcMain.handle('chat:send', (_e, id: string, text: string, mode: ChatMode, mentions: Mention[]) => chat.send(id, text, mode === 'agent' ? 'agent' : 'ask', mentions ?? []));
  ipcMain.handle('chat:stop', (_e, id: string) => chat.stop(id));
  ipcMain.handle('chat:reset', (_e, id: string) => chat.reset(id));
  ipcMain.handle('chat:proposal', (_e, id: string) => chat.proposal(id));
  ipcMain.handle('chat:apply', (_e, id: string, hunks: string[]) => chat.applyEdits(id, hunks));
  ipcMain.handle('chat:discard', (_e, id: string) => chat.discardEdits(id));
  ipcMain.handle('symbols:search', async (_e, query: string) => workspaceSymbols(workspace, query, 5000));

  const completions = new Map<number, AbortController>();
  ipcMain.handle('ai:complete', async (_e, reqId: number, req: CompletionRequest) => {
    const ac = new AbortController();
    completions.set(reqId, ac);
    try {
      return await completeCode(createProvider(settings.get(), providerDeps, 'completion'), req, ac.signal);
    } catch {
      return '';
    } finally {
      completions.delete(reqId);
    }
  });
  ipcMain.on('ai:cancel', (_e, reqId: number) => completions.get(reqId)?.abort());
  ipcMain.handle('ai:inlineEdit', (_e, req: InlineEditRequest) => inlineEdit(makeProvider(), req));

  ipcMain.handle('deobf:run', (_e, code: string, passes?: DeobfPass[]) => deobfuscate(code, passes?.length ? { passes } : undefined));
  ipcMain.handle('deobf:rename', (_e, code: string) => suggestRenames(makeProvider(), code));
  ipcMain.handle('deobf:sourceMap', async (_e, file: string, code: string) => {
    const url = findSourceMapUrl(code);
    let mapText: string | null = null;
    if (url && !url.startsWith('data:')) {
      const mapFile = path.resolve(path.dirname(file), decodeURIComponent(url.split(/[?#]/)[0]));
      if (fs.existsSync(mapFile)) mapText = await fs.promises.readFile(mapFile, 'utf8');
    } else if (!url && fs.existsSync(file + '.map')) mapText = await fs.promises.readFile(file + '.map', 'utf8');
    if (!url && !mapText) return { sources: [], sourceMapUrl: null };
    return resolveSourceMap(code, mapText);
  });

  const testRuns = new Map<string, AbortController>();
  ipcMain.handle('tests:discover', async () => {
    const projects: TestProject[] = [];
    const items: TestItem[] = [];
    for (const f of folders()) {
      for (const fw of detectFrameworks(f.root)) {
        projects.push({ repo: f.name, root: f.root, framework: fw });
        items.push(...(await discoverTests(f.root, fw)));
      }
    }
    return { projects, items };
  });
  ipcMain.handle('tests:run', async (_e, runId: string, framework: TestFramework, root: string, scope: TestScope) => {
    const ac = new AbortController();
    testRuns.set(runId, ac);
    try {
      return await runTests(framework, rootOf(root), scope, { signal: ac.signal, onOutput: (t) => send('tests:output', runId, t) });
    } finally {
      testRuns.delete(runId);
    }
  });
  ipcMain.on('tests:cancel', (_e, runId: string) => testRuns.get(runId)?.abort());

  ipcMain.handle('orch:start', (_e, request: string) => orchestrator.startRun(request));
  ipcMain.handle('orch:cancelRun', (_e, runId: string) => orchestrator.cancelRun(runId));
  ipcMain.handle('orch:cancelTask', (_e, runId: string, taskId: string) => orchestrator.cancelTask(runId, taskId));
  ipcMain.handle('orch:retryTask', (_e, runId: string, taskId: string) => orchestrator.retryTask(runId, taskId));
  ipcMain.handle('orch:runs', () => orchestrator.listRuns());
  ipcMain.handle('orch:logs', (_e, runId: string) => orchestrator.getLogs(runId));
  ipcMain.on('approval:respond', (_e, id: string, decision: ApprovalDecision) => {
    const resolve = pendingApprovals.get(id);
    pendingApprovals.delete(id);
    resolve?.(decision === 'once' || decision === 'always-repo' ? decision : 'deny');
  });
  ipcMain.handle('audit:list', () => audit.list());
  ipcMain.handle('orch:resume', (_e, runId: string) => orchestrator.resumeRun(runId));
  ipcMain.handle('orch:finalize', (_e, runId: string) => orchestrator.finalizeRun(runId));
  ipcMain.handle('proposals:list', () => orchestrator.listProposals());
  ipcMain.handle('proposals:apply', (_e, id: string, hunks: string[]) => orchestrator.applyProposal(id, hunks));
  ipcMain.handle('proposals:discard', (_e, id: string) => orchestrator.discardProposal(id));

  const rootOf = (repoRoot: string) => {
    const f = folders().find((x) => path.resolve(x.root) === path.resolve(repoRoot));
    if (!f) throw new Error('not a workspace folder');
    return f.root;
  };
  ipcMain.handle('git:status', () => Promise.all(folders().map((f) => git.status(f.name, f.root))));
  ipcMain.handle('git:showHead', (_e, root: string, file: string) => git.showHead(rootOf(root), file));
  ipcMain.handle('git:stage', (_e, root: string, files: string[]) => git.stage(rootOf(root), files));
  ipcMain.handle('git:unstage', (_e, root: string, files: string[]) => git.unstage(rootOf(root), files));
  ipcMain.handle('git:commit', (_e, root: string, message: string) => git.commit(rootOf(root), message));
  ipcMain.handle('git:branches', (_e, root: string) => git.branches(rootOf(root)));
  ipcMain.handle('git:checkout', (_e, root: string, branch: string, create: boolean) => git.checkout(rootOf(root), branch, create));

  ipcMain.handle('files:list', async () => {
    const out: string[] = [];
    for (const f of folders()) {
      for await (const file of walk(f.root)) {
        out.push(file);
        if (out.length >= 20000) return out;
      }
    }
    return out;
  });

  ipcMain.handle('lsp:open', (_e, file: string, languageId: string, text: string) => lsp.open(file, languageId, text).catch(() => false));
  ipcMain.handle('lsp:change', (_e, file: string, text: string) => lsp.change(file, text));
  ipcMain.handle('lsp:close', (_e, file: string) => lsp.close(file));
  ipcMain.handle('lsp:hover', (_e, file: string, line: number, ch: number) => lsp.hover(file, line, ch).catch(() => null));
  ipcMain.handle('lsp:completion', (_e, file: string, line: number, ch: number) => lsp.completion(file, line, ch).catch(() => []));
  ipcMain.handle('lsp:definition', (_e, file: string, line: number, ch: number) => lsp.definition(file, line, ch).catch(() => []));
  ipcMain.handle('lsp:references', (_e, file: string, line: number, ch: number) => lsp.references(file, line, ch).catch(() => []));
  ipcMain.handle('lsp:rename', (_e, file: string, line: number, ch: number, newName: string) => lsp.rename(file, line, ch, newName));
  ipcMain.handle('lsp:workspaceSymbols', (_e, query: string) => lsp.workspaceSymbols(query).catch(() => []));

  createWindow();
  app.on('before-quit', () => terminals.killAll());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
