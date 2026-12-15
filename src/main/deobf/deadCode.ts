import { t, traverse, withProgram, isInside, OBF_NAME, type NodePath } from './ast';
import { evalConst, isSideEffectFree } from './evaluate';

function hasLexical(stmts: t.Statement[]): boolean {
  return stmts.some((s) => (t.isVariableDeclaration(s) && s.kind !== 'var') || t.isClassDeclaration(s) || t.isFunctionDeclaration(s));
}

function replaceWithBranch(path: NodePath<t.Statement>, branch: t.Statement | null | undefined): void {
  const listParent = path.inList && (path.parentPath?.isBlockStatement() || path.parentPath?.isProgram() || path.parentPath?.isSwitchCase());
  if (!branch) {
    if (listParent) path.remove();
    else path.replaceWith(t.emptyStatement());
    return;
  }
  if (t.isBlockStatement(branch) && listParent && !hasLexical(branch.body)) {
    if (branch.body.length === 0) path.remove();
    else path.replaceWithMultiple(branch.body);
    return;
  }
  path.replaceWith(branch);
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
  if (t.isWhileStatement(node)) {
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

function flattenDispatch(path: NodePath<t.Statement>): boolean {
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
  const orderDecl = orderBinding.path.node;
  const counterDecl = counterBinding.path.node;
  if (!t.isVariableDeclarator(orderDecl) || !t.isVariableDeclarator(counterDecl)) return false;
  const inDisc = new Set<t.Node>([disc]);
  if (!orderBinding.constant || orderBinding.referencePaths.length !== 1 || !isInside(orderBinding.referencePaths[0], inDisc)) return false;
  if (![...counterBinding.referencePaths, ...counterBinding.constantViolations].every((p) => isInside(p, inDisc))) return false;
  if (!t.isNumericLiteral(counterDecl.init) || counterDecl.init.value !== 0) return false;
  const init = orderDecl.init;
  if (!t.isCallExpression(init) || init.arguments.length !== 1 || !t.isStringLiteral(init.arguments[0])) return false;
  const callee = init.callee;
  if (!t.isMemberExpression(callee) || !t.isStringLiteral(callee.object)) return false;
  const method = !callee.computed && t.isIdentifier(callee.property) ? callee.property.name : t.isStringLiteral(callee.property) ? callee.property.value : null;
  if (method !== 'split') return false;
  const order = callee.object.value.split(init.arguments[0].value);
  const cases = new Map<string, t.Statement[]>();
  for (const c of sw.cases) {
    if (!c.test || !t.isStringLiteral(c.test) || cases.has(c.test.value)) return false;
    const stmts = [...c.consequent];
    const last = stmts[stmts.length - 1];
    if (t.isContinueStatement(last) && !last.label) stmts.pop();
    else if (!t.isReturnStatement(last) && !t.isThrowStatement(last)) return false;
    if (containsLoopJump(stmts)) return false;
    cases.set(c.test.value, stmts);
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

function removeUnreachable(stmts: NodePath<t.Statement>[]): number {
  let changes = 0;
  let dead = false;
  for (const s of stmts) {
    if (s.removed) continue;
    if (dead) {
      if (s.isFunctionDeclaration()) continue;
      if (s.isVariableDeclaration() && s.node.kind === 'var') {
        if (s.node.declarations.some((d) => d.init)) {
          s.node.declarations.forEach((d) => { d.init = null; });
          changes++;
        }
        continue;
      }
      s.remove();
      changes++;
      continue;
    }
    if (s.isReturnStatement() || s.isThrowStatement() || s.isBreakStatement() || s.isContinueStatement()) dead = true;
  }
  return changes;
}

function removeUnusedObfuscated(program: NodePath<t.Program>): number {
  let changes = 0;
  program.scope.crawl();
  program.traverse({
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      const id = path.node.id;
      if (!id || !OBF_NAME.test(id.name)) return;
      const b = path.parentPath.scope.getBinding(id.name);
      if (!b || b.path.node !== path.node) return;
      if (b.referencePaths.every((r) => r.findParent((p) => p.node === path.node))) {
        path.remove();
        changes++;
      }
    },
    VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
      const id = path.node.id;
      if (!t.isIdentifier(id) || !OBF_NAME.test(id.name)) return;
      if (path.node.init && !isSideEffectFree(path.node.init)) return;
      if (path.parentPath.parentPath?.isForStatement() || path.parentPath.parentPath?.isForXStatement()) return;
      const b = path.scope.getBinding(id.name);
      if (!b || b.path.node !== path.node || b.referenced || b.constantViolations.length) return;
      path.remove();
      changes++;
    },
  });
  return changes;
}

const SELF_DEFENDING = '(((.+)+)+)+$';

function containsString(node: t.Node, value: string): boolean {
  let found = false;
  t.traverseFast(node, (n) => {
    if (t.isStringLiteral(n) && n.value === value) found = true;
  });
  return found;
}

function removeSelfDefending(program: NodePath<t.Program>): number {
  let changes = 0;
  program.scope.crawl();
  program.traverse({
    VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
      const { id, init } = path.node;
      if (!t.isIdentifier(id) || !t.isCallExpression(init) || !t.isIdentifier(init.callee) || init.arguments.length !== 2) return;
      const fn = init.arguments[1];
      if (!t.isFunctionExpression(fn) && !t.isArrowFunctionExpression(fn)) return;
      if (!containsString(fn, SELF_DEFENDING)) return;
      const binding = path.scope.getBinding(id.name);
      const controller = path.scope.getBinding(init.callee.name);
      if (!binding || !controller) return;
      const calls = binding.referencePaths.filter((r) => !r.findParent((p) => p.node === path.node));
      if (!calls.every((r) => r.parentPath?.isCallExpression() && r.key === 'callee' && r.parentPath.node.arguments.length === 0 && r.parentPath.parentPath?.isExpressionStatement())) return;
      for (const r of calls) (r.parentPath?.parentPath as NodePath).remove();
      const controllerRefs = controller.referencePaths.filter((r) => !r.findParent((p) => p.node === path.node || p.node === controller.path.node));
      path.remove();
      changes++;
      if (controllerRefs.length === 0 && controller.path.isVariableDeclarator() && t.isCallExpression(controller.path.node.init)) {
        controller.path.remove();
        changes++;
      }
    },
  });
  return changes;
}

export function deadCodePass(ast: t.File): number {
  let changes = 0;
  traverse(ast, {
    IfStatement: {
      exit(path: NodePath<t.IfStatement>) {
        const v = evalConst(path.node.test);
        if (!v) return;
        replaceWithBranch(path, v.value ? path.node.consequent : path.node.alternate);
        changes++;
      },
    },
    ConditionalExpression: {
      exit(path: NodePath<t.ConditionalExpression>) {
        const v = evalConst(path.node.test);
        if (!v) return;
        path.replaceWith(v.value ? path.node.consequent : path.node.alternate);
        changes++;
      },
    },
    LogicalExpression: {
      exit(path: NodePath<t.LogicalExpression>) {
        const v = evalConst(path.node.left);
        if (!v) return;
        const op = path.node.operator;
        const takeLeft = op === '&&' ? !v.value : op === '||' ? !!v.value : v.value !== null && v.value !== undefined;
        path.replaceWith(takeLeft ? path.node.left : path.node.right);
        changes++;
      },
    },
    'WhileStatement|ForStatement': {
      exit(path: NodePath<t.WhileStatement | t.ForStatement>) {
        if (path.isWhileStatement()) {
          const v = evalConst(path.node.test);
          if (v && !v.value) {
            replaceWithBranch(path, null);
            changes++;
            return;
          }
        }
        if (flattenDispatch(path)) changes++;
      },
    },
    BlockStatement: {
      exit(path: NodePath<t.BlockStatement>) {
        changes += removeUnreachable(path.get('body'));
      },
    },
    SwitchCase: {
      exit(path: NodePath<t.SwitchCase>) {
        changes += removeUnreachable(path.get('consequent'));
      },
    },
  });
  changes += withProgram(ast, (program) => removeSelfDefending(program));
  changes += withProgram(ast, (program) => removeUnusedObfuscated(program));
  return changes;
}
