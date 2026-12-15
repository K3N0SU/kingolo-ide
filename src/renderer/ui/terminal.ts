import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { api, h } from './dom';

export class TerminalView {
  readonly el: HTMLElement;
  private term: Terminal | null = null;
  private fit = new FitAddon();
  private id: number | null = null;
  backend: 'pty' | 'pipe' | null = null;

  constructor() {
    this.el = h('div', { class: 'terminal-host' });
  }

  async start(cwd: string): Promise<void> {
    if (this.term) return;
    this.term = new Terminal({
      fontFamily: '"Cascadia Code", "JetBrains Mono", Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.25,
      cursorBlink: true,
      theme: {
        background: '#0b0e14',
        foreground: '#c9d1e0',
        cursor: '#7aa2ff',
        selectionBackground: '#2b3a5a',
        black: '#1b2130', blue: '#7aa2ff', cyan: '#7fdbca', green: '#9ece6a', magenta: '#c792ea', red: '#f7768e', white: '#c9d1e0', yellow: '#e0af68',
        brightBlack: '#4b5468', brightBlue: '#9ab8ff', brightCyan: '#a3e7da', brightGreen: '#b5e08a', brightMagenta: '#d7aef0', brightRed: '#ff95a8', brightWhite: '#ffffff', brightYellow: '#f0c98a',
      },
    });
    this.term.loadAddon(this.fit);
    this.term.open(this.el);
    this.fit.fit();
    const { id, backend } = await api().terminal.create(cwd, this.term.cols, this.term.rows);
    this.id = id;
    this.backend = backend;
    api().terminal.onData((tid, data) => tid === this.id && this.term?.write(data));
    api().terminal.onExit((tid) => {
      if (tid !== this.id) return;
      this.term?.write('\r\n\x1b[90m[process exited]\x1b[0m\r\n');
      this.id = null;
    });
    this.term.onData((d) => this.id !== null && api().terminal.write(this.id, d));
    new ResizeObserver(() => this.layout()).observe(this.el);
  }

  send(data: string): void {
    if (this.id !== null) api().terminal.write(this.id, data);
  }

  layout(): void {
    if (!this.term || this.el.offsetParent === null) return;
    try {
      this.fit.fit();
      if (this.id !== null) api().terminal.resize(this.id, this.term.cols, this.term.rows);
    } catch {
    }
  }
}
