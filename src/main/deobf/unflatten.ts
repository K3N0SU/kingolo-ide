import { t, traverse, isInside, type NodePath, type Binding, type Scope } from './ast';
import { evalConst } from './evaluate';

export function hasLexical(stmts: t.Statement[]): boolean {
  return stmts.some((s) => (t.isVariableDeclaration(s) && s.kind !== 'var') || t.isClassDeclaration(s) || t.isFunctionDeclaration(s));
}

function containsLoopJump(stmts: t.Statement[]): boolean {
  let bad = false;
  const visit = (node: t.Node, inLoop: boolean, inSwitch: boolean): void => {
    if (bad) return;
    if (t.isFunction(node)) return;
    if (t.isBreakStatement(node)) {
      if (node.label || (!inLoop && !inSwitch)) bad = true;
      return;
    }
    if (t.isContinueStatement(node)) {
      if (node.label || !inLoop) bad = true;
      return;
    }
    const loop = inLoop || t.isLoop(node);
    const sw = inSwitch || t.isSwitchStatement(node);
    for (const k of t.VISITOR_KEYS[node.type] ?? []) {
      const child = (node as unknown as Record<string, unknown>)[k];
      if (Array.isArray(child)) child.forEach((c) => c && typeof c === 'object' && visit(c as t.Node, loop, sw));
      else if (child && typeof child === 'object') visit(child as t.Node, loop, sw);
    }
  };
  stmts.forEach((s) => visit(s, false, false));
  return bad;
}

function isTrueLoop(node: t.Statement): t.Statement | null {
  if (t.isWhileStatement(node) || t.isDoWhileStatement(node)) {
    const v = evalConst(node.test);
    return v && v.value ? node.body : null;
  }
  if (t.isForStatement(node) && !node.init && !node.update) {
    if (!node.test) return node.body;
    const v = evalConst(node.test);
    return v && v.value ? node.body : null;
  }
  return null;
}

function keyOf(node: t.Node | null | undefined): string | null {
  if (t.isStringLiteral(node)) return `s:${node.value}`;
  if (t.isNumericLiteral(node)) return `n:${node.value}`;
  return null;
}

function propertyName(node: t.MemberExpression): string | null {
  if (!node.computed && t.isIdentifier(node.property)) return node.property.name;
  if (t.isStringLiteral(node.property)) return node.property.value;
  return null;
}

function isReadOnlyObjectBinding(binding: Binding): boolean {
  if (!binding.constant) return false;
  return binding.referencePaths.every((r) => {
    const parent = r.parentPath;
    if (!parent?.isMemberExpression() || r.key !== 'object') return false;
    const gp = parent.parentPath;
    if (gp?.isAssignmentExpression() && parent.key === 'left') return false;
    if (gp?.isUpdateExpression()) return false;
    if (gp?.isUnaryExpression() && gp.node.operator === 'delete') return false;
    return true;
  });
}

function resolveString(node: t.Node, scope: Scope): string | null {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isMemberExpression(node) && t.isIdentifier(node.object)) {
    const key = propertyName(node);
    if (key === null) return null;
    const binding = scope.getBinding(node.object.name);
    if (!binding || !binding.path.isVariableDeclarator()) return null;
    const init = binding.path.node.init;
    if (!t.isObjectExpression(init) || !isReadOnlyObjectBinding(binding)) return null;
    let found: string | null = null;
    for (const p of init.properties) {
      if (!t.isObjectProperty(p) || p.computed) continue;
      const name = t.isIdentifier(p.key) ? p.key.name : t.isStringLiteral(p.key) ? p.key.value : null;
      if (name === key) found = t.isStringLiteral(p.value) ? p.value.value : null;
    }
    return found;
  }
  return null;
}

function resolveOrder(init: t.Node | null | undefined, scope: Scope): string[] | null {
  if (!init) return null;
  if (t.isArrayExpression(init)) {
    const keys: string[] = [];
    for (const el of init.elements) {
      const k = keyOf(el);
      if (k === null) return null;
      keys.push(k);
    }
    return keys;
  }
  if (!t.isCallExpression(init) || init.arguments.length !== 1 || !t.isStringLiteral(init.arguments[0])) return null;
  const callee = init.callee;
  if (!t.isMemberExpression(callee) || propertyName(callee) !== 'split') return null;
  const source = resolveString(callee.object, scope);
  if (source === null) return null;
  return source.split(init.arguments[0].value).map((s) => `s:${s}`);
}

function declaratorOf(binding: Binding): t.VariableDeclarator | null {
  return binding.path.isVariableDeclarator() ? binding.path.node : null;
}

export function flattenDispatch(path: NodePath<t.Statement>): boolean {
  const body = isTrueLoop(path.node);
  if (!body || !t.isBlockStatement(body) || body.body.length !== 2) return false;
  const [sw, brk] = body.body;
  if (!t.isSwitchStatement(sw) || !t.isBreakStatement(brk) || brk.label) return false;
  const disc = sw.discriminant;
  if (!t.isMemberExpression(disc) || !disc.computed || !t.isIdentifier(disc.object)) return false;
  const upd = disc.property;
  if (!t.isUpdateExpression(upd) || upd.operator !== '++' || upd.prefix || !t.isIdentifier(upd.argument)) return false;
  const orderBinding = path.scope.getBinding(disc.object.name);
  const counterBinding = path.scope.getBinding(upd.argument.name);
  if (!orderBinding || !counterBinding || orderBinding === counterBinding) return false;
  const orderDecl = declaratorOf(orderBinding);
  const counterDecl = declaratorOf(counterBinding);
  if (!orderDecl || !counterDecl) return false;
  const inDisc = new Set<t.Node>([disc]);
  if (!orderBinding.constant || orderBinding.referencePaths.length !== 1 || !isInside(orderBinding.referencePaths[0], inDisc)) return false;
  if (![...counterBinding.referencePaths, ...counterBinding.constantViolations].every((p) => isInside(p, inDisc))) return false;
  if (!t.isNumericLiteral(counterDecl.init) || counterDecl.init.value !== 0) return false;
  const order = resolveOrder(orderDecl.init, orderBinding.path.scope);
  if (!order) return false;
  const cases = new Map<string, t.Statement[]>();
  for (const c of sw.cases) {
    const key = keyOf(c.test);
    if (key === null || cases.has(key)) return false;
    const stmts = [...c.consequent];
    const last = stmts[stmts.length - 1];
    if (t.isContinueStatement(last) && !last.label) stmts.pop();
    else if (!t.isReturnStatement(last) && !t.isThrowStatement(last)) return false;
    if (containsLoopJump(stmts)) return false;
    cases.set(key, stmts);
  }
  if (!order.every((k) => cases.has(k))) return false;
  const seen = new Set<string>();
  const out: t.Statement[] = [];
  for (const key of order) {
    const stmts = cases.get(key) as t.Statement[];
    out.push(...(seen.has(key) ? stmts.map((s) => t.cloneNode(s, true)) : stmts));
    seen.add(key);
    const last = stmts[stmts.length - 1];
    if (t.isReturnStatement(last) || t.isThrowStatement(last)) break;
  }
  const listParent = path.inList && (path.parentPath?.isBlockStatement() || path.parentPath?.isProgram() || path.parentPath?.isSwitchCase());
  const lexical = hasLexical(out);
  orderBinding.path.remove();
  counterBinding.path.remove();
  if (listParent && !lexical) path.replaceWithMultiple(out.length ? out : [t.emptyStatement()]);
  else path.replaceWith(t.blockStatement(out));
  return true;
}

export function unflattenPass(ast: t.File): number {
  let changes = 0;
  traverse(ast, {
    'WhileStatement|ForStatement|DoWhileStatement': {
      exit(path: NodePath<t.WhileStatement | t.ForStatement | t.DoWhileStatement>) {
        if (flattenDispatch(path)) changes++;
      },
    },
  });
  return changes;
}
