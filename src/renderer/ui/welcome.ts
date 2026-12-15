import type { RecentWorkspace } from '../../shared/types';
import type { WorkspaceFolderInfo } from '../../shared/api';
import { api, basename, clear, h, icon, toast } from './dom';
import { relativeTime } from './pageUtil';
import { renderKeys } from './shortcuts';
import './pages.css';

export type WelcomeAction = 'open-folder' | 'new-chat' | 'quick-open' | 'palette' | 'settings' | 'shortcuts' | 'deobf' | 'tests' | 'terminal';

export interface WelcomeOptions {
  recent: RecentWorkspace[];
  folders: WorkspaceFolderInfo[];
  shortcuts: Array<{ label: string; keys: string }>;
}

const START: Array<{ id: WelcomeAction; label: string; hint: string; icon: string; match: string[] }> = [
  { id: 'open-folder', label: 'Open folder', hint: 'Add a project folder to the workspace', icon: 'folder', match: ['open folder', 'add folder', 'add folder to workspace'] },
  { id: 'quick-open', label: 'Go to file', hint: 'Jump to any file by name', icon: 'search', match: ['go to file', 'quick open', 'open file'] },
  { id: 'palette', label: 'Command palette', hint: 'Run any command by name', icon: 'keyboard', match: ['command palette', 'show all commands', 'commands'] },
  { id: 'new-chat', label: 'Ask about the code', hint: 'Start a chat about the open folders', icon: 'chat', match: ['ask about the code', 'new chat', 'open chat', 'chat'] },
  { id: 'deobf', label: 'Open the deobfuscation workbench', hint: 'Clean up minified or obfuscated JavaScript', icon: 'binary', match: ['open the deobfuscation workbench', 'deobfuscation workbench', 'deobfuscate', 'deobfuscation'] },
  { id: 'tests', label: 'Run tests', hint: 'Find and run the tests in your projects', icon: 'flask', match: ['run tests', 'run all tests', 'test explorer', 'tests'] },
  { id: 'terminal', label: 'New terminal', hint: 'Open a shell in the workspace', icon: 'terminal', match: ['new terminal', 'open terminal', 'terminal'] },
];

export class WelcomePage {
  readonly el: HTMLElement;
  onOpenRecent: (roots: string[]) => void = () => {};
  onAction: (id: WelcomeAction) => void = () => {};

  private opts: WelcomeOptions;
  private readonly startHost: HTMLElement;
  private readonly recentHost: HTMLElement;
  private readonly showOnStartup: HTMLInputElement;

  constructor(opts: WelcomeOptions) {
    this.opts = opts;
    this.startHost = h('div', { class: 'wel-list' });
    this.recentHost = h('div', { class: 'wel-list' });
    this.showOnStartup = h('input', { type: 'checkbox' });
    this.showOnStartup.checked = true;
    this.showOnStartup.addEventListener('change', async () => {
      const want = this.showOnStartup.checked;
      try {
        await api().settings.update({ showWelcome: want });
      } catch (e) {
        this.showOnStartup.checked = !want;
        toast(`Could not save: ${(e as Error).message}`, 'error');
      }
    });
    void api()
      .settings.get()
      .then((s) => {
        this.showOnStartup.checked = s.showWelcome;
      })
      .catch(() => {});

    const more = h(
      'div',
      { class: 'wel-more' },
      h('button', { class: 'link wel-link', onclick: () => this.onAction('settings') }, icon('settings', 13), 'Settings'),
      h('button', { class: 'link wel-link', onclick: () => this.onAction('shortcuts') }, icon('keyboard', 13), 'Keyboard shortcuts'),
    );

    this.el = h(
      'div',
      { class: 'wel-page' },
      h(
        'div',
        { class: 'wel-inner' },
        h('header', { class: 'wel-hero' }, h('h1', { class: 'wel-title' }, 'Kingolo IDE'), h('p', { class: 'wel-tagline' }, 'Edit, search, test and debug code across several repositories at once.')),
        h(
          'div',
          { class: 'wel-columns' },
          h('section', { class: 'wel-col' }, h('h2', { class: 'wel-heading' }, 'Start'), this.startHost, more),
          h('section', { class: 'wel-col' }, h('h2', { class: 'wel-heading' }, 'Recent'), this.recentHost),
        ),
        h('label', { class: 'wel-startup' }, this.showOnStartup, 'Show this page on startup'),
      ),
    );
    this.render();
  }

  update(opts: WelcomeOptions): void {
    this.opts = opts;
    this.render();
  }

  private shortcutFor(match: string[]): string | undefined {
    for (const m of match) {
      const hit = this.opts.shortcuts.find((s) => s.label.trim().toLowerCase() === m);
      if (hit?.keys) return hit.keys;
    }
    return undefined;
  }

  private render(): void {
    clear(this.startHost);
    for (const a of START) {
      const keys = this.shortcutFor(a.match);
      this.startHost.append(
        h(
          'button',
          { class: 'wel-item', title: keys ? `${a.label} (${keys})` : a.label, onclick: () => this.onAction(a.id) },
          h('span', { class: 'wel-item-icon' }, icon(a.icon, 16)),
          h('span', { class: 'wel-item-text' }, h('span', { class: 'wel-item-label' }, a.label), h('span', { class: 'wel-item-hint' }, a.hint)),
          keys ? renderKeys(keys) : null,
        ),
      );
    }

    clear(this.recentHost);
    const open = new Set(this.opts.folders.map((f) => f.root.toLowerCase()));
    if (!this.opts.recent.length) {
      this.recentHost.append(h('div', { class: 'wel-empty' }, icon('history', 20), h('span', {}, 'Folders you open show up here.')));
      return;
    }
    const now = Date.now();
    for (const r of this.opts.recent) {
      const names = r.roots.map(basename).join(', ');
      const paths = r.roots.join('  ·  ');
      const isOpen = r.roots.every((x) => open.has(x.toLowerCase())) && r.roots.length === open.size;
      this.recentHost.append(
        h(
          'button',
          { class: 'wel-item wel-recent', title: r.roots.join('\n'), onclick: () => this.onOpenRecent(r.roots) },
          h('span', { class: 'wel-item-icon' }, icon(r.roots.length > 1 ? 'layers' : 'folder', 16)),
          h('span', { class: 'wel-item-text' }, h('span', { class: 'wel-item-label' }, names, isOpen ? h('span', { class: 'wel-tag' }, 'Open') : null), h('span', { class: 'wel-item-path mono' }, paths)),
          h('span', { class: 'wel-time', title: new Date(r.openedAt).toLocaleString() }, r.openedAt ? relativeTime(r.openedAt, now) : ''),
        ),
      );
    }
  }
}
