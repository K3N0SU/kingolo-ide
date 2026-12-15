import { h } from './dom';

function inline(text: string): Node[] {
  const out: Node[] = [];
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    out.push(tok.startsWith('`') ? h('code', {}, tok.slice(1, -1)) : h('strong', {}, tok.slice(2, -2)));
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(document.createTextNode(text.slice(last)));
  return out;
}

export function renderMarkdown(text: string): HTMLElement {
  const root = h('div', { class: 'md' });
  const lines = text.split('\n');
  let i = 0;
  let para: string[] = [];
  const flush = () => {
    if (!para.length) return;
    const p = h('p');
    para.forEach((l, idx) => {
      if (idx) p.append(h('br'));
      p.append(...inline(l));
    });
    root.append(p);
    para = [];
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```(\S*)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
      i++;
      root.append(h('pre', { class: 'md-code' }, h('code', {}, body.join('\n'))));
      continue;
    }
    const head = /^(#{1,4})\s+(.*)$/.exec(line);
    const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
    if (head) {
      flush();
      root.append(h('div', { class: 'md-h' }, ...inline(head[2])));
    } else if (item) {
      flush();
      const list = h('ul');
      while (i < lines.length) {
        const it = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(lines[i]);
        if (!it) break;
        list.append(h('li', {}, ...inline(it[1])));
        i++;
      }
      root.append(list);
      continue;
    } else if (!line.trim()) flush();
    else para.push(line);
    i++;
  }
  flush();
  return root;
}
