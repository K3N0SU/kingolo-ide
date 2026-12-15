import type { GitFileStatus, GitRepoStatus } from '../../shared/types';
import { api, basename, clear, h, icon, toast } from './dom';
import { quickPick } from './palette';

const LABEL: Record<string, string> = { M: 'M', A: 'A', D: 'D', R: 'R', C: 'C', U: 'U', '?': 'U' };

function joinPath(root: string, rel: string): string {
  return `${root.replace(/[\\/]+$/, '')}\\${rel.replace(/\//g, '\\')}`;
}

export class ScmView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private repos: GitRepoStatus[] = [];
  private readonly messages = new Map<string, string>();
  private loading = false;
  onOpenDiff: (root: string, file: GitFileStatus, staged: boolean) => void = () => {};
  onChanged: () => void = () => {};

  constructor() {
    this.body = h('div', { class: 'scm-body' });
    this.el = h(
      'div',
      { class: 'side-view' },
      h('div', { class: 'side-header' }, h('span', {}, 'Source control'), h('button', { class: 'icon-btn', title: 'Refresh', onclick: () => void this.refresh() }, icon('refresh', 14))),
      this.body,
    );
  }

  get changeCount(): number {
    return this.repos.reduce((n, r) => n + r.files.length, 0);
  }

  async refresh(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    try {
      this.repos = await api().git.status();
    } catch (err) {
      toast(`git status failed: ${(err as Error).message}`, 'error');
    } finally {
      this.loading = false;
    }
    this.render();
    this.onChanged();
  }

  private async run(action: () => Promise<unknown>, ok?: string): Promise<void> {
    try {
      await action();
      if (ok) toast(ok);
    } catch (err) {
      toast((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
    }
    await this.refresh();
  }

  private render(): void {
    clear(this.body);
    if (!this.repos.length) {
      this.body.append(h('div', { class: 'side-empty' }, 'No folders in the workspace.'));
      return;
    }
    for (const repo of this.repos) this.body.append(this.repoSection(repo));
  }

  private repoSection(repo: GitRepoStatus): HTMLElement {
    if (!repo.isRepo) {
      return h('div', { class: 'scm-repo' }, h('div', { class: 'scm-repo-head' }, h('span', { class: 'scm-repo-name' }, repo.repo), h('span', { class: 'muted small' }, 'not a git repository')));
    }
    const staged = repo.files.filter((f) => f.index !== ' ' && f.index !== '?');
    const unstaged = repo.files.filter((f) => f.worktree !== ' ' || f.index === '?');
    const msg = h('textarea', { class: 'input scm-message', rows: 2, placeholder: `Message (commit to ${repo.branch || 'HEAD'})` }) as HTMLTextAreaElement;
    msg.value = this.messages.get(repo.root) ?? '';
    msg.addEventListener('input', () => this.messages.set(repo.root, msg.value));
    const commit = async () => {
      if (!staged.length) {
        toast('Nothing staged to commit', 'error');
        return;
      }
      await this.run(async () => {
        const sha = await api().git.commit(repo.root, msg.value);
        this.messages.delete(repo.root);
        return sha;
      }, `Committed to ${repo.branch}`);
    };
    msg.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.ctrlKey) void commit();
    });

    const branchBtn = h(
      'button',
      { class: 'branch-btn', title: 'Switch or create a branch', onclick: () => void this.pickBranch(repo) },
      icon('branch', 12),
      repo.branch || 'no branch',
      repo.ahead ? h('span', { class: 'muted' }, ` ↑${repo.ahead}`) : null,
      repo.behind ? h('span', { class: 'muted' }, ` ↓${repo.behind}`) : null,
    );

    return h(
      'div',
      { class: 'scm-repo' },
      h('div', { class: 'scm-repo-head' }, h('span', { class: 'scm-repo-name' }, repo.repo), branchBtn),
      msg,
      h(
        'button',
        { class: 'btn primary small scm-commit', disabled: staged.length === 0, onclick: () => void commit() },
        icon('check', 12),
        `Commit${staged.length ? ` ${staged.length} file${staged.length === 1 ? '' : 's'}` : ''}`,
      ),
      staged.length ? this.group(repo, 'Staged changes', staged, true) : null,
      this.group(repo, 'Changes', unstaged, false),
    );
  }

  private group(repo: GitRepoStatus, title: string, files: GitFileStatus[], staged: boolean): HTMLElement {
    const all = files.map((f) => f.path);
    return h(
      'div',
      { class: 'scm-group' },
      h(
        'div',
        { class: 'scm-group-head' },
        h('span', {}, title),
        h('span', { class: 'count' }, String(files.length)),
        files.length
          ? h(
              'button',
              {
                class: 'icon-btn',
                title: staged ? 'Unstage all' : 'Stage all',
                onclick: () => void this.run(() => (staged ? api().git.unstage(repo.root, all) : api().git.stage(repo.root, all))),
              },
              icon(staged ? 'minus' : 'plus', 13),
            )
          : null,
      ),
      ...(files.length ? files : []).map((f) => {
        const code = staged ? f.index : f.index === '?' ? '?' : f.worktree;
        return h(
          'div',
          { class: 'scm-file', title: f.path, onclick: () => this.onOpenDiff(repo.root, f, staged) },
          h('span', { class: 'name' }, basename(f.path)),
          h('span', { class: 'dir muted' }, f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : ''),
          h(
            'button',
            {
              class: 'icon-btn row-action',
              title: staged ? 'Unstage' : 'Stage',
              onclick: (e: Event) => {
                e.stopPropagation();
                void this.run(() => (staged ? api().git.unstage(repo.root, [f.path]) : api().git.stage(repo.root, [f.path])));
              },
            },
            icon(staged ? 'minus' : 'plus', 12),
          ),
          h('span', { class: `scm-code code-${LABEL[code] ?? code}` }, LABEL[code] ?? code),
        );
      }),
      files.length ? null : h('div', { class: 'muted small scm-none' }, 'No changes'),
    );
  }

  private async pickBranch(repo: GitRepoStatus): Promise<void> {
    const { all, current } = await api().git.branches(repo.root);
    const name = await quickPick({
      placeholder: `Switch branch in ${repo.repo}, or type a new branch name`,
      items: all.map((b) => ({ label: b, hint: b === current ? 'current' : undefined, value: b })),
      allowCustom: true,
      customLabel: (t) => `Create branch "${t}"`,
    });
    if (!name?.trim()) return;
    const create = !all.includes(name.trim());
    await this.run(() => api().git.checkout(repo.root, name.trim(), create), create ? `Created ${name.trim()}` : `Switched to ${name.trim()}`);
  }

  static fullPath(root: string, file: GitFileStatus): string {
    return joinPath(root, file.path);
  }
}
