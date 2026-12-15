import vm from 'node:vm';
import { t, generate, withProgram, isInside, type NodePath, type Binding } from './ast';

interface Group {
  arrayBinding: Binding;
  arrayNode: t.Node;
  decoders: Binding[];
  decoderNodes: t.Node[];
  rotators: NodePath<t.Statement>[];
  aliases: Binding[];
  removable: Set<t.Node>;
  clean: boolean;
}

function isStringArray(node: t.Node | null | undefined, min: number): node is t.ArrayExpression {
  return t.isArrayExpression(node) && node.elements.length >= min && node.elements.every((e) => t.isStringLiteral(e));
}

function arrayFunctionBindings(program: NodePath<t.Program>): Binding[] {
  const found: Binding[] = [];
  program.traverse({
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      const id = path.node.id;
      if (!id || path.node.params.length !== 0) return;
      let hasArray = false;
      let selfRef = false;
      path.traverse({
        ArrayExpression(p: NodePath<t.ArrayExpression>) {
          if (isStringArray(p.node, 1)) hasArray = true;
        },
        Identifier(p: NodePath<t.Identifier>) {
          if (p.node.name === id.name && p.node !== id) selfRef = true;
        },
      });
      const binding = path.parentPath.scope.getBinding(id.name);
      if (hasArray && selfRef && binding && binding.path.node === path.node) found.push(binding);
    },
    VariableDeclarator(path: NodePath<t.VariableDeclarator>) {
      if (!t.isIdentifier(path.node.id) || !isStringArray(path.node.init, 2)) return;
      const binding = path.scope.getBinding(path.node.id.name);
      if (binding && binding.path.node === path.node) found.push(binding);
    },
  });
  return found;
}

function functionBindingOf(fn: NodePath): Binding | null {
  if (fn.isFunctionDeclaration() && fn.node.id) {
    const b = fn.parentPath.scope.getBinding(fn.node.id.name);
    return b && b.path.node === fn.node ? b : null;
  }
  if ((fn.isFunctionExpression() || fn.isArrowFunctionExpression()) && fn.parentPath?.isVariableDeclarator()) {
    const decl = fn.parentPath.node as t.VariableDeclarator;
    if (!t.isIdentifier(decl.id)) return null;
    const b = fn.parentPath.scope.getBinding(decl.id.name);
    return b && b.path.node === decl ? b : null;
  }
  return null;
}

function rotatorStatement(ref: NodePath): NodePath<t.Statement> | null {
  const call = ref.parentPath;
  if (!call || !call.isCallExpression() || ref.listKey !== 'arguments') return null;
  const callee = call.get('callee') as NodePath;
  if (!callee.isFunctionExpression() && !callee.isArrowFunctionExpression()) return null;
  const src = generate(call.node);
  if (!src.includes('push') || !src.includes('shift')) return null;
  let stmt: NodePath | null = call.parentPath;
  while (stmt && (stmt.isUnaryExpression() || stmt.isParenthesizedExpression() || stmt.isSequenceExpression())) stmt = stmt.parentPath;
  if (!stmt || !stmt.isExpressionStatement()) return null;
  return stmt;
}

function collectAliases(decoders: Binding[]): Binding[] {
  const aliases: Binding[] = [];
  const queue = [...decoders];
  const seen = new Set<Binding>(decoders);
  while (queue.length) {
    const b = queue.shift() as Binding;
    for (const ref of b.referencePaths) {
      const parent = ref.parentPath;
      if (!parent?.isVariableDeclarator() || ref.key !== 'init') continue;
      const id = parent.node.id;
      if (!t.isIdentifier(id)) continue;
      const alias = parent.scope.getBinding(id.name);
      if (!alias || alias.path.node !== parent.node || !alias.constant || seen.has(alias)) continue;
      seen.add(alias);
      aliases.push(alias);
      queue.push(alias);
    }
  }
  return aliases;
}

function findGroups(program: NodePath<t.Program>): Group[] {
  const groups: Group[] = [];
  for (const arrayBinding of arrayFunctionBindings(program)) {
    const decoders: Binding[] = [];
    const rotators: NodePath<t.Statement>[] = [];
    let clean = true;
    for (const ref of arrayBinding.referencePaths) {
      if (isInside(ref, new Set([arrayBinding.path.node]))) continue;
      const rot = rotatorStatement(ref);
      if (rot) {
        rotators.push(rot);
        continue;
      }
      const fn = ref.findParent((p) => p.isFunction() && p.scope.parent === arrayBinding.scope) as NodePath | null;
      const fb = fn ? functionBindingOf(fn) : null;
      if (fb && fb !== arrayBinding) {
        if (!decoders.includes(fb)) decoders.push(fb);
      } else {
        clean = false;
      }
    }
    if (!decoders.length) continue;
    const aliases = collectAliases(decoders);
    const arrayNode = arrayBinding.path.node;
    const decoderNodes = decoders.map((d) => d.path.node);
    const removable = new Set<t.Node>([arrayNode, ...decoderNodes, ...rotators.map((r) => r.node), ...aliases.map((a) => a.path.node)]);
    groups.push({ arrayBinding, arrayNode, decoders, decoderNodes, rotators, aliases, removable, clean });
  }
  return groups;
}

function sourceFor(binding: Binding): string {
  const node = binding.path.node;
  if (t.isVariableDeclarator(node)) return `var ${generate(node)};`;
  return generate(node);
}

function buildSandbox(group: Group): { call: (args: unknown[][]) => unknown[] } | null {
  const parts = [sourceFor(group.arrayBinding), ...group.decoders.map(sourceFor), ...group.rotators.map((r) => generate(r.node))];
  const names = group.decoders.map((d) => d.identifier.name);
  const script = `${parts.join('\n')}\nglobalThis.__deobfDecoders = [${names.join(',')}];`;
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  try {
    vm.runInContext(script, context, { timeout: 2000 });
  } catch {
    return null;
  }
  return {
    call(args: unknown[][]) {
      context.__deobfInput = JSON.stringify(args);
      const out = vm.runInContext(
        `JSON.stringify(JSON.parse(__deobfInput).map(function (c) { try { var r = __deobfDecoders[c[0]].apply(null, c[1]); return typeof r === 'string' ? [r] : null; } catch (e) { return null; } }))`,
        context,
        { timeout: 2000 },
      ) as string;
      return JSON.parse(out) as unknown[];
    },
  };
}

function decodeGroup(group: Group, warnings: string[]): number {
  const sandbox = buildSandbox(group);
  if (!sandbox) {
    warnings.push(`stringArray: could not evaluate decoder ${group.decoders.map((d) => d.identifier.name).join(', ')}`);
    return 0;
  }
  const targets: Array<{ path: NodePath<t.CallExpression>; index: number; args: unknown[] }> = [];
  const owners: Array<[Binding, number]> = group.decoders.map((d, i) => [d, i]);
  const decoderIndex = new Map<Binding, number>(owners);
  for (const alias of group.aliases) {
    let target: Binding | undefined = alias;
    const seen = new Set<Binding>();
    while (target && !decoderIndex.has(target) && !seen.has(target)) {
      seen.add(target);
      const init: t.Expression | null | undefined = (target.path.node as t.VariableDeclarator).init;
      target = t.isIdentifier(init) ? target.path.scope.getBinding(init.name) : undefined;
    }
    if (target && decoderIndex.has(target)) owners.push([alias, decoderIndex.get(target) as number]);
  }
  for (const [binding, index] of owners) {
    for (const ref of binding.referencePaths) {
      if (isInside(ref, group.removable)) continue;
      const call = ref.parentPath;
      if (!call?.isCallExpression() || ref.key !== 'callee') continue;
      const args: unknown[] = [];
      let ok = true;
      for (const arg of call.get('arguments') as NodePath[]) {
        const ev = arg.evaluate();
        if (!ev.confident || (typeof ev.value !== 'number' && typeof ev.value !== 'string')) {
          ok = false;
          break;
        }
        args.push(ev.value);
      }
      if (ok) targets.push({ path: call, index, args });
    }
  }
  if (!targets.length) return 0;
  let results: unknown[];
  try {
    results = sandbox.call(targets.map((x) => [x.index, x.args]));
  } catch (e) {
    warnings.push(`stringArray: decoder evaluation failed: ${(e as Error).message}`);
    return 0;
  }
  let changes = 0;
  targets.forEach((target, i) => {
    const r = results[i];
    if (Array.isArray(r) && typeof r[0] === 'string') {
      target.path.replaceWith(t.stringLiteral(r[0]));
      changes++;
    }
  });
  return changes;
}

function externalRefs(binding: Binding, removable: Set<t.Node>): boolean {
  return binding.referencePaths.some((r) => !isInside(r, removable)) || binding.constantViolations.some((r) => !isInside(r, removable));
}

function removeGroups(program: NodePath<t.Program>): number {
  let changes = 0;
  for (const group of findGroups(program)) {
    if (!group.clean) continue;
    const all = [group.arrayBinding, ...group.decoders, ...group.aliases];
    if (all.some((b) => externalRefs(b, group.removable))) continue;
    for (const rot of group.rotators) {
      if (!rot.removed) rot.remove();
    }
    for (const b of [...group.aliases, ...group.decoders, group.arrayBinding]) {
      if (!b.path.removed && b.path.node) b.path.remove();
    }
    changes++;
  }
  return changes;
}

export function stringArrayDecode(ast: t.File, warnings: string[]): number {
  return withProgram(ast, (program) => {
    let changes = 0;
    for (const group of findGroups(program)) changes += decodeGroup(group, warnings);
    return changes;
  });
}

export function stringArrayCleanup(ast: t.File): number {
  return withProgram(ast, (program) => removeGroups(program));
}
