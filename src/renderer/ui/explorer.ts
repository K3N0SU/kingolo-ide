import type { WorkspaceFolderInfo } from '../../shared/api';
import type { DirEntry } from '../../shared/types';
import { api, clear, h, icon, toast } from './dom';

export class Explorer {
  readonly el: HTMLElement;
  private readonly tree: HTMLElement;
  private readonly expanded = new Set<string>();
  private folders: WorkspaceFolderInfo[] = [];
  private selected: string | null = null;
  onOpen: (path: string) => void = () => {};
  onFoldersChanged: (folders: WorkspaceFolderInfo[]) => void = () => {};

  constructor() {
    this.tree = h('div', { class: 'tree' });
    this.el = h(
      'div',
      { class: 'side-view' },
      h(
        'div',
        { class: 'side-header' },
        h('span', {}, 'Explorer'),
        h('button', { class: 'icon-btn', title: 'Add folder to workspace', onclick: () => void this.addFolder() }, icon('plus', 14)),
      ),
      this.tree,
    );
  }

  async load(): Promise<void> {
    this.folders = await api().workspace.folders();
    for (const f of this.folders) this.expanded.add(f.root);
    this.onFoldersChanged(this.folders);
    await this.render();
  }

  async addFolder(): Promise<void> {
    const before = this.folders.length;
    this.folders = await api().workspace.addFolder();
    for (const f of this.folders.slice(before)) this.expanded.add(f.root);
    this.onFoldersChanged(this.folders);
    await this.render();
  }

  async refresh(): Promise<void> {
    await this.render();
  }

  private async render(): Promise<void> {
    const frag = document.createDocumentFragment();
    if (this.folders.length === 0) {
      frag.append(
        h(
          'div',
          { class: 'side-empty' },
          h('p', {}, 'No folders in the workspace.'),
          h('button', { class: 'btn primary', onclick: () => void this.addFolder() }, icon('plus', 14), 'Add folder'),
        ),
      );
    }
    for (const folder of this.folders) {
      const open = this.expanded.has(folder.root);
      const row = h(
        'div',
        { class: `tree-row root${open ? ' open' : ''}`, title: folder.root, onclick: () => this.toggle(folder.root) },
        h('span', { class: 'chev' }, icon('chevron', 12)),
        h('span', { class: 'root-name' }, folder.name),
        h(
          'button',
          {
            class: 'icon-btn row-action',
            title: 'Remove folder from workspace',
            onclick: async (e: Event) => {
              e.stopPropagation();
              this.folders = await api().workspace.removeFolder(folder.root);
              this.onFoldersChanged(this.folders);
              await this.render();
            },
          },
          icon('close', 12),
        ),
      );
      frag.append(row);
      if (open) frag.append(await this.renderDir(folder.root, 1));
    }
    clear(this.tree);
    this.tree.append(frag);
  }

  private async renderDir(dir: string, depth: number): Promise<DocumentFragment> {
    const frag = document.createDocumentFragment();
    let entries: DirEntry[] = [];
    try {
      entries = await api().fs.readDir(dir);
    } catch (err) {
      toast(`Cannot read ${dir}: ${(err as Error).message}`, 'error');
    }
    for (const e of entries) {
      const pad = { paddingLeft: `${8 + depth * 14}px` };
      if (e.isDir) {
        const open = this.expanded.has(e.path);
        frag.append(
          h(
            'div',
            { class: `tree-row dir${open ? ' open' : ''}`, style: pad, onclick: () => this.toggle(e.path) },
            h('span', { class: 'chev' }, icon('chevron', 12)),
            h('span', { class: 'ico folder' }, icon('folder', 14)),
            h('span', { class: 'name' }, e.name),
          ),
        );
        if (open) frag.append(await this.renderDir(e.path, depth + 1));
      } else {
        const ext = e.name.split('.').pop() ?? '';
        const row = h(
          'div',
          { class: `tree-row file${this.selected === e.path ? ' selected' : ''}`, style: pad, title: e.path },
          h('span', { class: 'chev spacer' }),
          h('span', { class: `ico ext-${ext}` }, icon('file', 14)),
          h('span', { class: 'name' }, e.name),
        );
        row.addEventListener('click', () => {
          this.selected = e.path;
          this.tree.querySelectorAll('.tree-row.selected').forEach((n) => n.classList.remove('selected'));
          row.classList.add('selected');
          this.onOpen(e.path);
        });
        frag.append(row);
      }
    }
    return frag;
  }

  private async toggle(p: string): Promise<void> {
    if (this.expanded.has(p)) this.expanded.delete(p);
    else this.expanded.add(p);
    await this.render();
  }

  select(p: string | null): void {
    this.selected = p;
  }
}
