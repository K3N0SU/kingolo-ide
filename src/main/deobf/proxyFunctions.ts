import { t, traverse, OBF_NAME, type NodePath, type Binding } from './ast';
import { templateFromFunction, instantiate } from './inline';

function functionBinding(path: NodePath<t.FunctionDeclaration>): Binding | null {
  const id = path.node.id;
  if (!id) return null;
  const b = path.parentPath.scope.getBinding(id.name);
  return b && b.path.node === path.node && b.constant ? b : null;
}

export function proxyFunctionsPass(ast: t.File): number {
  let changes = 0;
  const candidates: Array<{ path: NodePath<t.FunctionDeclaration> }> = [];
  traverse(ast, {
    FunctionDeclaration(path: NodePath<t.FunctionDeclaration>) {
      const binding = functionBinding(path);
      if (!binding || binding.referencePaths.length === 0) return;
      if (path.parentPath.isExportNamedDeclaration() || path.parentPath.isExportDefaultDeclaration()) return;
      candidates.push({ path });
    },
  });
  for (const { path } of candidates) {
    if (path.removed || !path.node.id) continue;
    const binding = path.parentPath.scope.getBinding(path.node.id.name);
    if (!binding || binding.path.node !== path.node || !binding.constant) continue;
    const template = templateFromFunction(path.node, path.scope);
    if (!template) continue;
    let inlined = 0;
    for (const ref of [...binding.referencePaths].sort((x, y) => (y.node.start ?? 0) - (x.node.start ?? 0))) {
      const call = ref.parentPath;
      if (ref.removed || !call?.isCallExpression() || ref.key !== 'callee' || ref.findParent((p) => p.node === path.node)) continue;
      const expr = instantiate(template, call);
      if (!expr) continue;
      try {
        call.replaceWith(expr);
        inlined++;
      } catch {
        continue;
      }
    }
    if (inlined === 0) continue;
    changes += inlined;
    const name = path.node.id.name;
    path.parentPath.scope.getProgramParent().crawl();
    const fresh = path.parentPath.scope.getBinding(name);
    if (fresh && fresh.path.node === path.node && fresh.referencePaths.length === 0 && (!path.parentPath.isProgram() || OBF_NAME.test(name))) {
      path.remove();
      changes++;
    }
  }
  return changes;
}
