import { t, parseCode, generate } from './ast';

export type BundleKind = 'webpack4' | 'webpack5' | 'browserify' | 'none';

export interface BundleModule {
  id: string;
  name: string;
  code: string;
  deps: string[];
}

export interface BundleSplit {
  kind: BundleKind;
  modules: BundleModule[];
  entry?: string;
}

type ModuleFn = t.FunctionExpression | t.ArrowFunctionExpression;

const PATH_LIKE = /[\\/]|\.(?:m?js|cjs|jsx|tsx?|json|vue|css)$/i;

function moduleName(id: string): string {
  return PATH_LIKE.test(id) ? id : `module-${id}.js`;
}

function isModuleFn(node: t.Node | null | undefined): node is ModuleFn {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}

function keyString(node: t.Node): string | null {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isNumericLiteral(node)) return String(node.value);
  if (t.isIdentifier(node)) return node.name;
  return null;
}

function literalId(node: t.Node | undefined): string | null {
  if (t.isStringLiteral(node)) return node.value;
  if (t.isNumericLiteral(node)) return String(node.value);
  return null;
}

function bodyCode(fn: ModuleFn): string {
  if (t.isBlockStatement(fn.body)) return generate(t.program(fn.body.body, fn.body.directives));
  return generate(t.program([t.expressionStatement(fn.body)]));
}

function paramName(fn: ModuleFn, index: number): string | null {
  const p = fn.params[index];
  return t.isIdentifier(p) ? p.name : null;
}

function requireDeps(fn: ModuleFn, requireName: string | null): string[] {
  const deps: string[] = [];
  if (!requireName) return deps;
  t.traverseFast(fn.body, (node) => {
    if (!t.isCallExpression(node) || !t.isIdentifier(node.callee, { name: requireName })) return;
    const id = literalId(node.arguments[0] as t.Node | undefined);
    if (id !== null && !deps.includes(id)) deps.push(id);
  });
  return deps;
}

function collectModules(container: t.Node, requireIndex: number, fallbackRequire: string): BundleModule[] | null {
  const entries: Array<{ id: string; fn: ModuleFn }> = [];
  if (t.isArrayExpression(container)) {
    container.elements.forEach((el, i) => {
      if (isModuleFn(el)) entries.push({ id: String(i), fn: el });
    });
    if (!container.elements.every((el) => el === null || isModuleFn(el))) return null;
  } else if (t.isObjectExpression(container)) {
    for (const p of container.properties) {
      if (t.isObjectProperty(p) && !p.computed && isModuleFn(p.value)) {
        const id = keyString(p.key);
        if (id === null) return null;
        entries.push({ id, fn: p.value });
      } else if (t.isObjectMethod(p) && !p.computed) {
        const id = keyString(p.key);
        if (id === null) return null;
        entries.push({ id, fn: t.functionExpression(null, p.params, p.body) });
      } else {
        return null;
      }
    }
  } else {
    return null;
  }
  if (entries.length === 0) return null;
  return entries.map(({ id, fn }) => ({
    id,
    name: moduleName(id),
    code: bodyCode(fn),
    deps: requireDeps(fn, paramName(fn, requireIndex) ?? (fn.params.length > requireIndex ? null : fallbackRequire)),
  }));
}

function unwrapCallee(node: t.Node): t.Node {
  let n = node;
  while (t.isSequenceExpression(n)) n = n.expressions[n.expressions.length - 1];
  return n;
}

function webpackEntry(scope: t.Node, modules: Set<t.Node>): string | undefined {
  let entry: string | undefined;
  const visit = (node: t.Node): void => {
    if (modules.has(node)) return;
    if (t.isAssignmentExpression(node) && t.isMemberExpression(node.left) && !node.left.computed && t.isIdentifier(node.left.property, { name: 's' })) {
      const id = literalId(node.right);
      if (id !== null) entry = id;
    }
    if (t.isCallExpression(node) && t.isIdentifier(node.callee) && (node.callee.name === '__webpack_require__' || node.callee.name === '__nested_webpack_require__')) {
      const id = literalId(node.arguments[0] as t.Node | undefined);
      if (id !== null) entry = id;
    }
    for (const k of t.VISITOR_KEYS[node.type] ?? []) {
      const child = (node as unknown as Record<string, unknown>)[k];
      if (Array.isArray(child)) child.forEach((c) => c && typeof c === 'object' && visit(c as t.Node));
      else if (child && typeof child === 'object') visit(child as t.Node);
    }
  };
  visit(scope);
  return entry;
}

function moduleFnNodes(container: t.Node): Set<t.Node> {
  const set = new Set<t.Node>();
  if (t.isArrayExpression(container)) container.elements.forEach((e) => e && set.add(e));
  if (t.isObjectExpression(container)) container.properties.forEach((p) => set.add(t.isObjectProperty(p) ? p.value : p));
  return set;
}

function findWebpack5(ast: t.File): BundleSplit | null {
  let container: t.Node | null = null;
  t.traverseFast(ast, (node) => {
    if (container) return;
    if (t.isVariableDeclarator(node) && t.isIdentifier(node.id, { name: '__webpack_modules__' }) && node.init) container = node.init;
    if (t.isAssignmentExpression(node) && t.isIdentifier(node.left, { name: '__webpack_modules__' })) container = node.right;
  });
  if (!container) return null;
  const modules = collectModules(container, 2, '__webpack_require__');
  if (!modules) return null;
  return { kind: 'webpack5', modules, entry: webpackEntry(ast.program, moduleFnNodes(container)) };
}

function findBrowserify(ast: t.File): BundleSplit | null {
  let found: BundleSplit | null = null;
  t.traverseFast(ast, (node) => {
    if (found || !t.isCallExpression(node) || node.arguments.length !== 3) return;
    const [defs, cache, entries] = node.arguments;
    if (!t.isObjectExpression(defs) || !t.isObjectExpression(cache) || !t.isArrayExpression(entries)) return;
    const modules: BundleModule[] = [];
    for (const p of defs.properties) {
      if (!t.isObjectProperty(p) || !t.isArrayExpression(p.value) || p.value.elements.length < 1) return;
      const id = keyString(p.key);
      const [fn, map] = p.value.elements;
      if (id === null || !isModuleFn(fn)) return;
      const deps: string[] = [];
      if (t.isObjectExpression(map)) {
        for (const m of map.properties) {
          if (!t.isObjectProperty(m)) continue;
          const target = literalId(m.value);
          if (target !== null && !deps.includes(target)) deps.push(target);
        }
      }
      modules.push({ id, name: moduleName(id), code: bodyCode(fn), deps });
    }
    if (modules.length === 0) return;
    const entry = literalId(entries.elements[0] ?? undefined) ?? undefined;
    found = { kind: 'browserify', modules, entry };
  });
  return found;
}

function findWebpack4(ast: t.File): BundleSplit | null {
  let found: BundleSplit | null = null;
  t.traverseFast(ast, (node) => {
    if (found || !t.isCallExpression(node) || node.arguments.length !== 1) return;
    const callee = unwrapCallee(node.callee);
    if (!isModuleFn(callee) || callee.params.length < 1) return;
    const container = node.arguments[0];
    const modules = collectModules(container, 2, '__webpack_require__');
    if (!modules) return;
    found = { kind: 'webpack4', modules, entry: webpackEntry(callee.body, new Set()) };
  });
  return found;
}

export function splitBundle(code: string): BundleSplit {
  let ast: t.File;
  try {
    ast = parseCode(code).ast;
  } catch {
    return { kind: 'none', modules: [] };
  }
  return findWebpack5(ast) ?? findBrowserify(ast) ?? findWebpack4(ast) ?? { kind: 'none', modules: [] };
}
