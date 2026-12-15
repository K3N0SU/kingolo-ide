import type { SearchHit } from '../../shared/types';
import { api, basename, clear, h } from './dom';

export class SearchView {
  readonly el: HTMLElement;
  private readonly input: HTMLInputElement;
  private readonly regex: HTMLInputElement;
  private readonly matchCase: HTMLInputElement;
  private readonly results: HTMLElement;
  private readonly summary: HTMLElement;
  private seq = 0;
  onOpen: (path: string, line: number) => void = () => {};

  constructor() {
    this.input = h('input', { class: 'input', placeholder: 'Search the workspace', spellcheck: 'false' });
    this.regex = h('input', { type: 'checkbox' });
    this.matchCase = h('input', { type: 'checkbox' });
    this.results = h('div', { class: 'search-results' });
    this.summary = h('div', { class: 'search-summary' });
    let timer: number | undefined;
    const schedule = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => void this.run(), 220);
    };
    this.input.addEventListener('input', schedule);
    this.regex.addEventListener('change', schedule);
    this.matchCase.addEventListener('change', schedule);
    this.el = h(
      'div',
      { class: 'side-view' },
      h('div', { class: 'side-header' }, h('span', {}, 'Search')),
      h(
        'div',
        { class: 'search-box' },
        this.input,
        h(
          'div',
          { class: 'search-opts' },
          h('label', {}, this.matchCase, 'Match case'),
          h('label', {}, this.regex, 'Regex'),
        ),
      ),
      this.summary,
      this.results,
    );
  }

  focus(): void {
    this.input.focus();
    this.input.select();
  }

  private async run(): Promise<void> {
    const q = this.input.value;
    const seq = ++this.seq;
    if (!q) {
      clear(this.results);
      this.summary.textContent = '';
      return;
    }
    let hits: SearchHit[];
    try {
      hits = await api().search(q, { regex: this.regex.checked, caseSensitive: this.matchCase.checked });
    } catch (err) {
      this.summary.textContent = (err as Error).message;
      return;
    }
    if (seq !== this.seq) return;
    const byFile = new Map<string, SearchHit[]>();
    for (const hit of hits) byFile.set(hit.path, [...(byFile.get(hit.path) ?? []), hit]);
    this.summary.textContent = `${hits.length} result${hits.length === 1 ? '' : 's'} in ${byFile.size} file${byFile.size === 1 ? '' : 's'}`;
    clear(this.results);
    for (const [file, list] of byFile) {
      this.results.append(
        h('div', { class: 'search-file', title: file }, h('span', { class: 'name' }, basename(file)), h('span', { class: 'count' }, String(list.length))),
      );
      for (const hit of list) {
        this.results.append(
          h(
            'div',
            { class: 'search-hit', onclick: () => this.onOpen(hit.path, hit.line) },
            h('span', { class: 'ln' }, String(hit.line)),
            h('span', { class: 'preview' }, hit.preview),
          ),
        );
      }
    }
  }
}
