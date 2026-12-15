import { t, literalValue } from './ast';

export function computeBinary(op: string, l: unknown, r: unknown): { value: unknown } | null {
  const a = l as never;
  const b = r as never;
  switch (op) {
    case '+': return { value: (a as number) + (b as number) };
    case '-': return { value: (a as number) - (b as number) };
    case '*': return { value: (a as number) * (b as number) };
    case '/': return { value: (a as number) / (b as number) };
    case '%': return { value: (a as number) % (b as number) };
    case '**': return { value: (a as number) ** (b as number) };
    case '==': return { value: a == b };
    case '!=': return { value: a != b };
    case '===': return { value: a === b };
    case '!==': return { value: a !== b };
    case '<': return { value: a < b };
    case '>': return { value: a > b };
    case '<=': return { value: a <= b };
    case '>=': return { value: a >= b };
    case '&': return { value: (a as number) & (b as number) };
    case '|': return { value: (a as number) | (b as number) };
    case '^': return { value: (a as number) ^ (b as number) };
    case '<<': return { value: (a as number) << (b as number) };
    case '>>': return { value: (a as number) >> (b as number) };
    case '>>>': return { value: (a as number) >>> (b as number) };
    default: return null;
  }
}

export function computeUnary(op: string, v: unknown): { value: unknown } | null {
  switch (op) {
    case '-': return { value: -(v as number) };
    case '+': return { value: +(v as number) };
    case '!': return { value: !v };
    case '~': return { value: ~(v as number) };
    case 'typeof': return { value: typeof v };
    default: return null;
  }
}

export function evalConst(node: t.Node | null | undefined): { value: unknown } | null {
  if (!node) return null;
  const lit = literalValue(node);
  if (lit) return lit;
  if (t.isParenthesizedExpression(node)) return evalConst(node.expression);
  if (t.isArrayExpression(node) && node.elements.length === 0) return null;
  if (t.isUnaryExpression(node)) {
    if (node.operator === '!' && (t.isArrayExpression(node.argument) || t.isObjectExpression(node.argument)) && isSideEffectFree(node.argument)) return { value: false };
    const v = evalConst(node.argument);
    return v ? computeUnary(node.operator, v.value) : null;
  }
  if (t.isBinaryExpression(node)) {
    if (t.isPrivateName(node.left)) return null;
    const l = evalConst(node.left);
    if (!l) return null;
    const r = evalConst(node.right);
    if (!r) return null;
    return computeBinary(node.operator, l.value, r.value);
  }
  if (t.isLogicalExpression(node)) {
    const l = evalConst(node.left);
    if (!l) return null;
    if (node.operator === '&&') return l.value ? evalConst(node.right) : l;
    if (node.operator === '||') return l.value ? l : evalConst(node.right);
    return l.value === null || l.value === undefined ? evalConst(node.right) : l;
  }
  return null;
}

export function isSideEffectFree(node: t.Node): boolean {
  if (t.isLiteral(node) && !t.isTemplateLiteral(node)) return true;
  if (t.isIdentifier(node)) return true;
  if (t.isArrayExpression(node)) return node.elements.every((e) => e !== null && !t.isSpreadElement(e) && isSideEffectFree(e));
  if (t.isObjectExpression(node)) return node.properties.every((p) => t.isObjectProperty(p) && !p.computed && isSideEffectFree(p.value));
  if (t.isUnaryExpression(node)) return node.operator !== 'delete' && isSideEffectFree(node.argument);
  if (t.isFunctionExpression(node) || t.isArrowFunctionExpression(node)) return true;
  return false;
}
