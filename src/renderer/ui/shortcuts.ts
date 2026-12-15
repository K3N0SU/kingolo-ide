import { clear, h, icon } from './dom';
import { formatKeys, matchesSetting } from './pageUtil';
import './pages.css';

export interface ShortcutGroup {
  title: string;
  items: Array<{ label: string; keys: string }>;
}

export function renderKeys(keys: string): HTMLElement {
  const wrap = h('span', { class: 'kbd-keys' });
  formatKeys(keys).forEach((chord, i) => {
    if (i) wrap.append(h('span', { class: 'kbd-then' }, 'then'));
    chord.forEach((k, j) => {
      if (j) wrap.append(h('span', { class: 'kbd-plus' }, '+'));
      wrap.append(h('kbd', { class: 'kbd-chip' }, k));
    });
  });
  return wrap;
}

export class ShortcutsPage {
  readonly el: HTMLElement;
  private readonly groups: ShortcutGroup[];
  private readonly search: HTMLInputElement;
  private readonly list: HTMLElement;

  constructor(groups: ShortcutGroup[]) {
    this.groups = groups;
    this.search = h('input', { class: 'input kbd-search-input', type: 'search', placeholder: 'Search by action or key, for example "terminal" or "ctrl+p"', spellcheck: 'false', 'aria-label': 'Search shortcuts' });
    this.list = h('div', { class: 'kbd-groups' });
    this.search.addEventListener('input', () => this.render());
    this.search.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.search.value) {
        e.stopPropagation();
        this.search.value = '';
        this.render();
      }
    });
    this.el = h(
      'div',
      { class: 'kbd-page' },
      h(
        'div',
        { class: 'kbd-inner' },
        h('header', { class: 'kbd-head' }, h('div', { class: 'kbd-title' }, icon('keyboard', 18), 'Keyboard shortcuts'), h('div', { class: 'set-search kbd-search' }, icon('search', 14), this.search)),
        this.list,
      ),
    );
    this.render();
  }

  focusSearch(): void {
    this.search.focus();
    this.search.select();
  }

  private render(): void {
    const q = this.search.value.trim();
    clear(this.list);
    let total = 0;
    for (const g of this.groups) {
      const items = g.items.filter((it) => !q || matchesSetting(q, it.label, `${g.title} ${it.keys}`));
      if (!items.length) continue;
      total += items.length;
      this.list.append(
        h(
          'section',
          { class: 'kbd-group' },
          h('h2', { class: 'kbd-group-title' }, g.title, h('span', { class: 'kbd-count' }, String(items.length))),
          h('div', { class: 'kbd-rows' }, ...items.map((it) => h('div', { class: 'kbd-row-item' }, h('span', { class: 'kbd-label', title: it.label }, it.label), renderKeys(it.keys)))),
        ),
      );
    }
    if (!total) this.list.append(h('div', { class: 'set-empty' }, icon('keyboard', 22), h('div', { class: 'set-empty-title' }, q ? `No shortcuts match "${q}"` : 'No shortcuts to show'), q ? h('div', { class: 'set-empty-hint' }, 'Try the name of an action, or a key such as "shift".') : null));
  }
}
