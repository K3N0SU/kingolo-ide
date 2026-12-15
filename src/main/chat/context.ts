import fs from 'node:fs/promises';
import path from 'node:path';
import type { Mention, SymbolHit } from '../../shared/types';
import { findSymbols, symbolIndex } from '../services/context';
import { walk } from '../services/search';
import type { Workspace } from '../services/workspace';

const FILE_BUDGET = 24_000;

export function relativeLabel(workspace: Workspace, file: string): string {
  const folder = workspace.list().find((f) => file.toLowerCase().startsWith(f.root.toLowerCase() + path.sep) || file.toLowerCase() === f.root.toLowerCase());
  return folder ? `${folder.name}/${path.relative(folder.root, file).replace(/\\/g, '/')}` : file;
}

export async function workspaceSymbols(workspace: Workspace, query: string, limit = 200): Promise<SymbolHit[]> {
  const out: SymbolHit[] = [];
  for (const f of workspace.list()) {
    const syms = await symbolIndex(f.root);
    const list = query ? findSymbols(syms, query, limit) : syms.slice(0, limit);
    for (const s of list) out.push({ name: s.name, kind: s.kind, file: path.join(f.root, s.file), line: s.line, repo: f.name });
  }
  return out.slice(0, limit);
}

async function snippet(file: string, line: number, radius = 25): Promise<string> {
  const text = await fs.readFile(file, 'utf8');
  const lines = text.split('\n');
  const from = Math.max(0, line - 3);
  return lines.slice(from, from + radius).map((l, i) => `${from + i + 1}: ${l}`).join('\n');
}

export async function resolveMentions(workspace: Workspace, mentions: Mention[]): Promise<string> {
  const parts: string[] = [];
  for (const m of mentions) {
    try {
      if (m.kind === 'file') {
        const text = await fs.readFile(m.value, 'utf8');
        const body = text.length > FILE_BUDGET ? text.slice(0, FILE_BUDGET) + '\n[truncated]' : text;
        parts.push(`### file ${relativeLabel(workspace, m.value)}\n\`\`\`\n${body}\n\`\`\``);
      } else if (m.kind === 'folder') {
        const files: string[] = [];
        for await (const f of walk(m.value)) {
          files.push(path.relative(m.value, f).replace(/\\/g, '/'));
          if (files.length >= 300) break;
        }
        parts.push(`### folder ${relativeLabel(workspace, m.value)}\n${files.join('\n')}`);
      } else {
        const hits = (await workspaceSymbols(workspace, m.value, 20)).filter((s) => s.name === m.value).slice(0, 3);
        if (!hits.length) parts.push(`### symbol ${m.value}\n(not found in the symbol index)`);
        for (const s of hits) parts.push(`### symbol ${s.name} (${s.kind}) in ${relativeLabel(workspace, s.file)}:${s.line}\n${await snippet(s.file, s.line)}`);
      }
    } catch (err) {
      parts.push(`### ${m.kind} ${m.label}\n(could not be read: ${(err as Error).message})`);
    }
  }
  return parts.join('\n\n');
}
