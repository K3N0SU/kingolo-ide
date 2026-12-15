import { parseCode, generate, stripStringRaw, t } from './ast';
import { normalizePass } from './normalize';
import { stringArrayDecode, stringArrayCleanup } from './stringArray';
import { constantFoldPass } from './constantFold';
import { deadCodePass } from './deadCode';
import { proxyFunctionsPass } from './proxyFunctions';
import { unflattenPass } from './unflatten';
import { unpackPass } from './unpack';

export { collectRenameCandidates, applyRenames, type RenameCandidate } from './rename';
export { resolveSourceMap, findSourceMapUrl, type MappedSource } from './sourceMap';
export { splitBundle, type BundleKind, type BundleModule, type BundleSplit } from './bundle';
export { parseClassFile, disassemble, decompileWithJar, type ClassFile } from './javaClass';
export { hexDump, hexRows, type HexRow } from './hex';

export type DeobfPass = 'unpack' | 'unflatten' | 'normalize' | 'stringArray' | 'constantFold' | 'deadCode' | 'proxyFunctions' | 'beautify';

export interface DeobfStep {
  pass: DeobfPass | string;
  changes: number;
}

export interface DeobfResult {
  code: string;
  steps: DeobfStep[];
  warnings: string[];
}

const ALL_PASSES: DeobfPass[] = ['unpack', 'normalize', 'stringArray', 'constantFold', 'unflatten', 'deadCode', 'proxyFunctions', 'beautify'];
const LOOP_ORDER: DeobfPass[] = ['unpack', 'normalize', 'stringArray', 'proxyFunctions', 'constantFold', 'unflatten', 'deadCode'];

function runPass(pass: DeobfPass, ast: t.File, warnings: string[]): number {
  switch (pass) {
    case 'unpack': return unpackPass(ast, warnings);
    case 'unflatten': return unflattenPass(ast);
    case 'normalize': return normalizePass(ast);
    case 'stringArray': return stringArrayDecode(ast, warnings);
    case 'constantFold': return constantFoldPass(ast);
    case 'deadCode': return deadCodePass(ast);
    case 'proxyFunctions': return proxyFunctionsPass(ast);
    default: return 0;
  }
}

function applyPass(pass: DeobfPass, code: string, warnings: string[]): { code: string; changes: number } {
  try {
    const { ast } = parseCode(code);
    const changes = runPass(pass, ast, warnings);
    if (!changes) return { code, changes: 0 };
    return { code: generate(ast), changes };
  } catch (e) {
    warnings.push(`${pass}: ${(e as Error).message ?? String(e)}`);
    return { code, changes: 0 };
  }
}

function applyCleanup(code: string, warnings: string[]): { code: string; changes: number } {
  try {
    const { ast } = parseCode(code);
    const changes = stringArrayCleanup(ast);
    if (!changes) return { code, changes: 0 };
    return { code: generate(ast), changes };
  } catch (e) {
    warnings.push(`stringArray: cleanup failed: ${(e as Error).message ?? String(e)}`);
    return { code, changes: 0 };
  }
}

export function deobfuscate(source: string, opts?: { passes?: DeobfPass[]; maxIterations?: number }): DeobfResult {
  const enabled = new Set<DeobfPass>(opts?.passes ?? ALL_PASSES);
  const maxIterations = Math.max(1, opts?.maxIterations ?? 6);
  const warnings: string[] = [];
  const totals = new Map<string, number>();
  const record = (pass: string, n: number) => totals.set(pass, (totals.get(pass) ?? 0) + n);
  let code: string;
  try {
    const parsed = parseCode(source);
    for (const err of parsed.errors) warnings.push(`parse: ${err}`);
    code = generate(parsed.ast);
  } catch (e) {
    return { code: source, steps: [], warnings: [`parse failed: ${(e as Error).message ?? String(e)}`] };
  }
  for (const pass of LOOP_ORDER) if (enabled.has(pass)) record(pass, 0);
  for (let i = 0; i < maxIterations; i++) {
    let round = 0;
    for (const pass of LOOP_ORDER) {
      if (!enabled.has(pass)) continue;
      const res = applyPass(pass, code, warnings);
      code = res.code;
      record(pass, res.changes);
      round += res.changes;
      if (pass === 'stringArray') {
        const clean = applyCleanup(code, warnings);
        code = clean.code;
        record(pass, clean.changes);
        round += clean.changes;
      }
    }
    if (round === 0) break;
  }
  if (enabled.has('beautify')) {
    try {
      const before = code;
      const { ast } = parseCode(code);
      stripStringRaw(ast);
      code = generate(ast);
      record('beautify', before === code ? 0 : 1);
    } catch (e) {
      warnings.push(`beautify: ${(e as Error).message ?? String(e)}`);
      record('beautify', 0);
    }
  }
  const steps: DeobfStep[] = [...totals.entries()].map(([pass, changes]) => ({ pass, changes }));
  return { code, steps, warnings: [...new Set(warnings)] };
}
