import vm from 'node:vm';
import { t, traverse, parseCode, generate, type NodePath } from './ast';

const MAX_LAYERS = 5;

const SAFE_GLOBALS = new Set([
  'String', 'Number', 'Boolean', 'Array', 'Object', 'Math', 'RegExp', 'JSON', 'Date',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'atob', 'btoa',
  'decodeURIComponent', 'encodeURIComponent', 'decodeURI', 'encodeURI', 'escape', 'unescape',
  'undefined', 'NaN', 'Infinity',
]);

type Target = { kind: 'eval' | 'function'; arg: NodePath<t.Expression> };

function isGlobalRef(path: NodePath, name: string): boolean {
  return path.isIdentifier({ name }) && !path.scope.hasBinding(name, { noGlobals: true });
}

function isFunctionCtor(path: NodePath): boolean {
  return isGlobalRef(path, 'Function');
}

function matchTarget(expr: NodePath<t.Expression>): Target | null {
  if (expr.isCallExpression()) {
    const callee = expr.get('callee');
    const args = expr.get('arguments');
    if (isGlobalRef(callee, 'eval') && args.length === 1 && args[0].isExpression()) {
      return { kind: 'eval', arg: args[0] as NodePath<t.Expression> };
    }
    if (args.length === 0 && (callee.isNewExpression() || callee.isCallExpression())) {
      const inner = callee as NodePath<t.NewExpression | t.CallExpression>;
      const innerArgs = inner.get('arguments');
      if (isFunctionCtor(inner.get('callee')) && innerArgs.length === 1 && innerArgs[0].isExpression()) {
        return { kind: 'function', arg: innerArgs[0] as NodePath<t.Expression> };
      }
    }
  }
  return null;
}

function rootIdentifier(node: t.Node): t.Identifier | null {
  let n: t.Node = node;
  while (t.isMemberExpression(n)) n = n.object;
  return t.isIdentifier(n) ? n : null;
}

function bindingInside(path: NodePath, name: string, root: t.Node): boolean {
  const binding = path.scope.getBinding(name);
  if (!binding) return false;
  let p: NodePath | null = binding.path;
  while (p) {
    if (p.node === root) return true;
    p = p.parentPath;
  }
  return false;
}

function sideEffectReason(arg: NodePath<t.Expression>): string | null {
  const root = arg.node;
  let reason: string | null = null;
  const fail = (r: string) => { if (!reason) reason = r; };
  const checkTarget = (path: NodePath, target: t.Node) => {
    const id = rootIdentifier(target);
    if (!id) {
      if (!t.isPattern(target)) fail('assignment to a computed target');
      return;
    }
    if (!bindingInside(path, id.name, root)) fail(`writes to outer binding ${id.name}`);
  };
  if (arg.isIdentifier()) {
    if (!SAFE_GLOBALS.has(arg.node.name) || bindingInside(arg, arg.node.name, root)) fail(`references ${arg.node.name}`);
  }
  arg.traverse({
    Identifier(path: NodePath<t.Identifier>) {
      if (!path.isReferencedIdentifier()) return;
      const name = path.node.name;
      if (bindingInside(path, name, root)) return;
      if (path.scope.hasBinding(name, { noGlobals: true })) fail(`references outer binding ${name}`);
      else if (!SAFE_GLOBALS.has(name)) fail(`references global ${name}`);
    },
    ThisExpression(path: NodePath<t.ThisExpression>) {
      if (!path.getFunctionParent()) fail('uses this');
    },
    AssignmentExpression(path: NodePath<t.AssignmentExpression>) {
      checkTarget(path, path.node.left);
    },
    UpdateExpression(path: NodePath<t.UpdateExpression>) {
      checkTarget(path, path.node.argument);
    },
    UnaryExpression(path: NodePath<t.UnaryExpression>) {
      if (path.node.operator === 'delete') checkTarget(path, path.node.argument);
    },
    'AwaitExpression|YieldExpression|ImportExpression|MetaProperty|TaggedTemplateExpression'(path: NodePath) {
      fail(`contains ${path.node.type}`);
    },
  });
  return reason;
}

function evaluateArgument(source: string): { value: string } | { error: string } {
  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.atob = (s: string) => Buffer.from(String(s), 'base64').toString('latin1');
  sandbox.btoa = (s: string) => Buffer.from(String(s), 'latin1').toString('base64');
  Object.freeze(sandbox);
  try {
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    const value = vm.runInContext(`'use strict';\n(${source}\n)`, context, { timeout: 1000 }) as unknown;
    if (typeof value !== 'string') return { error: `argument evaluated to ${typeof value}, not a string` };
    return { value };
  } catch (e) {
    return { error: (e as Error).message ?? String(e) };
  }
}

function unpackOnce(ast: t.File, warnings: string[]): number {
  let changes = 0;
  const statements: NodePath<t.ExpressionStatement>[] = [];
  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      for (const s of path.get('body')) if (s.isExpressionStatement()) statements.push(s);
      path.stop();
    },
  });
  for (const stmt of statements) {
    let expr = stmt.get('expression') as NodePath<t.Expression>;
    if (expr.isUnaryExpression() && (expr.node.operator === '!' || expr.node.operator === 'void')) expr = expr.get('argument') as NodePath<t.Expression>;
    const target = matchTarget(expr);
    if (!target) continue;
    const label = target.kind === 'eval' ? 'eval' : 'Function';
    const reason = sideEffectReason(target.arg);
    if (reason) {
      warnings.push(`unpack: left ${label}(...) untouched: argument ${reason}`);
      continue;
    }
    const result = evaluateArgument(generate(target.arg.node));
    if ('error' in result) {
      warnings.push(`unpack: left ${label}(...) untouched: ${result.error}`);
      continue;
    }
    const parsed = parseCode(result.value);
    if (parsed.errors.length) {
      warnings.push(`unpack: ${label} payload did not parse cleanly: ${parsed.errors[0]}`);
      continue;
    }
    const body = parsed.ast.program.body;
    if (body.length === 0) stmt.remove();
    else stmt.replaceWithMultiple(body);
    changes++;
  }
  return changes;
}

export function unpackPass(ast: t.File, warnings: string[]): number {
  let total = 0;
  for (let layer = 0; layer < MAX_LAYERS; layer++) {
    const n = unpackOnce(ast, warnings);
    if (!n) break;
    total += n;
    ast.program = parseCode(generate(ast)).ast.program;
  }
  return total;
}
