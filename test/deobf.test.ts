import vm from 'node:vm';
import { describe, it, expect } from 'vitest';
import JavaScriptObfuscator from 'javascript-obfuscator';
import { deobfuscate, collectRenameCandidates, applyRenames, resolveSourceMap, findSourceMapUrl } from '../src/main/deobf/index';

const PROGRAM = `
function compute(values) {
  var total = 0;
  var label = 'sum';
  var factor = 3;
  for (var i = 0; i < values.length; i++) {
    total += values[i] * factor;
  }
  var message = label + ':' + total;
  console.log(message);
  return total;
}
function describeShape(kind) {
  if (kind === 'circle') {
    return 'round shape';
  } else if (kind === 'square') {
    return 'four sides';
  }
  return 'unknown ' + kind;
}
var shapes = ['circle', 'square', 'hexagon'];
for (var j = 0; j < shapes.length; j++) {
  console.log(describeShape(shapes[j]));
}
console.log(compute([1, 2, 3, 4]));
var config = { name: 'deobf-test', version: 7, enabled: true };
console.log(config.name + '@' + config.version, config.enabled ? 'on' : 'off');
`;

const DECODED = ['round shape', 'four sides', 'deobf-test', 'hexagon', 'circle', 'square', 'unknown '];

function run(code: string): string[] {
  const lines: string[] = [];
  const context = vm.createContext({
    console: { log: (...args: unknown[]) => lines.push(args.map((a) => String(a)).join(' ')) },
  });
  vm.runInContext(code, context, { timeout: 5000 });
  return lines;
}

function obfuscate(options: Record<string, unknown>): string {
  return JavaScriptObfuscator.obfuscate(PROGRAM, { seed: 1, ...options }).getObfuscatedCode();
}

function arrayFunctionName(code: string): string | null {
  const m = /function (_0x[0-9a-f]+)\(\)\{(?:var|const|let) _0x[0-9a-f]+=\[/.exec(code);
  return m ? m[1] : null;
}

function decoderName(code: string): string | null {
  const m = /function (_0x[0-9a-f]+)\((_0x[0-9a-f]+),_0x[0-9a-f]+\)\{\2=\2-/.exec(code);
  return m ? m[1] : null;
}

function wordRegex(name: string): RegExp {
  return new RegExp(`\\b${name}\\b`);
}

const expected = run(PROGRAM);

describe('deobfuscate javascript-obfuscator samples', () => {
  const cases: Array<{ title: string; options: Record<string, unknown>; full: boolean }> = [
    { title: 'string array with rotate and shuffle', options: { stringArray: true, rotateStringArray: true, shuffleStringArray: true, stringArrayThreshold: 1 }, full: true },
    { title: 'base64 string array encoding', options: { stringArray: true, stringArrayEncoding: ['base64'], stringArrayThreshold: 1 }, full: true },
    { title: 'rc4 string array encoding', options: { stringArray: true, stringArrayEncoding: ['rc4'], stringArrayThreshold: 1 }, full: true },
    { title: 'control flow flattening with dead code injection', options: { controlFlowFlattening: true, controlFlowFlatteningThreshold: 1, deadCodeInjection: true, deadCodeInjectionThreshold: 1, stringArrayThreshold: 1 }, full: true },
    { title: 'hexadecimal identifiers, numbers to expressions and simplify', options: { identifierNamesGenerator: 'hexadecimal', numbersToExpressions: true, simplify: true, stringArrayThreshold: 1 }, full: true },
    { title: 'rc4 with function wrappers, index shift and calls transform', options: { stringArrayEncoding: ['rc4'], stringArrayWrappersType: 'function', stringArrayWrappersCount: 3, stringArrayWrappersParametersMaxCount: 5, stringArrayWrappersChainedCalls: true, stringArrayIndexShift: true, stringArrayCallsTransform: true, stringArrayCallsTransformThreshold: 1, stringArrayThreshold: 1 }, full: true },
    { title: 'combined flattening, base64, split strings and object key transform', options: { controlFlowFlattening: true, controlFlowFlatteningThreshold: 1, deadCodeInjection: true, deadCodeInjectionThreshold: 1, stringArrayEncoding: ['base64'], splitStrings: true, splitStringsChunkLength: 3, transformObjectKeys: true, unicodeEscapeSequence: true, identifierNamesGenerator: 'hexadecimal', numbersToExpressions: true, stringArrayThreshold: 1 }, full: true },
    { title: 'self defending code', options: { selfDefending: true, stringArrayThreshold: 1 }, full: true },
  ];
  for (const c of cases) {
    it(c.title, () => {
      const obf = obfuscate(c.options);
      expect(run(obf)).toEqual(expected);
      const result = deobfuscate(obf);
      expect(run(result.code)).toEqual(expected);
      for (const s of DECODED) expect(result.code).toContain(s);
      const arr = arrayFunctionName(obf);
      const dec = decoderName(obf);
      if (c.full) {
        expect(arr).not.toBeNull();
        expect(dec).not.toBeNull();
        expect(result.code).not.toMatch(wordRegex(arr as string));
        expect(result.code).not.toMatch(wordRegex(dec as string));
        expect(result.code).not.toContain('parseInt');
      }
      expect(result.steps.find((s) => s.pass === 'stringArray')?.changes ?? 0).toBeGreaterThan(0);
    });
  }

  it('flattens the control-flow switch dispatcher of a flattened sample', () => {
    const obf = obfuscate({ controlFlowFlattening: true, controlFlowFlatteningThreshold: 1, stringArray: false });
    expect(obf).toMatch(/split/);
    const result = deobfuscate(obf);
    expect(run(result.code)).toEqual(expected);
    expect(result.code).not.toMatch(/switch\s*\(/);
    expect(result.code).not.toContain("split('|')");
  });
});

describe('normalize and folding', () => {
  it('normalizes hex numbers and string escapes', () => {
    const { code } = deobfuscate(`console['log']("\\x48\\x65\\u006c\\u006co", 0x1f, 0o17, !0, !1, !![], void 0);`, { passes: ['normalize', 'beautify'] });
    expect(code).toContain('console.log(');
    expect(code).toContain('Hello');
    expect(code).toContain('31');
    expect(code).toContain('15');
    expect(code).toContain('true, false, true, undefined');
    expect(code).not.toContain('\\x');
    expect(code).not.toContain('0x');
  });

  it('keeps void 0 when undefined is shadowed', () => {
    const { code } = deobfuscate(`function f(undefined) { return void 0; }`, { passes: ['normalize'] });
    expect(code).toContain('void 0');
  });

  it('folds arithmetic, string concatenation and typeof', () => {
    const { code } = deobfuscate(`var a = -0x1 * 0x5 + 0x2 * 0x3; var b = 'ab' + 'cd' + 'ef'; var c = typeof 'x'; console.log(a, b, c);`);
    expect(code).toContain('console.log(1, "abcdef", "string")'.replace(/"/g, code.includes("'abcdef'") ? "'" : '"'));
  });

  it('inlines proxy objects that are never mutated', () => {
    const src = `function f(x) { var p = { 'aBc': 'hello', 'XyZ': function (a, b) { return a + b; } }; return p['XyZ'](p['aBc'], x); } console.log(f(1));`;
    const { code } = deobfuscate(src);
    expect(run(code)).toEqual(['hello1']);
    expect(code).not.toContain('XyZ');
  });

  it('inlines trivial proxy functions', () => {
    const src = `(function () { function add(a, b) { return a + b; } function call(fn, v) { return fn(v); } var _0x1a2b = function () {}; console.log(add(2, 3), call(String, 7)); })();`;
    const { code } = deobfuscate(src);
    expect(run(code)).toEqual(['5 7']);
    expect(code).not.toContain('function add');
    expect(code).not.toContain('function call');
    expect(code).toContain('console.log(5, String(7))');
    const top = deobfuscate(`function add(a, b) { return a + b; } console.log(add(2, 3));`).code;
    expect(top).toContain('function add');
    expect(top).toContain('console.log(5)');
  });
});

describe('dead code', () => {
  it('removes opaque predicates and literal conditionals', () => {
    const src = `if ('abc' === 'abc') { console.log('kept'); } else { console.log('dropped1'); } if ('xQz' !== 'xQz') { console.log('dropped2'); } console.log(1 === 2 ? 'dropped3' : 'kept2');`;
    const { code } = deobfuscate(src);
    expect(run(code)).toEqual(['kept', 'kept2']);
    expect(code).not.toContain('dropped');
    expect(code).not.toContain('if');
  });

  it('removes unreachable statements after return', () => {
    const { code } = deobfuscate(`function f() { return 1; console.log('never'); var x = 2; } console.log(f());`);
    expect(code).not.toContain('never');
    expect(run(code)).toEqual(['1']);
  });

  it('flattens switch dispatch loops', () => {
    const src = `function f() { var order = '2|0|1'.split('|'), i = 0; while (!![]) { switch (order[i++]) { case '0': console.log('second'); continue; case '1': console.log('third'); continue; case '2': console.log('first'); continue; } break; } } f();`;
    const { code } = deobfuscate(src);
    expect(run(code)).toEqual(['first', 'second', 'third']);
    expect(code).not.toContain('switch');
    expect(code).not.toContain('while');
    expect(code.indexOf('first')).toBeLessThan(code.indexOf('second'));
  });
});

describe('renaming', () => {
  const src = `var a = 1;\nfunction f(b) {\n  var a = b + 2;\n  return a;\n}\nconsole.log(a, f(a));\n`;

  it('collects minified bindings with stable ids', () => {
    const candidates = collectRenameCandidates(src);
    const ids = candidates.map((c) => c.id);
    expect(ids).toContain('1:4:a');
    expect(ids).toContain('3:6:a');
    expect(ids).toContain('2:9:f');
    expect(ids).toContain('2:11:b');
    const b = candidates.find((c) => c.id === '2:11:b');
    expect(b?.kind).toBe('param');
    expect(candidates.find((c) => c.id === '2:9:f')?.kind).toBe('function');
    expect(candidates.every((c) => c.snippet.length <= 160)).toBe(true);
  });

  it('renames scope-correctly without touching shadowed bindings', () => {
    const res = applyRenames(src, { '1:4:a': 'total' });
    expect(res.applied).toBe(1);
    expect(res.skipped).toEqual([]);
    expect(res.code).toContain('var total = 1');
    expect(res.code).toContain('var a = b + 2');
    expect(res.code).toContain('return a;');
    expect(res.code).toContain('console.log(total, f(total))');
    expect(run(res.code)).toEqual(run(src));
  });

  it('reports collisions, reserved words and invalid identifiers as skipped', () => {
    const res = applyRenames(src, { '2:11:b': 'a', '2:9:f': 'class', '3:6:a': '1bad', 'nope:0:z': 'zz' });
    expect(res.applied).toBe(0);
    expect(res.skipped.sort()).toEqual(['2:11:b', '2:9:f', '3:6:a', 'nope:0:z'].sort());
    expect(res.code).toBe(src);
  });

  it('refuses a rename that would capture an outer reference', () => {
    const code = `var x = 1;\nfunction g(q) {\n  return q + x;\n}\n`;
    const res = applyRenames(code, { '2:11:q': 'x' });
    expect(res.applied).toBe(0);
    expect(res.skipped).toEqual(['2:11:q']);
  });
});

describe('robustness', () => {
  it('leaves ordinary code semantically intact', () => {
    const src = `
class Counter {
  #n = 0;
  inc(by = 1) { this.#n += by; return this; }
  get value() { return this.#n; }
}
function* gen(limit) { for (let i = 0; i < limit; i++) yield i * 2; }
const LIMIT = 4;
var early = typeof later;
var later = 'x';
function hoisted() { return later2; }
var first = hoisted();
var later2 = 5;
const c = new Counter().inc().inc(3);
const parts = [...gen(LIMIT)].map((v) => v + 1);
let acc = '';
for (const p of parts) acc += p;
const obj = { a: 1, 'b-c': 2, ['d']: 3 };
console.log(c.value, parts.join(','), acc, obj['b-c'], obj['a'], early, first, later2, LIMIT);
`;
    const res = deobfuscate(src);
    expect(res.warnings).toEqual([]);
    expect(run(res.code)).toEqual(run(src));
  });

  it('returns the original code with a warning when parsing fails', () => {
    const src = 'function (( {';
    const res = deobfuscate(src);
    expect(res.code).toBe(src);
    expect(res.warnings.length).toBeGreaterThan(0);
  });
});

describe('source maps', () => {
  it('resolves an inline base64 source map with sourcesContent', () => {
    const map = { version: 3, file: 'out.js', sources: ['src/a.ts', 'src/b.ts'], sourcesContent: ['export const a = 1;', null], names: [], mappings: 'AAAA' };
    const url = `data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;
    const code = `console.log(1);\n//# sourceMappingURL=${url}\n`;
    expect(findSourceMapUrl(code)).toBe(url);
    const res = resolveSourceMap(code, null);
    expect(res.sourceMapUrl).toBe(url);
    expect(res.sources).toEqual([
      { file: 'src/a.ts', content: 'export const a = 1;' },
      { file: 'src/b.ts', content: null },
    ]);
  });

  it('accepts explicit map text and finds external urls', () => {
    const code = 'x();\n//# sourceMappingURL=bundle.js.map';
    expect(findSourceMapUrl(code)).toBe('bundle.js.map');
    const res = resolveSourceMap(code, JSON.stringify({ version: 3, sources: ['x.js'], names: [], mappings: '' }));
    expect(res.sources).toEqual([{ file: 'x.js', content: null }]);
    expect(findSourceMapUrl('no map here')).toBeNull();
  });
});
