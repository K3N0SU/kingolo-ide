import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { ClickScriptApi } from '../shared/api';

function on<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A));
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: ClickScriptApi = {
  platform: process.platform,
  workspace: {
    folders: () => ipcRenderer.invoke('workspace:folders'),
    addFolder: () => ipcRenderer.invoke('workspace:add'),
    removeFolder: (root) => ipcRenderer.invoke('workspace:remove', root),
  },
  fs: {
    readDir: (dir) => ipcRenderer.invoke('fs:readDir', dir),
    readFile: (file) => ipcRenderer.invoke('fs:readFile', file),
    writeFile: (file, content) => ipcRenderer.invoke('fs:writeFile', file, content),
  },
  search: (query, opts) => ipcRenderer.invoke('search', query, opts),
  terminal: {
    create: (cwd, cols, rows) => ipcRenderer.invoke('term:create', cwd, cols, rows),
    write: (id, data) => ipcRenderer.send('term:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.send('term:resize', id, cols, rows),
    kill: (id) => ipcRenderer.send('term:kill', id),
    onData: (cb) => on('term:data', cb),
    onExit: (cb) => on('term:exit', cb),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch),
    setApiKey: (key) => ipcRenderer.invoke('settings:setKey', key),
    clearApiKey: () => ipcRenderer.invoke('settings:clearKey'),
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
    onDiagnostics: (cb) => on('lsp:diagnostics', cb),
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
