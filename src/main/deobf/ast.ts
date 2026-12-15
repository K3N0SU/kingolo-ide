import { parse } from '@babel/parser';
import traverseModule, { type NodePath, type Binding, type Scope } from '@babel/traverse';
import { generate as generateCode } from '@babel/generator';
import * as t from '@babel/types';

export { t };
export type { NodePath, Binding, Scope };

export const traverse = traverseModule;

export interface ParseOutcome {
  ast: t.File;
  errors: string[];
}

export function parseCode(code: string): ParseOutcome {
  const ast = parse(code, {
    sourceType: 'unambiguous',
    errorRecovery: true,
    allowReturnOutsideFunction: true,
    plugins: ['jsx'],
  }) as unknown as t.File & { errors?: Array<{ message?: string }> };
  const errors = (ast.errors ?? []).map((e) => String(e.message ?? e));
  return { ast, errors };
}

export function generate(ast: t.Node): string {
  return generateCode(ast, { comments: true, jsescOption: { minimal: true } }).code;
}

export function stripStringRaw(ast: t.Node): void {
  t.traverseFast(ast, (node) => {
    if (t.isStringLiteral(node) && node.extra) node.extra = undefined;
  });
}

export function withProgram<T>(ast: t.File, fn: (program: NodePath<t.Program>) => T): T {
  let result: T | undefined;
  let found = false;
  traverse(ast, {
    Program(path: NodePath<t.Program>) {
      result = fn(path);
      found = true;
      path.stop();
    },
  });
  if (!found) throw new Error('no program');
  return result as T;
}

export const OBF_NAME = /^_0x[0-9a-f]+$/i;

export function isInside(path: NodePath, nodes: Set<t.Node>): boolean {
  let p: NodePath | null = path;
  while (p) {
    if (nodes.has(p.node)) return true;
    p = p.parentPath;
  }
  return false;
}

export function isDescendantScope(scope: Scope, ancestor: Scope): boolean {
  let s: Scope | undefined = scope;
  while (s) {
    if (s === ancestor) return true;
    s = s.parent;
  }
  return false;
}

export function literalValue(node: t.Node | null | undefined): { value: unknown } | null {
  if (!node) return null;
  if (t.isNumericLiteral(node) || t.isStringLiteral(node) || t.isBooleanLiteral(node)) return { value: node.value };
  if (t.isNullLiteral(node)) return { value: null };
  if (t.isUnaryExpression(node) && node.operator === '-' && t.isNumericLiteral(node.argument)) return { value: -node.argument.value };
  return null;
}

export function isPrimitiveLiteral(node: t.Node | null | undefined): boolean {
  return literalValue(node) !== null;
}

export function valueNode(value: unknown): t.Expression | null {
  if (typeof value === 'string') return t.stringLiteral(value);
  if (typeof value === 'boolean') return t.booleanLiteral(value);
  if (value === null) return t.nullLiteral();
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) return null;
    if (value < 0) return t.unaryExpression('-', t.numericLiteral(-value));
    return t.numericLiteral(value);
  }
  return null;
}
