import vm from 'node:vm';
import { describe, it, expect } from 'vitest';
import JavaScriptObfuscator from 'javascript-obfuscator';
import { deobfuscate, splitBundle, hexDump, hexRows } from '../src/main/deobf/index';

function run(code: string): string[] {
  const lines: string[] = [];
  const context = vm.createContext({
    console: { log: (...args: unknown[]) => lines.push(args.map((a) => String(a)).join(' ')) },
    atob: (s: string) => Buffer.from(s, 'base64').toString('latin1'),
  });
  vm.runInContext(code, context, { timeout: 5000 });
  return lines;
}

const FLAT_PROGRAM = `
function score(values, bonus) {
  var total = 0;
  var label = 'score';
  var factor = 3;
  for (var i = 0; i < values.length; i++) {
    total += values[i] * factor;
  }
  var extra = bonus * 2;
  total = total + extra;
  var message = label + '=' + total;
  console.log(message);
  if (total > 20) {
    console.log('high');
  } else {
    console.log('low');
  }
  var parts = [label, String(extra), String(factor)];
  console.log(parts.join(','));
  return total;
}
function greet(name) {
  var prefix = 'hello';
  var suffix = '!';
  var mid = ' ';
  var out = prefix + mid + name + suffix;
  console.log(out.toUpperCase());
  console.log(out.length);
  return out;
}
console.log(score([1, 2, 3], 4));
console.log(greet('flat'));
console.log(score([5], 0));
`;

describe('unflatten pass', () => {
  const expected = run(FLAT_PROGRAM);

  it('reconstructs javascript-obfuscator control flow flattening with the unflatten pass alone', () => {
    const obf = JavaScriptObfuscator.obfuscate(FLAT_PROGRAM, { seed: 3, controlFlowFlattening: true, controlFlowFlatteningThreshold: 1, stringArray: false }).getObfuscatedCode();
    expect(obf).toMatch(/switch\s*\(/);
    expect(run(obf)).toEqual(expected);
    const result = deobfuscate(obf, { passes: ['unflatten'] });
    expect(run(result.code)).toEqual(expected);
    expect(result.code).not.toMatch(/switch\s*\(/);
    expect(result.steps.find((s) => s.pass === 'unflatten')?.changes ?? 0).toBeGreaterThan(0);
  });

  it('reconstructs flattened output through the full pipeline across seeds', () => {
    for (const seed of [1, 7, 42]) {
      const obf = JavaScriptObfuscator.obfuscate(FLAT_PROGRAM, { seed, controlFlowFlattening: true, controlFlowFlatteningThreshold: 1, stringArrayThreshold: 1 }).getObfuscatedCode();
      const result = deobfuscate(obf);
      expect(run(result.code)).toEqual(expected);
      expect(result.code).not.toMatch(/switch\s*\(/);
      expect(result.code).not.toContain("split('|')");
    }
  });

  it('handles for(;;), !0 tests and array literal orders', () => {
    const src = `function f() { const order = ['b', 'c', 'a']; let i = 0; for (;;) { switch (order[i++]) { case 'a': console.log('third'); continue; case 'b': console.log('first'); continue; case 'c': console.log('second'); continue; } break; } }
function g() { var o = '1|0'.split('|'), n = 0; while (!0) { switch (o[n++]) { case '0': return 'done'; case '1': console.log('before'); continue; } break; } }
f(); console.log(g());`;
    const result = deobfuscate(src, { passes: ['unflatten'] });
    expect(run(result.code)).toEqual(['first', 'second', 'third', 'before', 'done']);
    expect(result.code).not.toContain('switch');
    expect(result.code).not.toMatch(/for\s*\(;;\)/);
    expect(result.code).not.toContain('while');
  });

  it('leaves dispatchers alone when the order is not a literal', () => {
    const src = `function f(s) { var o = s.split('|'), i = 0; while (true) { switch (o[i++]) { case '0': console.log('a'); continue; case '1': console.log('b'); continue; } break; } } f('1|0');`;
    const result = deobfuscate(src, { passes: ['unflatten'] });
    expect(result.code).toContain('switch');
    expect(run(result.code)).toEqual(['b', 'a']);
  });

  it('still flattens through the deadCode pass on its own', () => {
    const src = `function f() { var order = '2|0|1'.split('|'), i = 0; while (!![]) { switch (order[i++]) { case '0': console.log('second'); continue; case '1': console.log('third'); continue; case '2': console.log('first'); continue; } break; } } f();`;
    const result = deobfuscate(src, { passes: ['deadCode'] });
    expect(run(result.code)).toEqual(['first', 'second', 'third']);
    expect(result.code).not.toContain('switch');
  });
});

function packerEncode(c: number, a: number): string {
  return (c < a ? '' : packerEncode(Math.floor(c / a), a)) + ((c = c % a) > 35 ? String.fromCharCode(c + 29) : c.toString(36));
}

function pack(source: string): string {
  const counts = new Map<string, number>();
  for (const w of source.match(/\b\w+\b/g) ?? []) counts.set(w, (counts.get(w) ?? 0) + 1);
  const words = [...counts.keys()].sort((x, y) => (counts.get(y) as number) - (counts.get(x) as number));
  if (words.length >= 36 || words.some((w) => w.length < 2)) throw new Error('sample does not fit the single-character code space');
  const index = new Map(words.map((w, i) => [w, i]));
  const p = source.replace(/\b\w+\b/g, (w) => packerEncode(index.get(w) as number, 62));
  const quote = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`;
  const unpacker = `function(p,a,c,k,e,d){e=function(c){return(c<a?'':e(parseInt(c/a)))+((c=c%a)>35?String.fromCharCode(c+29):c.toString(36))};if(!''.replace(/^/,String)){while(c--){d[e(c)]=k[c]||e(c)}k=[function(e){return d[e]}];e=function(){return'\\\\w+'};c=1};while(c--){if(k[c]){p=p.replace(new RegExp('\\\\b'+e(c)+'\\\\b','g'),k[c])}}return p}`;
  return `eval(${unpacker}(${quote(p)},62,${words.length},${quote(words.join('|'))}.split('|'),0,{}))`;
}

const PACK_SOURCE = `function greeting(name) { return 'hello ' + name; }
var items = ['alpha', 'beta', 'gamma'];
items.forEach(function (item) { console.log(greeting(item)); });
console.log('packed ok');`;

describe('unpack pass', () => {
  const expected = run(PACK_SOURCE);

  it('unpacks a Dean Edwards p,a,c,k,e,d packer layer', () => {
    const packed = pack(PACK_SOURCE);
    expect(run(packed)).toEqual(expected);
    const result = deobfuscate(packed);
    expect(result.code).not.toContain('eval(');
    expect(result.code).toContain('function greeting');
    expect(result.code).toContain("'packed ok'".replace(/'/g, result.code.includes('"packed ok"') ? '"' : "'"));
    expect(run(result.code)).toEqual(expected);
    expect(result.steps.find((s) => s.pass === 'unpack')?.changes).toBe(1);
  });

  it('unpacks nested atob and packer layers', () => {
    const inner = pack(PACK_SOURCE);
    const layered = `eval(atob('${Buffer.from(`eval(atob('${Buffer.from(inner, 'latin1').toString('base64')}'))`, 'latin1').toString('base64')}'));`;
    expect(run(layered)).toEqual(expected);
    const result = deobfuscate(layered, { passes: ['unpack'] });
    expect(result.code).not.toContain('eval(');
    expect(result.code).not.toContain('atob');
    expect(run(result.code)).toEqual(expected);
    expect(result.steps.find((s) => s.pass === 'unpack')?.changes).toBe(3);
  });

  it('unpacks string concatenation and Function constructors', () => {
    const src = `eval('console.log(' + '"joined"' + ')'); new Function('console.log("from ctor")')(); Function("console.log('plain ' + 2)")();`;
    const result = deobfuscate(src, { passes: ['unpack'] });
    expect(result.code).not.toContain('eval(');
    expect(result.code).not.toContain('Function(');
    expect(run(result.code)).toEqual(['joined', 'from ctor', 'plain 2']);
  });

  it('leaves arguments with side effects untouched and warns', () => {
    const src = `var payload = 'console.log(1)'; eval(console.log('side effect') || 'console.log(2)'); eval(payload); eval(document.cookie = 'x');`;
    const result = deobfuscate(src, { passes: ['unpack'] });
    expect(result.code.match(/eval\(/g)?.length).toBe(3);
    expect(result.warnings.filter((w) => w.startsWith('unpack:')).length).toBeGreaterThanOrEqual(3);
    expect(result.warnings.some((w) => w.includes('console'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('payload'))).toBe(true);
    expect(result.steps.find((s) => s.pass === 'unpack')?.changes).toBe(0);
  });

  it('refuses arguments that loop forever', () => {
    const src = `eval(function () { while (true) {} return 'x'; }());`;
    const result = deobfuscate(src, { passes: ['unpack'] });
    expect(result.code).toContain('eval(');
    expect(result.warnings.some((w) => w.startsWith('unpack:'))).toBe(true);
  });
});

const WEBPACK4_ARRAY = `(function(modules) {
  var installedModules = {};
  function __webpack_require__(moduleId) {
    if (installedModules[moduleId]) return installedModules[moduleId].exports;
    var module = installedModules[moduleId] = { i: moduleId, l: false, exports: {} };
    modules[moduleId].call(module.exports, module, module.exports, __webpack_require__);
    module.l = true;
    return module.exports;
  }
  __webpack_require__.m = modules;
  return __webpack_require__(__webpack_require__.s = 2);
})([
  function(module, exports) { module.exports = 'zero'; },
  function(module, exports, __webpack_require__) { var z = __webpack_require__(0); module.exports = z + '1'; },
  function(module, exports, __webpack_require__) { var a = __webpack_require__(1); var b = __webpack_require__(0); console.log(a, b); }
]);`;

const WEBPACK4_OBJECT = `!function(e) {
  var t = {};
  function n(r) { if (t[r]) return t[r].exports; var o = t[r] = { i: r, l: !1, exports: {} }; return e[r].call(o.exports, o, o.exports, n), o.l = !0, o.exports; }
  n.m = e, n(n.s = "./src/index.js");
}({
  "./src/index.js": function(e, t, n) { var u = n("./src/util.js"); console.log(u.twice(2)); },
  "./src/util.js": function(e, t) { t.twice = function(x) { return x * 2; }; }
});`;

const WEBPACK5 = `(() => {
  "use strict";
  var __webpack_modules__ = ({
    "./src/math.js": ((__unused_webpack_module, __webpack_exports__, __webpack_require__) => {
      __webpack_require__.r(__webpack_exports__);
      __webpack_require__.d(__webpack_exports__, { add: () => add });
      const add = (a, b) => a + b;
    }),
    "./src/log.js": ((module) => { module.exports = (m) => console.log(m); }),
    "./src/index.js": ((__unused_webpack_module, __webpack_exports__, __webpack_require__) => {
      var _math = __webpack_require__("./src/math.js");
      var log = __webpack_require__("./src/log.js");
      log(_math.add(1, 2));
    })
  });
  var __webpack_module_cache__ = {};
  function __webpack_require__(moduleId) {
    var cachedModule = __webpack_module_cache__[moduleId];
    if (cachedModule !== undefined) return cachedModule.exports;
    var module = __webpack_module_cache__[moduleId] = { exports: {} };
    __webpack_modules__[moduleId](module, module.exports, __webpack_require__);
    return module.exports;
  }
  var __webpack_exports__ = __webpack_require__("./src/index.js");
})();`;

const BROWSERIFY = `(function e(t,n,r){function s(o,u){if(!n[o]){if(!t[o]){var a=typeof require=="function"&&require;if(!u&&a)return a(o,!0);throw new Error("Cannot find module '"+o+"'")}var f=n[o]={exports:{}};t[o][0].call(f.exports,function(e){var n=t[o][1][e];return s(n?n:e)},f,f.exports,e,t,n,r)}return n[o].exports}for(var o=0;o<r.length;o++)s(r[o]);return s})({1:[function(require,module,exports){
var a = require('./a');
var b = require('./b');
console.log(a + b);
},{"./a":2,"./b":3}],2:[function(require,module,exports){
module.exports = require('./b') + 1;
},{"./b":3}],3:[function(require,module,exports){
module.exports = 40;
},{}]},{},[1]);`;

describe('splitBundle', () => {
  it('splits a webpack 4 array bundle', () => {
    const r = splitBundle(WEBPACK4_ARRAY);
    expect(r.kind).toBe('webpack4');
    expect(r.modules.map((m) => m.id)).toEqual(['0', '1', '2']);
    expect(r.modules.map((m) => m.name)).toEqual(['module-0.js', 'module-1.js', 'module-2.js']);
    expect(r.modules[0].deps).toEqual([]);
    expect(r.modules[1].deps).toEqual(['0']);
    expect(r.modules[2].deps).toEqual(['1', '0']);
    expect(r.modules[0].code).toContain("module.exports = 'zero'");
    expect(r.modules[0].code.trim().startsWith('function')).toBe(false);
    expect(r.entry).toBe('2');
  });

  it('splits a minified webpack 4 object bundle', () => {
    const r = splitBundle(WEBPACK4_OBJECT);
    expect(r.kind).toBe('webpack4');
    expect(r.modules.map((m) => m.name)).toEqual(['./src/index.js', './src/util.js']);
    expect(r.modules[0].deps).toEqual(['./src/util.js']);
    expect(r.modules[1].deps).toEqual([]);
    expect(r.entry).toBe('./src/index.js');
  });

  it('splits a webpack 5 bundle with arrow modules', () => {
    const r = splitBundle(WEBPACK5);
    expect(r.kind).toBe('webpack5');
    expect(r.modules).toHaveLength(3);
    expect(r.modules.map((m) => m.name)).toEqual(['./src/math.js', './src/log.js', './src/index.js']);
    expect(r.modules[2].deps).toEqual(['./src/math.js', './src/log.js']);
    expect(r.modules[0].deps).toEqual([]);
    expect(r.modules[1].code).toContain('module.exports = m => console.log(m)');
    expect(r.entry).toBe('./src/index.js');
  });

  it('splits a browserify bundle', () => {
    const r = splitBundle(BROWSERIFY);
    expect(r.kind).toBe('browserify');
    expect(r.modules.map((m) => m.id)).toEqual(['1', '2', '3']);
    expect(r.modules.map((m) => m.name)).toEqual(['module-1.js', 'module-2.js', 'module-3.js']);
    expect(r.modules[0].deps).toEqual(['2', '3']);
    expect(r.modules[1].deps).toEqual(['3']);
    expect(r.modules[2].deps).toEqual([]);
    expect(r.modules[2].code).toContain('module.exports = 40');
    expect(r.entry).toBe('1');
  });

  it('reports none for plain code and unparsable input', () => {
    expect(splitBundle('console.log(1);')).toEqual({ kind: 'none', modules: [] });
    expect(splitBundle('function (').kind).toBe('none');
  });
});

describe('hex dump', () => {
  const bytes = new Uint8Array([...Buffer.from('Hello, hex world!\n'), 0x00, 0xff, 0x7f, 0x20]);

  it('formats offset, grouped bytes and ascii', () => {
    const lines = hexDump(bytes).split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe('00000000  48 65 6c 6c 6f 2c 20 68  65 78 20 77 6f 72 6c 64 |Hello, hex world|');
    expect(lines[1]).toBe('00000010  21 0a 00 ff 7f 20' + ' '.repeat(48 - 17) + ' |!.... |');
  });

  it('honours offset, length and width', () => {
    expect(hexDump(bytes, 7, 3)).toBe('00000007  68 65 78' + ' '.repeat(48 - 8) + ' |hex|');
    const narrow = hexDump(bytes, 0, 10, 4).split('\n');
    expect(narrow).toHaveLength(3);
    expect(narrow[0]).toBe('00000000  48 65 6c 6c |Hell|');
    expect(narrow[2]).toBe('00000008  65 78       |ex|');
    expect(hexDump(bytes, 100)).toBe('');
  });

  it('returns structured rows for virtualized views', () => {
    const rows = hexRows(bytes, 16, 5);
    expect(rows).toEqual([{ offset: 16, bytes: [0x21, 0x0a, 0x00, 0xff, 0x7f, 0x20], ascii: '!.... ' }]);
    const all = hexRows(bytes, 0, 10, 8);
    expect(all.map((r) => r.offset)).toEqual([0, 8, 16]);
    expect(all[1].ascii).toBe('ex world');
    expect(hexRows(bytes, 0, 1)[0].bytes).toHaveLength(16);
  });
});
