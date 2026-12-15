import type { ChatEvent, ChatMode, ChatStep, Mention, Proposal } from '../../shared/types';
import { api, basename, clear, h, icon, toast } from './dom';
import { renderMarkdown } from './markdown';
import { quickPick, type PickItem } from './palette';

const TOOL_ICONS: Record<string, string> = {
  read_file: 'file',
  list_dir: 'folder',
  search: 'search',
  find_symbol: 'search',
  repo_map: 'layers',
  run_command: 'terminal',
  write_file: 'save',
  edit_file: 'diff',
};

export class ChatPanel {
  readonly el: HTMLElement;
  private readonly timeline: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly chips: HTMLElement;
  private readonly sendBtn: HTMLButtonElement;
  private readonly editsBar: HTMLElement;
  private readonly modeBtns: Record<ChatMode, HTMLButtonElement>;
  private readonly working: HTMLElement;
  private sessionId = `c${Date.now().toString(36)}`;
  private mode: ChatMode = 'ask';
  private mentions: Mention[] = [];
  private running = false;
  private proposal: Proposal | null = null;
  private stepCount = 0;
  onReview: (p: Proposal, sessionId: string) => void = () => {};
  onFilesChanged: () => void = () => {};
  onEdits: (p: Proposal | null, sessionId: string) => void = () => {};
  onOpenFile: (file: string) => void = () => {};
  workspaceRoots: () => Array<{ name: string; root: string }> = () => [];

  constructor() {
    this.modeBtns = {
      ask: h('button', { class: 'seg-btn', title: 'Answers and proposed edits for review', onclick: () => this.setMode('ask') }, 'Ask'),
      agent: h('button', { class: 'seg-btn', title: 'Works in a loop: edits files and runs commands with your approval', onclick: () => this.setMode('agent') }, 'Agent'),
    };
    this.timeline = h('div', { class: 'chat-timeline' });
    this.working = h('div', { class: 'chat-working' }, h('span', { class: 'spinner' }), h('span', {}, 'Working'), h('button', { class: 'btn ghost small', onclick: () => void this.stop() }, icon('stop', 11), 'Stop'));
    this.editsBar = h('div', { class: 'chat-edits' });
    this.chips = h('div', { class: 'chat-chips' });
    this.input = h('textarea', { class: 'composer-input', rows: 3, placeholder: 'Ask about the code. Type @ to attach a file, folder or symbol.', spellcheck: 'false' });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey) {
        e.preventDefault();
        void this.send();
      } else if (e.key === '@') {
        e.preventDefault();
        void this.pickMention();
      }
    });
    this.sendBtn = h('button', { class: 'btn primary', onclick: () => void (this.running ? this.stop() : this.send()) }, icon('play', 12), 'Send');
    this.el = h(
      'section',
      { class: 'chat' },
      h(
        'div',
        { class: 'agents-header' },
        h('span', { class: 'agents-title chat-title' }, 'Assistant'),
        h('div', { class: 'chat-head-actions' }, h('div', { class: 'seg' }, this.modeBtns.ask, this.modeBtns.agent), h('button', { class: 'icon-btn', title: 'New chat', onclick: () => void this.newChat() }, icon('plus', 14))),
      ),
      this.timeline,
      this.working,
      this.editsBar,
      h(
        'div',
        { class: 'composer' },
        this.chips,
        this.input,
        h(
          'div',
          { class: 'composer-row' },
          h('button', { class: 'btn ghost small', title: 'Attach context', onclick: () => void this.pickMention() }, '@ Context'),
          h('span', { class: 'hint' }, 'Enter to send, Shift+Enter for a new line'),
          this.sendBtn,
        ),
      ),
    );
    api().chat.onEvent((e) => this.onEvent(e));
    this.setMode('ask');
    this.renderEmpty();
    this.renderState();
  }

  get id(): string {
    return this.sessionId;
  }

  setMode(m: ChatMode): void {
    this.mode = m;
    this.modeBtns.ask.classList.toggle('active', m === 'ask');
    this.modeBtns.agent.classList.toggle('active', m === 'agent');
    this.input.placeholder = m === 'ask' ? 'Ask about the code. Type @ to attach a file, folder or symbol.' : 'Describe a change. The agent edits files and runs commands until it is done.';
  }

  focus(): void {
    this.input.focus();
  }

  addMention(m: Mention): void {
    if (!this.mentions.some((x) => x.kind === m.kind && x.value === m.value)) this.mentions.push(m);
    this.renderChips();
  }

  async ask(text: string, mode: ChatMode, mentions: Mention[] = []): Promise<void> {
    if (this.running) await this.stop();
    this.setMode(mode);
    for (const m of mentions) this.addMention(m);
    this.input.value = text;
    await this.send();
  }

  private renderEmpty(): void {
    clear(this.timeline);
    this.timeline.append(
      h(
        'div',
        { class: 'chat-empty' },
        h('div', { class: 'chat-empty-title' }, 'Ask about your code or hand off a change'),
        h('div', {}, 'Ask mode answers and proposes edits you review hunk by hunk. Agent mode keeps going on its own: it reads, edits, runs commands after you approve them, and stops when the job is done.'),
        h('div', { class: 'muted small' }, 'Ctrl+L focuses the chat. Ctrl+K edits the selection in the editor.'),
      ),
    );
  }

  private async newChat(): Promise<void> {
    if (this.running) await this.stop();
    await api().chat.reset(this.sessionId);
    this.sessionId = `c${Date.now().toString(36)}`;
    this.proposal = null;
    this.stepCount = 0;
    this.mentions = [];
    this.renderChips();
    this.renderEdits();
    this.renderEmpty();
  }

  private async stop(): Promise<void> {
    await api().chat.stop(this.sessionId);
  }

  private async send(): Promise<void> {
    const text = this.input.value.trim();
    if (!text || this.running) return;
    const mentions = this.mentions;
    this.input.value = '';
    this.mentions = [];
    this.renderChips();
    try {
      await api().chat.send(this.sessionId, text, this.mode, mentions);
    } catch (err) {
      toast((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
    }
  }

  private async pickMention(): Promise<void> {
    const [files, symbols] = await Promise.all([api().files.list(), api().symbols('')]);
    const roots = this.workspaceRoots();
    const rel = (f: string) => {
      const r = roots.find((x) => f.toLowerCase().startsWith(x.root.toLowerCase()));
      return r ? `${r.name}/${f.slice(r.root.length + 1).replace(/\\/g, '/')}` : f;
    };
    const dirs = new Set<string>();
    for (const f of files) {
      const d = f.slice(0, Math.max(f.lastIndexOf('\\'), f.lastIndexOf('/')));
      if (roots.some((r) => d.toLowerCase().startsWith(r.root.toLowerCase()))) dirs.add(d);
    }
    for (const r of roots) dirs.add(r.root);
    const items: PickItem[] = [
      ...files.map((f) => ({ label: basename(f), detail: rel(f), hint: 'file', value: `file\n${f}` })),
      ...[...dirs].map((d) => ({ label: `${basename(d)}/`, detail: rel(d), hint: 'folder', value: `folder\n${d}` })),
      ...symbols.map((s) => ({ label: s.name, detail: `${s.kind} · ${rel(s.file)}:${s.line}`, hint: 'symbol', value: `symbol\n${s.name}` })),
    ];
    const picked = await quickPick({ placeholder: 'Attach a file, folder or symbol', items });
    this.input.focus();
    if (!picked) return;
    const [kind, value] = picked.split('\n') as [Mention['kind'], string];
    const label = kind === 'symbol' ? value : basename(value);
    this.addMention({ kind, value, label });
    const pos = this.input.selectionStart ?? this.input.value.length;
    this.input.value = `${this.input.value.slice(0, pos)}@${label} ${this.input.value.slice(pos)}`;
    this.input.selectionStart = this.input.selectionEnd = pos + label.length + 2;
  }

  private renderChips(): void {
    clear(this.chips);
    for (const m of this.mentions) {
      this.chips.append(
        h(
          'span',
          { class: `chip chip-${m.kind}`, title: m.value },
          icon(m.kind === 'file' ? 'file' : m.kind === 'folder' ? 'folder' : 'search', 11),
          m.label,
          h('button', { class: 'chip-x', onclick: () => { this.mentions = this.mentions.filter((x) => x !== m); this.renderChips(); } }, icon('close', 10)),
        ),
      );
    }
    this.chips.style.display = this.mentions.length ? 'flex' : 'none';
  }

  private onEvent(e: ChatEvent): void {
    if (e.sessionId !== this.sessionId) return;
    if (e.type === 'state') {
      this.running = e.running;
      this.renderState();
      if (!e.running) this.onFilesChanged();
    } else if (e.type === 'step') this.addStep(e.step);
    else {
      this.proposal = e.proposal;
      this.renderEdits();
      this.onEdits(e.proposal, this.sessionId);
      if (this.mode === 'agent') this.onFilesChanged();
    }
  }

  private renderState(): void {
    this.working.style.display = this.running ? 'flex' : 'none';
    clear(this.sendBtn);
    this.sendBtn.append(icon(this.running ? 'stop' : 'play', 12), this.running ? 'Stop' : 'Send');
    this.sendBtn.classList.toggle('danger-fill', this.running);
  }

  private addStep(s: ChatStep): void {
    if (this.stepCount++ === 0) clear(this.timeline);
    let row: HTMLElement;
    if (s.kind === 'user') row = h('div', { class: 'chat-msg user' }, s.text);
    else if (s.kind === 'assistant') row = h('div', { class: 'chat-msg assistant' }, renderMarkdown(s.text));
    else if (s.kind === 'tool' || s.kind === 'edit') {
      const detail = s.detail ? h('pre', { class: 'step-detail' }, s.detail) : null;
      if (detail) detail.style.display = 'none';
      row = h(
        'div',
        { class: `chat-step ${s.ok === false ? 'fail' : 'ok'}` },
        h(
          'div',
          { class: 'step-head', onclick: () => detail && (detail.style.display = detail.style.display === 'none' ? 'block' : 'none') },
          h('span', { class: 'step-dot' }),
          icon(TOOL_ICONS[s.tool ?? ''] ?? 'dot', 12),
          h('span', { class: 'step-text' }, s.text),
          h('span', { class: 'step-time' }, new Date(s.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })),
        ),
        detail,
      );
    } else row = h('div', { class: `chat-note ${s.kind}` }, s.text);
    this.timeline.append(row);
    this.timeline.scrollTop = this.timeline.scrollHeight;
  }

  private renderEdits(): void {
    clear(this.editsBar);
    const p = this.proposal;
    if (!p || !p.files.length || p.status !== 'pending') {
      this.editsBar.style.display = 'none';
      if (p && p.status !== 'pending') this.addStep({ id: 'x', kind: 'status', text: p.status === 'discarded' ? 'Edits rejected.' : p.status === 'applied' ? 'Edits accepted.' : 'Some hunks accepted.', time: Date.now() });
      return;
    }
    this.editsBar.style.display = 'block';
    const added = p.files.reduce((n, f) => n + f.hunks.reduce((m, x) => m + x.added, 0), 0);
    const removed = p.files.reduce((n, f) => n + f.hunks.reduce((m, x) => m + x.removed, 0), 0);
    const all = p.files.flatMap((f) => f.hunks.map((x) => x.id));
    this.editsBar.append(
      h(
        'div',
        { class: 'chat-edits-head' },
        icon('diff', 13),
        h('span', {}, `${p.files.length} file${p.files.length === 1 ? '' : 's'} ${this.mode === 'agent' ? 'changed' : 'with proposed edits'}`),
        h('span', { class: 'add' }, `+${added}`),
        h('span', { class: 'del' }, `-${removed}`),
      ),
      h('div', { class: 'chat-edit-files' }, ...p.files.map((f) => h('div', { class: 'chat-edit-file mono', onclick: () => this.onReview(p, this.sessionId) }, f.path))),
      h(
        'div',
        { class: 'chat-edits-actions' },
        h('button', { class: 'btn ghost small', onclick: () => this.onReview(p, this.sessionId) }, icon('review', 12), 'Review hunks'),
        h('div', { class: 'grow' }),
        h('button', { class: 'btn ghost danger small', onclick: () => void this.resolve([]) }, 'Reject all'),
        h('button', { class: 'btn primary small', onclick: () => void this.resolve(all) }, icon('check', 12), 'Accept all'),
      ),
    );
  }

  private async resolve(hunks: string[]): Promise<void> {
    try {
      await api().chat.apply(this.sessionId, hunks);
      this.onFilesChanged();
    } catch (err) {
      toast((err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), 'error');
    }
  }
}
