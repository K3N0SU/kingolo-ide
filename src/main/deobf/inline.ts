import { t, type NodePath, type Scope } from './ast';

export interface InlineTemplate {
  params: string[];
  body: t.Expression;
  scope: Scope;
}

const UNSAFE = new Set([
  'ThisExpression',
  'Super',
  'AssignmentExpression',
  'UpdateExpression',
  'YieldExpression',
  'AwaitExpression',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'ClassExpression',
  'MetaProperty',
]);

export function templateFromFunction(fn: t.Function, scope: Scope): InlineTemplate | null {
  if (fn.async || fn.generator) return null;
  if (!fn.params.every((p) => t.isIdentifier(p))) return null;
  const params = (fn.params as t.Identifier[]).map((p) => p.name);
  if (new Set(params).size !== params.length) return null;
  let body: t.Expression | null = null;
  if (t.isBlockStatement(fn.body)) {
    if (fn.body.body.length !== 1 || fn.body.directives.length) return null;
    const stmt = fn.body.body[0];
    if (!t.isReturnStatement(stmt) || !stmt.argument) return null;
    body = stmt.argument;
  } else {
    body = fn.body;
  }
  let ok = true;
  t.traverseFast(body, (node) => {
    if (UNSAFE.has(node.type)) ok = false;
    if (t.isIdentifier(node) && node.name === 'arguments') ok = false;
  });
  if (!ok) return null;
  return { params, body, scope };
}

function isPureArg(node: t.Node): boolean {
  return t.isLiteral(node) && !t.isTemplateLiteral(node) || t.isIdentifier(node) || (t.isUnaryExpression(node) && node.operator === '-' && t.isNumericLiteral(node.argument));
}

function freeIdentifiers(body: t.Expression, params: string[]): { names: string[]; paramOrder: string[]; branching: boolean } {
  const names: string[] = [];
  const paramOrder: string[] = [];
  let branching = false;
  const visit = (node: t.Node | null | undefined, parent: t.Node | null, key: string): void => {
    if (!node) return;
    if (t.isLogicalExpression(node) || t.isConditionalExpression(node)) branching = true;
    if (t.isIdentifier(node)) {
      if (parent && (t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) && key === 'property' && !parent.computed) return;
      if (parent && t.isObjectProperty(parent) && key === 'key' && !parent.computed) return;
      if (params.includes(node.name)) paramOrder.push(node.name);
      else names.push(node.name);
      return;
    }
    for (const k of t.VISITOR_KEYS[node.type] ?? []) {
      const child = (node as unknown as Record<string, unknown>)[k];
      if (Array.isArray(child)) child.forEach((c) => visit(c as t.Node, node, k));
      else if (child && typeof child === 'object') visit(child as t.Node, node, k);
    }
  };
  visit(body, null, '');
  return { names, paramOrder, branching };
}

export function instantiate(template: InlineTemplate, call: NodePath<t.CallExpression>): t.Expression | null {
  const args = call.node.arguments;
  if (args.length !== template.params.length) return null;
  if (args.some((a) => !t.isExpression(a))) return null;
  const info = freeIdentifiers(template.body, template.params);
  for (const name of info.names) {
    if (template.params.includes(name)) continue;
    if (template.scope.getBinding(name) !== call.scope.getBinding(name)) return null;
  }
  const allPure = args.every((a) => isPureArg(a));
  if (!allPure) {
    if (info.branching) return null;
    if (info.paramOrder.length !== template.params.length) return null;
    if (info.paramOrder.some((name, i) => name !== template.params[i])) return null;
  }
  const map = new Map<string, t.Expression>();
  template.params.forEach((p, i) => map.set(p, args[i] as t.Expression));
  const clone = t.cloneNode(template.body, true, true);
  const replace = (node: t.Node, parent: t.Node | null, key: string): t.Node => {
    if (t.isIdentifier(node)) {
      if (parent && (t.isMemberExpression(parent) || t.isOptionalMemberExpression(parent)) && key === 'property' && !parent.computed) return node;
      if (parent && t.isObjectProperty(parent) && key === 'key' && !parent.computed) return node;
      const arg = map.get(node.name);
      return arg ? t.cloneNode(arg, true) : node;
    }
    for (const k of t.VISITOR_KEYS[node.type] ?? []) {
      const rec = node as unknown as Record<string, unknown>;
      const child = rec[k];
      if (Array.isArray(child)) rec[k] = child.map((c) => (c && typeof c === 'object' ? replace(c as t.Node, node, k) : c));
      else if (child && typeof child === 'object') rec[k] = replace(child as t.Node, node, k);
    }
    return node;
  };
  return replace(clone, null, '') as t.Expression;
}
