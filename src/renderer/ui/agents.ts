import type { ApprovalDecision, ApprovalRequest, LogLine, Proposal, PublicSettings, RunSnapshot, TaskSnapshot, Usage } from '../../shared/types';
import { api, clear, formatDuration, h, icon, toast } from './dom';
import { renderGraph } from './graph';

const STATUS_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
  blocked: 'Blocked',
  planning: 'Planning',
  interrupted: 'Interrupted',
};

function statusIcon(status: string): Node {
  if (status === 'running' || status === 'planning') return h('span', { class: 'spinner' });
  if (status === 'done') return icon('check', 13);
  if (status === 'failed') return icon('x', 13);
  if (status === 'cancelled' || status === 'interrupted') return icon('stop', 11);
  if (status === 'blocked') return icon('dot', 11);
  return h('span', { class: 'hollow' });
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatCost(usd: number): string {
  if (usd === 0) return '$0';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

const cleanError = (err: unknown) => (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

export class AgentsPanel {
  readonly el: HTMLElement;
  readonly logEl: HTMLElement;
  private readonly prompt: HTMLTextAreaElement;
  private readonly dryRun: HTMLInputElement;
  private readonly isolate: HTMLInputElement;
  private readonly badge: HTMLElement;
  private readonly runBox: HTMLElement;
  private readonly runs = new Map<string, RunSnapshot>();
  private readonly logs = new Map<string, LogLine[]>();
  private readonly proposals = new Map<string, Proposal>();
  private runOrder: string[] = [];
  private currentRun: string | null = null;
  private selectedTask: string | null = null;
  private scheduled = false;
  private settings: PublicSettings | null = null;
  private readonly approvals: ApprovalRequest[] = [];
  private approvalHost: HTMLElement | null = null;
  onFilesMayHaveChanged: () => void = () => {};
  onShowLog: () => void = () => {};
  onReview: (p: Proposal) => void = () => {};
  onProposal: (p: Proposal) => void = () => {};

  constructor() {
    this.prompt = h('textarea', {
      class: 'composer-input',
      rows: 2,
      placeholder: 'Describe a job for the agents, e.g. "Build every repo, then run the web tests against the API build"',
      spellcheck: 'false',
    });
    this.prompt.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void this.start();
      }
    });
    this.dryRun = h('input', { type: 'checkbox' });
    this.dryRun.addEventListener('change', async () => this.setSettings(await api().settings.update({ dryRun: this.dryRun.checked })));
    this.isolate = h('input', { type: 'checkbox' });
    this.isolate.addEventListener('change', async () => this.setSettings(await api().settings.update({ isolation: this.isolate.checked ? 'worktree' : 'none' })));
    this.badge = h('span', { class: 'badge' });
    this.runBox = h('div', { class: 'run-box' });
    this.logEl = h('div', { class: 'job-log' });
    this.el = h(
      'section',
      { class: 'agents' },
      h('div', { class: 'agents-header' }, h('span', { class: 'agents-title' }, icon('agents', 15), 'Agents'), this.badge),
      h(
        'div',
        { class: 'composer' },
        this.prompt,
        h(
          'div',
          { class: 'composer-row' },
          h('label', { class: 'toggle', title: 'Run agents in throwaway git worktrees and review their changes before applying' }, this.isolate, h('span', { class: 'track' }), 'Worktree'),
          h('label', { class: 'toggle amber', title: 'Record writes and commands without performing them' }, this.dryRun, h('span', { class: 'track' }), 'Dry run'),
          h('span', { class: 'hint' }, 'Ctrl+Enter'),
          h('button', { class: 'btn primary', onclick: () => void this.start() }, icon('play', 12), 'Run'),
        ),
      ),
      this.runBox,
    );

    api().orchestrator.onEvent((e) => {
      if (e.type === 'run') this.ingestRun(e.run);
      else if (e.type === 'log') {
        const list = this.logs.get(e.line.runId) ?? [];
        list.push(e.line);
        if (list.length > 4000) list.splice(0, list.length - 4000);
        this.logs.set(e.line.runId, list);
      } else {
        this.proposals.set(e.proposal.id, e.proposal);
        this.onProposal(e.proposal);
      }
      this.schedule();
    });
    api().approvals.onRequest((req) => {
      this.approvals.push(req);
      this.renderApprovals();
    });
    setInterval(() => {
      const run = this.current;
      if (run && (run.status === 'running' || run.status === 'planning')) this.schedule();
    }, 500);
    this.render();
  }

  async load(): Promise<void> {
    const [runs, proposals] = await Promise.all([api().orchestrator.runs(), api().proposals.list()]);
    for (const p of proposals) this.proposals.set(p.id, p);
    for (const r of runs.sort((a, b) => a.createdAt - b.createdAt)) {
      this.ingestRun(r);
      this.logs.set(r.id, await api().orchestrator.logs(r.id));
    }
    if (runs.length) this.currentRun = this.runOrder[0];
    this.schedule();
  }

  private ingestRun(run: RunSnapshot): void {
    if (!this.runs.has(run.id)) this.runOrder.unshift(run.id);
    const prev = this.runs.get(run.id);
    this.runs.set(run.id, run);
    if (!this.currentRun) this.currentRun = run.id;
    const finished = run.tasks.some((t) => t.status === 'done' && prev?.tasks.find((p) => p.id === t.id)?.status !== 'done');
    if (finished || (prev && prev.status !== run.status)) this.onFilesMayHaveChanged();
  }

  setSettings(s: PublicSettings): void {
    this.settings = s;
    this.dryRun.checked = s.dryRun;
    this.isolate.checked = s.isolation === 'worktree';
    this.badge.textContent = s.provider === 'gemini' ? `Gemini · ${s.model}` : 'Mock provider';
    this.badge.className = `badge ${s.provider}`;
    this.badge.title = s.provider === 'gemini' ? (s.hasApiKey ? 'API key stored' : 'No API key set') : 'Scripted provider for offline runs';
    this.schedule();
  }

  setPrompt(text: string): void {
    this.prompt.value = text;
    this.prompt.focus();
  }

  selectTask(id: string): void {
    this.selectedTask = id;
    this.render();
  }

  get current(): RunSnapshot | undefined {
    return this.currentRun ? this.runs.get(this.currentRun) : undefined;
  }

  async start(): Promise<void> {
    const request = this.prompt.value.trim();
    if (!request) {
      this.prompt.focus();
      return;
    }
    try {
      const id = await api().orchestrator.start(request);
      this.currentRun = id;
      this.selectedTask = 'plan';
      this.schedule();
    } catch (err) {
      toast(cleanError(err), 'error');
    }
  }

  async cancelCurrent(): Promise<void> {
    if (this.currentRun) await api().orchestrator.cancelRun(this.currentRun);
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    requestAnimationFrame(() => {
      this.scheduled = false;
      this.render();
    });
  }

  private render(): void {
    const run = this.current;
    clear(this.runBox);
    this.renderLog(run);
    if (!run) {
      this.runBox.append(
        h(
          'div',
          { class: 'run-empty' },
          h('div', { class: 'run-empty-title' }, 'No jobs yet'),
          h('p', {}, 'A planner agent splits your request into tasks. Worker agents run them in parallel across the workspace repos, optionally inside git worktrees whose changes you review hunk by hunk.'),
        ),
      );
      return;
    }

    const tasks = run.tasks.filter((t) => t.id !== 'plan');
    const done = tasks.filter((t) => t.status === 'done').length;
    const end = run.finishedAt ?? Date.now();
    const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
    const active = run.status === 'running' || run.status === 'planning';
    const canResume = !active && (run.status === 'interrupted' || run.status === 'failed' || run.status === 'cancelled') && run.tasks.some((t) => t.status !== 'done');
    const runProposals = run.proposals.map((id) => this.proposals.get(id)).filter((p): p is Proposal => Boolean(p));

    const runSelect =
      this.runOrder.length > 1
        ? h(
            'select',
            {
              class: 'run-select',
              onchange: (e: Event) => {
                this.currentRun = (e.target as HTMLSelectElement).value;
                this.selectedTask = null;
                this.render();
              },
            },
            ...this.runOrder.map((id) => {
              const r = this.runs.get(id)!;
              const opt = h('option', { value: id }, `${STATUS_LABEL[r.status]} · ${r.request.slice(0, 48)}`);
              if (id === run.id) opt.selected = true;
              return opt;
            }),
          )
        : null;

    this.runBox.append(
      h(
        'div',
        { class: 'run-header' },
        h(
          'div',
          { class: 'run-line' },
          h('span', { class: `pill status-${run.status}` }, statusIcon(run.status), STATUS_LABEL[run.status]),
          h('span', { class: 'run-meta' }, `${done}/${tasks.length} tasks · ${formatDuration(end - run.createdAt)}${run.dryRun ? ' · dry run' : ''}${run.isolation === 'worktree' ? ' · worktree' : ''}`),
          active ? h('button', { class: 'btn ghost danger small', onclick: () => void api().orchestrator.cancelRun(run.id) }, icon('stop', 11), 'Cancel') : null,
          canResume
            ? h(
                'button',
                { class: 'btn ghost small', title: 'Run the unfinished tasks again', onclick: () => void api().orchestrator.resume(run.id).catch((e) => toast(cleanError(e), 'error')) },
                icon('resume', 12),
                'Resume',
              )
            : null,
        ),
        h('div', { class: 'run-request', title: run.request }, run.request),
        h('div', { class: 'progress' }, h('div', { class: `progress-fill status-${run.status}`, style: { width: `${pct}%` } })),
        this.usageStrip(run.usage, run.model),
        runSelect,
        run.error ? h('div', { class: 'run-error' }, run.error) : null,
        run.isolation === 'worktree' && run.status === 'failed' && runProposals.length === 0
          ? h(
              'button',
              {
                class: 'btn ghost small',
                title: 'Turn whatever the agents changed so far into a reviewable diff',
                onclick: () =>
                  void api()
                    .orchestrator.finalize(run.id)
                    .then((ps) => (ps.length ? this.onReview(ps[0]) : toast('No changes in the worktrees')))
                    .catch((e) => toast(cleanError(e), 'error')),
              },
              icon('review', 12),
              'Collect changes for review',
            )
          : null,
        ...runProposals.map((p) =>
          h(
            'button',
            { class: `proposal-card status-${p.status}`, onclick: () => this.onReview(p) },
            icon('review', 14),
            h('span', { class: 'proposal-text' }, h('b', {}, p.repo), ` · ${p.files.length} file${p.files.length === 1 ? '' : 's'} changed`),
            h('span', { class: `pill proposal-${p.status}` }, p.status === 'pending' ? 'Review' : p.status.replace('-', ' ')),
          ),
        ),
      ),
    );

    this.runBox.append(
      h('div', { class: 'section-label' }, icon('graph', 13), 'Dependency graph'),
      h(
        'div',
        { class: 'graph-wrap' },
        renderGraph(run.tasks, this.selectedTask, (id) => {
          this.selectedTask = id;
          this.render();
          this.onShowLog();
        }),
      ),
      h('div', { class: 'section-label' }, 'Tasks', h('span', { class: 'muted' }, `${this.settings?.concurrency ?? '?'} parallel workers`)),
      h('div', { class: 'task-list' }, ...run.tasks.map((t) => this.taskRow(run, t))),
    );
  }

  private usageStrip(u: Usage, model: string): HTMLElement {
    const priced = Boolean(this.settings?.pricing?.[model]);
    return h(
      'div',
      { class: 'usage-strip', title: priced ? `Priced with the ${model} rates from Settings` : `No price set for ${model}; add one in Settings` },
      h('span', {}, h('b', {}, formatTokens(u.inputTokens)), ' in'),
      h('span', {}, h('b', {}, formatTokens(u.outputTokens)), ' out'),
      h('span', {}, h('b', {}, String(u.calls)), ' model calls'),
      h('span', { class: 'grow' }),
      h('span', { class: priced ? 'cost' : 'cost muted' }, priced ? formatCost(u.costUsd) : 'no price'),
    );
  }

  private renderLog(run: RunSnapshot | undefined): void {
    const scroller = this.logEl.querySelector('.log-view') as HTMLElement | null;
    const stick = !scroller || scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 30;
    clear(this.logEl);
    if (!run) {
      this.logEl.append(h('div', { class: 'log-empty pad' }, 'Logs from agent tasks appear here.'));
      return;
    }
    const sel = run.tasks.find((t) => t.id === this.selectedTask) ?? run.tasks.find((t) => t.status === 'running') ?? run.tasks[0];
    const lines = (this.logs.get(run.id) ?? []).filter((l) => l.taskId === sel.id);
    const view = h(
      'div',
      { class: 'log-view' },
      ...(lines.length
        ? lines.map((l) =>
            h('div', { class: `log-line ${l.stream}` }, h('span', { class: 'log-time' }, new Date(l.time).toLocaleTimeString([], { hour12: false })), h('span', { class: 'log-text' }, l.text)),
          )
        : [h('div', { class: 'log-empty' }, sel.status === 'queued' ? 'Waiting for dependencies.' : 'No output yet.')]),
    );
    this.logEl.append(
      h(
        'div',
        { class: 'log-head' },
        h('span', { class: `pill status-${sel.status}` }, statusIcon(sel.status), STATUS_LABEL[sel.status]),
        h('span', { class: 'log-task' }, sel.title),
        sel.repo !== '*' ? h('span', { class: 'chip' }, sel.repo) : null,
        sel.usage ? h('span', { class: 'muted small' }, `${formatTokens(sel.usage.inputTokens + sel.usage.outputTokens)} tokens · ${sel.usage.calls} calls`) : null,
        sel.summary ? h('span', { class: 'muted ellipsis log-summary', title: sel.summary }, sel.summary) : null,
        sel.error && sel.status !== 'done' ? h('span', { class: 'run-error ellipsis', title: sel.error }, sel.error) : null,
      ),
      view,
    );
    if (stick) view.scrollTop = view.scrollHeight;
  }

  private taskRow(run: RunSnapshot, t: TaskSnapshot): HTMLElement {
    const canCancel = t.id !== 'plan' && (t.status === 'queued' || t.status === 'running');
    const canRetry = t.id !== 'plan' && run.status !== 'interrupted' && (t.status === 'failed' || t.status === 'cancelled' || t.status === 'blocked');
    const dur = t.startedAt ? formatDuration((t.finishedAt ?? Date.now()) - t.startedAt) : '';
    const tokens = t.usage ? formatTokens(t.usage.inputTokens + t.usage.outputTokens) : '';
    return h(
      'div',
      {
        class: `task-row status-${t.status}${t.id === this.selectedTask ? ' selected' : ''}`,
        title: t.error ?? t.instructions,
        onclick: () => {
          this.selectedTask = t.id;
          this.render();
          this.onShowLog();
        },
      },
      h('span', { class: 'task-status' }, statusIcon(t.status)),
      h('span', { class: 'task-title' }, t.title),
      t.repo !== '*' ? h('span', { class: 'chip' }, t.repo) : h('span', { class: 'chip planner' }, 'planner'),
      t.attempts > 1 ? h('span', { class: 'muted small' }, `#${t.attempts}`) : null,
      h('span', { class: 'task-tokens', title: 'tokens used by this agent' }, tokens),
      h('span', { class: 'task-dur' }, dur),
      h(
        'span',
        { class: 'task-actions' },
        canCancel
          ? h('button', { class: 'icon-btn', title: 'Cancel task', onclick: (e: Event) => { e.stopPropagation(); void api().orchestrator.cancelTask(run.id, t.id); } }, icon('stop', 11))
          : null,
        canRetry
          ? h('button', { class: 'icon-btn', title: 'Retry task', onclick: (e: Event) => { e.stopPropagation(); void api().orchestrator.retryTask(run.id, t.id); } }, icon('retry', 13))
          : null,
      ),
    );
  }

  private renderApprovals(): void {
    if (!this.approvalHost) {
      this.approvalHost = h('div', { class: 'modal-backdrop approval-backdrop' });
      document.body.append(this.approvalHost);
    }
    const host = this.approvalHost;
    clear(host);
    const req = this.approvals[0];
    if (!req) {
      host.remove();
      this.approvalHost = null;
      return;
    }
    const respond = (d: ApprovalDecision) => {
      api().approvals.respond(req.id, d);
      this.approvals.shift();
      this.renderApprovals();
    };
    const what = req.kind === 'shell' ? 'run a shell command' : req.kind === 'write' ? 'write a file outside the workspace' : 'read a file outside the workspace';
    host.append(
      h(
        'div',
        { class: 'modal approval' },
        h('div', { class: 'modal-icon' }, icon('shield', 22)),
        h('div', { class: 'modal-title' }, 'Approval needed'),
        h('div', { class: 'modal-sub' }, 'Task ', h('b', {}, req.taskId), ` wants to ${what} in `, h('b', {}, req.repo), '.'),
        h('pre', { class: 'approval-detail' }, req.detail),
        this.approvals.length > 1 ? h('div', { class: 'muted small' }, `${this.approvals.length - 1} more waiting`) : null,
        h(
          'div',
          { class: 'modal-actions' },
          h('button', { class: 'btn ghost danger', onclick: () => respond('deny') }, 'Deny'),
          req.kind === 'shell' ? h('button', { class: 'btn ghost', onclick: () => respond('always-repo') }, `Always for ${req.repo}`) : null,
          h('button', { class: 'btn primary', onclick: () => respond('once') }, 'Allow once'),
        ),
      ),
    );
  }
}
