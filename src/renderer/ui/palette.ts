import { clear, h } from './dom';

export interface PickItem {
  label: string;
  detail?: string;
  hint?: string;
  value: string;
}

export function fuzzyScore(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return direct;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    gaps += found - ti;
    ti = found + 1;
  }
  return 100 + gaps;
}

export function quickPick(opts: { placeholder: string; items: PickItem[]; allowCustom?: boolean; customLabel?: (text: string) => string; max?: number }): Promise<string | null> {
  return new Promise((resolve) => {
    const max = opts.max ?? 60;
    const input = h('input', { class: 'palette-input', placeholder: opts.placeholder, spellcheck: 'false' });
    const list = h('div', { class: 'palette-list' });
    const box = h('div', { class: 'palette' }, input, list);
    const backdrop = h('div', { class: 'palette-backdrop' }, box);
    let shown: PickItem[] = [];
    let index = 0;

    const done = (value: string | null) => {
      backdrop.remove();
      resolve(value);
    };

    const render = () => {
      const q = input.value.trim();
      shown = opts.items
        .map((it) => [fuzzyScore(q, `${it.label} ${it.detail ?? ''}`), it] as const)
        .filter(([s]) => s >= 0)
        .sort((a, b) => a[0] - b[0])
        .slice(0, max)
        .map(([, it]) => it);
      if (opts.allowCustom && q && !opts.items.some((i) => i.value === q)) {
        shown.push({ label: opts.customLabel ? opts.customLabel(q) : q, value: q });
      }
      index = Math.min(index, Math.max(0, shown.length - 1));
      clear(list);
      shown.forEach((it, i) => {
        const row = h(
          'div',
          { class: `palette-item${i === index ? ' active' : ''}`, onmousedown: (e: Event) => { e.preventDefault(); done(it.value); } },
          h('span', { class: 'palette-label' }, it.label),
          it.detail ? h('span', { class: 'palette-detail' }, it.detail) : null,
          it.hint ? h('span', { class: 'palette-hint' }, it.hint) : null,
        );
        list.append(row);
      });
      if (!shown.length) list.append(h('div', { class: 'palette-empty' }, 'No matches'));
      (list.children[index] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
    };

    input.addEventListener('input', () => {
      index = 0;
      render();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        index = Math.min(shown.length - 1, index + 1);
        render();
        e.preventDefault();
      } else if (e.key === 'ArrowUp') {
        index = Math.max(0, index - 1);
        render();
        e.preventDefault();
      } else if (e.key === 'Enter') {
        done(shown[index]?.value ?? (opts.allowCustom && input.value.trim() ? input.value.trim() : null));
      } else if (e.key === 'Escape') {
        done(null);
      }
    });
    backdrop.addEventListener('mousedown', (e) => e.target === backdrop && done(null));
    document.body.append(backdrop);
    render();
    input.focus();
  });
}

export interface Command {
  id: string;
  label: string;
  hint?: string;
  run: () => void | Promise<void>;
}

export async function commandPalette(commands: Command[]): Promise<void> {
  const id = await quickPick({ placeholder: 'Type a command', items: commands.map((c) => ({ label: c.label, hint: c.hint, value: c.id })) });
  const cmd = commands.find((c) => c.id === id);
  if (cmd) await cmd.run();
}
