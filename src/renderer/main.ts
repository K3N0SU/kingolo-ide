import './styles.css';
import * as monaco from 'monaco-editor';
import type { DevContainerInfo, WorkspaceFolderInfo } from '../shared/api';
import type { GitFileStatus, Proposal, PublicSettings, TestItem } from '../shared/types';
import { AgentsPanel } from './ui/agents';
import { AuditView } from './ui/audit';
import { ChatPanel } from './ui/chat';
import { DeobfView } from './ui/deobf';
import { api, basename, h, icon, providerLabel, toast } from './ui/dom';
import { EditorArea, languageFor } from './ui/editor';
import { ProblemsView, TodoView, UsagesView } from './ui/panels';
import { TestExplorer } from './ui/tests';
import { Explorer } from './ui/explorer';
import { commandPalette, quickPick, type Command } from './ui/palette';
import { ReviewView } from './ui/review';
import { ScmView } from './ui/scm';
import { SearchView } from './ui/search';
import { openSettings } from './ui/settings';
import { TerminalView } from './ui/terminal';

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
const reviews = new Map<string, ReviewView>();
const deobfViews = new Map<string, DeobfView>();
let devContainers: DevContainerInfo[] = [];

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
type View = 'explorer' | 'search' | 'scm' | 'tests';
let view: View = 'explorer';
const activityButtons: Record<string, HTMLButtonElement> = {};
const scmBadge = h('span', { class: 'activity-badge' });
function showView(v: View): void {
  view = v;
  sidebar.replaceChildren(v === 'explorer' ? explorer.el : v === 'search' ? search.el : v === 'tests' ? tests.el : scm.el);
  if (v === 'tests' && !tests.all.length) void tests.refresh();
  for (const [k, b] of Object.entries(activityButtons)) b.classList.toggle('active', k === v);
  if (v === 'search') search.focus();
  if (v === 'scm') void scm.refresh();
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
  h('div', { class: 'grow' }),
  h('button', { class: 'activity-btn', title: 'Settings', onclick: () => showSettings() }, icon('settings', 20)),
);

type PanelId = 'terminal' | 'problems' | 'todo' | 'usages' | 'tests' | 'log' | 'audit';
const panelBody = h('div', { class: 'panel-body' }, terminal.el);
const panelTabs: Record<string, HTMLElement> = {};
const panelViews: Record<PanelId, () => HTMLElement> = {
  terminal: () => terminal.el,
  problems: () => problems.el,
  todo: () => todos.el,
  usages: () => usages.el,
  tests: () => tests.outputEl,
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
const panelTab = (id: PanelId, label: string, ico: string) => {
  const t = h('button', { class: 'panel-tab', onclick: () => showPanel(id) }, icon(ico, 13), label);
  panelTabs[id] = t;
  return t;
};
const panel = h(
  'div',
  { class: 'panel' },
  h(
    'div',
    { class: 'panel-tabs' },
    panelTab('terminal', 'Terminal', 'terminal'),
    panelTab('problems', 'Problems', 'warning'),
    panelTab('todo', 'TODO', 'check'),
    panelTab('usages', 'Usages', 'search'),
    panelTab('tests', 'Tests', 'flask'),
    panelTab('log', 'Jobs', 'log'),
    panelTab('audit', 'Audit', 'shield'),
  ),
  panelBody,
);

const statusLeft = h('span', { class: 'status-item' });
const statusBranch = h('span', { class: 'status-item clickable', onclick: () => showView('scm') });
const statusLsp = h('span', { class: 'status-item' });
const statusCursor = h('span', { class: 'status-item' });
const statusProvider = h('span', { class: 'status-item clickable', title: 'Model settings', onclick: () => showSettings() });
const statusProblems = h('span', { class: 'status-item clickable', title: 'Problems (Ctrl+Shift+M)', onclick: () => showPanel('problems') });
const statusDev = h('span', { class: 'status-item clickable', title: 'Open a terminal inside the dev container' });
const statusCompletions = h('span', { class: 'status-item clickable', title: 'Toggle inline AI completions', onclick: () => void toggleCompletions() });
const statusbar = h(
  'footer',
  { class: 'statusbar' },
  statusLeft,
  statusBranch,
  statusProblems,
  statusDev,
  h('div', { class: 'grow' }),
  statusLsp,
  statusCursor,
  statusCompletions,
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
  chat: h('button', { class: 'right-tab', onclick: () => showRight('chat') }, icon('chat', 13), 'Chat'),
  jobs: h('button', { class: 'right-tab', onclick: () => showRight('jobs') }, icon('agents', 13), 'Jobs'),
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
  h(
    'div',
    { class: 'body' },
    activity,
    sidebar,
    resizer('col', '--sidebar-w', 180, 480),
    center,
    resizer('col', '--agents-w', 340, 720, true),
    rightbar,
  ),
  statusbar,
);

const relPath = (f: string) => {
  const fo = [...folders].sort((a, b) => b.root.length - a.root.length).find((x) => f.toLowerCase().startsWith(x.root.toLowerCase()));
  return fo ? `${fo.name}/${f.slice(fo.root.length + 1).replace(/\\/g, '/')}` : f;
};
const openAt = (f: string, line: number) => void editor.open(f, line);
problems.onOpen = todos.onOpen = usages.onOpen = tests.onOpen = openAt;
problems.rel = todos.rel = usages.rel = tests.relPath = relPath;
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
tests.onMarks = (file, marks) => editor.setTestMarks(file, marks);
tests.onShowOutput = () => {
  if (currentPanel !== 'tests') showPanel('tests');
};
tests.onFix = (item: TestItem, message: string) => {
  showRight('chat');
  void chat.ask(
    `The test "${item.fullName}" in ${relPath(item.file)} (line ${item.line}, ${item.framework}) is failing. Find the cause, fix the code or the test, whichever is wrong, then run that test again to confirm it passes.\n\nFailure output:\n${message.slice(0, 3000)}`,
    'agent',
    [{ kind: 'file', value: item.file, label: basename(item.file) }],
  );
};
chat.workspaceRoots = () => folders;
chat.onFilesChanged = () => {
  void explorer.refresh();
  void editor.refreshFromDisk();
  void scm.refresh();
};
chat.onReview = (p, sessionId) => openChatReview(p, sessionId);
chat.onEdits = (p, sessionId) => {
  const key = `review:chat:${sessionId}`;
  if (!p || p.status !== 'pending' || !p.files.length) {
    if (p && p.status !== 'pending') editor.closeView(key);
    return;
  }
  if (reviews.has(key)) openChatReview(p, sessionId, false);
};
explorer.onOpen = (p) => void editor.open(p);
search.onOpen = (p, line) => void editor.open(p, line);
explorer.onFoldersChanged = (f) => {
  folders = f;
  workspaceLabel.textContent = f.length ? f.map((x) => x.name).join('  ·  ') : 'No folder open';
  statusLeft.replaceChildren(icon('folder', 12), `${f.length} folder${f.length === 1 ? '' : 's'}`);
  void scm.refresh();
};
editor.onActiveChange = (p, line, col) => {
  statusCursor.textContent = p ? `${basename(p)}  Ln ${line ?? 1}, Col ${col ?? 1}` : '';
};
editor.onLspState = (s) => {
  statusLsp.replaceChildren(h('span', { class: `status-dot lsp-${s}` }), s === 'ready' ? 'Language server' : s === 'starting' ? 'Starting language server' : '');
};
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
  const view = new ReviewView(p, {
    title: () => 'Review chat edits',
    meta: () => 'Working tree · ',
    apply: (_id, hunks) => api().chat.apply(sessionId, hunks),
    discard: () => api().chat.discard(sessionId),
    discardConfirm: 'Reject all of these edits? Files that were already changed are restored to how they were.',
    applyLabel: 'Keep',
    discardLabel: 'Reject all',
  });
  view.onApplied = () => {
    chat.onFilesChanged();
    editor.closeView(key);
    reviews.delete(key);
  };
  reviews.set(key, view);
  if (focus) editor.openView(key, 'Chat edits', 'review', view.el);
  else editor.replaceView(key, view.el);
}

function openText(title: string, text: string, language = 'javascript'): void {
  const host = h('div', { class: 'text-view' });
  editor.openView(`text:${title}:${Date.now()}`, title, 'file', host);
  requestAnimationFrame(() =>
    monaco.editor.create(host, { value: text, language, readOnly: true, theme: 'kingolo', automaticLayout: true, fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace', fontSize: 13, scrollBeyondLastLine: false }),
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
  let view = deobfViews.get(key);
  if (!view) {
    view = new DeobfView(target ?? 'scratch.js', text);
    view.onOpenText = (title, body) => openText(title, body, languageFor(title));
    deobfViews.set(key, view);
  } else if (target) view.setSource(target, text);
  editor.openView(key, `Deobfuscate ${target ? basename(target) : ''}`.trim(), 'layers', view.el);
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
  await editor.open(f, Number(l));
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

async function openDevContainer(root: string): Promise<void> {
  const d = devContainers.find((x) => x.root === root);
  showPanel('terminal');
  toast(`Starting the dev container for ${d?.repo ?? basename(root)}. The first build can take a while.`);
  await terminal.add(`Container ${d?.repo ?? basename(root)}`, (c, r) => api().dev.open(root, c, r));
}

function renderDevStatus(): void {
  statusDev.replaceChildren(...(devContainers.length ? [icon('box', 12), devContainers.length === 1 ? `Dev container: ${devContainers[0].repo}` : `${devContainers.length} dev containers`] : []));
  statusDev.style.display = devContainers.length ? '' : 'none';
  statusDev.onclick = () => (devContainers.length === 1 ? void openDevContainer(devContainers[0].root) : void newTerminal());
}

function renderCompletions(): void {
  const on = settings?.inlineCompletions ?? true;
  editor.completions.enabled = on;
  statusCompletions.replaceChildren(icon('sparkle', 12), on ? 'Completions on' : 'Completions off');
  statusCompletions.classList.toggle('off', !on);
}

async function toggleCompletions(): Promise<void> {
  applySettings(await api().settings.update({ inlineCompletions: !settings.inlineCompletions }));
}

function toggleZen(): void {
  document.body.classList.toggle('zen');
  requestAnimationFrame(() => terminal.layout());
}

function openReview(p: Proposal): void {
  let view = reviews.get(p.id);
  if (view) view.update(p);
  else {
    view = new ReviewView(p);
    view.onApplied = () => {
      void explorer.refresh();
      void editor.refreshFromDisk();
      void scm.refresh();
    };
    reviews.set(p.id, view);
  }
  editor.openView(`review:${p.id}`, `Review ${p.repo}`, 'review', view.el);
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
      toast(`Changes proposed for ${newProposals.join(', ')}. Review them in the Agents panel.`);
      newProposals.length = 0;
    }, 300);
  }
};

function applySettings(s: PublicSettings): void {
  settings = s;
  agents.setSettings(s);
  statusProvider.replaceChildren(
    h('span', { class: `status-dot ${s.provider === 'mock' ? 'mock' : 'gemini'}` }),
    providerLabel(s),
    `  ·  ${s.concurrency} workers${s.isolation === 'worktree' ? '  ·  worktrees' : ''}${s.dryRun ? '  ·  dry run' : ''}`,
  );
  renderCompletions();
}

function showSettings(): void {
  openSettings(settings, applySettings);
}

async function quickOpen(): Promise<void> {
  const files = await api().files.list();
  const rootsSorted = [...folders].sort((a, b) => b.root.length - a.root.length);
  const rel = (f: string) => {
    const fo = rootsSorted.find((x) => f.toLowerCase().startsWith(x.root.toLowerCase()));
    return fo ? `${fo.name}/${f.slice(fo.root.length + 1).replace(/\\/g, '/')}` : f;
  };
  const picked = await quickPick({
    placeholder: 'Go to file',
    items: files.map((f) => {
      const r = rel(f);
      return { label: basename(f), detail: r.slice(0, r.lastIndexOf('/')), value: f };
    }),
  });
  if (picked) await editor.open(picked);
}

function commands(): Command[] {
  const list: Command[] = [
    { id: 'file.open', label: 'Go to file', hint: 'Ctrl+P', run: quickOpen },
    { id: 'file.save', label: 'Save file', hint: 'Ctrl+S', run: () => editor.save() },
    { id: 'view.explorer', label: 'Show explorer', hint: 'Ctrl+Shift+E', run: () => showView('explorer') },
    { id: 'view.search', label: 'Search in files', hint: 'Ctrl+Shift+F', run: () => showView('search') },
    { id: 'view.scm', label: 'Show source control', hint: 'Ctrl+Shift+G', run: () => showView('scm') },
    { id: 'panel.terminal', label: 'Show terminal', hint: 'Ctrl+`', run: () => showPanel('terminal') },
    { id: 'panel.log', label: 'Show job log', run: () => showPanel('log') },
    { id: 'panel.audit', label: 'Show audit log', run: () => showPanel('audit') },
    { id: 'panel.problems', label: 'Show problems', hint: 'Ctrl+Shift+M', run: () => showPanel('problems') },
    { id: 'panel.todo', label: 'Show TODO markers', run: () => showPanel('todo') },
    { id: 'chat.focus', label: 'Chat: ask about the code', hint: 'Ctrl+L', run: () => showRight('chat') },
    { id: 'chat.agent', label: 'Chat: switch to agent mode', run: () => { showRight('chat'); chat.setMode('agent'); } },
    { id: 'chat.ask', label: 'Chat: switch to ask mode', run: () => { showRight('chat'); chat.setMode('ask'); } },
    {
      id: 'chat.attach',
      label: 'Chat: attach the current file',
      run: () => {
        const f = editor.activePath;
        if (f) chat.addMention({ kind: 'file', value: f, label: basename(f) });
        showRight('chat');
      },
    },
    { id: 'editor.inlineEdit', label: 'Edit selection with AI', hint: 'Ctrl+K', run: () => editor.code.getAction('kingolo.inlineEdit')?.run() },
    { id: 'editor.completions', label: settings.inlineCompletions ? 'Turn off inline completions' : 'Turn on inline completions', run: toggleCompletions },
    { id: 'editor.split', label: 'Split editor right', hint: 'Ctrl+\\', run: () => editor.toggleSplit() },
    { id: 'editor.rename', label: 'Rename symbol', hint: 'F2', run: () => editor.code.getAction('editor.action.rename')?.run() },
    { id: 'editor.usages', label: 'Find usages', hint: 'Shift+F12', run: () => editor.code.getAction('kingolo.findUsages')?.run() },
    { id: 'editor.symbol', label: 'Go to symbol in workspace', hint: 'Ctrl+T', run: goToSymbol },
    { id: 'editor.history', label: 'Local history: compare with a snapshot', run: () => showLocalHistory(false) },
    { id: 'editor.historyRestore', label: 'Local history: restore a snapshot', run: () => showLocalHistory(true) },
    { id: 'view.zen', label: 'Toggle Zen mode', hint: 'Ctrl+Alt+Z', run: toggleZen },
    { id: 'view.tests', label: 'Show test explorer', hint: 'Ctrl+Shift+T', run: () => showView('tests') },
    { id: 'tests.all', label: 'Tests: run all', run: () => { showView('tests'); return tests.runAll(); } },
    { id: 'tests.file', label: 'Tests: run tests in the current file', run: () => (editor.activePath ? tests.runFile(editor.activePath) : undefined) },
    { id: 'deobf.file', label: 'Deobfuscate the current JavaScript file', run: () => openDeobf() },
    { id: 'deobf.scratch', label: 'Open the deobfuscation workbench', run: () => openDeobf('') },
    { id: 'terminal.new', label: 'Terminal: new terminal (local, dev container or SSH)', run: newTerminal },
    { id: 'workspace.add', label: 'Add folder to workspace', run: () => explorer.addFolder() },
    { id: 'agents.run', label: 'Agents: run the current prompt', hint: 'Ctrl+Enter', run: () => agents.start() },
    { id: 'agents.cancel', label: 'Agents: cancel the current run', run: () => agents.cancelCurrent() },
    {
      id: 'agents.build',
      label: 'Agents: build every repo',
      run: () => {
        agents.setPrompt('Build every repo in the workspace and report which builds failed.');
        return agents.start();
      },
    },
    {
      id: 'agents.isolation',
      label: settings.isolation === 'worktree' ? 'Agents: work directly in the repos' : 'Agents: work in isolated git worktrees',
      run: async () => applySettings(await api().settings.update({ isolation: settings.isolation === 'worktree' ? 'none' : 'worktree' })),
    },
    {
      id: 'agents.dry',
      label: settings.dryRun ? 'Agents: turn off dry run' : 'Agents: turn on dry run',
      run: async () => applySettings(await api().settings.update({ dryRun: !settings.dryRun })),
    },
    { id: 'git.refresh', label: 'Git: refresh status', run: () => scm.refresh() },
    { id: 'settings.open', label: 'Open settings', hint: 'Ctrl+,', run: showSettings },
  ];
  const run = agents.current;
  if (run && ['interrupted', 'failed', 'cancelled'].includes(run.status)) {
    list.push({ id: 'agents.resume', label: 'Agents: resume the current run', run: () => void api().orchestrator.resume(run.id) });
  }
  return list;
}

async function runPalette(): Promise<void> {
  await commandPalette(commands());
}

window.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (e.ctrlKey && e.shiftKey && k === 'p') {
    e.preventDefault();
    void runPalette();
  } else if (e.ctrlKey && !e.shiftKey && k === 'p') {
    e.preventDefault();
    void quickOpen();
  } else if (e.ctrlKey && e.shiftKey && k === 'f') {
    e.preventDefault();
    showView('search');
  } else if (e.ctrlKey && e.shiftKey && k === 'e') {
    e.preventDefault();
    showView('explorer');
  } else if (e.ctrlKey && e.shiftKey && k === 'g') {
    e.preventDefault();
    showView('scm');
  } else if (e.ctrlKey && k === ',') {
    e.preventDefault();
    showSettings();
  } else if (e.ctrlKey && k === '`') {
    e.preventDefault();
    showPanel('terminal');
  } else if (e.ctrlKey && !e.shiftKey && k === 'l') {
    e.preventDefault();
    showRight('chat');
  } else if (e.ctrlKey && !e.shiftKey && k === 't') {
    e.preventDefault();
    void goToSymbol();
  } else if (e.ctrlKey && e.shiftKey && k === 't') {
    e.preventDefault();
    showView('tests');
  } else if (e.ctrlKey && e.shiftKey && k === 'm') {
    e.preventDefault();
    showPanel('problems');
  } else if (e.ctrlKey && k === '\\') {
    e.preventDefault();
    editor.toggleSplit();
  } else if (e.ctrlKey && e.altKey && k === 'z') {
    e.preventDefault();
    toggleZen();
  } else if (e.key === 'Escape' && document.body.classList.contains('zen') && !document.querySelector('.palette-backdrop, .modal-backdrop')) {
    toggleZen();
  }
});

async function boot(): Promise<void> {
  applySettings(await api().settings.get());
  await explorer.load();
  showView(view);
  showPanel('terminal');
  showRight('chat');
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
  (window as unknown as { kingolo: unknown }).kingolo = {
    open: (p: string, line?: number) => editor.open(p, line),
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
    chat: (text: string, mode: 'ask' | 'agent', files: string[] = []) => {
      showRight('chat');
      return chat.ask(text, mode, files.map((f) => ({ kind: 'file' as const, value: f, label: basename(f) })));
    },
    chatReview: async () => {
      const p = await api().chat.proposal(chat.id);
      if (p) openChatReview(p, chat.id);
      return Boolean(p);
    },
    right: showRight,
    tests: () => tests.refresh(),
    runAllTests: () => tests.runAll(),
    deobf: (file: string) => openDeobf(file),
    zen: toggleZen,
    split: () => editor.toggleSplit(),
    inlineEdit: () => editor.code.getAction('kingolo.inlineEdit')?.run(),
    select: (l1: number, c1: number, l2: number, c2: number) => editor.code.setSelection(new monaco.Selection(l1, c1, l2, c2)),
    type: (text: string) => editor.code.trigger('keyboard', 'type', { text }),
    triggerSuggest: () => editor.code.trigger('kingolo', 'editor.action.inlineSuggest.trigger', {}),
    usages: (file: string, line: number, ch: number) => editor.onFindUsages(file, line, ch),
    history: () => showLocalHistory(false),
    todo: () => showPanel('todo'),
  };
}

void boot();
