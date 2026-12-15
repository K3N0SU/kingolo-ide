import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ApprovalDecision, ApprovalRequest, ChatMode, DirEntry, Mention, ProviderName, Settings, TestFramework, TestItem, TestProject } from '../shared/types';
import { pushRecent } from '../shared/settingsSanitize';
import { createEmbedder } from './chat/semantic';
import { verifyCommands } from './chat/verify';
import { fetchUrl } from './chat/webfetch';
import { NodeDebugSession, type BreakpointSpec } from './services/debugger';
import { CodeIndex } from './services/codeIndex';
import { McpManager } from './services/mcp';
import { TerminalBuffer } from './services/termBuffer';
import { completeCode, inlineEdit, suggestRenames, type CompletionRequest, type InlineEditRequest } from './chat/assist';
import { ChatService } from './chat/chatService';
import { workspaceSymbols } from './chat/context';
import { decompileWithJar, deobfuscate, disassemble, findSourceMapUrl, hexRows, parseClassFile, resolveSourceMap, splitBundle, type DeobfPass } from './deobf';
import { AuditLog } from './orchestrator/audit';
import { Orchestrator } from './orchestrator/orchestrator';
import { PermissionGate } from './orchestrator/permissions';
import type { ModelProvider } from './orchestrator/provider';
import { createProvider } from './orchestrator/providers';
import { cliSignInStatus } from './orchestrator/providers/cli';
import { ensureContainer, execArgs, readDevContainer, sshArgs } from './services/devcontainer';
import * as git from './services/git';
import { LocalHistory } from './services/history';
import { applyTextEdits, findOnPath, LspManager, pythonServerSpec, typescriptServerSpec, type LspCallItem, type LspDiagnostic, type LspFileEdit, type ServerSpec } from './services/lsp';
import { affectedTestFiles, classifyReruns, coverageSupported, detectFrameworks, discoverTests, matchResult, runTests, type TestScope } from './services/testing';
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
      const py = pythonServerSpec(s.lspPythonCommand, (names) => findOnPath(names));
      if (py) specs.push(py);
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
  const termBuffer = new TerminalBuffer();
  const terminals = new TerminalManager({
    onData: (id, data) => {
      termBuffer.append(id, data);
      send('term:data', id, data);
    },
    onExit: (id, code) => send('term:exit', id, code),
  });

  const getKey = (p: ProviderName) => settings.getApiKey(p);
  const codeIndex = new CodeIndex({
    roots: () => workspace.list().map((f) => f.root),
    cacheDir: path.join(userData, 'semantic'),
    embedder: () => {
      const s = settings.get();
      return s.useEmbeddings ? createEmbedder(s, getKey, undefined, { model: s.embeddingModel || undefined }) : null;
    },
  });
  const mcp = new McpManager();
  const syncMcp = () => {
    const s = settings.get();
    void mcp.sync(s.mcpServers.filter((x) => x.enabled).map((x) => ({ ...x, cwd: workspace.list()[0]?.root }))).catch(() => {});
  };
  mcp.on('changed', () => send('mcp:status', mcp.status()));
  syncMcp();
  app.on('before-quit', () => void mcp.dispose());

  const chat = new ChatService({
    workspace,
    gate,
    audit,
    provider: makeProvider,
    maxSteps: () => settings.get().maxSteps,
    semanticSearch: (q, k, signal) => (settings.get().semanticSearch ? codeIndex.search(q, k, signal) : Promise.resolve([])),
    fetchUrl: (url, signal) => {
      if (!settings.get().webFetch) return Promise.reject(new Error('Web fetch is turned off in settings.'));
      return fetchUrl(url, { signal });
    },
    terminalOutput: (lines) => termBuffer.recent(lines),
    mcp: {
      tools: () => mcp.tools().map((t) => ({ name: t.qualified, description: `[${t.server}] ${t.description}`, parameters: t.inputSchema as Record<string, unknown> })),
      call: (name, args, signal) => mcp.call(name, args, { signal }),
    },
    autoVerify: () => settings.get().autoVerify,
    verifyRounds: () => settings.get().verifyRounds,
    verifyCommands,
  });
  chat.on('event', (e) => send('chat:event', e));
  audit.on('entry', (e) => send('audit:entry', e));

  const rememberWorkspace = () => {
    const roots = workspace.list().map((f) => f.root);
    if (roots.length) settings.update({ recentWorkspaces: pushRecent(settings.get().recentWorkspaces, roots) });
  };
  rememberWorkspace();

  const folders = () => workspace.list();
  const setFolders = (roots: string[]) => {
    settings.update({ workspaceFolders: roots });
    workspace.setRoots(roots);
    rememberWorkspace();
    syncMcp();
    return folders();
  };
  ipcMain.handle('workspace:open', (_e, roots: string[]) => setFolders(roots.filter((r) => fs.existsSync(r))));
  ipcMain.handle('workspace:addPath', (_e, root: string) => {
    if (!fs.existsSync(root)) throw new Error(`${root} does not exist`);
    const all = [...settings.get().workspaceFolders];
    if (!all.some((r) => path.resolve(r) === path.resolve(root))) all.push(root);
    return setFolders(all);
  });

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
  ipcMain.on('term:kill', (_e, id: number) => {
    terminals.kill(id);
    termBuffer.remove(id);
  });

  ipcMain.handle('settings:get', () => settings.getPublic());
  ipcMain.handle('settings:update', (_e, patch: Partial<Settings>) => {
    const before = JSON.stringify(settings.get().mcpServers);
    settings.update(patch);
    if (JSON.stringify(settings.get().mcpServers) !== before) syncMcp();
    if ('lspPythonCommand' in patch || 'lspTypeScript' in patch || 'lspJavaCommand' in patch) void lsp.stopAll();
    return settings.getPublic();
  });
  ipcMain.handle('settings:setKey', (_e, key: string, provider?: ProviderName) => {
    settings.setApiKey(key, provider);
    return settings.getPublic();
  });
  ipcMain.handle('settings:cliStatus', (_e, provider: 'claude-code' | 'codex') => cliSignInStatus(provider === 'codex' ? 'codex' : 'claude-code'));
  ipcMain.handle('settings:clearKey', (_e, provider?: ProviderName) => {
    settings.clearApiKey(provider);
    return settings.getPublic();
  });

  ipcMain.handle('chat:send', (_e, id: string, text: string, mode: ChatMode, mentions: Mention[]) => chat.send(id, text, mode === 'agent' || mode === 'plan' ? mode : 'ask', mentions ?? []));
  ipcMain.handle('chat:checkpoints', (_e, id: string) => chat.checkpoints(id));
  ipcMain.handle('chat:rollback', (_e, id: string, checkpointId: string) => chat.rollback(id, checkpointId));
  ipcMain.handle('memory:path', (_e, root: string) => {
    const file = path.join(rootOf(root), '.kingolo', 'memory.md');
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '# Project memory\n\n');
    }
    return file;
  });
  ipcMain.handle('index:stats', () => codeIndex.stats());
  ipcMain.handle('index:rebuild', () => codeIndex.refresh(true));
  ipcMain.handle('index:search', (_e, q: string, k: number) => codeIndex.search(q, k));
  ipcMain.handle('mcp:status', () => mcp.status());
  ipcMain.handle('mcp:stderr', (_e, name: string) => mcp.stderr(name));
  ipcMain.handle('mcp:tools', () => mcp.tools().map((t) => ({ server: t.server, name: t.name, description: t.description })));
  ipcMain.on('term:focus', (_e, id: number) => termBuffer.focus(id));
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

  ipcMain.handle('deobf:bundle', (_e, code: string) => splitBundle(code));
  ipcMain.handle('deobf:readBinary', async (_e, file: string) => {
    const st = await fs.promises.stat(file);
    if (st.size > 64 * 1024 * 1024) throw new Error('File is larger than 64 MB');
    return { size: st.size };
  });
  ipcMain.handle('deobf:hex', async (_e, file: string, start: number, count: number) => {
    const fh = await fs.promises.open(file, 'r');
    try {
      const buf = Buffer.alloc(Math.max(0, Math.min(count * 16, 1 << 20)));
      const { bytesRead } = await fh.read(buf, 0, buf.length, start * 16);
      return hexRows(new Uint8Array(buf.subarray(0, bytesRead)), 0, Math.ceil(bytesRead / 16)).map((r) => ({ ...r, offset: r.offset + start * 16 }));
    } finally {
      await fh.close();
    }
  });
  ipcMain.handle('deobf:javaClass', async (_e, file: string) => {
    const buf = new Uint8Array(await fs.promises.readFile(file));
    const cf = parseClassFile(buf);
    const jars = folders().flatMap((f) => {
      try {
        return fs.readdirSync(path.join(f.root, 'tools')).filter((n) => n.endsWith('.jar')).map((n) => path.join(f.root, 'tools', n));
      } catch {
        return [];
      }
    });
    const decompiled = await decompileWithJar(file, [...jars, ...(process.env.KINGOLO_DECOMPILER ? [process.env.KINGOLO_DECOMPILER] : [])]).catch(() => null);
    return { name: cf.thisClass, superName: cf.superClass, version: `${cf.majorVersion}.${cf.minorVersion}`, disassembly: disassemble(buf), decompiled };
  });

  let debugSession: NodeDebugSession | null = null;
  const debugBreakpoints = new Map<string, BreakpointSpec[]>();
  const sendDebug = (e: Record<string, unknown>) => send('debug:event', e);
  ipcMain.handle('debug:launch', async (_e, program: string, opts: { args?: string[]; stopOnEntry?: boolean; cwd?: string } = {}) => {
    debugSession?.terminate();
    const root = folders().find((f) => program.toLowerCase().startsWith(path.resolve(f.root).toLowerCase()))?.root ?? path.dirname(program);
    const session = await NodeDebugSession.launch({ program, cwd: opts.cwd ?? root, args: opts.args, runtime: settings.get().nodeRuntime, stopOnEntry: opts.stopOnEntry });
    debugSession = session;
    session.on('stopped', (ev) => sendDebug({ type: 'stopped', ...ev }));
    session.on('continued', () => sendDebug({ type: 'continued' }));
    session.on('output', (ev) => sendDebug({ type: 'output', ...ev }));
    session.on('exited', (ev) => {
      if (debugSession === session) debugSession = null;
      sendDebug({ type: 'exited', ...ev });
    });
    const verified: Record<string, unknown> = {};
    for (const [file, specs] of debugBreakpoints) verified[file] = await session.setBreakpoints(file, specs).catch(() => []);
    await session.setExceptionBreakpoints('uncaught').catch(() => {});
    await session.configurationDone();
    sendDebug({ type: 'started', program, breakpoints: verified });
    return true;
  });
  const dbg = () => {
    if (!debugSession) throw new Error('No debug session is running');
    return debugSession;
  };
  ipcMain.handle('debug:setBreakpoints', async (_e, file: string, specs: BreakpointSpec[]) => {
    if (specs.length) debugBreakpoints.set(file, specs);
    else debugBreakpoints.delete(file);
    return debugSession ? debugSession.setBreakpoints(file, specs).catch(() => []) : specs.map((b) => ({ line: b.line, verified: false }));
  });
  ipcMain.handle('debug:control', async (_e, action: 'continue' | 'pause' | 'stepOver' | 'stepInto' | 'stepOut' | 'stop') => {
    if (action === 'stop') {
      debugSession?.terminate();
      return;
    }
    await dbg()[action]();
  });
  ipcMain.handle('debug:scopes', (_e, frameId: string) => dbg().scopes(frameId));
  ipcMain.handle('debug:variables', (_e, ref: string) => dbg().variables(ref));
  ipcMain.handle('debug:evaluate', (_e, expr: string, frameId?: string) => dbg().evaluate(expr, frameId));
  ipcMain.handle('debug:exceptions', (_e, state: 'none' | 'uncaught' | 'all') => dbg().setExceptionBreakpoints(state));
  app.on('before-quit', () => debugSession?.terminate());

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
      return await runTests(framework, rootOf(root), scope, { signal: ac.signal, coverage: settings.get().coverageOverlay, onOutput: (t) => send('tests:output', runId, t) });
    } finally {
      testRuns.delete(runId);
    }
  });
  ipcMain.handle('tests:coverageSupported', (_e, framework: TestFramework, root: string) => coverageSupported(framework, rootOf(root)));
  ipcMain.handle('tests:rerun', async (_e, runId: string, item: TestItem) => {
    const ac = new AbortController();
    testRuns.set(runId, ac);
    const statuses: Array<'passed' | 'failed' | 'skipped' | undefined> = [];
    try {
      const times = Math.max(1, settings.get().flakyReruns) + 1;
      for (let i = 0; i < times && !ac.signal.aborted; i++) {
        send('tests:output', runId, `\n--- run ${i + 1} of ${times} ---\n`);
        const res = await runTests(item.framework, rootOf(item.root), { file: item.file, test: { fullName: item.fullName, name: item.name, segments: item.segments } }, { signal: ac.signal, onOutput: (t) => send('tests:output', runId, t) });
        statuses.push(matchResult(item, res.results)?.status);
      }
      return { verdict: classifyReruns(statuses), statuses };
    } finally {
      testRuns.delete(runId);
    }
  });
  ipcMain.handle('tests:affected', async (_e, saved: string, files: string[]) => {
    const out: Array<{ file: string; text: string }> = [];
    for (const f of files) out.push({ file: f, text: await fs.promises.readFile(f, 'utf8').catch(() => '') });
    return affectedTestFiles(saved, out);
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
  ipcMain.handle('lsp:callHierarchy', (_e, file: string, line: number, ch: number, dir: 'incoming' | 'outgoing') => lsp.callHierarchy(file, line, ch, dir).catch(() => ({ root: null, calls: [] })));
  ipcMain.handle('lsp:callsFor', (_e, item: LspCallItem, dir: 'incoming' | 'outgoing') => lsp.callsFor(item, dir).catch(() => []));
  ipcMain.handle('lsp:codeActions', (_e, file: string, range: LspDiagnostic['range'], diags: LspDiagnostic[], only?: string[]) => lsp.codeActions(file, range, diags, only).catch(() => []));
  ipcMain.handle('lsp:resolveCodeAction', (_e, file: string, raw: unknown) => lsp.resolveCodeAction(file, raw));
  ipcMain.handle('lsp:signatureHelp', (_e, file: string, line: number, ch: number) => lsp.signatureHelp(file, line, ch).catch(() => null));
  ipcMain.handle('lsp:format', (_e, file: string, tabSize: number, insertSpaces: boolean) => lsp.format(file, tabSize, insertSpaces).catch(() => []));
  ipcMain.handle('lsp:documentSymbols', (_e, file: string) => lsp.documentSymbols(file).catch(() => []));
  ipcMain.handle('lsp:locations', (_e, kind: 'implementation' | 'typeDefinition', file: string, line: number, ch: number) => lsp.locations(kind, file, line, ch).catch(() => []));
  ipcMain.handle('lsp:inlayHints', (_e, file: string, range: LspDiagnostic['range']) => lsp.inlayHints(file, range).catch(() => []));
  ipcMain.handle('lsp:highlights', (_e, file: string, line: number, ch: number) => lsp.highlights(file, line, ch).catch(() => []));
  ipcMain.handle('lsp:running', () => lsp.running());

  createWindow();
  app.on('before-quit', () => terminals.killAll());
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
