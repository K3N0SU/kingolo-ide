import { t, traverse, parseCode, generate, isDescendantScope, OBF_NAME, type NodePath, type Binding, type Scope } from './ast';

export interface RenameCandidate {
  id: string;
  name: string;
  kind: 'function' | 'variable' | 'param' | 'class' | 'catch';
  line: number;
  snippet: string;
}

const WELL_KNOWN = new Set(['$', '_', '$$', '__', 'fs', 'os', 'vm', 'io', 'db', 'id', 'ok', 'URL', 'JSON', 'Math']);
const FORBIDDEN = new Set(['arguments', 'eval', 'undefined', 'NaN', 'Infinity', 'let', 'static', 'yield', 'await', 'implements', 'interface', 'package', 'private', 'protected', 'public']);

function bindingId(binding: Binding): string | null {
  const loc = binding.identifier.loc;
  if (!loc) return null;
  return `${loc.start.line}:${loc.start.column}:${binding.identifier.name}`;
}

function bindingKind(binding: Binding): RenameCandidate['kind'] | null {
  if (binding.kind === 'module') return null;
  const path = binding.path;
  if (path.isCatchClause()) return 'catch';
  if (path.isClassDeclaration() || path.isClassExpression()) return 'class';
  if (binding.kind === 'param') return 'param';
  if (path.isFunctionDeclaration() || path.isFunctionExpression()) return 'function';
  return 'variable';
}

function snippetFor(code: string, binding: Binding, kind: RenameCandidate['kind']): string {
  let node: t.Node = binding.path.node;
  if (kind === 'variable' && binding.path.parentPath?.isVariableDeclaration()) node = binding.path.parentPath.node;
  let start = node.start ?? 0;
  let end = node.end ?? start;
  if (kind === 'function' || kind === 'param' || kind === 'class' || kind === 'catch') {
    const n = binding.path.node as { body?: t.Node };
    if (n.body && typeof n.body.start === 'number') end = n.body.start + 1;
  }
  if (end - start > 400) end = start + 400;
  const text = code.slice(start, end).replace(/\s+/g, ' ').trim();
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

function allBindings(ast: t.File): Binding[] {
  const scopes = new Set<Scope>();
  const out: Binding[] = [];
  traverse(ast, {
    Scope(path: NodePath) {
      const scope = path.scope;
      if (scopes.has(scope)) return;
      scopes.add(scope);
      for (const name of Object.keys(scope.bindings)) out.push(scope.bindings[name]);
    },
  });
  return out;
}

export function collectRenameCandidates(code: string, opts?: { maxLength?: number; limit?: number }): RenameCandidate[] {
  const maxLength = opts?.maxLength ?? 2;
  const limit = opts?.limit ?? 200;
  let ast: t.File;
  try {
    ast = parseCode(code).ast;
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: Array<RenameCandidate & { col: number }> = [];
  for (const binding of allBindings(ast)) {
    const name = binding.identifier.name;
    if (WELL_KNOWN.has(name)) continue;
    if (!OBF_NAME.test(name) && name.length > maxLength) continue;
    const kind = bindingKind(binding);
    const id = bindingId(binding);
    if (!kind || !id || seen.has(id)) continue;
    seen.add(id);
    const loc = binding.identifier.loc as t.SourceLocation;
    out.push({ id, name, kind, line: loc.start.line, col: loc.start.column, snippet: snippetFor(code, binding, kind) });
  }
  out.sort((a, b) => a.line - b.line || a.col - b.col);
  return out.slice(0, limit).map((c) => ({ id: c.id, name: c.name, kind: c.kind, line: c.line, snippet: c.snippet }));
}

function referencePathsOf(binding: Binding): NodePath[] {
  return [binding.path, ...binding.referencePaths, ...binding.constantViolations];
}

function wouldCollide(binding: Binding, newName: string): boolean {
  const scope = binding.scope;
  if (scope.hasOwnBinding(newName)) return true;
  for (const ref of referencePathsOf(binding)) {
    const other = ref.scope.getBinding(newName);
    if (other && other !== binding && isDescendantScope(other.scope, scope)) return true;
  }
  let captured = false;
  scope.path.traverse({
    Identifier(p: NodePath<t.Identifier>) {
      if (captured || p.node.name !== newName) return;
      const isRef = p.isReferencedIdentifier();
      const isBind = p.isBindingIdentifier();
      if (!isRef && !isBind) return;
      const resolved = p.scope.getBinding(newName);
      if (!resolved || !isDescendantScope(resolved.scope, scope)) captured = true;
    },
  });
  return captured;
}

export function applyRenames(code: string, renames: Record<string, string>): { code: string; applied: number; skipped: string[] } {
  let ast: t.File;
  try {
    ast = parseCode(code).ast;
  } catch {
    return { code, applied: 0, skipped: Object.keys(renames) };
  }
  const byId = new Map<string, Binding>();
  for (const binding of allBindings(ast)) {
    const id = bindingId(binding);
    if (id && !byId.has(id)) byId.set(id, binding);
  }
  let applied = 0;
  const skipped: string[] = [];
  for (const [id, newName] of Object.entries(renames)) {
    const binding = byId.get(id);
    if (!binding || bindingKind(binding) === null) {
      skipped.push(id);
      continue;
    }
    const oldName = binding.identifier.name;
    if (newName === oldName) continue;
    if (typeof newName !== 'string' || !t.isValidIdentifier(newName, true) || FORBIDDEN.has(newName)) {
      skipped.push(id);
      continue;
    }
    if (wouldCollide(binding, newName)) {
      skipped.push(id);
      continue;
    }
    binding.scope.rename(oldName, newName);
    applied++;
  }
  if (!applied) return { code, applied, skipped };
  return { code: generate(ast), applied, skipped };
}
