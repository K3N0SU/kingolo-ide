import { t, traverse, withProgram, OBF_NAME, type NodePath } from './ast';
import { evalConst, isSideEffectFree } from './evaluate';
import { flattenDispatch, hasLexical } from './unflatten';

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
