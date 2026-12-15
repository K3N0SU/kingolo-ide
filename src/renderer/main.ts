import './styles.css';
import type { WorkspaceFolderInfo } from '../shared/api';
import type { GitFileStatus, Proposal, PublicSettings } from '../shared/types';
import { AgentsPanel } from './ui/agents';
import { AuditView } from './ui/audit';
import { api, basename, h, icon, toast } from './ui/dom';
import { EditorArea } from './ui/editor';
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
const reviews = new Map<string, ReviewView>();

let settings: PublicSettings;
let folders: WorkspaceFolderInfo[] = [];

const workspaceLabel = h('span', { class: 'title-workspace' });
const titlebar = h(
  'header',
  { class: 'titlebar' },
  h('span', { class: 'logo' }, h('span', { class: 'logo-mark' }, 'C'), 'ClickScript'),
  h('button', { class: 'title-search', onclick: () => void runPalette() }, icon('search', 12), h('span', {}, 'Search files and commands'), h('kbd', {}, 'Ctrl+Shift+P')),
  workspaceLabel,
);

const sidebar = h('aside', { class: 'sidebar' }, explorer.el);
type View = 'explorer' | 'search' | 'scm';
let view: View = 'explorer';
const activityButtons: Record<string, HTMLButtonElement> = {};
const scmBadge = h('span', { class: 'activity-badge' });
function showView(v: View): void {
  view = v;
  sidebar.replaceChildren(v === 'explorer' ? explorer.el : v === 'search' ? search.el : scm.el);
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
  h('div', { class: 'grow' }),
  h('button', { class: 'activity-btn', title: 'Settings', onclick: () => showSettings() }, icon('settings', 20)),
);

type PanelId = 'terminal' | 'log' | 'audit';
const panelBody = h('div', { class: 'panel-body' }, terminal.el);
const panelTabs: Record<string, HTMLElement> = {};
function showPanel(which: PanelId): void {
  panelBody.replaceChildren(which === 'terminal' ? terminal.el : which === 'log' ? agents.logEl : audit.el);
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
  h('div', { class: 'panel-tabs' }, panelTab('terminal', 'Terminal', 'terminal'), panelTab('log', 'Job log', 'log'), panelTab('audit', 'Audit log', 'shield')),
  panelBody,
);

const statusLeft = h('span', { class: 'status-item' });
const statusBranch = h('span', { class: 'status-item clickable', onclick: () => showView('scm') });
const statusLsp = h('span', { class: 'status-item' });
const statusCursor = h('span', { class: 'status-item' });
const statusProvider = h('span', { class: 'status-item' });
const statusbar = h('footer', { class: 'statusbar' }, statusLeft, statusBranch, h('div', { class: 'grow' }), statusLsp, statusCursor, statusProvider);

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
    agents.el,
  ),
  statusbar,
);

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
    h('span', { class: `status-dot ${s.provider}` }),
    s.provider === 'gemini' ? `Gemini ${s.model}${s.hasApiKey ? '' : ' (no key)'}` : 'Mock provider',
    `  ·  ${s.concurrency} workers${s.isolation === 'worktree' ? '  ·  worktrees' : ''}${s.dryRun ? '  ·  dry run' : ''}`,
  );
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
  }
});

async function boot(): Promise<void> {
  applySettings(await api().settings.get());
  await explorer.load();
  showView(view);
  showPanel('terminal');
  void terminal.start(folders[0]?.root ?? '');
  await agents.load();
  (window as unknown as { clickscript: unknown }).clickscript = {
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
  };
}

void boot();
