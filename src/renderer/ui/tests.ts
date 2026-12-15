import type { FileCoverage, TestItem, TestProject, TestResult, TestRunResult } from '../../shared/types';
import { api, basename, clear, h, icon, toast } from './dom';
import type { TestMark } from './editor';

type State = { status: TestMark['status']; message?: string; durationMs?: number; flaky?: boolean };

const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();

export function findResult(item: TestItem, results: TestResult[]): TestResult | undefined {
  const sameFile = (r: TestResult) => !r.file || norm(r.file) === norm(item.file);
  return (
    results.find((r) => r.fullName === item.fullName && sameFile(r)) ??
    results.find((r) => (r.fullName.endsWith(`::${item.fullName}`) || r.fullName.endsWith(`.${item.fullName}`) || r.fullName.endsWith(` > ${item.name}`)) && sameFile(r))
  );
}

export class TestExplorer {
  readonly el: HTMLElement;
  readonly outputEl: HTMLElement;
  private readonly tree: HTMLElement;
  private readonly summary: HTMLElement;
  private readonly output: HTMLElement;
  private projects: TestProject[] = [];
  private items: TestItem[] = [];
  private readonly state = new Map<string, State>();
  private readonly collapsed = new Set<string>();
  private readonly running = new Map<string, string>();
  private filter = '';
  private watching = false;
  private watchTimer = 0;
  private readonly watchQueue = new Set<string>();
  private readonly watchBtn: HTMLButtonElement;
  private readonly covBtn: HTMLButtonElement;
  private readonly stopBtn: HTMLButtonElement;
  private coverageOn = true;
  onCoverage: (list: FileCoverage[]) => void = () => {};
  onCoverageToggle: (on: boolean) => void = () => {};
  onWatchToggle: (on: boolean) => void = () => {};
  onWriteTests: (file: string) => void = () => {};
  onOpen: (file: string, line: number) => void = () => {};
  onMarks: (file: string, marks: TestMark[]) => void = () => {};
  onFix: (item: TestItem, message: string, command: string) => void = () => {};
  onShowOutput: () => void = () => {};
  relPath: (file: string) => string = (f) => f;

  constructor() {
    this.tree = h('div', { class: 'tree test-tree' });
    this.summary = h('div', { class: 'test-summary' });
    const filter = h('input', { class: 'input search-input', placeholder: 'Filter tests', spellcheck: 'false' });
    filter.addEventListener('input', () => {
      this.filter = filter.value.trim().toLowerCase();
      this.render();
    });
    this.watchBtn = h('button', { class: 'icon-btn', title: 'Watch mode: rerun affected tests on save (Ctrl+Alt+W)', onclick: () => this.setWatch(!this.watching, true) }, icon('watch', 13));
    this.covBtn = h('button', { class: 'icon-btn', title: 'Show coverage in the editor (Ctrl+Alt+C)', onclick: () => this.setCoverage(!this.coverageOn, true) }, icon('coverage', 13));
    this.stopBtn = h('button', { class: 'icon-btn', title: 'Stop running tests', onclick: () => this.cancelAll() }, icon('stop', 13));
    this.stopBtn.style.display = 'none';
    this.el = h(
      'div',
      { class: 'side-view' },
      h(
        'div',
        { class: 'side-header' },
        'Testing',
        h(
          'span',
          { class: 'side-actions' },
          this.stopBtn,
          this.watchBtn,
          this.covBtn,
          h('button', { class: 'icon-btn', title: 'Run all tests (Ctrl+Alt+T)', onclick: () => void this.runAll() }, icon('play', 13)),
          h('button', { class: 'icon-btn', title: 'Rediscover tests', onclick: () => void this.refresh() }, icon('refresh', 13)),
        ),
      ),
      h('div', { class: 'search-box' }, filter),
      this.summary,
      this.tree,
    );
    this.output = h('pre', { class: 'test-output' });
    this.outputEl = h('div', { class: 'test-output-host' }, this.output);
    api().tests.onOutput((runId, text) => {
      if (!this.running.has(runId)) return;
      this.output.textContent = (this.output.textContent + text).slice(-200_000);
      this.output.scrollTop = this.output.scrollHeight;
    });
  }

  get all(): TestItem[] {
    return this.items;
  }

  get isWatching(): boolean {
    return this.watching;
  }

  setWatch(on: boolean, notify = false): void {
    this.watching = on;
    this.watchBtn.classList.toggle('on', on);
    this.watchBtn.title = on ? 'Watch mode is on: affected tests rerun on save (Ctrl+Alt+W)' : 'Watch mode: rerun affected tests on save (Ctrl+Alt+W)';
    if (notify) {
      this.onWatchToggle(on);
      toast(on ? 'Watch mode on. Saving a file reruns the tests that import it.' : 'Watch mode off');
    }
    this.renderSummary();
  }

  setCoverage(on: boolean, notify = false): void {
    this.coverageOn = on;
    this.covBtn.classList.toggle('on', on);
    if (notify) this.onCoverageToggle(on);
  }

  fileSaved(file: string): void {
    if (!this.watching || !this.items.length) return;
    this.watchQueue.add(file);
    clearTimeout(this.watchTimer);
    this.watchTimer = window.setTimeout(() => void this.flushWatch(), 400);
  }

  private async flushWatch(): Promise<void> {
    if (this.running.size) {
      this.watchTimer = window.setTimeout(() => void this.flushWatch(), 500);
      return;
    }
    const saved = [...this.watchQueue];
    this.watchQueue.clear();
    const testFiles = [...new Set(this.items.map((i) => i.file))];
    const targets = new Set<string>();
    for (const f of saved) for (const t of await api().tests.affected(f, testFiles).catch(() => [])) targets.add(t);
    if (!targets.size) return;
    for (const file of targets) {
      const item = this.items.find((i) => norm(i.file) === norm(file));
      const p = item && this.projects.find((x) => this.key(x) === this.key(item));
      if (p) await this.run(p, { file });
    }
  }

  async rerunForFlakiness(id: string): Promise<void> {
    const item = this.items.find((i) => i.id === id);
    if (!item) return;
    const runId = `f${Date.now().toString(36)}`;
    this.running.set(runId, this.key(item));
    this.state.set(id, { ...this.state.get(id), status: 'running' });
    this.render();
    this.output.textContent = `Rerunning ${item.fullName} to check whether it fails every time\n`;
    this.onShowOutput();
    try {
      const r = await api().tests.rerun(runId, item);
      const runs = r.statuses.map((x) => x ?? 'not run').join(', ');
      this.state.set(id, { status: r.verdict === 'passed' ? 'passed' : 'failed', flaky: r.verdict === 'flaky', message: r.verdict === 'flaky' ? `Flaky: results changed between runs (${runs}).` : r.verdict === 'failed' ? `Failed on every run (${runs}).` : undefined });
      this.output.textContent += `\n${r.verdict === 'flaky' ? 'Flaky' : r.verdict === 'passed' ? 'Passed every time' : 'Failed every time'}: ${runs}\n`;
      toast(r.verdict === 'flaky' ? `${item.name} is flaky: ${runs}` : r.verdict === 'passed' ? `${item.name} passed on every rerun` : `${item.name} failed on every rerun, so it is a real failure`);
    } catch (err) {
      this.state.set(id, { status: 'failed', message: (err as Error).message });
      toast((err as Error).message, 'error');
    } finally {
      this.running.delete(runId);
      this.render();
      this.pushMarks();
    }
  }

  async refresh(): Promise<void> {
    clear(this.tree);
    this.tree.append(h('div', { class: 'side-empty loading' }, h('span', { class: 'spinner small' }), 'Looking for tests'));
    try {
      const { projects, items } = await api().tests.discover();
      this.projects = projects;
      this.items = items;
    } catch (err) {
      clear(this.tree);
      this.tree.append(h('div', { class: 'side-empty error' }, `Test discovery failed: ${(err as Error).message}`, h('button', { class: 'btn ghost small', onclick: () => void this.refresh() }, 'Try again')));
      return;
    }
    this.render();
    this.pushMarks();
  }

  private key(p: { framework: string; root: string }): string {
    return `${p.framework}:${norm(p.root)}`;
  }

  private itemsOf(p: TestProject): TestItem[] {
    return this.items.filter((i) => i.framework === p.framework && norm(i.root) === norm(p.root));
  }

  async runAll(): Promise<void> {
    if (!this.projects.length) await this.refresh();
    for (const p of this.projects) await this.run(p, {});
  }

  async runFile(file: string): Promise<void> {
    const item = this.items.find((i) => norm(i.file) === norm(file));
    const p = item && this.projects.find((x) => this.key(x) === this.key(item));
    if (p) await this.run(p, { file });
    else toast('No tests found in this file');
  }

  async runItem(id: string): Promise<void> {
    const item = this.items.find((i) => i.id === id);
    const p = item && this.projects.find((x) => this.key(x) === this.key(item));
    if (item && p) await this.run(p, { file: item.file, test: { fullName: item.fullName, name: item.name, segments: item.segments } });
  }

  async run(p: TestProject, scope: { file?: string; test?: { fullName: string; name: string; segments?: string[] } }): Promise<TestRunResult | null> {
    const targets = this.itemsOf(p).filter((i) => (!scope.file || norm(i.file) === norm(scope.file)) && (!scope.test || i.fullName === scope.test.fullName));
    for (const t of targets) this.state.set(t.id, { status: 'running' });
    this.render();
    this.pushMarks();
    const runId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.running.set(runId, this.key(p));
    this.output.textContent = '';
    this.onShowOutput();
    this.renderSummary();
    let res: TestRunResult | null = null;
    try {
      res = await api().tests.run(runId, p.framework, p.root, scope);
      if (res.coverage?.length) this.onCoverage(res.coverage);
      const known = this.itemsOf(p);
      const orphanFailures = res.results.filter((r) => r.status === 'failed' && !known.some((i) => findResult(i, [r])));
      for (const t of targets) {
        const r = findResult(t, res.results);
        const orphan = orphanFailures.find((f) => !f.file || norm(f.file) === norm(t.file)) ?? (orphanFailures.length && !res.results.some((x) => x.status === 'passed') ? orphanFailures[0] : undefined);
        if (r) this.state.set(t.id, { status: r.status, message: r.message, durationMs: r.durationMs });
        else if (orphan && !res.cancelled) this.state.set(t.id, { status: 'failed', message: `The test file failed before this test ran.\n${orphan.message ?? res.output.slice(-3000)}` });
        else this.state.set(t.id, { status: res.cancelled ? undefined : res.results.length || res.exitCode === 0 ? 'skipped' : 'failed', message: res.results.length ? undefined : res.output.slice(-4000) });
      }
      const failed = res.results.filter((r) => r.status === 'failed').length;
      const passed = res.results.filter((r) => r.status === 'passed').length;
      this.output.textContent += `\n${res.cancelled ? 'Cancelled.' : `${passed} passed, ${failed} failed`}  (exit ${res.exitCode})${res.coverage?.length ? `, coverage for ${res.coverage.length} files` : ''}\n`;
    } catch (err) {
      for (const t of targets) this.state.set(t.id, { status: 'failed', message: (err as Error).message });
      toast((err as Error).message, 'error');
    } finally {
      this.running.delete(runId);
    }
    this.render();
    this.pushMarks();
    return res;
  }

  cancelAll(): void {
    for (const id of this.running.keys()) api().tests.cancel(id);
  }

  private pushMarks(): void {
    const byFile = new Map<string, { file: string; marks: TestMark[] }>();
    for (const i of this.items) {
      const k = norm(i.file);
      const entry = byFile.get(k) ?? { file: i.file, marks: [] };
      entry.marks.push({ line: i.line, id: i.id, status: this.state.get(i.id)?.status });
      byFile.set(k, entry);
    }
    for (const { file, marks } of byFile.values()) this.onMarks(file, marks);
  }

  private statusIcon(s: TestMark['status']): HTMLElement {
    return h('span', { class: `test-status ${s ?? 'idle'}` }, s === 'running' ? h('span', { class: 'spinner small' }) : icon(s === 'passed' ? 'check' : s === 'failed' ? 'x' : s === 'skipped' ? 'minus' : 'dot', 12));
  }

  private aggregate(items: TestItem[]): TestMark['status'] {
    const st = items.map((i) => this.state.get(i.id)?.status);
    if (st.includes('running')) return 'running';
    if (st.includes('failed')) return 'failed';
    if (st.length && st.every((x) => x === 'passed' || x === 'skipped') && st.includes('passed')) return 'passed';
    return undefined;
  }

  private renderSummary(): void {
    const all = this.items;
    const count = (s: string) => all.filter((i) => this.state.get(i.id)?.status === s).length;
    const flaky = all.filter((i) => this.state.get(i.id)?.flaky).length;
    const parts = all.length ? [`${all.length} tests`, `${count('passed')} passed`, `${count('failed')} failed`] : [];
    if (flaky) parts.push(`${flaky} flaky`);
    if (this.running.size) parts.unshift('Running');
    if (this.watching) parts.push('watching');
    this.summary.textContent = parts.join(' · ');
    this.stopBtn.style.display = this.running.size ? '' : 'none';
  }

  private render(): void {
    clear(this.tree);
    this.renderSummary();
    if (!this.projects.length) {
      this.tree.append(h('div', { class: 'side-empty' }, 'No test framework found. Supported: Vitest, Jest, Mocha, pytest, cargo test, go test, Gradle and Maven (JUnit).'));
      return;
    }
    for (const p of this.projects) {
      const pk = this.key(p);
      const items = this.itemsOf(p).filter((i) => !this.filter || i.fullName.toLowerCase().includes(this.filter) || i.file.toLowerCase().includes(this.filter));
      const open = !this.collapsed.has(pk);
      this.tree.append(
        h(
          'div',
          { class: `tree-row root${open ? ' open' : ''}`, onclick: () => this.toggle(pk) },
          icon('chevron', 12),
          this.statusIcon(this.aggregate(items)),
          h('span', { class: 'root-name' }, `${p.repo}`),
          h('span', { class: 'test-fw' }, p.framework),
          h('div', { class: 'grow' }),
          this.rowAction('play', 'Run all in this project', () => void this.run(p, {})),
        ),
      );
      if (!open) continue;
      const files = new Map<string, TestItem[]>();
      for (const i of items) files.set(i.file, [...(files.get(i.file) ?? []), i]);
      if (!files.size) this.tree.append(h('div', { class: 'side-empty small' }, 'No tests found in this project yet.'));
      for (const [file, list] of files) {
        const fk = `${pk}|${norm(file)}`;
        const fopen = !this.collapsed.has(fk);
        this.tree.append(
          h(
            'div',
            { class: `tree-row${fopen ? ' open' : ''}`, style: { paddingLeft: '18px' }, title: this.relPath(file), onclick: () => this.toggle(fk) },
            icon('chevron', 12),
            this.statusIcon(this.aggregate(list)),
            h('span', { class: 'name' }, basename(file)),
            h('div', { class: 'grow' }),
            this.rowAction('sparkle', 'Write more tests for the code this file covers', () => this.onWriteTests(file)),
            this.rowAction('file', 'Open file', () => this.onOpen(file, 1)),
            this.rowAction('play', 'Run this file', () => void this.run(p, { file })),
          ),
        );
        if (!fopen) continue;
        for (const t of list) {
          const st = this.state.get(t.id);
          this.tree.append(
            h(
              'div',
              { class: 'tree-row test-row', style: { paddingLeft: '40px' }, title: st?.message ? st.message.slice(0, 600) : t.fullName, onclick: () => this.onOpen(t.file, t.line) },
              this.statusIcon(st?.status),
              h('span', { class: 'name' }, t.fullName),
              st?.flaky ? h('span', { class: 'test-flaky', title: st.message ?? '' }, 'flaky') : null,
              st?.durationMs !== undefined ? h('span', { class: 'test-time' }, `${st.durationMs} ms`) : null,
              h('div', { class: 'grow' }),
              st?.status === 'failed' ? this.rowAction('agents', 'Fix this failing test with the agent', () => this.onFix(t, st.message ?? '', '')) : null,
              st?.status === 'failed' || st?.flaky ? this.rowAction('refresh', 'Rerun several times to check for flakiness', () => void this.rerunForFlakiness(t.id)) : null,
              this.rowAction('play', 'Run this test', () => void this.runItem(t.id)),
            ),
          );
          if (st?.status === 'failed' && st.message) this.tree.append(h('pre', { class: 'test-message', style: { marginLeft: '40px' } }, st.message.split('\n').slice(0, 8).join('\n')));
        }
      }
    }
  }

  private rowAction(ico: string, title: string, fn: () => void): HTMLElement {
    return h('button', { class: 'row-action icon-btn', title, onclick: (e: Event) => { e.stopPropagation(); fn(); } }, icon(ico, 12));
  }

  private toggle(k: string): void {
    if (this.collapsed.has(k)) this.collapsed.delete(k);
    else this.collapsed.add(k);
    this.render();
  }

  stateOf(id: string): State | undefined {
    return this.state.get(id);
  }
}
