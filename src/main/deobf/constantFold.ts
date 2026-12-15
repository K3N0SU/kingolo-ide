import { t, traverse, withProgram, literalValue, valueNode, OBF_NAME, type NodePath, type Binding } from './ast';
import { computeBinary, computeUnary } from './evaluate';
import { templateFromFunction, instantiate, type InlineTemplate } from './inline';

function foldExpressions(ast: t.File): number {
  let changes = 0;
  traverse(ast, {
    BinaryExpression: {
      exit(path: NodePath<t.BinaryExpression>) {
        const { left, right, operator } = path.node;
        if (t.isPrivateName(left)) return;
        const l = literalValue(left);
        const r = literalValue(right);
        if (!l || !r) return;
        const res = computeBinary(operator, l.value, r.value);
        if (!res) return;
        const node = valueNode(res.value);
        if (!node) return;
        path.replaceWith(node);
        changes++;
      },
    },
    UnaryExpression: {
      exit(path: NodePath<t.UnaryExpression>) {
        const { operator, argument } = path.node;
        if (operator === '-' && t.isNumericLiteral(argument)) return;
        if (operator === 'void' || operator === 'delete') return;
        const v = literalValue(argument);
        if (!v) return;
        const res = computeUnary(operator, v.value);
        if (!res) return;
        const node = valueNode(res.value);
        if (!node) return;
        path.replaceWith(node);
        changes++;
      },
    },
  });
  return changes;
}

function hoistedFunctionBetween(ref: NodePath, scopePath: NodePath): boolean {
  let p: NodePath | null = ref.parentPath;
  while (p && p !== scopePath) {
    if (p.isFunctionDeclaration()) return true;
    p = p.parentPath;
  }
  return false;
}

function isWriteTarget(path: NodePath): boolean {
  const parent = path.parentPath;
  if (!parent) return false;
  if (parent.isAssignmentExpression() && path.key === 'left') return true;
  if (parent.isUpdateExpression()) return true;
  if (parent.isUnaryExpression() && parent.node.operator === 'delete') return true;
  if ((parent.isForInStatement() || parent.isForOfStatement()) && path.key === 'left') return true;
  return false;
}

function inlineConstants(program: NodePath<t.Program>): number {
  let changes = 0;
  const declarators: NodePath<t.VariableDeclarator>[] = [];
  program.traverse({
    VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
      declarators.push(path);
    },
  });
  for (const path of declarators) {
    if (path.removed) continue;
    const { id, init } = path.node;
    if (!t.isIdentifier(id) || !init) continue;
    const lit = literalValue(init);
    if (!lit) continue;
    const binding = path.scope.getBinding(id.name);
    if (!binding || binding.path.node !== path.node || !binding.constant || binding.constantViolations.length) continue;
    const decl = path.parentPath;
    if (!decl?.isVariableDeclaration()) continue;
    if (decl.parentPath.isExportNamedDeclaration()) continue;
    if (decl.parentPath.isForStatement() || decl.parentPath.isForXStatement()) continue;
    const refs = binding.referencePaths;
    if (!refs.length) continue;
    if (typeof lit.value === 'string' && lit.value.length > 64 && refs.length > 1) continue;
    if (binding.kind === 'var') {
      const owner = binding.scope.path;
      const body = owner.isProgram() ? owner : owner.isFunction() ? owner.get('body') : null;
      if (!body || decl.parentPath !== body) continue;
      const end = path.node.end ?? Infinity;
      if (refs.some((r) => (r.node.start ?? -1) < end || hoistedFunctionBetween(r, owner))) continue;
    }
    if (refs.some((r) => isWriteTarget(r))) continue;
    for (const ref of refs) {
      ref.replaceWith(t.cloneNode(init, true));
      changes++;
    }
    const isTop = binding.scope.path.isProgram();
    if (!isTop || OBF_NAME.test(id.name)) {
      path.remove();
      changes++;
    }
  }
  return changes;
}

interface ProxyEntry {
  value: t.Expression;
  template: InlineTemplate | null;
}

function propertyKey(node: t.ObjectProperty | t.ObjectMethod): string | null {
  if (node.computed) return t.isStringLiteral(node.key) ? node.key.value : null;
  if (t.isIdentifier(node.key)) return node.key.name;
  if (t.isStringLiteral(node.key)) return node.key.value;
  return null;
}

function memberKey(node: t.MemberExpression): string | null {
  if (!node.computed && t.isIdentifier(node.property)) return node.property.name;
  if (node.computed && t.isStringLiteral(node.property)) return node.property.value;
  return null;
}

function inlineProxyObjects(program: NodePath<t.Program>): number {
  let changes = 0;
  const declarators: NodePath<t.VariableDeclarator>[] = [];
  program.traverse({
    VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
      if (t.isIdentifier(path.node.id) && t.isObjectExpression(path.node.init) && path.node.init.properties.length) declarators.push(path);
    },
  });
  for (const path of declarators) {
    if (path.removed) continue;
    const id = path.node.id as t.Identifier;
    const obj = path.node.init as t.ObjectExpression;
    const binding: Binding | undefined = path.scope.getBinding(id.name);
    if (!binding || binding.path.node !== path.node || !binding.constant || binding.constantViolations.length) continue;
    if (binding.scope.path.isProgram() && !OBF_NAME.test(id.name)) continue;
    const entries = new Map<string, ProxyEntry>();
    let valid = true;
    obj.properties.forEach((prop, i) => {
      if (!valid) return;
      if (!t.isObjectProperty(prop)) { valid = false; return; }
      const key = propertyKey(prop);
      if (key === null || entries.has(key)) { valid = false; return; }
      const value = prop.value;
      if (literalValue(value)) {
        entries.set(key, { value: value as t.Expression, template: null });
        return;
      }
      if (t.isFunctionExpression(value) || t.isArrowFunctionExpression(value)) {
        const valuePath = path.get(`init.properties.${i}.value`) as NodePath;
        const template = templateFromFunction(value, valuePath.scope);
        if (!template) { valid = false; return; }
        entries.set(key, { value: value as t.Expression, template });
        return;
      }
      valid = false;
    });
    if (!valid) continue;
    const refs = binding.referencePaths;
    if (!refs.length) continue;
    const work: Array<{ member: NodePath<t.MemberExpression>; entry: ProxyEntry; start: number }> = [];
    for (const ref of refs) {
      const member = ref.parentPath;
      if (!member?.isMemberExpression() || ref.key !== 'object') { valid = false; break; }
      const key = memberKey(member.node);
      const entry = key === null ? undefined : entries.get(key);
      if (!entry || isWriteTarget(member)) { valid = false; break; }
      if (entry.template && (!member.parentPath.isCallExpression() || member.key !== 'callee')) { valid = false; break; }
      work.push({ member, entry, start: ref.node.start ?? 0 });
    }
    if (!valid) continue;
    work.sort((x, y) => y.start - x.start);
    let failed = 0;
    for (const { member, entry } of work) {
      if (entry.template) {
        const call = member.parentPath as NodePath<t.CallExpression>;
        const expr = instantiate(entry.template, call);
        if (!expr) { failed++; continue; }
        call.replaceWith(expr);
      } else {
        member.replaceWith(t.cloneNode(entry.value, true));
      }
      changes++;
    }
    if (failed) {
      program.scope.crawl();
      continue;
    }
    path.remove();
    changes++;
    program.scope.crawl();
  }
  return changes;
}

function assignmentTarget(stmt: t.Statement, name: string): { key: string; value: t.Expression } | null {
  if (!t.isExpressionStatement(stmt) || !t.isAssignmentExpression(stmt.expression) || stmt.expression.operator !== '=') return null;
  const left = stmt.expression.left;
  if (!t.isMemberExpression(left) || !t.isIdentifier(left.object) || left.object.name !== name) return null;
  const key = memberKey(left);
  if (key === null) return null;
  const value = stmt.expression.right;
  if (!literalValue(value) && !t.isFunctionExpression(value) && !t.isArrowFunctionExpression(value)) return null;
  let selfRef = false;
  t.traverseFast(value, (n) => {
    if (t.isIdentifier(n) && n.name === name) selfRef = true;
  });
  return selfRef ? null : { key, value };
}

function foldObjectAssignments(program: NodePath<t.Program>): number {
  let changes = 0;
  program.traverse({
    VariableDeclaration(path: NodePath<t.VariableDeclaration>) {
      if (path.node.declarations.length !== 1 || !path.inList) return;
      const decl = path.node.declarations[0];
      if (!t.isIdentifier(decl.id) || !t.isObjectExpression(decl.init) || decl.init.properties.length) return;
      const name = decl.id.name;
      const container = path.container as t.Statement[];
      const start = (path.key as number) + 1;
      const props: t.ObjectProperty[] = [];
      const keys = new Set<string>();
      let i = start;
      for (; i < container.length; i++) {
        const target = assignmentTarget(container[i], name);
        if (!target || keys.has(target.key)) break;
        keys.add(target.key);
        const key = t.isValidIdentifier(target.key, false) ? t.identifier(target.key) : t.stringLiteral(target.key);
        props.push(t.objectProperty(key, target.value));
      }
      if (!props.length) return;
      decl.init.properties.push(...props);
      for (let k = i - 1; k >= start; k--) (path.getSibling(k) as NodePath).remove();
      changes += props.length;
    },
  });
  if (changes) program.scope.crawl();
  program.traverse({
    VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
      const { id, init } = path.node;
      if (!t.isIdentifier(id) || !t.isIdentifier(init)) return;
      const alias = path.scope.getBinding(id.name);
      const source = path.scope.getBinding(init.name);
      if (!alias || !source || alias === source || !alias.constant || !source.constant || source.referencePaths.length !== 1) return;
      if (source.scope !== alias.scope || !t.isVariableDeclarator(source.path.node) || !t.isObjectExpression(source.path.node.init)) return;
      const srcDecl = source.path.parentPath;
      const aliasDecl = path.parentPath;
      if (!srcDecl?.isVariableDeclaration() || !aliasDecl?.isVariableDeclaration() || !srcDecl.inList || !aliasDecl.inList) return;
      if (srcDecl.container !== aliasDecl.container || (aliasDecl.key as number) !== (srcDecl.key as number) + 1) return;
      path.node.init = source.path.node.init;
      source.path.remove();
      changes++;
    },
  });
  if (changes) program.scope.crawl();
  return changes;
}

export function constantFoldPass(ast: t.File): number {
  let changes = foldExpressions(ast);
  changes += withProgram(ast, (program) => foldObjectAssignments(program));
  changes += withProgram(ast, (program) => inlineProxyObjects(program));
  changes += withProgram(ast, (program) => {
    program.scope.crawl();
    return inlineConstants(program);
  });
  return changes;
}
