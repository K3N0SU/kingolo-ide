import './debug.css';
import type { DebugEvent, DebugFrameInfo } from '../../shared/api';
import { api, basename, clear, h, icon, toast } from './dom';
import { BreakpointStore, History, cleanErrorMessage, valueKind, type Breakpoint } from './debugState';

export type DebugState = 'idle' | 'running' | 'paused';
export type DebugAction = 'continue' | 'pause' | 'stepOver' | 'stepInto' | 'stepOut' | 'stop';
export type ExceptionMode = 'none' | 'uncaught' | 'all';
export type DebugBreakpoint = Breakpoint;

const BREAKPOINTS_KEY = 'kingolo.breakpoints';
const WATCH_KEY = 'kingolo.debugWatches';
const EXCEPTIONS_KEY = 'kingolo.debugExceptions';
const SECTIONS_KEY = 'kingolo.debugSections';
const CONSOLE_LIMIT = 4000;

interface ValueNode {
  name: string;
  value: string;
  type: string;
  variablesRef?: string;
}

interface Watch {
  id: number;
  expr: string;
  result?: ValueNode;
  error?: string;
}

interface Section {
  root: HTMLElement;
  body: HTMLElement;
  count: HTMLElement;
}

const readJson = <T>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
};

const writeStorage = (key: string, value: string): void => {
  try {
    localStorage.setItem(key, value);
  } catch {
  }
};

const dirname = (p: string): string => {
  const parts = p.split(/[\\/]/);
  parts.pop();
  return parts.join(p.includes('\\') ? '\\' : '/');
};

export class DebugView {
  readonly el: HTMLElement;
  readonly consoleEl: HTMLElement;

  onReveal: (file: string, line: number) => void = () => {};
  onPickProgram: () => void = () => {};
  onBreakpointsChanged: (file: string) => void = () => {};
  onPausedChanged: (loc: { file: string; line: number } | null) => void = () => {};
  onShowConsole: () => void = () => {};
  onStateChanged: (s: DebugState) => void = () => {};

  private readonly store: BreakpointStore;
  private readonly listeners = new Set<() => void>();
  private _state: DebugState = 'idle';
  private starting = false;
  private program: string | null = null;
  private error: string | null = null;
  private exitCode: number | null | undefined = undefined;
  private frames: DebugFrameInfo[] = [];
  private selected = 0;
  private stopReason = '';
  private stopDescription = '';
  private gen = 0;
  private exceptionMode: ExceptionMode;
  private watches: Watch[];
  private watchSeq = 0;
  private readonly expanded = new Set<string>();
  private readonly seenScopes = new Set<string>();
  private readonly syncSeq = new Map<string, number>();
  private readonly syncTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly history = new History(200);
  private stopTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly buttons: Record<'start' | 'pause' | 'stepOver' | 'stepInto' | 'stepOut' | 'stop', HTMLButtonElement>;
  private readonly status: HTMLElement;
  private readonly programName: HTMLElement;
  private readonly programDir: HTMLElement;
  private readonly exceptionSelect: HTMLSelectElement;
  private readonly sections: Record<'variables' | 'watch' | 'stack' | 'breakpoints', Section>;
  private readonly log: HTMLElement;
  private readonly consoleInput: HTMLInputElement;
  private consoleEmpty: HTMLElement | null;

  constructor() {
    this.store = BreakpointStore.deserialize(readStorage(BREAKPOINTS_KEY), isCaseInsensitive());
    const savedExc = readStorage(EXCEPTIONS_KEY);
    this.exceptionMode = savedExc === 'none' || savedExc === 'all' ? savedExc : 'uncaught';
    this.watches = readJson<string[]>(WATCH_KEY, [])
      .filter((x) => typeof x === 'string' && x.trim())
      .map((expr) => ({ id: ++this.watchSeq, expr }));

    const btn = (name: string, title: string, run: () => void) => h('button', { class: 'icon-btn dbg-tool', title, 'aria-label': title, onclick: run }, icon(name, 14)) as HTMLButtonElement;
    this.buttons = {
      start: btn('play', 'Start debugging (F5)', () => void this.control('continue')),
      pause: btn('pause', 'Pause (F6)', () => void this.control('pause')),
      stepOver: btn('stepOver', 'Step over (F10)', () => void this.control('stepOver')),
      stepInto: btn('stepInto', 'Step into (F11)', () => void this.control('stepInto')),
      stepOut: btn('stepOut', 'Step out (Shift+F11)', () => void this.control('stepOut')),
      stop: btn('stop', 'Stop (Shift+F5)', () => void this.control('stop')),
    };
    this.buttons.start.classList.add('dbg-tool-start');
    this.buttons.stop.classList.add('dbg-tool-stop');

    this.programName = h('span', { class: 'dbg-program-name' });
    this.programDir = h('span', { class: 'dbg-program-dir' });
    this.exceptionSelect = h(
      'select',
      { class: 'input dbg-select', title: 'Pause when an exception is thrown' },
      h('option', { value: 'none' }, 'None'),
      h('option', { value: 'uncaught' }, 'Uncaught'),
      h('option', { value: 'all' }, 'All'),
    );
    this.exceptionSelect.value = this.exceptionMode;
    this.exceptionSelect.addEventListener('change', () => void this.setExceptionMode(this.exceptionSelect.value as ExceptionMode));
    this.status = h('div', { class: 'dbg-status' });

    const openState = readJson<Record<string, boolean>>(SECTIONS_KEY, {});
    const addWatchBtn = h('button', { class: 'icon-btn', title: 'Add expression', onclick: (e: Event) => { e.stopPropagation(); this.addWatch(); } }, icon('plus', 13));
    const refreshWatchBtn = h('button', { class: 'icon-btn', title: 'Evaluate again', onclick: (e: Event) => { e.stopPropagation(); void this.evaluateWatches(); } }, icon('refresh', 13));
    const removeAllBtn = h('button', { class: 'icon-btn', title: 'Remove all breakpoints', onclick: (e: Event) => { e.stopPropagation(); this.removeAllBreakpoints(); } }, icon('trash', 13));
    this.sections = {
      variables: this.section('variables', 'Variables', openState.variables ?? true, []),
      watch: this.section('watch', 'Watch', openState.watch ?? true, [addWatchBtn, refreshWatchBtn]),
      stack: this.section('stack', 'Call stack', openState.stack ?? true, []),
      breakpoints: this.section('breakpoints', 'Breakpoints', openState.breakpoints ?? true, [removeAllBtn]),
    };

    this.el = h(
      'div',
      { class: 'side-view dbg-view' },
      h('div', { class: 'side-header' }, 'Run and debug'),
      h(
        'div',
        { class: 'dbg-toolbar' },
        this.buttons.start,
        this.buttons.pause,
        h('span', { class: 'dbg-tool-sep' }),
        this.buttons.stepOver,
        this.buttons.stepInto,
        this.buttons.stepOut,
        h('span', { class: 'dbg-tool-sep' }),
        this.buttons.stop,
      ),
      h(
        'div',
        { class: 'dbg-program' },
        h('span', { class: 'dbg-program-icon' }, icon('file', 13)),
        h('span', { class: 'dbg-program-text' }, this.programName, this.programDir),
        h('button', { class: 'btn ghost small', title: 'Choose the file to run', onclick: () => this.onPickProgram() }, 'Choose…'),
      ),
      h('label', { class: 'dbg-exceptions' }, h('span', { class: 'dbg-exceptions-label' }, 'Pause on exceptions'), this.exceptionSelect),
      this.status,
      h('div', { class: 'dbg-sections' }, this.sections.variables.root, this.sections.watch.root, this.sections.stack.root, this.sections.breakpoints.root),
    );

    this.log = h('div', { class: 'dbg-console-log' });
    this.consoleEmpty = h('div', { class: 'dbg-console-empty' }, 'Program output and evaluated expressions appear here.');
    this.log.append(this.consoleEmpty);
    this.consoleInput = h('input', { class: 'dbg-console-input', placeholder: 'Evaluate an expression', spellcheck: 'false', 'aria-label': 'Evaluate an expression' });
    this.consoleInput.addEventListener('keydown', (e) => this.onConsoleKey(e));
    this.consoleEl = h(
      'div',
      { class: 'dbg-console' },
      h('button', { class: 'icon-btn dbg-console-clear', title: 'Clear console', onclick: () => this.clearConsole() }, icon('trash', 13)),
      this.log,
      h('div', { class: 'dbg-console-prompt' }, h('span', { class: 'dbg-console-caret' }, '›'), this.consoleInput),
    );

    api().debug.onEvent((e) => this.handleEvent(e));
    window.addEventListener(
      'keydown',
      (e) => {
        if (this.handleKey(e)) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true,
    );

    this.renderProgram();
    this.renderAll();
    void this.syncAll();
  }

  get state(): DebugState {
    return this._state;
  }

  get pausedAt(): { file: string; line: number } | null {
    if (this._state !== 'paused') return null;
    const f = this.frames[this.selected];
    return f?.file ? { file: f.file, line: f.line } : null;
  }

  get currentProgram(): string | null {
    return this.program;
  }

  get isStarting(): boolean {
    return this.starting;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setProgram(file: string | null): void {
    this.program = file;
    this.renderProgram();
  }

  async start(program?: string): Promise<void> {
    const target = program ?? this.program;
    if (!target) {
      toast('Open a JavaScript file to debug, or choose one with "Choose…"');
      return;
    }
    if (program) this.setProgram(program);
    if (this.starting) return;
    this.error = null;
    this.exitCode = undefined;
    this.starting = true;
    this.frames = [];
    this.store.resetVerified();
    this.setState('running', true);
    this.onShowConsole();
    this.appendConsole(`Starting ${basename(target)}\n`, 'info');
    try {
      await this.syncAll();
      await api().debug.launch(target, { stopOnEntry: false });
    } catch (err) {
      const msg = cleanErrorMessage(err);
      this.starting = false;
      this.error = msg;
      this.setState('idle', true);
      this.appendConsole(`Could not start: ${msg}\n`, 'stderr');
      toast(`Could not start the debugger: ${msg}`, 'error');
      return;
    }
    if (this.starting) {
      this.starting = false;
      this.renderStatus();
      this.emitChange();
    }
  }

  async control(action: DebugAction): Promise<void> {
    if (action === 'continue' && this._state === 'idle') {
      await this.start();
      return;
    }
    if (this._state === 'idle') return;
    if (action === 'pause' && this._state !== 'running') return;
    if ((action === 'continue' || action === 'stepOver' || action === 'stepInto' || action === 'stepOut') && this._state !== 'paused') return;
    try {
      await api().debug.control(action);
      if (action === 'stop') {
        if (this.stopTimer) clearTimeout(this.stopTimer);
        this.stopTimer = setTimeout(() => {
          this.stopTimer = null;
          if (this._state !== 'idle') this.finishSession(null);
        }, 2000);
      }
    } catch (err) {
      const msg = cleanErrorMessage(err);
      if (/no debug session/i.test(msg)) this.finishSession(null);
      else toast(msg, 'error');
    }
  }

  handleKey(e: KeyboardEvent): boolean {
    if (e.ctrlKey || e.altKey || e.metaKey) return false;
    switch (e.key) {
      case 'F5':
        if (e.shiftKey) {
          if (this._state === 'idle') return false;
          void this.control('stop');
          return true;
        }
        if (this._state === 'running') return true;
        void this.control('continue');
        return true;
      case 'F6':
        if (e.shiftKey || this._state !== 'running') return false;
        void this.control('pause');
        return true;
      case 'F10':
        if (e.shiftKey || this._state !== 'paused') return false;
        void this.control('stepOver');
        return true;
      case 'F11':
        if (this._state !== 'paused') return false;
        void this.control(e.shiftKey ? 'stepOut' : 'stepInto');
        return true;
      default:
        return false;
    }
  }

  breakpointsFor(file: string): Breakpoint[] {
    return this.store.list(file);
  }

  toggleBreakpoint(file: string, line: number): void {
    this.store.toggle(file, line);
    this.breakpointsEdited(file);
  }

  setCondition(file: string, line: number, condition: string): void {
    this.store.setCondition(file, line, condition);
    this.breakpointsEdited(file);
  }

  setLogMessage(file: string, line: number, message: string): void {
    this.store.setLogMessage(file, line, message);
    this.breakpointsEdited(file);
  }

  setBreakpointEnabled(file: string, line: number, enabled: boolean): void {
    if (this.store.setEnabled(file, line, enabled)) this.breakpointsEdited(file);
  }

  removeBreakpoint(file: string, line: number): void {
    if (this.store.remove(file, line)) this.breakpointsEdited(file);
  }

  removeAllBreakpoints(): void {
    const files = this.store.removeAll();
    if (!files.length) return;
    this.save();
    this.renderBreakpoints();
    for (const f of files) {
      this.onBreakpointsChanged(f);
      void this.sync(f);
    }
    this.emitChange();
  }

  relocateBreakpoints(file: string, moves: Array<{ from: number; to: number }>): void {
    if (!this.store.relocate(file, moves)) return;
    this.save();
    this.renderBreakpoints();
    this.onBreakpointsChanged(file);
    this.emitChange();
    const key = file.toLowerCase();
    const old = this.syncTimers.get(key);
    if (old) clearTimeout(old);
    this.syncTimers.set(
      key,
      setTimeout(() => {
        this.syncTimers.delete(key);
        void this.sync(file);
      }, 400),
    );
  }

  private breakpointsEdited(file: string): void {
    this.save();
    this.renderBreakpoints();
    this.onBreakpointsChanged(file);
    this.emitChange();
    void this.sync(file);
  }

  private save(): void {
    writeStorage(BREAKPOINTS_KEY, this.store.serialize());
  }

  private async sync(file: string): Promise<void> {
    const path = this.store.pathFor(file);
    const key = path.toLowerCase();
    const seq = (this.syncSeq.get(key) ?? 0) + 1;
    this.syncSeq.set(key, seq);
    const specs = this.store.specs(path);
    try {
      const results = await api().debug.setBreakpoints(path, specs);
      if (this.syncSeq.get(key) !== seq || this._state === 'idle' || this.starting) return;
      this.store.applyVerified(path, specs, results);
      this.save();
      this.renderBreakpoints();
      this.onBreakpointsChanged(path);
      this.emitChange();
    } catch (err) {
      if (this._state !== 'idle') toast(`Could not update breakpoints: ${cleanErrorMessage(err)}`, 'error');
    }
  }

  private async syncAll(): Promise<void> {
    await Promise.all(this.store.filePaths().map((f) => this.sync(f)));
  }

  private async setExceptionMode(mode: ExceptionMode): Promise<void> {
    this.exceptionMode = mode;
    writeStorage(EXCEPTIONS_KEY, mode);
    if (this._state === 'idle' || this.starting) return;
    try {
      await api().debug.exceptions(mode);
    } catch (err) {
      toast(`Could not change exception setting: ${cleanErrorMessage(err)}`, 'error');
    }
  }

  private handleEvent(e: DebugEvent): void {
    switch (e.type) {
      case 'started': {
        this.starting = false;
        this.error = null;
        for (const [file, results] of Object.entries(e.breakpoints)) this.store.applyVerified(file, this.store.specs(file), results);
        this.save();
        if (this._state === 'idle') this._state = 'running';
        this.renderAll();
        for (const f of this.store.filePaths()) this.onBreakpointsChanged(f);
        this.onStateChanged(this._state);
        this.emitChange();
        if (this.exceptionMode !== 'uncaught') void api().debug.exceptions(this.exceptionMode).catch(() => undefined);
        break;
      }
      case 'stopped': {
        this.starting = false;
        this.frames = e.frames;
        this.stopReason = e.reason;
        this.stopDescription = e.description ?? '';
        this.setState('paused', false);
        const first = e.frames.findIndex((f) => f.file);
        this.selectFrame(first < 0 ? 0 : first, true);
        break;
      }
      case 'continued': {
        this.frames = [];
        this.selected = 0;
        this.gen++;
        this.setState('running', true);
        this.onPausedChanged(null);
        break;
      }
      case 'output':
        this.appendConsole(e.text, e.category);
        break;
      case 'exited':
        this.appendConsole(`Process exited${e.code === null ? '' : ` with code ${e.code}`}\n`, e.code ? 'stderr' : 'info');
        this.finishSession(e.code);
        break;
    }
  }

  private finishSession(code: number | null): void {
    if (this.stopTimer) {
      clearTimeout(this.stopTimer);
      this.stopTimer = null;
    }
    const wasPaused = this._state === 'paused';
    this.starting = false;
    this.exitCode = code;
    this.frames = [];
    this.selected = 0;
    this.gen++;
    this.store.resetVerified();
    this.setState('idle', true);
    for (const f of this.store.filePaths()) this.onBreakpointsChanged(f);
    if (wasPaused) this.onPausedChanged(null);
  }

  private setState(s: DebugState, render: boolean): void {
    const changed = s !== this._state;
    this._state = s;
    if (render) this.renderAll();
    else {
      this.updateToolbar();
      this.renderStatus();
    }
    if (changed) this.onStateChanged(s);
    this.emitChange();
  }

  private emitChange(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
      }
    }
  }

  private selectFrame(index: number, reveal: boolean): void {
    this.selected = index;
    this.gen++;
    this.renderStack();
    void this.loadVariables();
    void this.evaluateWatches();
    const loc = this.pausedAt;
    this.onPausedChanged(loc);
    this.emitChange();
    if (loc && reveal) this.onReveal(loc.file, loc.line);
  }

  private section(id: string, title: string, open: boolean, actions: HTMLElement[]): Section {
    const body = h('div', { class: 'dbg-section-body' });
    const count = h('span', { class: 'dbg-count' });
    const root = h('div', { class: `dbg-section${open ? ' open' : ''}` });
    const head = h(
      'div',
      { class: 'dbg-section-head', role: 'button', tabindex: '0', 'aria-expanded': String(open) },
      h('span', { class: 'chev' }, icon('chevron', 12)),
      h('span', { class: 'dbg-section-title' }, title),
      count,
      h('span', { class: 'dbg-section-actions' }, ...actions),
    );
    const toggle = () => {
      const nowOpen = !root.classList.contains('open');
      root.classList.toggle('open', nowOpen);
      head.setAttribute('aria-expanded', String(nowOpen));
      const saved = readJson<Record<string, boolean>>(SECTIONS_KEY, {});
      saved[id] = nowOpen;
      writeStorage(SECTIONS_KEY, JSON.stringify(saved));
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggle();
      }
    });
    root.append(head, body);
    return { root, body, count };
  }

  private renderAll(): void {
    this.updateToolbar();
    this.renderStatus();
    this.renderStack();
    this.renderVariablesPlaceholder();
    this.renderWatches();
    this.renderBreakpoints();
  }

  private updateToolbar(): void {
    const s = this._state;
    const b = this.buttons;
    const startTitle = s === 'paused' ? 'Continue (F5)' : 'Start debugging (F5)';
    b.start.title = startTitle;
    b.start.setAttribute('aria-label', startTitle);
    b.start.disabled = s === 'running' || this.starting;
    b.pause.disabled = s !== 'running' || this.starting;
    b.stepOver.disabled = s !== 'paused';
    b.stepInto.disabled = s !== 'paused';
    b.stepOut.disabled = s !== 'paused';
    b.stop.disabled = s === 'idle';
    this.el?.setAttribute('data-state', s);
  }

  private renderProgram(): void {
    if (this.program) {
      this.programName.textContent = basename(this.program);
      this.programDir.textContent = dirname(this.program);
      this.programName.parentElement?.setAttribute('title', this.program);
      this.programName.classList.remove('none');
    } else {
      this.programName.textContent = 'No file selected';
      this.programDir.textContent = '';
      this.programName.parentElement?.removeAttribute('title');
      this.programName.classList.add('none');
    }
  }

  private renderStatus(): void {
    const el = this.status;
    clear(el);
    el.className = 'dbg-status';
    if (this.starting) {
      el.classList.add('starting');
      el.append(h('span', { class: 'spinner small' }), h('span', {}, 'Starting node…'));
      return;
    }
    if (this.error) {
      el.classList.add('error');
      el.append(h('span', { class: 'dbg-status-icon' }, icon('warning', 13)), h('span', { class: 'dbg-status-text' }, this.error));
      return;
    }
    if (this._state === 'running') {
      el.classList.add('running');
      el.append(h('span', { class: 'dbg-pulse' }), h('span', {}, 'Running'));
      return;
    }
    if (this._state === 'paused') {
      el.classList.add('paused');
      el.append(h('span', { class: 'dbg-status-icon' }, icon('pause', 12)), h('span', { class: 'dbg-status-text' }, this.pauseText()));
      return;
    }
    if (this.exitCode !== undefined) {
      el.classList.add('exited');
      el.append(h('span', {}, this.exitCode === null ? 'Program stopped. Press F5 to run it again.' : `Program exited with code ${this.exitCode}. Press F5 to run it again.`));
      return;
    }
    el.classList.add('hint');
    el.append(h('span', {}, 'Set breakpoints in the gutter, then press F5 to debug the current file.'));
  }

  private pauseText(): string {
    switch (this.stopReason) {
      case 'breakpoint':
        return 'Paused on breakpoint';
      case 'exception':
        return this.stopDescription ? `Paused on exception: ${this.stopDescription.split('\n')[0]}` : 'Paused on exception';
      case 'step':
        return 'Paused after step';
      case 'entry':
        return 'Paused on entry';
      case 'pause':
        return 'Paused';
      default:
        return this.stopReason ? `Paused (${this.stopReason})` : 'Paused';
    }
  }

  private notPausedText(what: string): string {
    if (this.starting) return 'Starting…';
    if (this._state === 'running') return `Running. Pause or hit a breakpoint to see ${what}.`;
    return `Not running. Start debugging to see ${what}.`;
  }

  private renderStack(): void {
    const { body, count } = this.sections.stack;
    clear(body);
    count.textContent = this._state === 'paused' && this.frames.length ? String(this.frames.length) : '';
    if (this._state !== 'paused') {
      body.append(h('div', { class: 'dbg-empty' }, this.notPausedText('the call stack')));
      return;
    }
    if (!this.frames.length) {
      body.append(h('div', { class: 'dbg-empty' }, 'No frames reported.'));
      return;
    }
    this.frames.forEach((f, i) => {
      const loc = f.file ? `${basename(f.file)}:${f.line}` : 'internal';
      const row = h(
        'div',
        {
          class: `tree-row dbg-frame${i === this.selected ? ' selected' : ''}${f.file ? '' : ' internal'}`,
          title: f.file ? `${f.file}:${f.line}:${f.column}` : 'No source available',
          onclick: () => this.selectFrame(i, true),
        },
        h('span', { class: 'dbg-frame-marker' }, i === 0 ? icon('play', 10) : null),
        h('span', { class: 'name dbg-frame-name' }, f.name),
        h('span', { class: 'dbg-frame-loc' }, loc),
      );
      body.append(row);
    });
  }

  private renderVariablesPlaceholder(): void {
    if (this._state === 'paused') return;
    const { body } = this.sections.variables;
    clear(body);
    body.append(h('div', { class: 'dbg-empty' }, this.notPausedText('variables')));
  }

  private async loadVariables(): Promise<void> {
    const { body } = this.sections.variables;
    const gen = this.gen;
    const frame = this.frames[this.selected];
    clear(body);
    if (!frame) {
      body.append(h('div', { class: 'dbg-empty' }, 'No frame selected.'));
      return;
    }
    body.append(this.loadingRow(0));
    try {
      const scopes = await api().debug.scopes(frame.id);
      if (gen !== this.gen) return;
      clear(body);
      if (!scopes.length) {
        body.append(h('div', { class: 'dbg-empty' }, 'No scopes in this frame.'));
        return;
      }
      for (const s of scopes) {
        const path = `scope:${s.name}`;
        if (!this.seenScopes.has(s.name)) {
          this.seenScopes.add(s.name);
          if (s.type !== 'global') this.expanded.add(path);
        }
        this.renderNode(body, { name: s.name, value: '', type: 'scope', variablesRef: s.variablesRef }, 0, path, gen, true);
      }
    } catch (err) {
      if (gen !== this.gen) return;
      clear(body);
      body.append(this.errorRow(`Could not read variables: ${cleanErrorMessage(err)}`, 0));
    }
  }

  private loadingRow(depth: number): HTMLElement {
    return h('div', { class: 'dbg-loading', style: { paddingLeft: `${12 + depth * 12}px` } }, h('span', { class: 'spinner small' }), 'Loading…');
  }

  private errorRow(text: string, depth: number): HTMLElement {
    return h('div', { class: 'dbg-error-row', style: { paddingLeft: `${12 + depth * 12}px` } }, text);
  }

  private valueEl(v: { value: string; type: string }): HTMLElement {
    return h('span', { class: `dbg-val dbg-val-${valueKind(v.type, v.value)}`, title: v.value }, v.value);
  }

  private renderNode(container: HTMLElement, v: ValueNode, depth: number, path: string, gen: number, isScope = false, extra?: HTMLElement): HTMLElement {
    const expandable = Boolean(v.variablesRef);
    const open = expandable && this.expanded.has(path);
    const children = h('div', { class: 'dbg-children' });
    const row = h(
      'div',
      { class: `tree-row dbg-var${isScope ? ' dbg-scope' : ''}${open ? ' open' : ''}`, style: { paddingLeft: `${6 + depth * 12}px` } },
      h('span', { class: 'chev' }, expandable ? icon('chevron', 11) : null),
      v.name ? h('span', { class: 'dbg-var-name' }, v.name) : null,
      !isScope && v.name ? h('span', { class: 'dbg-var-sep' }, ':') : null,
      isScope ? null : this.valueEl(v),
      extra ?? null,
    );
    if (expandable) {
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).closest('.dbg-row-action')) return;
        const nowOpen = !this.expanded.has(path);
        if (nowOpen) this.expanded.add(path);
        else this.expanded.delete(path);
        row.classList.toggle('open', nowOpen);
        clear(children);
        if (nowOpen) void this.loadChildren(children, v.variablesRef!, depth + 1, path, this.gen);
      });
    }
    container.append(row, children);
    if (open) void this.loadChildren(children, v.variablesRef!, depth + 1, path, gen);
    return row;
  }

  private async loadChildren(container: HTMLElement, ref: string, depth: number, path: string, gen: number): Promise<void> {
    clear(container);
    container.append(this.loadingRow(depth));
    try {
      const vars = await api().debug.variables(ref);
      if (gen !== this.gen) return;
      clear(container);
      if (!vars.length) {
        container.append(h('div', { class: 'dbg-empty dbg-empty-inline', style: { paddingLeft: `${20 + depth * 12}px` } }, 'No properties'));
        return;
      }
      for (const v of vars) this.renderNode(container, v, depth, `${path}/${v.name}`, gen);
    } catch (err) {
      if (gen !== this.gen) return;
      clear(container);
      container.append(this.errorRow(cleanErrorMessage(err), depth));
    }
  }

  private saveWatches(): void {
    writeStorage(WATCH_KEY, JSON.stringify(this.watches.map((w) => w.expr)));
  }

  private addWatch(): void {
    const sec = this.sections.watch;
    if (!sec.root.classList.contains('open')) sec.root.classList.add('open');
    this.renderWatches();
    const input = this.watchInput('', (expr) => {
      if (expr) {
        const w: Watch = { id: ++this.watchSeq, expr };
        this.watches.push(w);
        this.saveWatches();
        void this.evaluateWatch(w, this.gen).then(() => this.renderWatches());
      }
      this.renderWatches();
    });
    const empty = sec.body.querySelector('.dbg-empty');
    empty?.remove();
    sec.body.append(input);
    input.focus();
  }

  private watchInput(initial: string, commit: (expr: string) => void): HTMLInputElement {
    const input = h('input', { class: 'dbg-inline-input', value: initial, placeholder: 'Expression to watch', spellcheck: 'false' });
    let done = false;
    const finish = (save: boolean) => {
      if (done) return;
      done = true;
      if (save) commit(input.value.trim());
      else this.renderWatches();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') finish(true);
      else if (e.key === 'Escape') finish(false);
    });
    input.addEventListener('blur', () => finish(true));
    return input;
  }

  private editWatch(w: Watch, row: HTMLElement): void {
    const input = this.watchInput(w.expr, (expr) => {
      if (!expr) {
        this.watches = this.watches.filter((x) => x.id !== w.id);
      } else if (expr !== w.expr) {
        w.expr = expr;
        w.result = undefined;
        w.error = undefined;
        void this.evaluateWatch(w, this.gen).then(() => this.renderWatches());
      }
      this.saveWatches();
      this.renderWatches();
    });
    row.replaceWith(input);
    input.focus();
    input.select();
  }

  private renderWatches(): void {
    const { body, count } = this.sections.watch;
    clear(body);
    count.textContent = this.watches.length ? String(this.watches.length) : '';
    if (!this.watches.length) {
      body.append(h('div', { class: 'dbg-empty' }, 'No expressions. Use + to watch one.'));
      return;
    }
    const gen = this.gen;
    for (const w of this.watches) {
      const remove = h(
        'button',
        {
          class: 'icon-btn row-action dbg-row-action',
          title: 'Remove expression',
          onclick: (e: Event) => {
            e.stopPropagation();
            this.watches = this.watches.filter((x) => x.id !== w.id);
            this.saveWatches();
            this.renderWatches();
          },
        },
        icon('close', 12),
      );
      let row: HTMLElement;
      if (this._state === 'paused' && w.result) {
        row = this.renderNode(body, { ...w.result, name: w.expr }, 0, `watch:${w.id}`, gen, false, remove);
      } else {
        const valueText = w.error ?? (this._state === 'paused' ? 'evaluating…' : 'not available');
        row = h(
          'div',
          { class: 'tree-row dbg-var', style: { paddingLeft: '6px' } },
          h('span', { class: 'chev' }),
          h('span', { class: 'dbg-var-name' }, w.expr),
          h('span', { class: 'dbg-var-sep' }, ':'),
          h('span', { class: w.error ? 'dbg-val dbg-val-error' : 'dbg-val dbg-val-na', title: valueText }, valueText),
          remove,
        );
        body.append(row, h('div', { class: 'dbg-children' }));
      }
      row.classList.add('dbg-watch');
      row.title = 'Double-click to edit';
      row.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        this.editWatch(w, row);
      });
    }
  }

  private async evaluateWatch(w: Watch, gen: number): Promise<void> {
    const frame = this._state === 'paused' ? this.frames[this.selected] : undefined;
    if (!frame) {
      w.result = undefined;
      w.error = undefined;
      return;
    }
    try {
      const r = await api().debug.evaluate(w.expr, frame.id);
      if (gen !== this.gen) return;
      w.result = { name: w.expr, ...r };
      w.error = undefined;
    } catch (err) {
      if (gen !== this.gen) return;
      w.result = undefined;
      w.error = cleanErrorMessage(err);
    }
  }

  private async evaluateWatches(): Promise<void> {
    const gen = this.gen;
    for (const w of this.watches) {
      w.result = undefined;
      w.error = undefined;
    }
    this.renderWatches();
    if (this._state !== 'paused' || !this.watches.length) return;
    await Promise.all(this.watches.map((w) => this.evaluateWatch(w, gen)));
    if (gen === this.gen) this.renderWatches();
  }

  private renderBreakpoints(): void {
    const { body, count } = this.sections.breakpoints;
    clear(body);
    const all = this.store.all();
    count.textContent = all.length ? String(all.length) : '';
    if (!all.length) {
      body.append(h('div', { class: 'dbg-empty' }, 'No breakpoints. Click left of a line number, or press F9 in the editor.'));
      return;
    }
    const live = this._state !== 'idle' && !this.starting;
    for (const bp of all) {
      const check = h('input', { type: 'checkbox', class: 'dbg-check', title: bp.enabled ? 'Disable breakpoint' : 'Enable breakpoint' });
      check.checked = bp.enabled;
      check.addEventListener('click', (e) => e.stopPropagation());
      check.addEventListener('change', () => this.setBreakpointEnabled(bp.file, bp.line, check.checked));
      const kind = !bp.enabled ? 'disabled' : bp.logMessage ? 'log' : bp.condition ? 'conditional' : 'plain';
      const unverified = live && bp.enabled && !bp.verified;
      const detail = bp.logMessage ? `Log: ${bp.logMessage}` : bp.condition ? `When ${bp.condition}` : '';
      const row = h(
        'div',
        {
          class: `tree-row dbg-bp${bp.enabled ? '' : ' off'}`,
          title: `${bp.file}:${bp.line}${detail ? `\n${detail}` : ''}${unverified ? '\nNot bound yet. The line may have no code, or the file has not loaded.' : ''}`,
          onclick: () => this.onReveal(bp.file, bp.line),
        },
        check,
        h('span', { class: `dbg-bp-dot ${kind}${unverified ? ' unverified' : ''}` }),
        h('span', { class: 'name dbg-bp-file' }, basename(bp.file)),
        h('span', { class: 'dbg-bp-line' }, String(bp.line)),
        detail ? h('span', { class: 'dbg-bp-cond' }, detail) : null,
        h(
          'button',
          {
            class: 'icon-btn row-action dbg-row-action',
            title: 'Remove breakpoint',
            onclick: (e: Event) => {
              e.stopPropagation();
              this.removeBreakpoint(bp.file, bp.line);
            },
          },
          icon('close', 12),
        ),
      );
      body.append(row);
    }
  }

  private onConsoleKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      const expr = this.consoleInput.value.trim();
      if (!expr) return;
      this.history.push(expr);
      this.consoleInput.value = '';
      void this.evaluateInConsole(expr);
    } else if (e.key === 'ArrowUp') {
      const prev = this.history.prev();
      if (prev !== undefined) {
        e.preventDefault();
        this.consoleInput.value = prev;
        this.consoleInput.setSelectionRange(prev.length, prev.length);
      }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.consoleInput.value = this.history.next();
    } else if (e.key === 'Escape') {
      this.consoleInput.value = '';
    }
  }

  private async evaluateInConsole(expr: string): Promise<void> {
    this.appendConsole(`› ${expr}\n`, 'input');
    if (this._state === 'idle') {
      this.appendConsole('Start a debug session to evaluate expressions.\n', 'stderr');
      return;
    }
    const frame = this._state === 'paused' ? this.frames[this.selected] : undefined;
    try {
      const r = await api().debug.evaluate(expr, frame?.id);
      const host = h('div', { class: 'dbg-console-result' });
      if (r.variablesRef) this.renderNode(host, { name: '', ...r }, 0, `console:${Date.now()}:${Math.random()}`, this.gen);
      else host.append(this.valueEl(r));
      this.appendNode(host);
    } catch (err) {
      this.appendConsole(`${cleanErrorMessage(err)}\n`, 'stderr');
    }
  }

  private appendConsole(text: string, category: string): void {
    if (!text) return;
    this.appendNode(h('span', { class: `dbg-out ${category}` }, text));
  }

  private appendNode(node: HTMLElement): void {
    if (this.consoleEmpty) {
      this.consoleEmpty.remove();
      this.consoleEmpty = null;
    }
    const log = this.log;
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.append(node);
    while (log.childElementCount > CONSOLE_LIMIT) log.firstElementChild?.remove();
    if (atBottom) log.scrollTop = log.scrollHeight;
  }

  private clearConsole(): void {
    clear(this.log);
    this.consoleEmpty = h('div', { class: 'dbg-console-empty' }, 'Program output and evaluated expressions appear here.');
    this.log.append(this.consoleEmpty);
    this.consoleInput.focus();
  }
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function isCaseInsensitive(): boolean {
  try {
    const p = api().platform;
    return p === 'win32' || p === 'darwin';
  } catch {
    return true;
  }
}
