import type { TaskSnapshot } from '../../shared/types';
import { formatDuration } from './dom';

const NS = 'http://www.w3.org/2000/svg';

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

export function layers(tasks: TaskSnapshot[]): Map<string, number> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const depth = new Map<string, number>();
  const visit = (id: string, guard = 0): number => {
    if (depth.has(id)) return depth.get(id)!;
    const t = byId.get(id);
    if (!t || guard > tasks.length) return 0;
    const d = id === 'plan' ? 0 : 1 + Math.max(0, ...t.dependsOn.map((x) => visit(x, guard + 1)));
    depth.set(id, d);
    return d;
  };
  tasks.forEach((t) => visit(t.id));
  return depth;
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

export function renderGraph(tasks: TaskSnapshot[], selected: string | null, onSelect: (id: string) => void): SVGSVGElement {
  const depth = layers(tasks);
  const rows: TaskSnapshot[][] = [];
  for (const t of tasks) (rows[depth.get(t.id) ?? 0] ??= []).push(t);

  const W = 400;
  const nodeH = 30;
  const rowGap = 18;
  const pad = 8;
  const maxPerRow = Math.max(1, ...rows.map((r) => r?.length ?? 0));
  const nodeW = Math.min(170, (W - pad * 2 - (maxPerRow - 1) * 10) / maxPerRow);
  const H = pad * 2 + rows.length * nodeH + (rows.length - 1) * rowGap;

  const pos = new Map<string, { x: number; y: number }>();
  rows.forEach((row, r) => {
    if (!row) return;
    const total = row.length * nodeW + (row.length - 1) * 10;
    const x0 = (W - total) / 2;
    row.forEach((t, i) => pos.set(t.id, { x: x0 + i * (nodeW + 10), y: pad + r * (nodeH + rowGap) }));
  });

  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'graph', width: '100%' });
  root.style.maxHeight = `${Math.max(H, 80)}px`;

  const edges = svg('g', { class: 'edges' });
  root.append(edges);
  for (const t of tasks) {
    const to = pos.get(t.id)!;
    const parents = t.id === 'plan' ? [] : t.dependsOn.length ? t.dependsOn : ['plan'];
    for (const p of parents) {
      const from = pos.get(p);
      if (!from) continue;
      const parent = tasks.find((x) => x.id === p);
      const x1 = from.x + nodeW / 2;
      const y1 = from.y + nodeH;
      const x2 = to.x + nodeW / 2;
      const y2 = to.y;
      const my = (y1 + y2) / 2;
      edges.append(
        svg('path', {
          d: `M${x1},${y1} C${x1},${my} ${x2},${my} ${x2},${y2}`,
          class: `edge from-${parent?.status ?? 'queued'} to-${t.status}`,
        }),
      );
    }
  }

  for (const t of tasks) {
    const { x, y } = pos.get(t.id)!;
    const g = svg('g', { class: `node status-${t.status}${t.id === selected ? ' selected' : ''}`, transform: `translate(${x},${y})` });
    g.append(svg('rect', { width: nodeW, height: nodeH, rx: 7, class: 'node-bg' }));
    g.append(svg('rect', { width: 3, height: nodeH - 12, x: 6, y: 6, rx: 1.5, class: 'node-bar' }));
    const label = svg('text', { x: 16, y: 13, class: 'node-title' });
    label.textContent = truncate(t.title, Math.max(8, Math.floor((nodeW - 22) / 6.2)));
    const sub = svg('text', { x: 16, y: 24, class: 'node-sub' });
    sub.textContent = truncate(`${t.status}${t.repo !== '*' ? ' · ' + t.repo : ''}`, Math.max(8, Math.floor((nodeW - 22) / 5.4)));
    g.append(label, sub);
    if (t.startedAt) {
      const time = svg('text', { x: nodeW - 7, y: 13, class: `node-time${t.finishedAt ? '' : ' live'}`, 'text-anchor': 'end' });
      time.textContent = formatDuration((t.finishedAt ?? Date.now()) - t.startedAt);
      g.append(time);
      label.textContent = truncate(t.title, Math.max(6, Math.floor((nodeW - 60) / 6.2)));
    }
    const title = svg('title', {});
    title.textContent = `${t.title}\n${t.status}${t.error ? '\n' + t.error : ''}`;
    g.append(title);
    g.addEventListener('click', () => onSelect(t.id));
    root.append(g);
  }
  return root;
}
