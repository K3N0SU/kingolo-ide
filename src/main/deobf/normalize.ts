import { t, traverse, type NodePath } from './ast';

function isStatementList(path: NodePath): boolean {
  return path.inList && (path.parentPath?.isBlockStatement() || path.parentPath?.isProgram() || path.parentPath?.isSwitchCase()) === true;
}

export function normalizePass(ast: t.File): number {
  let changes = 0;
  traverse(ast, {
    NumericLiteral(path: NodePath<t.NumericLiteral>) {
      const raw = (path.node.extra as { raw?: string } | undefined)?.raw;
      if (raw !== undefined && /^0[xXoObB0-9]|_/.test(raw) && raw !== '0') {
        path.node.extra = undefined;
        changes++;
      }
    },
    StringLiteral(path: NodePath<t.StringLiteral>) {
      const raw = (path.node.extra as { raw?: string } | undefined)?.raw;
      if (raw !== undefined && raw.includes('\\')) {
        path.node.extra = undefined;
        changes++;
      }
    },
    UnaryExpression(path: NodePath<t.UnaryExpression>) {
      const { operator, argument } = path.node;
      if (operator === '!') {
        if (t.isNumericLiteral(argument) && (argument.value === 0 || argument.value === 1)) {
          path.replaceWith(t.booleanLiteral(argument.value === 0));
          changes++;
          return;
        }
        if (t.isArrayExpression(argument) && argument.elements.length === 0) {
          path.replaceWith(t.booleanLiteral(false));
          changes++;
          return;
        }
        if (t.isUnaryExpression(argument) && argument.operator === '!' && t.isArrayExpression(argument.argument) && argument.argument.elements.length === 0) {
          path.replaceWith(t.booleanLiteral(true));
          changes++;
          return;
        }
      }
      if (operator === 'void' && t.isNumericLiteral(argument) && argument.value === 0 && !path.scope.hasBinding('undefined', { noGlobals: true })) {
        path.replaceWith(t.identifier('undefined'));
        changes++;
      }
    },
    MemberExpression(path: NodePath<t.MemberExpression>) {
      const prop = path.node.property;
      if (path.node.computed && t.isStringLiteral(prop) && t.isValidIdentifier(prop.value, false)) {
        path.replaceWith(t.memberExpression(path.node.object, t.identifier(prop.value), false));
        changes++;
      }
    },
    OptionalMemberExpression(path: NodePath<t.OptionalMemberExpression>) {
      const prop = path.node.property;
      if (path.node.computed && t.isStringLiteral(prop) && t.isValidIdentifier(prop.value, false)) {
        path.replaceWith(t.optionalMemberExpression(path.node.object, t.identifier(prop.value), false, path.node.optional));
        changes++;
      }
    },
    'ObjectProperty|ObjectMethod|ClassMethod|ClassProperty'(path: NodePath<t.ObjectProperty | t.ObjectMethod | t.ClassMethod | t.ClassProperty>) {
      const node = path.node;
      if (!node.computed && t.isStringLiteral(node.key) && t.isValidIdentifier(node.key.value, false) && node.key.value !== 'constructor') {
        node.key = t.identifier(node.key.value);
        changes++;
      }
    },
    IfStatement: {
      exit(path: NodePath<t.IfStatement>) {
        const node = path.node;
        const alt = node.alternate;
        if (alt && t.isBlockStatement(alt) && alt.body.length === 1 && t.isIfStatement(alt.body[0]) && !alt.directives.length) {
          node.alternate = alt.body[0];
          changes++;
        }
        if (!t.isBlockStatement(node.consequent)) {
          node.consequent = t.blockStatement([node.consequent]);
          changes++;
        }
        if (node.alternate && !t.isBlockStatement(node.alternate) && !t.isIfStatement(node.alternate)) {
          node.alternate = t.blockStatement([node.alternate]);
          changes++;
        }
      },
    },
    'ForStatement|ForInStatement|ForOfStatement|WhileStatement|DoWhileStatement'(path: NodePath<t.ForStatement | t.ForInStatement | t.ForOfStatement | t.WhileStatement | t.DoWhileStatement>) {
      if (!t.isBlockStatement(path.node.body)) {
        path.node.body = t.blockStatement([path.node.body]);
        changes++;
      }
    },
    ExpressionStatement(path: NodePath<t.ExpressionStatement>) {
      const expr = path.node.expression;
      if (!t.isSequenceExpression(expr)) return;
      const stmts = expr.expressions.map((e) => t.expressionStatement(e));
      if (isStatementList(path)) path.replaceWithMultiple(stmts);
      else path.replaceWith(t.blockStatement(stmts));
      changes++;
    },
    ReturnStatement(path: NodePath<t.ReturnStatement>) {
      const arg = path.node.argument;
      if (!arg || !t.isSequenceExpression(arg) || !isStatementList(path)) return;
      const exprs = arg.expressions;
      const stmts: t.Statement[] = exprs.slice(0, -1).map((e) => t.expressionStatement(e));
      stmts.push(t.returnStatement(exprs[exprs.length - 1]));
      path.replaceWithMultiple(stmts);
      changes++;
    },
    VariableDeclaration(path: NodePath<t.VariableDeclaration>) {
      const node = path.node;
      if (node.declarations.length < 2 || !isStatementList(path)) return;
      if (node.kind !== 'var' && node.kind !== 'let' && node.kind !== 'const') return;
      const kind = node.kind;
      path.replaceWithMultiple(node.declarations.map((d) => t.variableDeclaration(kind, [d])));
      changes++;
    },
  });
  return changes;
}
