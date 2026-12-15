import type { DiffHunk, Proposal } from '../../shared/types';
import { api, clear, h, icon, toast } from './dom';

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/;

export interface ReviewHandlers {
  title: (p: Proposal) => string;
  meta: (p: Proposal) => string;
  apply: (id: string, hunks: string[]) => Promise<Proposal>;
  discard: (p: Proposal) => Promise<void>;
  discardConfirm: string;
  applyLabel?: string;
  discardLabel?: string;
}

export const proposalHandlers: ReviewHandlers = {
  title: (p) => `Review changes in ${p.repo}`,
  meta: (p) => `Run ${p.runId} · base ${p.baseCommit.slice(0, 8)} · `,
  apply: (id, hunks) => api().proposals.apply(id, hunks),
  discard: (p) => api().proposals.discard(p.id),
  discardConfirm: 'Discard these changes? The worktree is already gone, so they cannot be recovered.',
};

export class ReviewView {
  readonly el: HTMLElement;
  private proposal: Proposal;
  private readonly selected = new Set<string>();
  private busy = false;
  onApplied: (p: Proposal) => void = () => {};

  constructor(proposal: Proposal, private readonly handlers: ReviewHandlers = proposalHandlers) {
    this.proposal = proposal;
    for (const f of proposal.files) for (const hk of f.hunks) this.selected.add(hk.id);
    this.el = h('div', { class: 'review' });
    this.render();
  }

  update(p: Proposal): void {
    this.proposal = p;
    this.render();
  }

  private get total(): number {
    return this.proposal.files.reduce((n, f) => n + f.hunks.length, 0);
  }

  private render(): void {
    const p = this.proposal;
    const pending = p.status === 'pending';
    const added = p.files.reduce((n, f) => n + f.hunks.reduce((m, x) => m + x.added, 0), 0);
    const removed = p.files.reduce((n, f) => n + f.hunks.reduce((m, x) => m + x.removed, 0), 0);
    clear(this.el);
    this.el.append(
      h(
        'div',
        { class: 'review-head' },
        h(
          'div',
          { class: 'review-title' },
          icon('review', 16),
          h('span', {}, this.handlers.title(p)),
          h('span', { class: `pill proposal-${p.status}` }, p.status.replace('-', ' ')),
        ),
        h(
          'div',
          { class: 'review-meta' },
          `${this.handlers.meta(p)}${p.files.length} file${p.files.length === 1 ? '' : 's'} · `,
          h('span', { class: 'add' }, `+${added}`),
          ' ',
          h('span', { class: 'del' }, `-${removed}`),
        ),
        pending
          ? h(
              'div',
              { class: 'review-actions' },
              h('button', { class: 'btn ghost small', onclick: () => this.selectAll(true) }, 'Select all'),
              h('button', { class: 'btn ghost small', onclick: () => this.selectAll(false) }, 'Select none'),
              h('div', { class: 'grow' }),
              h('button', { class: 'btn ghost danger small', onclick: () => void this.discard() }, this.handlers.discardLabel ?? 'Discard'),
              h(
                'button',
                { class: 'btn primary small', disabled: this.selected.size === 0 || this.busy, onclick: () => void this.apply() },
                icon('check', 12),
                `${this.handlers.applyLabel ?? 'Apply'} ${this.selected.size} of ${this.total} hunk${this.total === 1 ? '' : 's'}`,
              ),
            )
          : null,
      ),
    );
    const body = h('div', { class: 'review-body' });
    for (const f of p.files) {
      const allOn = f.hunks.every((x) => this.selected.has(x.id));
      const fileBox = h('input', { type: 'checkbox', disabled: !pending }) as HTMLInputElement;
      fileBox.checked = allOn;
      fileBox.indeterminate = !allOn && f.hunks.some((x) => this.selected.has(x.id));
      fileBox.addEventListener('change', () => {
        for (const x of f.hunks) {
          if (fileBox.checked) this.selected.add(x.id);
          else this.selected.delete(x.id);
        }
        this.render();
      });
      body.append(
        h(
          'div',
          { class: 'review-file' },
          h('label', { class: 'review-file-head' }, fileBox, h('span', { class: `file-status st-${f.status}` }, f.status[0].toUpperCase()), h('span', { class: 'mono' }, f.path)),
          ...f.hunks.map((x) => this.hunk(x, pending)),
          f.status === 'binary' ? h('div', { class: 'muted small review-binary' }, 'Binary file; applied as a whole.') : null,
        ),
      );
    }
    this.el.append(body);
  }

  private hunk(x: DiffHunk, pending: boolean): HTMLElement {
    const on = this.selected.has(x.id);
    const box = h('input', { type: 'checkbox', disabled: !pending }) as HTMLInputElement;
    box.checked = on;
    box.addEventListener('change', () => {
      if (box.checked) this.selected.add(x.id);
      else this.selected.delete(x.id);
      this.render();
    });
    const m = HUNK_RE.exec(x.header);
    let oldLn = Number(m?.[1] ?? 0);
    let newLn = Number(m?.[2] ?? 0);
    const rows = x.lines.map((line) => {
      const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : line[0] === '\\' ? 'meta' : 'ctx';
      const a = kind === 'add' || kind === 'meta' ? '' : String(oldLn++);
      const b = kind === 'del' || kind === 'meta' ? '' : String(newLn++);
      return h('div', { class: `diff-line ${kind}` }, h('span', { class: 'ln' }, a), h('span', { class: 'ln' }, b), h('span', { class: 'code' }, line.slice(1) || ' '));
    });
    return h(
      'div',
      { class: `review-hunk${on ? '' : ' off'}` },
      h('label', { class: 'hunk-head' }, box, h('span', { class: 'mono' }, x.header), h('span', { class: 'add' }, `+${x.added}`), h('span', { class: 'del' }, `-${x.removed}`)),
      h('div', { class: 'hunk-lines' }, ...rows),
    );
  }

  private selectAll(on: boolean): void {
    for (const f of this.proposal.files) for (const x of f.hunks) on ? this.selected.add(x.id) : this.selected.delete(x.id);
    this.render();
  }

  private async apply(): Promise<void> {
    this.busy = true;
    try {
      const p = await this.handlers.apply(this.proposal.id, [...this.selected]);
      toast(`Applied ${this.selected.size} hunk(s)${p.repo === 'chat' ? '' : ` to ${p.repo}`}`);
      this.update(p);
      this.onApplied(p);
    } catch (err) {
      toast((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async discard(): Promise<void> {
    if (!confirm(this.handlers.discardConfirm)) return;
    await this.handlers.discard(this.proposal);
    this.update({ ...this.proposal, status: 'discarded' });
    this.onApplied(this.proposal);
  }
}
