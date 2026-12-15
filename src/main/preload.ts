import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { KingoloApi } from '../shared/api';

function on<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A));
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: KingoloApi = {
  platform: process.platform,
  workspace: {
    folders: () => ipcRenderer.invoke('workspace:folders'),
    addFolder: () => ipcRenderer.invoke('workspace:add'),
    removeFolder: (root) => ipcRenderer.invoke('workspace:remove', root),
    open: (roots) => ipcRenderer.invoke('workspace:open', roots),
    addPath: (root) => ipcRenderer.invoke('workspace:addPath', root),
  },
  memory: {
    path: (root) => ipcRenderer.invoke('memory:path', root),
  },
  index: {
    stats: () => ipcRenderer.invoke('index:stats'),
    rebuild: () => ipcRenderer.invoke('index:rebuild'),
    search: (q, k) => ipcRenderer.invoke('index:search', q, k),
  },
  mcp: {
    status: () => ipcRenderer.invoke('mcp:status'),
    stderr: (name) => ipcRenderer.invoke('mcp:stderr', name),
    tools: () => ipcRenderer.invoke('mcp:tools'),
    onStatus: (cb) => on('mcp:status', cb),
  },
  debug: {
    launch: (program, opts) => ipcRenderer.invoke('debug:launch', program, opts),
    setBreakpoints: (file, specs) => ipcRenderer.invoke('debug:setBreakpoints', file, specs),
    control: (action) => ipcRenderer.invoke('debug:control', action),
    scopes: (frameId) => ipcRenderer.invoke('debug:scopes', frameId),
    variables: (ref) => ipcRenderer.invoke('debug:variables', ref),
    evaluate: (expr, frameId) => ipcRenderer.invoke('debug:evaluate', expr, frameId),
    exceptions: (state) => ipcRenderer.invoke('debug:exceptions', state),
    onEvent: (cb) => on('debug:event', cb),
  },
  fs: {
    readDir: (dir) => ipcRenderer.invoke('fs:readDir', dir),
    readFile: (file) => ipcRenderer.invoke('fs:readFile', file),
    writeFile: (file, content) => ipcRenderer.invoke('fs:writeFile', file, content),
    applyEdits: (edits) => ipcRenderer.invoke('fs:applyEdits', edits),
  },
  history: {
    list: (file) => ipcRenderer.invoke('history:list', file),
    read: (file, id) => ipcRenderer.invoke('history:read', file, id),
  },
  chat: {
    send: (id, text, mode, mentions) => ipcRenderer.invoke('chat:send', id, text, mode, mentions),
    stop: (id) => ipcRenderer.invoke('chat:stop', id),
    reset: (id) => ipcRenderer.invoke('chat:reset', id),
    proposal: (id) => ipcRenderer.invoke('chat:proposal', id),
    apply: (id, hunks) => ipcRenderer.invoke('chat:apply', id, hunks),
    discard: (id) => ipcRenderer.invoke('chat:discard', id),
    checkpoints: (id) => ipcRenderer.invoke('chat:checkpoints', id),
    rollback: (id, cp) => ipcRenderer.invoke('chat:rollback', id, cp),
    onEvent: (cb) => on('chat:event', cb),
  },
  symbols: (query) => ipcRenderer.invoke('symbols:search', query),
  ai: {
    complete: (reqId, req) => ipcRenderer.invoke('ai:complete', reqId, req),
    cancel: (reqId) => ipcRenderer.send('ai:cancel', reqId),
    inlineEdit: (req) => ipcRenderer.invoke('ai:inlineEdit', req),
  },
  deobf: {
    run: (code, passes) => ipcRenderer.invoke('deobf:run', code, passes),
    rename: (code) => ipcRenderer.invoke('deobf:rename', code),
    sourceMap: (file, code) => ipcRenderer.invoke('deobf:sourceMap', file, code),
    bundle: (code) => ipcRenderer.invoke('deobf:bundle', code),
    binaryInfo: (file) => ipcRenderer.invoke('deobf:readBinary', file),
    hex: (file, start, rows) => ipcRenderer.invoke('deobf:hex', file, start, rows),
    javaClass: (file) => ipcRenderer.invoke('deobf:javaClass', file),
  },
  tests: {
    discover: () => ipcRenderer.invoke('tests:discover'),
    run: (runId, framework, root, scope) => ipcRenderer.invoke('tests:run', runId, framework, root, scope),
    cancel: (runId) => ipcRenderer.send('tests:cancel', runId),
    onOutput: (cb) => on('tests:output', cb),
    coverageSupported: (fw, root) => ipcRenderer.invoke('tests:coverageSupported', fw, root),
    rerun: (runId, item) => ipcRenderer.invoke('tests:rerun', runId, item),
    affected: (saved, files) => ipcRenderer.invoke('tests:affected', saved, files),
  },
  dev: {
    detect: () => ipcRenderer.invoke('dev:detect'),
    open: (root, cols, rows) => ipcRenderer.invoke('dev:open', root, cols, rows),
    ssh: (host, cols, rows) => ipcRenderer.invoke('term:ssh', host, cols, rows),
    onLog: (cb) => on('dev:log', cb),
  },
  search: (query, opts) => ipcRenderer.invoke('search', query, opts),
  terminal: {
    create: (cwd, cols, rows) => ipcRenderer.invoke('term:create', cwd, cols, rows),
    write: (id, data) => ipcRenderer.send('term:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.send('term:resize', id, cols, rows),
    kill: (id) => ipcRenderer.send('term:kill', id),
    focus: (id) => ipcRenderer.send('term:focus', id),
    onData: (cb) => on('term:data', cb),
    onExit: (cb) => on('term:exit', cb),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch),
    setApiKey: (key, provider) => ipcRenderer.invoke('settings:setKey', key, provider),
    clearApiKey: (provider) => ipcRenderer.invoke('settings:clearKey', provider),
    cliStatus: (provider) => ipcRenderer.invoke('settings:cliStatus', provider),
  },
  orchestrator: {
    start: (request) => ipcRenderer.invoke('orch:start', request),
    cancelRun: (runId) => ipcRenderer.invoke('orch:cancelRun', runId),
    cancelTask: (runId, taskId) => ipcRenderer.invoke('orch:cancelTask', runId, taskId),
    retryTask: (runId, taskId) => ipcRenderer.invoke('orch:retryTask', runId, taskId),
    runs: () => ipcRenderer.invoke('orch:runs'),
    logs: (runId) => ipcRenderer.invoke('orch:logs', runId),
    onEvent: (cb) => on('orch:event', cb),
    resume: (runId) => ipcRenderer.invoke('orch:resume', runId),
    finalize: (runId) => ipcRenderer.invoke('orch:finalize', runId),
  },
  proposals: {
    list: () => ipcRenderer.invoke('proposals:list'),
    apply: (id, hunks) => ipcRenderer.invoke('proposals:apply', id, hunks),
    discard: (id) => ipcRenderer.invoke('proposals:discard', id),
  },
  git: {
    status: () => ipcRenderer.invoke('git:status'),
    showHead: (root, file) => ipcRenderer.invoke('git:showHead', root, file),
    stage: (root, files) => ipcRenderer.invoke('git:stage', root, files),
    unstage: (root, files) => ipcRenderer.invoke('git:unstage', root, files),
    commit: (root, message) => ipcRenderer.invoke('git:commit', root, message),
    branches: (root) => ipcRenderer.invoke('git:branches', root),
    checkout: (root, branch, create) => ipcRenderer.invoke('git:checkout', root, branch, create),
  },
  files: {
    list: () => ipcRenderer.invoke('files:list'),
  },
  lsp: {
    open: (file, languageId, text) => ipcRenderer.invoke('lsp:open', file, languageId, text),
    change: (file, text) => ipcRenderer.invoke('lsp:change', file, text),
    close: (file) => ipcRenderer.invoke('lsp:close', file),
    hover: (file, line, ch) => ipcRenderer.invoke('lsp:hover', file, line, ch),
    completion: (file, line, ch) => ipcRenderer.invoke('lsp:completion', file, line, ch),
    definition: (file, line, ch) => ipcRenderer.invoke('lsp:definition', file, line, ch),
    references: (file, line, ch) => ipcRenderer.invoke('lsp:references', file, line, ch),
    rename: (file, line, ch, newName) => ipcRenderer.invoke('lsp:rename', file, line, ch, newName),
    workspaceSymbols: (query) => ipcRenderer.invoke('lsp:workspaceSymbols', query),
    onDiagnostics: (cb) => on('lsp:diagnostics', cb),
    callHierarchy: (file, line, ch, dir) => ipcRenderer.invoke('lsp:callHierarchy', file, line, ch, dir),
    callsFor: (item, dir) => ipcRenderer.invoke('lsp:callsFor', item, dir),
    codeActions: (file, range, diags, only) => ipcRenderer.invoke('lsp:codeActions', file, range, diags, only),
    resolveCodeAction: (file, raw) => ipcRenderer.invoke('lsp:resolveCodeAction', file, raw),
    signatureHelp: (file, line, ch) => ipcRenderer.invoke('lsp:signatureHelp', file, line, ch),
    format: (file, tab, spaces) => ipcRenderer.invoke('lsp:format', file, tab, spaces),
    documentSymbols: (file) => ipcRenderer.invoke('lsp:documentSymbols', file),
    locations: (kind, file, line, ch) => ipcRenderer.invoke('lsp:locations', kind, file, line, ch),
    inlayHints: (file, range) => ipcRenderer.invoke('lsp:inlayHints', file, range),
    highlights: (file, line, ch) => ipcRenderer.invoke('lsp:highlights', file, line, ch),
    running: () => ipcRenderer.invoke('lsp:running'),
  },
  approvals: {
    onRequest: (cb) => on('approval:request', cb),
    respond: (id, decision) => ipcRenderer.send('approval:respond', id, decision),
  },
  audit: {
    list: () => ipcRenderer.invoke('audit:list'),
    onEntry: (cb) => on('audit:entry', cb),
  },
};

contextBridge.exposeInMainWorld('api', api);
