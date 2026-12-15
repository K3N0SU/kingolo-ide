import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api, clear, h, icon } from './dom';

interface Session {
  title: string;
  term: Terminal;
  fit: FitAddon;
  host: HTMLElement;
  id: number | null;
}

const THEME = {
  background: '#0b0e14',
  foreground: '#c9d1e0',
  cursor: '#7aa2ff',
  selectionBackground: '#2b3a5a',
  black: '#1b2130', blue: '#7aa2ff', cyan: '#7fdbca', green: '#9ece6a', magenta: '#c792ea', red: '#f7768e', white: '#c9d1e0', yellow: '#e0af68',
  brightBlack: '#4b5468', brightBlue: '#9ab8ff', brightCyan: '#a3e7da', brightGreen: '#b5e08a', brightMagenta: '#d7aef0', brightRed: '#ff95a8', brightWhite: '#ffffff', brightYellow: '#f0c98a',
};

export class TerminalView {
  readonly el: HTMLElement;
  private readonly strip: HTMLElement;
  private readonly stack: HTMLElement;
  private readonly sessions: Session[] = [];
  private active: Session | null = null;
  private listening = false;
  private theme: Record<string, string> = THEME;
  private fontSize = 12.5;

  setAppearance(theme: Record<string, string>, fontSize: number): void {
    this.theme = theme;
    this.fontSize = fontSize;
    for (const s of this.sessions) {
      s.term.options.theme = theme;
      s.term.options.fontSize = fontSize;
    }
    this.layout();
  }
  backend: 'pty' | 'pipe' | null = null;
  onNewProfile: () => void = () => {};

  constructor() {
    this.strip = h('div', { class: 'term-strip' });
    this.stack = h('div', { class: 'term-stack' });
    this.el = h('div', { class: 'terminal-host' }, this.strip, this.stack);
    new ResizeObserver(() => this.layout()).observe(this.el);
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    api().terminal.onData((tid, data) => this.sessions.find((s) => s.id === tid)?.term.write(data));
    api().terminal.onExit((tid) => {
      const s = this.sessions.find((x) => x.id === tid);
      if (!s) return;
      s.term.write('\r\n\x1b[90m[process exited]\x1b[0m\r\n');
      s.id = null;
    });
  }

  async start(cwd: string): Promise<void> {
    if (this.sessions.length) return;
    await this.add('Local', (cols, rows) => api().terminal.create(cwd, cols, rows));
  }

  async add(title: string, create: (cols: number, rows: number) => Promise<{ id: number; backend: 'pty' | 'pipe' }>): Promise<void> {
    this.listen();
    const host = h('div', { class: 'term-pane' });
    this.stack.append(host);
    const term = new Terminal({ fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace', fontSize: this.fontSize, lineHeight: 1.25, cursorBlink: true, theme: this.theme, allowTransparency: true });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const s: Session = { title, term, fit, host, id: null };
    this.sessions.push(s);
    this.select(s);
    term.open(host);
    try {
      fit.fit();
    } catch {
    }
    term.onData((d) => s.id !== null && api().terminal.write(s.id, d));
    try {
      const { id, backend } = await create(term.cols, term.rows);
      s.id = id;
      this.backend ??= backend;
    } catch (err) {
      term.write(`\x1b[31m${(err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}\x1b[0m\r\n`);
    }
    this.renderStrip();
  }

  write(text: string): void {
    this.active?.term.write(text);
  }

  private select(s: Session): void {
    this.active = s;
    if (s.id !== null) api().terminal.focus(s.id);
    for (const x of this.sessions) x.host.style.display = x === s ? 'block' : 'none';
    this.renderStrip();
    requestAnimationFrame(() => this.layout());
  }

  private close(s: Session): void {
    if (s.id !== null) api().terminal.kill(s.id);
    s.term.dispose();
    s.host.remove();
    this.sessions.splice(this.sessions.indexOf(s), 1);
    if (this.active === s) this.active = null;
    if (this.sessions.length) this.select(this.sessions[this.sessions.length - 1]);
    this.renderStrip();
  }

  private renderStrip(): void {
    clear(this.strip);
    for (const s of this.sessions) {
      this.strip.append(
        h(
          'div',
          { class: `term-tab${s === this.active ? ' active' : ''}`, onclick: () => this.select(s) },
          icon('terminal', 11),
          s.title,
          this.sessions.length > 1 ? h('button', { class: 'chip-x', title: 'Close', onclick: (e: Event) => { e.stopPropagation(); this.close(s); } }, icon('close', 9)) : null,
        ),
      );
    }
    this.strip.append(h('button', { class: 'icon-btn', title: 'New terminal: local, dev container or SSH', onclick: () => this.onNewProfile() }, icon('plus', 12)));
  }

  send(data: string): void {
    const s = this.active;
    if (s?.id != null) api().terminal.write(s.id, data);
  }

  layout(): void {
    const s = this.active;
    if (!s || this.el.offsetParent === null) return;
    try {
      s.fit.fit();
      if (s.id !== null) api().terminal.resize(s.id, s.term.cols, s.term.rows);
    } catch {
    }
  }
}
