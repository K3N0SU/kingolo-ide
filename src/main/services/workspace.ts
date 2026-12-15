import path from 'node:path';

export interface WorkspaceFolder {
  name: string;
  root: string;
}

export class Workspace {
  private folders: WorkspaceFolder[] = [];

  constructor(roots: string[] = []) {
    this.setRoots(roots);
  }

  withOverrides(overrides: Map<string, string>): Workspace {
    const ws = new Workspace();
    ws.folders = this.folders.map((f) => ({ name: f.name, root: overrides.get(f.name) ?? f.root }));
    return ws;
  }

  setRoots(roots: string[]): void {
    const used = new Map<string, number>();
    this.folders = roots.map((r) => {
      const root = path.resolve(r);
      const base = path.basename(root) || root;
      const n = used.get(base) ?? 0;
      used.set(base, n + 1);
      return { name: n === 0 ? base : `${base}-${n + 1}`, root };
    });
  }

  list(): WorkspaceFolder[] {
    return [...this.folders];
  }

  byName(name: string): WorkspaceFolder | undefined {
    return this.folders.find((f) => f.name === name);
  }

  resolve(repo: string, p: string | undefined): string {
    const folder = this.byName(repo);
    if (!folder) throw new Error(`unknown repo "${repo}". Known repos: ${this.folders.map((f) => f.name).join(', ') || '(none)'}`);
    if (!p || p === '.') return folder.root;
    return path.isAbsolute(p) ? path.resolve(p) : path.resolve(folder.root, p);
  }

  contains(p: string): boolean {
    const abs = path.resolve(p);
    return this.folders.some((f) => isInside(f.root, abs));
  }
}

export function isInside(root: string, p: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
