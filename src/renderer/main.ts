import './styles.css';
import * as monaco from 'monaco-editor';
import type { DevContainerInfo, WorkspaceFolderInfo } from '../shared/api';
import type { ChatMode, GitFileStatus, Proposal, PublicSettings, TestItem, ThemeName } from '../shared/types';
import { AgentsPanel } from './ui/agents';
import { AuditView } from './ui/audit';
import { HexView, isBinaryPath, isClassFile, JavaClassView } from './ui/binary';
import { ChatPanel } from './ui/chat';
import { CallHierarchyView, OutlineView } from './ui/codeViews';
import { DebugView } from './ui/debug';
import { DeobfView } from './ui/deobf';
import { api, basename, h, icon, providerLabel, toast } from './ui/dom';
import { EditorArea, languageFor } from './ui/editor';
import { installDebugGutter } from './ui/editorDebug';
import { Explorer } from './ui/explorer';
import type { HunkDecision, ReviewFile } from './ui/inlineReview';
import { KeyRouter } from './ui/keys';
import { commandPalette, quickPick, type Command } from './ui/palette';
import { ProblemsView, TodoView, UsagesView } from './ui/panels';
import { ReviewView } from './ui/review';
import { ScmView } from './ui/scm';
import { SearchView } from './ui/search';
import { SettingsPage } from './ui/settings';
import { ShortcutsPage, type ShortcutGroup } from './ui/shortcuts';
import { TerminalView } from './ui/terminal';
import { TestExplorer } from './ui/tests';
import { applyTheme, terminalTheme, THEMES } from './ui/themes';
import { WelcomePage } from './ui/welcome';

const app = document.getElementById('app')!;
const root = document.documentElement;

const editor = new EditorArea();
const explorer = new Explorer();
const search = new SearchView();
const scm = new ScmView();
const agents = new AgentsPanel();
const terminal = new TerminalView();
const audit = new AuditView();
const chat = new ChatPanel();
const tests = new TestExplorer();
const problems = new ProblemsView();
const todos = new TodoView();
const usages = new UsagesView();
const outline = new OutlineView();
const calls = new CallHierarchyView();
const debug = new DebugView();
const reviews = new Map<string, ReviewView>();
const deobfViews = new Map<string, DeobfView>();
let devContainers: DevContainerInfo[] = [];
let settingsPage: SettingsPage | null = null;
let welcome: WelcomePage | null = null;

let settings: PublicSettings;
let folders: WorkspaceFolderInfo[] = [];

const workspaceLabel = h('span', { class: 'title-workspace' });
const titlebar = h(
  'header',
  { class: 'titlebar' },
  h('span', { class: 'logo' }, h('span', { class: 'logo-mark' }, 'K'), 'Kingolo IDE'),
  h('button', { class: 'title-search', onclick: () => void runPalette() }, icon('search', 12), h('span', {}, 'Search files and commands'), h('kbd', {}, 'Ctrl+Shift+P')),
  workspaceLabel,
);

const sidebar = h('aside', { class: 'sidebar' }, explorer.el);
type View = 'explorer' | 'search' | 'scm' | 'tests' | 'debug' | 'outline';
let view: View = 'explorer';
const activityButtons: Record<string, HTMLButtonElement> = {};
const scmBadge = h('span', { class: 'activity-badge' });
const debugBadge = h('span', { class: 'activity-dot' });
const sideViews: Record<View, () => HTMLElement> = {
  explorer: () => explorer.el,
  search: () => search.el,
  scm: () => scm.el,
  tests: () => tests.el,
  debug: () => debug.el,
  outline: () => outline.el,
};
function showView(v: View): void {
  view = v;
  document.body.classList.remove('zen');
  sidebar.replaceChildren(sideViews[v]());
  if (v === 'tests' && !tests.all.length) void tests.refresh();
  for (const [k, b] of Object.entries(activityButtons)) b.classList.toggle('active', k === v);
  if (v === 'search') search.focus();
  if (v === 'scm') void scm.refresh();
  if (v === 'outline') void refreshOutline();
}
const activityBtn = (id: View, ico: string, title: string, extra?: Node) => {
  const b = h('button', { class: 'activity-btn', title, onclick: () => showView(id) }, icon(ico, 20), extra ?? null);
  activityButtons[id] = b;
  return b;
};
const activity = h(
  'nav',
  { class: 'activitybar' },
  activityBtn('explorer', 'files', 'Explorer (Ctrl+Shift+E)'),
  activityBtn('search', 'search', 'Search (Ctrl+Shift+F)'),
  activityBtn('scm', 'git', 'Source control (Ctrl+Shift+G)', scmBadge),
  activityBtn('tests', 'flask', 'Testing (Ctrl+Shift+T)'),
  activityBtn('debug', 'bug', 'Run and debug (Ctrl+Shift+D)', debugBadge),
  activityBtn('outline', 'outline', 'Outline (Ctrl+Alt+O)'),
  h('div', { class: 'grow' }),
  h('button', { class: 'activity-btn', title: 'Keyboard shortcuts (Ctrl+Alt+K)', onclick: () => openShortcuts() }, icon('keyboard', 20)),
  h('button', { class: 'activity-btn', title: 'Settings (Ctrl+,)', onclick: () => showSettings() }, icon('settings', 20)),
);

type PanelId = 'terminal' | 'problems' | 'todo' | 'usages' | 'calls' | 'tests' | 'debug' | 'log' | 'audit';
const panelBody = h('div', { class: 'panel-body' }, terminal.el);
const panelTabs: Record<string, HTMLElement> = {};
const debugConsoleHost = h('div', { class: 'debug-console-host' }, debug.consoleEl);
debugConsoleHost.style.position = 'relative';
debugConsoleHost.style.height = '100%';
const panelViews: Record<PanelId, () => HTMLElement> = {
  terminal: () => terminal.el,
  problems: () => problems.el,
  todo: () => todos.el,
  usages: () => usages.el,
  calls: () => calls.el,
  tests: () => tests.outputEl,
  debug: () => debugConsoleHost,
  log: () => agents.logEl,
  audit: () => audit.el,
};
let currentPanel: PanelId = 'terminal';
function showPanel(which: PanelId): void {
  currentPanel = which;
  document.body.classList.remove('panel-hidden');
  panelBody.replaceChildren(panelViews[which]());
  if (which === 'todo') void todos.refresh();
  for (const [k, t] of Object.entries(panelTabs)) t.classList.toggle('active', k === which);
  if (which === 'terminal') requestAnimationFrame(() => terminal.layout());
  if (which === 'log') {
    const v = agents.logEl.querySelector('.log-view');
    if (v) v.scrollTop = v.scrollHeight;
  }
}
function togglePanel(): void {
  document.body.classList.toggle('panel-hidden');
  if (!document.body.classList.contains('panel-hidden') && currentPanel === 'terminal') requestAnimationFrame(() => terminal.layout());
}
const panelTab = (id: PanelId, label: string, ico: string, keys: string) => {
  const t = h('button', { class: 'panel-tab', title: `${label} (${keys})`, onclick: () => showPanel(id) }, icon(ico, 13), h('span', { class: 'panel-tab-label' }, label));
  panelTabs[id] = t;
  return t;
};
const panel = h(
  'div',
  { class: 'panel' },
  h(
    'div',
    { class: 'panel-tabs' },
    panelTab('terminal', 'Terminal', 'terminal', 'Ctrl+`'),
    panelTab('problems', 'Problems', 'warning', 'Ctrl+Shift+M'),
    panelTab('todo', 'TODO', 'check', 'Ctrl+Alt+Shift+T'),
    panelTab('usages', 'Usages', 'search', 'Ctrl+Alt+U'),
    panelTab('calls', 'Calls', 'hierarchy', 'Ctrl+Alt+H'),
    panelTab('tests', 'Tests', 'flask', 'Ctrl+Alt+Shift+U'),
    panelTab('debug', 'Debug', 'bug', 'Ctrl+Shift+Y'),
    panelTab('log', 'Jobs', 'log', 'Ctrl+Alt+J'),
    panelTab('audit', 'Audit', 'shield', 'Ctrl+Alt+Shift+A'),
    h('div', { class: 'grow' }),
    h('button', { class: 'icon-btn panel-hide', title: 'Hide panel (Ctrl+J)', onclick: () => togglePanel() }, icon('close', 13)),
  ),
  panelBody,
);

const statusLeft = h('span', { class: 'status-item' });
const statusBranch = h('span', { class: 'status-item clickable', onclick: () => showView('scm') });
const statusLsp = h('span', { class: 'status-item' });
const statusCursor = h('span', { class: 'status-item' });
const statusProvider = h('span', { class: 'status-item clickable', title: 'Model settings', onclick: () => showSettings('models') });
const statusProblems = h('span', { class: 'status-item clickable', title: 'Problems (Ctrl+Shift+M)', onclick: () => showPanel('problems') });
const statusDev = h('span', { class: 'status-item clickable', title: 'Open a terminal inside the dev container' });
const statusDebug = h('span', { class: 'status-item clickable debug-status', title: 'Run and debug (Ctrl+Shift+D)', onclick: () => showView('debug') });
const statusCompletions = h('span', { class: 'status-item clickable', title: 'Toggle inline completions (Ctrl+Alt+Shift+C)', onclick: () => void toggleSetting('inlineCompletions') });
const statusTheme = h('span', { class: 'status-item clickable', title: 'Change theme (Ctrl+Alt+M)', onclick: () => void pickTheme() });
const statusbar = h(
  'footer',
  { class: 'statusbar' },
  statusLeft,
  statusBranch,
  statusProblems,
  statusDev,
  statusDebug,
  h('div', { class: 'grow' }),
  statusLsp,
  statusCursor,
  statusCompletions,
  statusTheme,
  statusProvider,
);
problems.onCount = (e, w) => statusProblems.replaceChildren(icon('x', 11), String(e), icon('warning', 11), String(w));

function resizer(kind: 'col' | 'row', variable: string, min: number, max: number, invert = false): HTMLElement {
  const el = h('div', { class: `resizer ${kind}` });
  el.addEventListener('mousedown', (down) => {
    down.preventDefault();
    const start = kind === 'col' ? down.clientX : down.clientY;
    const initial = parseFloat(getComputedStyle(root).getPropertyValue(variable));
    document.body.classList.add(`resizing-${kind}`);
    const move = (e: MouseEvent) => {
      const delta = (kind === 'col' ? e.clientX : e.clientY) - start;
      const next = Math.min(max, Math.max(min, initial + (invert ? -delta : delta)));
      root.style.setProperty(variable, `${next}px`);
    };
    const up = () => {
      document.body.classList.remove(`resizing-${kind}`);
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      terminal.layout();
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  return el;
}

const center = h('main', { class: 'center' }, editor.el, resizer('row', '--panel-h', 120, 600, true), panel);
type RightTab = 'chat' | 'jobs';
const rightTabs: Record<RightTab, HTMLButtonElement> = {
  chat: h('button', { class: 'right-tab', title: 'Chat (Ctrl+L)', onclick: () => showRight('chat') }, icon('chat', 13), 'Chat'),
  jobs: h('button', { class: 'right-tab', title: 'Jobs (Ctrl+Alt+Shift+J)', onclick: () => showRight('jobs') }, icon('agents', 13), 'Jobs'),
};
const rightBody = h('div', { class: 'right-body' });
const rightbar = h('section', { class: 'agents rightbar' }, h('div', { class: 'right-tabs' }, rightTabs.chat, rightTabs.jobs), rightBody);
function showRight(which: RightTab): void {
  document.body.classList.remove('right-hidden');
  rightBody.replaceChildren(which === 'chat' ? chat.el : agents.el);
  rightTabs.chat.classList.toggle('active', which === 'chat');
  rightTabs.jobs.classList.toggle('active', which === 'jobs');
  if (which === 'chat') chat.focus();
}
app.append(
  titlebar,
  h('div', { class: 'body' }, activity, sidebar, resizer('col', '--sidebar-w', 180, 480), center, resizer('col', '--agents-w', 340, 720, true), rightbar),
  statusbar,
);

const relPath = (f: string) => {
  const fo = [...folders].sort((a, b) => b.root.length - a.root.length).find((x) => f.toLowerCase().startsWith(x.root.toLowerCase()));
  return fo ? `${fo.name}/${f.slice(fo.root.length + 1).replace(/\\/g, '/')}` : f;
};
const openAt = (f: string, line: number) => void openFile(f, line);
problems.onOpen = todos.onOpen = usages.onOpen = tests.onOpen = outline.onOpen = calls.onOpen = openAt;
problems.rel = todos.rel = usages.rel = calls.rel = tests.relPath = relPath;
editor.rootsFor = (f) => [...folders].sort((a, b) => b.root.length - a.root.length).find((x) => f.toLowerCase().startsWith(x.root.toLowerCase() + '\\') || f.toLowerCase().startsWith(x.root.toLowerCase() + '/'));
editor.onRunTest = (id) => void tests.runItem(id);
editor.onFindUsages = async (file, line, ch) => {
  const refs = await api().lsp.references(file, line, ch);
  const model = editor.activeModel;
  const word = model?.getWordAtPosition({ lineNumber: line + 1, column: ch + 1 })?.word ?? 'symbol';
  if (!refs.length) {
    toast(editor.lspState === 'ready' ? `No usages found for ${word}` : 'Find usages needs a language server for this file type');
    return;
  }
  await usages.show(word, refs);
  showPanel('usages');
};
editor.onSaved = (file) => tests.fileSaved(file);

async function openFile(file: string, line?: number): Promise<void> {
  if (isClassFile(file)) return openJavaClass(file);
  if (isBinaryPath(file)) return openHex(file);
  await editor.open(file, line);
}

function openHex(file: string): void {
  editor.openView(`hex:${file.toLowerCase()}`, `${basename(file)} (hex)`, 'binary', new HexView(file).el);
}

function openJavaClass(file: string): void {
  editor.openView(`class:${file.toLowerCase()}`, basename(file), 'coffee', new JavaClassView(file).el);
}

tests.onMarks = (file, marks) => editor.setTestMarks(file, marks);
tests.onShowOutput = () => {
  if (currentPanel !== 'tests') showPanel('tests');
};
tests.onCoverage = (list) => editor.setCoverage(list);
tests.onCoverageToggle = (on) => void saveSettings({ coverageOverlay: on });
tests.onWatchToggle = (on) => void saveSettings({ testWatch: on });
tests.onWriteTests = (file) => writeTestsFor(file);
tests.onFix = (item: TestItem, message: string) => {
  showRight('chat');
  void chat.ask(
    `The test "${item.fullName}" in ${relPath(item.file)} (line ${item.line}, ${item.framework}) is failing. Find the cause, fix the code or the test, whichever is wrong, then run that test again to confirm it passes.\n\nFailure output:\n${message.slice(0, 3000)}`,
    'agent',
    [{ kind: 'file', value: item.file, label: basename(item.file) }],
  );
};

function writeTestsFor(file?: string | null): void {
  const target = file ?? editor.activePath;
  if (!target) return toast('Open a file first');
  const isTest = /\.(test|spec)\.|(^|[\\/])test_|_test\.(py|go)$/.test(basename(target));
  const cov = editor.coverageFor(target);
  const gaps = cov?.uncovered.length ? `\n\nLines with no coverage right now: ${cov.uncovered.slice(0, 60).join(', ')}.` : '';
  showRight('chat');
  void chat.ask(
    isTest
      ? `Add tests to ${relPath(target)} for cases the existing tests miss: edge cases, error paths and boundaries of the code it imports. Follow the style already in the file, then run this test file and make sure everything passes.`
      : `Write tests for ${relPath(target)}. Use the test framework this repo already uses and put the file where its other tests live. Cover normal behaviour, edge cases and error paths. Run the new tests and fix them until they pass; if a test exposes a real bug, say so instead of changing the test to hide it.${gaps}`,
    'agent',
    [{ kind: 'file', value: target, label: basename(target) }],
  );
}

chat.workspaceRoots = () => folders;
chat.onFilesChanged = () => {
  void explorer.refresh();
  void editor.refreshFromDisk();
  void scm.refresh();
};
chat.onReview = (p, sessionId) => openChatReview(p, sessionId);
chat.onOpenMemory = () => void openMemory();
let reviewState: { sessionId: string; proposal: Proposal; decisions: Map<string, HunkDecision> } | null = null;
chat.onEdits = (p, sessionId) => {
  const key = `review:chat:${sessionId}`;
  if (!p || p.status !== 'pending' || !p.files.length) {
    if (p && p.status !== 'pending') editor.closeView(key);
    reviewState = null;
    editor.setReview(new Map(), new Map());
    return;
  }
  const decisions = reviewState?.sessionId === sessionId ? reviewState.decisions : new Map<string, HunkDecision>();
  reviewState = { sessionId, proposal: p, decisions };
  renderInlineReview();
  if (reviews.has(key)) openChatReview(p, sessionId, false);
};

function resolveProposalPath(repoRoot: string, file: string): string {
  if (/^[a-zA-Z]:[\\/]|^\//.test(file)) return file;
  const parts = file.split(/[\\/]/);
  const sep = (r: string) => (r.includes('/') && !r.includes('\\') ? '/' : '\\');
  if (repoRoot) return `${repoRoot}${sep(repoRoot)}${parts.join(sep(repoRoot))}`;
  const byName = folders.find((f) => f.name.toLowerCase() === parts[0].toLowerCase());
  if (byName) return `${byName.root}${sep(byName.root)}${parts.slice(1).join(sep(byName.root))}`;
  const only = folders.length === 1 ? folders[0].root : '';
  return only ? `${only}${sep(only)}${parts.join(sep(only))}` : file;
}

function renderInlineReview(): void {
  if (!reviewState) return;
  const p = reviewState.proposal;
  const files = new Map<string, ReviewFile>();
  const onDisk = chat.runMode === 'agent';
  for (const f of p.files) files.set(resolveProposalPath(p.repoRoot, f.path), { hunks: f.hunks, onDisk });
  editor.setReview(files, reviewState.decisions);
}

editor.onReviewDecision = (hunkId, decision) => {
  if (!reviewState) return;
  if (decision) reviewState.decisions.set(hunkId, decision);
  else reviewState.decisions.delete(hunkId);
  const all = reviewState.proposal.files.flatMap((f) => f.hunks.map((x) => x.id));
  if (all.every((id) => reviewState!.decisions.has(id))) void finishInlineReview();
  else renderInlineReview();
};

async function finishInlineReview(forced?: HunkDecision): Promise<void> {
  if (!reviewState) return toast('No proposed changes to review');
  const { sessionId, proposal, decisions } = reviewState;
  const all = proposal.files.flatMap((f) => f.hunks.map((x) => x.id));
  const keep = all.filter((id) => (forced ?? decisions.get(id)) === 'keep');
  try {
    await api().chat.apply(sessionId, keep);
    toast(keep.length === all.length ? 'All changes kept' : keep.length ? `Kept ${keep.length} of ${all.length} changes` : 'All changes rejected');
    chat.onFilesChanged();
  } catch (err) {
    toast((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
  }
}

explorer.onOpen = (p) => void openFile(p);
search.onOpen = (p, line) => void openFile(p, line);
explorer.onFoldersChanged = (f) => {
  folders = f;
  workspaceLabel.textContent = f.length ? f.map((x) => x.name).join('  ·  ') : 'No folder open';
  statusLeft.replaceChildren(icon('folder', 12), `${f.length} folder${f.length === 1 ? '' : 's'}`);
  void scm.refresh();
};
let outlineTimer = 0;
editor.onActiveChange = (p, line, col) => {
  statusCursor.textContent = p ? `${basename(p)}  Ln ${line ?? 1}, Col ${col ?? 1}` : '';
  if (p && /\.(m?js|cjs|ts|mts)$/.test(p) && debug.state === 'idle') debug.setProgram(p);
  if (view === 'outline') {
    if (line) outline.setCursor(line);
    clearTimeout(outlineTimer);
    outlineTimer = window.setTimeout(() => void refreshOutline(), 250);
  }
};
let outlineFor: string | null = null;
async function refreshOutline(force = false): Promise<void> {
  const p = editor.activePath;
  if (!force && p === outlineFor && p) return;
  outlineFor = p;
  await outline.update(p, editor.activeModel, editor.lspState === 'ready');
  outline.setCursor(editor.code.getPosition()?.lineNumber ?? 0);
}
editor.onLspState = (s) => {
  statusLsp.replaceChildren(h('span', { class: `status-dot lsp-${s}` }), s === 'ready' ? 'Language server' : s === 'starting' ? 'Starting language server' : '');
  if (s === 'ready' && view === 'outline') void refreshOutline(true);
};

installDebugGutter(editor.code, debug, (m) => (m.uri.scheme === 'file' ? m.uri.fsPath : null));
debug.onReveal = (file, line) => void openFile(file, line);
debug.onShowConsole = () => showPanel('debug');
debug.onPickProgram = () => void pickProgram();
debug.onStateChanged = (s) => {
  debugBadge.style.display = s === 'idle' ? 'none' : 'block';
  debugBadge.classList.toggle('paused', s === 'paused');
  statusDebug.style.display = s === 'idle' ? 'none' : '';
  statusDebug.replaceChildren(icon('bug', 12), s === 'paused' ? 'Paused' : 'Debugging');
  if (s !== 'idle' && view !== 'debug') showView('debug');
};
debug.onPausedChanged = (loc) => {
  if (loc) void openFile(loc.file, loc.line);
};

async function pickProgram(): Promise<void> {
  const files = (await api().files.list()).filter((f) => /\.(m?js|cjs|ts|mts)$/.test(f) && !/[\\/]node_modules[\\/]/.test(f));
  const picked = await quickPick({ placeholder: 'Program to debug with Node', items: files.map((f) => ({ label: basename(f), detail: relPath(f), value: f })) });
  if (picked) debug.setProgram(picked);
}

scm.onChanged = () => {
  const n = scm.changeCount;
  scmBadge.textContent = n ? String(n > 99 ? '99+' : n) : '';
  scmBadge.style.display = n ? 'flex' : 'none';
  void api()
    .git.status()
    .then((repos) => {
      const r = repos.find((x) => x.isRepo);
      statusBranch.replaceChildren(...(r ? [icon('branch', 12), repos.filter((x) => x.isRepo).length > 1 ? `${r.repo}: ${r.branch}` : r.branch] : []));
    });
};
scm.onOpenDiff = async (repoRoot, file: GitFileStatus, staged) => {
  const full = ScmView.fullPath(repoRoot, file);
  try {
    const head = file.index === '?' || file.index === 'A' ? '' : await api().git.showHead(repoRoot, file.path);
    const now = file.worktree === 'D' || file.index === 'D' ? '' : await api().fs.readFile(full);
    editor.openDiff(full, head, now, `${basename(file.path)} (HEAD ↔ ${staged ? 'staged' : 'working tree'})`);
  } catch (err) {
    toast((err as Error).message, 'error');
  }
};

function openChatReview(p: Proposal, sessionId: string, focus = true): void {
  const key = `review:chat:${sessionId}`;
  const v = new ReviewView(p, {
    title: () => 'Review chat edits',
    meta: () => 'Working tree · ',
    apply: (_id, hunks) => api().chat.apply(sessionId, hunks),
    discard: () => api().chat.discard(sessionId),
    discardConfirm: 'Reject all of these edits? Files that were already changed are restored to how they were.',
    applyLabel: 'Keep',
    discardLabel: 'Reject all',
  });
  v.onApplied = () => {
    chat.onFilesChanged();
    editor.closeView(key);
    reviews.delete(key);
  };
  reviews.set(key, v);
  if (focus) editor.openView(key, 'Chat edits', 'review', v.el);
  else editor.replaceView(key, v.el);
}

function openText(title: string, text: string, language = 'javascript'): void {
  const host = h('div', { class: 'text-view' });
  editor.openView(`text:${title}:${Date.now()}`, title, 'file', host);
  requestAnimationFrame(() =>
    monaco.editor.create(host, { value: text, language, readOnly: true, automaticLayout: true, fontFamily: settings.fontFamily, fontSize: settings.fontSize, scrollBeyondLastLine: false }),
  );
}

async function openDeobf(file?: string): Promise<void> {
  const target = file ?? editor.activePath;
  let text = '';
  if (target) {
    const model = editor.activeModel;
    text = model && editor.activePath === target ? model.getValue() : await api().fs.readFile(target);
  }
  const key = `deobf:${target ?? 'scratch'}`;
  let v = deobfViews.get(key);
  if (!v) {
    v = new DeobfView(target ?? 'scratch.js', text);
    v.onOpenText = (title, body) => openText(title, body, languageFor(title));
    deobfViews.set(key, v);
  } else if (target) v.setSource(target, text);
  editor.openView(key, `Deobfuscate ${target ? basename(target) : ''}`.trim(), 'layers', v.el);
}

async function showLocalHistory(restore: boolean): Promise<void> {
  const file = editor.activePath;
  if (!file) return toast('Open a file first');
  const entries = await api().history.list(file);
  if (!entries.length) return toast('No local history yet. Snapshots are taken every time you save.');
  const picked = await quickPick({
    placeholder: restore ? `Restore ${basename(file)} from` : `Compare ${basename(file)} with`,
    items: entries.map((e) => ({ label: new Date(e.time).toLocaleString(), detail: `${e.size} bytes${e.label ? ` · ${e.label}` : ''}`, value: e.id })),
  });
  if (!picked) return;
  const old = await api().history.read(file, picked);
  if (restore) {
    const model = editor.activeModel;
    if (!model) return;
    editor.code.pushUndoStop();
    editor.code.executeEdits('local-history', [{ range: model.getFullModelRange(), text: old }]);
    editor.code.pushUndoStop();
    toast('Snapshot restored into the editor. Save to keep it, or undo.');
  } else {
    const current = editor.activeModel?.getValue() ?? (await api().fs.readFile(file));
    editor.openDiff(file, old, current, `${basename(file)} (local history ↔ current)`);
  }
}

async function goToSymbol(): Promise<void> {
  const syms = await api().symbols('');
  const picked = await quickPick({
    placeholder: 'Go to symbol in workspace',
    items: syms.map((s) => ({ label: s.name, detail: `${s.kind} · ${relPath(s.file)}:${s.line}`, value: `${s.file}\n${s.line}` })),
    max: 80,
  });
  if (!picked) return;
  const [f, l] = picked.split('\n');
  await openFile(f, Number(l));
}

async function semanticSearch(): Promise<void> {
  const q = await quickPick({ placeholder: 'Describe the code you are looking for, for example "where sessions expire"', items: [], allowCustom: true, customLabel: (t) => `Search the code for: ${t}` });
  if (!q) return;
  toast('Searching the code index');
  const hits = await api().index.search(q, 25).catch((err: Error) => {
    toast(err.message, 'error');
    return [];
  });
  if (!hits.length) return toast('Nothing in the index matches that');
  const picked = await quickPick({
    placeholder: `${hits.length} results for "${q}"`,
    items: hits.map((x) => ({ label: `${basename(x.file)}:${x.startLine}`, detail: `${relPath(x.file)} · ${x.text.split('\n').find((l) => l.trim())?.trim().slice(0, 90) ?? ''}`, hint: x.via, value: `${x.file}\n${x.startLine}` })),
  });
  if (!picked) return;
  const [f, l] = picked.split('\n');
  await openFile(f, Number(l));
}

async function newTerminal(): Promise<void> {
  devContainers = await api().dev.detect().catch(() => []);
  const items = [
    ...folders.map((f) => ({ label: `Local: ${f.name}`, detail: f.root, value: `local\n${f.root}` })),
    ...devContainers.map((d) => ({ label: `Dev container: ${d.name}`, detail: d.configFile ?? d.dockerFile ?? '', value: `dev\n${d.root}` })),
    ...settings.sshHosts.map((host) => ({ label: `SSH: ${host}`, detail: 'Remote shell over ssh', value: `ssh\n${host}` })),
  ];
  const picked = await quickPick({ placeholder: 'New terminal (type user@host to connect over SSH)', items, allowCustom: true, customLabel: (t) => `SSH: ${t}` });
  if (!picked) return;
  showPanel('terminal');
  const [kind, target] = picked.includes('\n') ? picked.split('\n') : ['ssh', picked];
  if (kind === 'local') await terminal.add(basename(target), (c, r) => api().terminal.create(target, c, r));
  else if (kind === 'ssh') await terminal.add(`SSH ${target}`, (c, r) => api().dev.ssh(target, c, r));
  else await openDevContainer(target);
}

async function openDevContainer(rootPath: string): Promise<void> {
  const d = devContainers.find((x) => x.root === rootPath);
  showPanel('terminal');
  toast(`Starting the dev container for ${d?.repo ?? basename(rootPath)}. The first build can take a while.`);
  await terminal.add(`Container ${d?.repo ?? basename(rootPath)}`, (c, r) => api().dev.open(rootPath, c, r));
}

function renderDevStatus(): void {
  statusDev.replaceChildren(...(devContainers.length ? [icon('box', 12), devContainers.length === 1 ? `Dev container: ${devContainers[0].repo}` : `${devContainers.length} dev containers`] : []));
  statusDev.style.display = devContainers.length ? '' : 'none';
  statusDev.onclick = () => (devContainers.length === 1 ? void openDevContainer(devContainers[0].root) : void newTerminal());
}

async function saveSettings(patch: Partial<PublicSettings>): Promise<void> {
  try {
    applySettings(await api().settings.update(patch));
  } catch (err) {
    toast(`Could not save the setting: ${(err as Error).message}`, 'error');
  }
}

async function toggleSetting(key: 'inlineCompletions' | 'nextEditPredictions' | 'coverageOverlay' | 'testWatch' | 'inlayHints' | 'minimap' | 'wordWrap' | 'autoVerify' | 'formatOnSave'): Promise<void> {
  await saveSettings({ [key]: !settings[key] });
  const labels: Record<string, string> = { inlineCompletions: 'Inline completions', nextEditPredictions: 'Next edit suggestions', coverageOverlay: 'Coverage overlay', testWatch: 'Test watch mode', inlayHints: 'Inlay hints', minimap: 'Minimap', wordWrap: 'Word wrap', autoVerify: 'Checks after agent edits', formatOnSave: 'Format on save' };
  toast(`${labels[key]} ${settings[key] ? 'on' : 'off'}`);
}

function toggleZen(): void {
  document.body.classList.toggle('zen');
  requestAnimationFrame(() => terminal.layout());
}

async function pickTheme(): Promise<void> {
  const picked = await quickPick({ placeholder: 'Theme', items: THEMES.map((t) => ({ label: t.label, detail: t.description, hint: t.id === settings.theme ? 'current' : undefined, value: t.id })) });
  if (picked) await saveSettings({ theme: picked as ThemeName });
}

function openReview(p: Proposal): void {
  let v = reviews.get(p.id);
  if (v) v.update(p);
  else {
    v = new ReviewView(p);
    v.onApplied = () => {
      void explorer.refresh();
      void editor.refreshFromDisk();
      void scm.refresh();
    };
    reviews.set(p.id, v);
  }
  editor.openView(`review:${p.id}`, `Review ${p.repo}`, 'review', v.el);
}

agents.onFilesMayHaveChanged = () => {
  void explorer.refresh();
  void editor.refreshFromDisk();
  void scm.refresh();
};
agents.onShowLog = () => showPanel('log');
agents.onReview = openReview;
const newProposals: string[] = [];
agents.onProposal = (p) => {
  reviews.get(p.id)?.update(p);
  if (p.status !== 'pending' || newProposals.includes(p.repo)) return;
  if (newProposals.push(p.repo) === 1) {
    setTimeout(() => {
      toast(`Changes proposed for ${newProposals.join(', ')}. Review them in the Jobs panel.`);
      newProposals.length = 0;
    }, 300);
  }
};

function applySettings(s: PublicSettings): void {
  const themeChanged = !settings || settings.theme !== s.theme || settings.uiScale !== s.uiScale;
  settings = s;
  agents.setSettings(s);
  editor.applyPrefs(s);
  editor.completions.enabled = s.inlineCompletions;
  if (themeChanged) {
    applyTheme(s.theme, s.uiScale);
    requestAnimationFrame(() => terminal.layout());
  }
  terminal.setAppearance(terminalTheme(s.theme), s.terminalFontSize);
  tests.setWatch(s.testWatch);
  tests.setCoverage(s.coverageOverlay);
  statusProvider.replaceChildren(
    h('span', { class: `status-dot ${s.provider === 'mock' ? 'mock' : 'gemini'}` }),
    providerLabel(s),
    `  ·  ${s.concurrency} workers${s.isolation === 'worktree' ? '  ·  worktrees' : ''}${s.dryRun ? '  ·  dry run' : ''}`,
  );
  statusCompletions.replaceChildren(icon('sparkle', 12), s.inlineCompletions ? 'Completions on' : 'Completions off');
  statusCompletions.classList.toggle('off', !s.inlineCompletions);
  statusTheme.replaceChildren(icon('palette', 12), THEMES.find((t) => t.id === s.theme)?.label ?? s.theme);
  settingsPage?.update(s);
}

function showSettings(section?: string): void {
  if (!settingsPage) {
    settingsPage = new SettingsPage(settings);
    settingsPage.onSaved = (s) => applySettings(s);
  } else settingsPage.update(settings);
  editor.openView('settings', 'Settings', 'settings', settingsPage.el);
  if (section) settingsPage.reveal(section);
  else settingsPage.focusSearch();
}

async function openMemory(): Promise<void> {
  if (!folders.length) return toast('Add a folder first. Project memory lives in .kingolo/memory.md inside it.');
  const target =
    folders.length === 1
      ? folders[0].root
      : await quickPick({ placeholder: 'Whose project memory?', items: folders.map((f) => ({ label: f.name, detail: f.root, value: f.root })) });
  if (!target) return;
  try {
    await openFile(await api().memory.path(target));
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

async function quickOpen(): Promise<void> {
  const files = await api().files.list();
  const picked = await quickPick({
    placeholder: 'Go to file',
    items: files.map((f) => {
      const r = relPath(f);
      return { label: basename(f), detail: r.slice(0, r.lastIndexOf('/')), value: f };
    }),
  });
  if (picked) await openFile(picked);
}

async function openRecent(roots: string[]): Promise<void> {
  try {
    await api().workspace.open(roots);
    await explorer.load();
    showView('explorer');
    void tests.refresh();
    toast(`Opened ${roots.map((r) => basename(r)).join(', ')}`);
  } catch (err) {
    toast((err as Error).message, 'error');
  }
}

async function pickRecent(): Promise<void> {
  const s = await api().settings.get();
  if (!s.recentWorkspaces.length) return toast('No recent folders yet');
  const picked = await quickPick({
    placeholder: 'Open a recent workspace',
    items: s.recentWorkspaces.map((r, i) => ({ label: r.roots.map((x) => basename(x)).join(' + '), detail: r.roots.join('  ·  '), value: String(i) })),
  });
  if (picked !== null) await openRecent(s.recentWorkspaces[Number(picked)].roots);
}

async function showWelcome(): Promise<void> {
  const s = await api().settings.get();
  const shortcuts = allCommands().filter((c) => c.keys).map((c) => ({ label: c.label, keys: c.keys! }));
  const opts = { recent: s.recentWorkspaces, folders, shortcuts };
  if (!welcome) {
    welcome = new WelcomePage(opts);
    welcome.onOpenRecent = (roots) => void openRecent(roots);
    welcome.onAction = (id) => {
      const map: Record<string, () => unknown> = {
        'open-folder': () => explorer.addFolder(),
        'new-chat': () => showRight('chat'),
        'quick-open': quickOpen,
        palette: runPalette,
        settings: () => showSettings(),
        shortcuts: openShortcuts,
        deobf: () => openDeobf(''),
        tests: () => {
          showView('tests');
          return tests.runAll();
        },
        terminal: newTerminal,
      };
      void map[id]?.();
    };
  } else welcome.update(opts);
  editor.openView('welcome', 'Welcome', 'home', welcome.el);
}

const EDITOR_KEYS: Array<{ label: string; keys: string }> = [
  { label: 'Edit the selection with an instruction', keys: 'Ctrl+K' },
  { label: 'Accept an inline completion', keys: 'Tab' },
  { label: 'Apply the suggested follow-up edit', keys: 'Tab' },
  { label: 'Dismiss the suggested follow-up edit', keys: 'Escape' },
  { label: 'Keep the proposed change at the cursor', keys: 'Ctrl+Alt+Enter' },
  { label: 'Reject the proposed change at the cursor', keys: 'Ctrl+Alt+Backspace' },
  { label: 'Go to the next proposed change', keys: 'Alt+F5' },
  { label: 'Rename symbol across files', keys: 'F2' },
  { label: 'Find usages', keys: 'Shift+F12' },
  { label: 'Go to definition', keys: 'F12' },
  { label: 'Peek definition', keys: 'Alt+F12' },
  { label: 'Go to implementation', keys: 'Ctrl+F12' },
  { label: 'Quick fix', keys: 'Ctrl+.' },
  { label: 'Trigger parameter hints', keys: 'Ctrl+Shift+Space' },
  { label: 'Format document', keys: 'Shift+Alt+F' },
  { label: 'Go to symbol in file', keys: 'Ctrl+Shift+O' },
  { label: 'Toggle breakpoint', keys: 'F9' },
  { label: 'Save', keys: 'Ctrl+S' },
  { label: 'Find', keys: 'Ctrl+F' },
  { label: 'Replace', keys: 'Ctrl+H' },
  { label: 'Add cursor above or below', keys: 'Ctrl+Alt+Up' },
  { label: 'Select next occurrence', keys: 'Ctrl+D' },
  { label: 'Toggle line comment', keys: 'Ctrl+/' },
  { label: 'Move line up or down', keys: 'Alt+Up' },
  { label: 'Copy line down', keys: 'Shift+Alt+Down' },
  { label: 'Fold region', keys: 'Ctrl+Shift+[' },
  { label: 'Unfold region', keys: 'Ctrl+Shift+]' },
];

const DEBUG_KEYS: Array<{ label: string; keys: string }> = [
  { label: 'Start or continue debugging', keys: 'F5' },
  { label: 'Pause', keys: 'F6' },
  { label: 'Step over', keys: 'F10' },
  { label: 'Step into', keys: 'F11' },
  { label: 'Step out', keys: 'Shift+F11' },
  { label: 'Stop debugging', keys: 'Shift+F5' },
];

function openShortcuts(): void {
  const byCat = new Map<string, Array<{ label: string; keys: string }>>();
  for (const c of allCommands()) if (c.keys) byCat.set(c.category, [...(byCat.get(c.category) ?? []), { label: c.label, keys: c.keys }]);
  const groups: ShortcutGroup[] = [...byCat].map(([title, items]) => ({ title, items }));
  groups.push({ title: 'Editor', items: EDITOR_KEYS }, { title: 'Debugger keys', items: DEBUG_KEYS });
  const page = new ShortcutsPage(groups);
  editor.openView('shortcuts', 'Keyboard shortcuts', 'keyboard', page.el);
  page.focusSearch();
}

async function rollbackLatest(): Promise<void> {
  const cps = chat.checkpoints;
  const cp = cps[cps.length - 1];
  if (!cp) return toast('No checkpoints in this chat yet. Agent runs save one before they change files.');
  if (!confirm(`Restore ${cp.files.length} file${cp.files.length === 1 ? '' : 's'} to "${cp.label}"? Later agent edits are undone.`)) return;
  await chat.rollback(cp);
}

function callHierarchy(): void {
  const m = editor.activeModel;
  const p = editor.code.getPosition();
  if (!m || !p) return toast('Open a file and put the cursor on a function');
  showPanel('calls');
  void calls.show(m.uri.fsPath, p.lineNumber - 1, p.column - 1);
}

function setChatMode(m: ChatMode): void {
  showRight('chat');
  chat.setMode(m);
  chat.focus();
}

function runEditorAction(id: string): () => void {
  return () => {
    if (!editor.activeModel) return toast('Open a file first');
    editor.code.focus();
    void editor.code.getAction(id)?.run();
  };
}

interface Cmd extends Command {
  category: string;
  keys?: string;
  when?: () => boolean;
}

function allCommands(): Cmd[] {
  const list: Cmd[] = [
    { id: 'palette', category: 'General', label: 'Show all commands', keys: 'Ctrl+Shift+P', run: runPalette },
    { id: 'file.open', category: 'General', label: 'Go to file', keys: 'Ctrl+P', run: quickOpen },
    { id: 'file.save', category: 'General', label: 'Save file', keys: 'Ctrl+S', run: () => editor.save() },
    { id: 'settings.open', category: 'General', label: 'Open settings', keys: 'Ctrl+,', run: () => showSettings() },
    { id: 'help.shortcuts', category: 'General', label: 'Keyboard shortcuts', keys: 'Ctrl+Alt+K', run: openShortcuts },
    { id: 'help.welcome', category: 'General', label: 'Open the welcome page', keys: 'Ctrl+Alt+G', run: showWelcome },
    { id: 'view.theme', category: 'General', label: 'Change theme', keys: 'Ctrl+Alt+M', run: pickTheme },
    { id: 'workspace.add', category: 'General', label: 'Add folder to workspace', keys: 'Ctrl+Alt+Shift+O', run: () => explorer.addFolder() },
    { id: 'workspace.recent', category: 'General', label: 'Open a recent workspace', keys: 'Ctrl+R', run: pickRecent },
    { id: 'view.explorer', category: 'Views', label: 'Show explorer', keys: 'Ctrl+Shift+E', run: () => showView('explorer') },
    { id: 'view.search', category: 'Views', label: 'Search in files', keys: 'Ctrl+Shift+F', run: () => showView('search') },
    { id: 'view.scm', category: 'Views', label: 'Show source control', keys: 'Ctrl+Shift+G', run: () => showView('scm') },
    { id: 'view.tests', category: 'Views', label: 'Show test explorer', keys: 'Ctrl+Shift+T', run: () => showView('tests') },
    { id: 'view.debug', category: 'Views', label: 'Show run and debug', keys: 'Ctrl+Shift+D', run: () => showView('debug') },
    { id: 'view.outline', category: 'Views', label: 'Show outline of the current file', keys: 'Ctrl+Alt+O', run: () => showView('outline') },
    { id: 'view.zen', category: 'Views', label: 'Toggle Zen mode', keys: 'Ctrl+Alt+Z', run: toggleZen },
    { id: 'view.zenExit', category: 'Views', label: 'Leave Zen mode', keys: 'Escape', when: () => document.body.classList.contains('zen') && !document.querySelector('.palette-backdrop, .modal-backdrop'), run: toggleZen },
    { id: 'panel.toggle', category: 'Views', label: 'Show or hide the bottom panel', keys: 'Ctrl+J', run: togglePanel },
    { id: 'panel.terminal', category: 'Views', label: 'Show terminal', keys: 'Ctrl+`', run: () => showPanel('terminal') },
    { id: 'panel.problems', category: 'Views', label: 'Show problems', keys: 'Ctrl+Shift+M', run: () => showPanel('problems') },
    { id: 'panel.todo', category: 'Views', label: 'Show TODO markers', keys: 'Ctrl+Alt+Shift+T', run: () => showPanel('todo') },
    { id: 'panel.usages', category: 'Views', label: 'Show usages panel', keys: 'Ctrl+Alt+U', run: () => showPanel('usages') },
    { id: 'panel.testOutput', category: 'Views', label: 'Show test output', keys: 'Ctrl+Alt+Shift+U', run: () => showPanel('tests') },
    { id: 'panel.log', category: 'Views', label: 'Show job log', keys: 'Ctrl+Alt+J', run: () => showPanel('log') },
    { id: 'panel.audit', category: 'Views', label: 'Show audit log', keys: 'Ctrl+Alt+Shift+A', run: () => showPanel('audit') },
    { id: 'right.jobs', category: 'Views', label: 'Show jobs', keys: 'Ctrl+Alt+Shift+J', run: () => showRight('jobs') },
    { id: 'editor.split', category: 'Editor', label: 'Split editor right', keys: 'Ctrl+\\', run: () => editor.toggleSplit() },
    { id: 'editor.inlineEdit', category: 'Editor', label: 'Edit selection with an instruction', hint: 'Ctrl+K in the editor', run: runEditorAction('kingolo.inlineEdit') },
    { id: 'editor.symbol', category: 'Editor', label: 'Go to symbol in workspace', keys: 'Ctrl+T', run: goToSymbol },
    { id: 'editor.semantic', category: 'Editor', label: 'Search the code by meaning', keys: 'Ctrl+Alt+Shift+S', run: semanticSearch },
    { id: 'editor.calls', category: 'Editor', label: 'Show call hierarchy', keys: 'Ctrl+Alt+H', run: callHierarchy },
    { id: 'editor.rename', category: 'Editor', label: 'Rename symbol', hint: 'F2', run: runEditorAction('editor.action.rename') },
    { id: 'editor.usages', category: 'Editor', label: 'Find usages', hint: 'Shift+F12', run: runEditorAction('kingolo.findUsages') },
    { id: 'editor.impl', category: 'Editor', label: 'Go to implementation', hint: 'Ctrl+F12', run: runEditorAction('editor.action.goToImplementation') },
    { id: 'editor.typeDef', category: 'Editor', label: 'Go to type definition', keys: 'Ctrl+Alt+Shift+D', run: runEditorAction('editor.action.goToTypeDefinition') },
    { id: 'editor.quickFix', category: 'Editor', label: 'Quick fix', hint: 'Ctrl+.', run: runEditorAction('editor.action.quickFix') },
    { id: 'editor.organize', category: 'Editor', label: 'Organize imports', keys: 'Shift+Alt+O', run: runEditorAction('editor.action.organizeImports') },
    { id: 'editor.format', category: 'Editor', label: 'Format document', hint: 'Shift+Alt+F', run: runEditorAction('editor.action.formatDocument') },
    { id: 'editor.history', category: 'Editor', label: 'Local history: compare with a snapshot', keys: 'Ctrl+Alt+L', run: () => showLocalHistory(false) },
    { id: 'editor.historyRestore', category: 'Editor', label: 'Local history: restore a snapshot', keys: 'Ctrl+Alt+Shift+L', run: () => showLocalHistory(true) },
    { id: 'editor.hex', category: 'Editor', label: 'Open the current file in the hex viewer', keys: 'Ctrl+Alt+X', run: () => (editor.activePath ? openHex(editor.activePath) : toast('Open a file first')) },
    { id: 'editor.completions', category: 'Editor', label: settings.inlineCompletions ? 'Turn off inline completions' : 'Turn on inline completions', keys: 'Ctrl+Alt+Shift+C', run: () => toggleSetting('inlineCompletions') },
    { id: 'editor.nextEdit', category: 'Editor', label: settings.nextEditPredictions ? 'Turn off next edit suggestions' : 'Turn on next edit suggestions', keys: 'Ctrl+Alt+Shift+N', run: () => toggleSetting('nextEditPredictions') },
    { id: 'editor.inlay', category: 'Editor', label: settings.inlayHints ? 'Hide inlay hints' : 'Show inlay hints', keys: 'Ctrl+Alt+I', run: () => toggleSetting('inlayHints') },
    { id: 'editor.wrap', category: 'Editor', label: settings.wordWrap ? 'Turn off word wrap' : 'Turn on word wrap', keys: 'Alt+Z', run: () => toggleSetting('wordWrap') },
    { id: 'editor.minimap', category: 'Editor', label: settings.minimap ? 'Hide minimap' : 'Show minimap', keys: 'Ctrl+Alt+Shift+M', run: () => toggleSetting('minimap') },
    { id: 'editor.formatOnSave', category: 'Editor', label: settings.formatOnSave ? 'Turn off format on save' : 'Turn on format on save', keys: 'Ctrl+Alt+Shift+F', run: () => toggleSetting('formatOnSave') },
    { id: 'chat.focus', category: 'Chat', label: 'Ask about the code', keys: 'Ctrl+L', run: () => showRight('chat') },
    { id: 'chat.ask', category: 'Chat', label: 'Switch chat to ask mode', keys: 'Ctrl+Alt+1', run: () => setChatMode('ask') },
    { id: 'chat.plan', category: 'Chat', label: 'Switch chat to plan mode', keys: 'Ctrl+Alt+2', run: () => setChatMode('plan') },
    { id: 'chat.agent', category: 'Chat', label: 'Switch chat to agent mode', keys: 'Ctrl+Alt+3', run: () => setChatMode('agent') },
    { id: 'chat.act', category: 'Chat', label: 'Act on the plan', keys: 'Ctrl+Shift+Enter', run: () => chat.actOnPlan() },
    { id: 'chat.new', category: 'Chat', label: 'New chat', keys: 'Ctrl+Alt+N', run: () => (chat.el.querySelector('[title^="New chat"]') as HTMLButtonElement | null)?.click() },
    { id: 'chat.attach', category: 'Chat', label: 'Attach the current file to the chat', keys: 'Ctrl+Alt+Shift+M', run: () => { const f = editor.activePath; if (f) chat.addMention({ kind: 'file', value: f, label: basename(f) }); showRight('chat'); } },
    { id: 'chat.memory', category: 'Chat', label: 'Edit project memory', keys: 'Ctrl+Alt+E', run: openMemory },
    { id: 'chat.rollback', category: 'Chat', label: 'Roll back to the latest checkpoint', keys: 'Ctrl+Alt+Shift+Z', run: rollbackLatest },
    { id: 'chat.review', category: 'Chat', label: 'Review proposed edits side by side', keys: 'Ctrl+Alt+V', run: async () => { const p = await api().chat.proposal(chat.id); if (p && p.status === 'pending') openChatReview(p, chat.id); else toast('No proposed edits to review'); } },
    { id: 'chat.keepAll', category: 'Chat', label: 'Keep all proposed edits', keys: 'Ctrl+Alt+Shift+Enter', run: () => finishInlineReview('keep') },
    { id: 'chat.rejectAll', category: 'Chat', label: 'Reject all proposed edits', keys: 'Ctrl+Alt+Shift+Backspace', run: () => finishInlineReview('reject') },
    { id: 'chat.verify', category: 'Chat', label: settings.autoVerify ? 'Stop running checks after agent edits' : 'Run build and tests after agent edits', keys: 'Ctrl+Alt+Shift+V', run: () => toggleSetting('autoVerify') },
    { id: 'index.rebuild', category: 'Chat', label: 'Rebuild the code search index', keys: 'Ctrl+Alt+Shift+X', run: async () => { toast('Rebuilding the code index'); const st = await api().index.rebuild(); toast(`Indexed ${st.files} files in ${st.chunks} chunks`); } },
    { id: 'tests.all', category: 'Testing', label: 'Run all tests', keys: 'Ctrl+Alt+T', run: () => { showView('tests'); return tests.runAll(); } },
    { id: 'tests.file', category: 'Testing', label: 'Run tests in the current file', keys: 'Ctrl+Alt+F', run: () => (editor.activePath ? tests.runFile(editor.activePath) : toast('Open a test file first')) },
    { id: 'tests.cancel', category: 'Testing', label: 'Stop running tests', keys: 'Ctrl+Alt+Shift+Q', run: () => tests.cancelAll() },
    { id: 'tests.watch', category: 'Testing', label: tests.isWatching ? 'Turn off test watch mode' : 'Turn on test watch mode', keys: 'Ctrl+Alt+W', run: () => tests.setWatch(!tests.isWatching, true) },
    { id: 'tests.coverage', category: 'Testing', label: settings.coverageOverlay ? 'Hide coverage in the editor' : 'Show coverage in the editor', keys: 'Ctrl+Alt+C', run: () => toggleSetting('coverageOverlay') },
    { id: 'tests.clearCoverage', category: 'Testing', label: 'Clear coverage results', keys: 'Ctrl+Alt+Shift+K', run: () => editor.clearCoverage() },
    { id: 'tests.write', category: 'Testing', label: 'Write tests for the current file', keys: 'Ctrl+Alt+Y', run: () => writeTestsFor() },
    { id: 'tests.refresh', category: 'Testing', label: 'Rediscover tests', keys: 'Ctrl+Alt+Shift+H', run: () => tests.refresh() },
    { id: 'debug.start', category: 'Debugging', label: 'Start debugging the current file', hint: 'F5', run: () => debug.start() },
    { id: 'debug.stop', category: 'Debugging', label: 'Stop debugging', hint: 'Shift+F5', run: () => debug.control('stop') },
    { id: 'debug.stepOver', category: 'Debugging', label: 'Step over', hint: 'F10', run: () => debug.control('stepOver') },
    { id: 'debug.stepInto', category: 'Debugging', label: 'Step into', hint: 'F11', run: () => debug.control('stepInto') },
    { id: 'debug.stepOut', category: 'Debugging', label: 'Step out', hint: 'Shift+F11', run: () => debug.control('stepOut') },
    { id: 'debug.pause', category: 'Debugging', label: 'Pause', hint: 'F6', run: () => debug.control('pause') },
    { id: 'debug.program', category: 'Debugging', label: 'Choose the program to debug', keys: 'Ctrl+Alt+Shift+P', run: pickProgram },
    { id: 'debug.console', category: 'Debugging', label: 'Show debug console', keys: 'Ctrl+Shift+Y', run: () => showPanel('debug') },
    { id: 'debug.toggleBp', category: 'Debugging', label: 'Toggle breakpoint', hint: 'F9', run: runEditorAction('kingolo.toggleBreakpoint') },
    { id: 'debug.clearBps', category: 'Debugging', label: 'Remove all breakpoints', keys: 'Ctrl+Alt+Shift+F9', run: () => debug.removeAllBreakpoints() },
    { id: 'deobf.file', category: 'Reverse engineering', label: 'Deobfuscate the current JavaScript file', keys: 'Ctrl+Alt+D', run: () => openDeobf() },
    { id: 'deobf.scratch', category: 'Reverse engineering', label: 'Open the deobfuscation workbench', keys: 'Ctrl+Alt+B', run: () => openDeobf('') },
    { id: 'deobf.class', category: 'Reverse engineering', label: 'Open a Java class file', keys: 'Ctrl+Alt+Shift+J', run: async () => { const files = (await api().files.list()).filter(isClassFile); if (!files.length) return toast('No .class files in the workspace'); const f = await quickPick({ placeholder: 'Java class file', items: files.map((x) => ({ label: basename(x), detail: relPath(x), value: x })) }); if (f) openJavaClass(f); } },
    { id: 'terminal.new', category: 'Terminal', label: 'New terminal (local, dev container or SSH)', keys: 'Ctrl+Shift+`', run: newTerminal },
    { id: 'agents.run', category: 'Jobs', label: 'Run the current job prompt', keys: 'Ctrl+Alt+A', run: () => agents.start() },
    { id: 'agents.cancel', category: 'Jobs', label: 'Cancel the current job', keys: 'Ctrl+Alt+Q', run: () => agents.cancelCurrent() },
    { id: 'agents.build', category: 'Jobs', label: 'Build every repo', keys: 'Ctrl+Alt+Shift+B', run: () => { agents.setPrompt('Build every repo in the workspace and report which builds failed.'); return agents.start(); } },
    { id: 'agents.isolation', category: 'Jobs', label: settings.isolation === 'worktree' ? 'Jobs work directly in the repos' : 'Jobs work in isolated git worktrees', keys: 'Ctrl+Alt+Shift+I', run: () => saveSettings({ isolation: settings.isolation === 'worktree' ? 'none' : 'worktree' }) },
    { id: 'agents.dry', category: 'Jobs', label: settings.dryRun ? 'Turn off dry run' : 'Turn on dry run', keys: 'Ctrl+Alt+Shift+R', run: () => saveSettings({ dryRun: !settings.dryRun }) },
    { id: 'git.refresh', category: 'Source control', label: 'Refresh git status', keys: 'Ctrl+Alt+Shift+G', run: () => scm.refresh() },
  ];
  const run = agents.current;
  if (run && ['interrupted', 'failed', 'cancelled'].includes(run.status)) {
    list.push({ id: 'agents.resume', category: 'Jobs', label: 'Resume the current job', keys: 'Ctrl+Alt+Shift+E', run: () => void api().orchestrator.resume(run.id) });
  }
  return list;
}

async function runPalette(): Promise<void> {
  await commandPalette(allCommands().filter((c) => c.id !== 'view.zenExit' && c.id !== 'palette').map((c) => ({ ...c, hint: c.keys ?? c.hint })));
}

const router = new KeyRouter<string>();
function buildRouter(): void {
  router.clear();
  for (const c of allCommands()) if (c.keys) router.add(c.keys, c.id, c.when);
}
window.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || document.querySelector('.palette-backdrop')) return;
  const inField = (e.target as HTMLElement)?.closest?.('input, textarea, select, .monaco-editor, .xterm');
  if (inField && !e.ctrlKey && !e.altKey && !e.metaKey && !/^F\d+$/.test(e.key) && e.key !== 'Escape') return;
  const { matched, consumed } = router.feed(e);
  if (consumed) e.preventDefault();
  if (!matched) return;
  const cmd = allCommands().find((c) => c.id === matched);
  if (cmd) void cmd.run();
});

async function boot(): Promise<void> {
  applySettings(await api().settings.get());
  buildRouter();
  await explorer.load();
  showView(view);
  showPanel('terminal');
  showRight('chat');
  debug.onStateChanged(debug.state);
  terminal.onNewProfile = () => void newTerminal();
  void terminal.start(folders[0]?.root ?? '');
  await agents.load();
  devContainers = await api().dev.detect().catch(() => []);
  renderDevStatus();
  if (devContainers.length) {
    const d = devContainers[0];
    toast(`${d.repo} has a ${d.configFile ? 'dev container config' : 'Dockerfile'}.`, 'info', { label: 'Open a terminal in the container', run: () => void openDevContainer(d.root) });
  }
  void tests.refresh();
  if (settings.showWelcome) await showWelcome();
  (window as unknown as { kingolo: unknown }).kingolo = {
    open: (p: string, line?: number) => openFile(p, line),
    prompt: (text: string) => agents.setPrompt(text),
    run: () => agents.start(),
    panel: showPanel,
    view: showView,
    terminalRun: (cmd: string) => terminal.send(cmd + '\r'),
    selectTask: (id: string) => agents.selectTask(id),
    review: async () => {
      const ps = await api().proposals.list();
      const p = ps.find((x) => x.status === 'pending') ?? ps[0];
      if (p) openReview(p);
      return Boolean(p);
    },
    diff: async (repoName: string, file: string) => {
      const repo = (await api().git.status()).find((r) => r.repo === repoName);
      const f = repo?.files.find((x) => x.path === file);
      if (repo && f) await scm.onOpenDiff(repo.root, f, false);
    },
    palette: runPalette,
    command: (id: string) => allCommands().find((c) => c.id === id)?.run(),
    commands: () => allCommands().map((c) => ({ id: c.id, label: c.label, keys: c.keys ?? c.hint ?? '' })),
    chat: (text: string, mode: ChatMode, files: string[] = []) => {
      showRight('chat');
      return chat.ask(text, mode, files.map((f) => ({ kind: 'file' as const, value: f, label: basename(f) })));
    },
    chatReview: async () => {
      const p = await api().chat.proposal(chat.id);
      if (p) openChatReview(p, chat.id);
      return Boolean(p);
    },
    chatMode: setChatMode,
    right: showRight,
    tests: () => tests.refresh(),
    runAllTests: () => tests.runAll(),
    deobf: (file: string) => openDeobf(file),
    hex: openHex,
    javaClass: openJavaClass,
    zen: toggleZen,
    split: () => editor.toggleSplit(),
    inlineEdit: () => editor.code.getAction('kingolo.inlineEdit')?.run(),
    select: (l1: number, c1: number, l2: number, c2: number) => editor.code.setSelection(new monaco.Selection(l1, c1, l2, c2)),
    cursor: (l: number, c: number) => {
      editor.code.setPosition({ lineNumber: l, column: c });
      editor.code.focus();
    },
    type: (text: string) => editor.code.trigger('keyboard', 'type', { text }),
    key: (id: string) => editor.code.trigger('keyboard', id, {}),
    triggerSuggest: () => editor.code.trigger('kingolo', 'editor.action.inlineSuggest.trigger', {}),
    usages: (file: string, line: number, ch: number) => editor.onFindUsages(file, line, ch),
    history: () => showLocalHistory(false),
    todo: () => showPanel('todo'),
    settings: (section?: string) => showSettings(section),
    welcome: showWelcome,
    shortcuts: openShortcuts,
    theme: (t: ThemeName) => saveSettings({ theme: t }),
    debugStart: (p?: string) => debug.start(p),
    debugControl: (a: 'continue' | 'stepOver' | 'stepInto' | 'stepOut' | 'stop' | 'pause') => debug.control(a),
    toggleBreakpoint: (file: string, line: number) => debug.toggleBreakpoint(file, line),
    callHierarchy,
    outline: () => showView('outline'),
    writeTests: writeTestsFor,
    pendingReview: () => (reviewState ? { session: reviewState.sessionId, root: reviewState.proposal.repoRoot, files: reviewState.proposal.files.map((f) => f.path), decided: reviewState.decisions.size, anchors: editor.reviewAnchors, keys: editor.reviewKeys, active: editor.activePath } : null),
  };
}

void boot();
