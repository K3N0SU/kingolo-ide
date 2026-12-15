import type { AuditEntry } from '../../shared/types';
import { api, basename, clear, h } from './dom';

export class AuditView {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private entries: AuditEntry[] = [];

  constructor() {
    this.body = h('div', { class: 'audit-body' });
    this.el = h(
      'div',
      { class: 'audit' },
      h('div', { class: 'audit-row head' }, h('span', {}, 'Time'), h('span', {}, 'Task'), h('span', {}, 'Action'), h('span', {}, 'Repo'), h('span', {}, 'Detail'), h('span', {}, 'Result')),
      this.body,
    );
    void api().audit.list().then((list) => {
      this.entries = list;
      this.render();
    });
    api().audit.onEntry((e) => {
      this.entries.push(e);
      this.render();
    });
  }

  get count(): number {
    return this.entries.length;
  }

  private render(): void {
    clear(this.body);
    for (const e of [...this.entries].reverse().slice(0, 400)) {
      const detail = /[\\/]/.test(e.detail) && !e.detail.includes(' ') ? basename(e.detail) : e.detail;
      this.body.append(
        h(
          'div',
          { class: 'audit-row', title: `${e.detail}${e.note ? '\n' + e.note : ''}` },
          h('span', { class: 'muted' }, new Date(e.time).toLocaleTimeString([], { hour12: false })),
          h('span', {}, e.taskId),
          h('span', { class: 'mono' }, e.action),
          h('span', {}, e.repo),
          h('span', { class: 'mono ellipsis' }, detail, e.note ? h('span', { class: 'muted' }, `  ${e.note}`) : null),
          h('span', { class: `decision ${e.decision}` }, e.decision),
        ),
      );
    }
  }
}
