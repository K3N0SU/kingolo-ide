import { execFile } from 'node:child_process';

export type ConstantEntry =
  | { tag: 'Utf8'; value: string }
  | { tag: 'Integer'; value: number }
  | { tag: 'Float'; value: number }
  | { tag: 'Long'; value: bigint }
  | { tag: 'Double'; value: number }
  | { tag: 'Class'; nameIndex: number }
  | { tag: 'String'; stringIndex: number }
  | { tag: 'Fieldref' | 'Methodref' | 'InterfaceMethodref'; classIndex: number; nameAndTypeIndex: number }
  | { tag: 'NameAndType'; nameIndex: number; descriptorIndex: number }
  | { tag: 'MethodHandle'; referenceKind: number; referenceIndex: number }
  | { tag: 'MethodType'; descriptorIndex: number }
  | { tag: 'Dynamic' | 'InvokeDynamic'; bootstrapMethodAttrIndex: number; nameAndTypeIndex: number }
  | { tag: 'Module' | 'Package'; nameIndex: number };

export interface ExceptionEntry {
  startPc: number;
  endPc: number;
  handlerPc: number;
  catchType: number;
}

export interface LineNumberEntry {
  startPc: number;
  line: number;
}

export interface CodeAttribute {
  maxStack: number;
  maxLocals: number;
  code: Uint8Array;
  exceptionTable: ExceptionEntry[];
  lineNumbers: LineNumberEntry[];
  attributes: AttributeInfo[];
}

export interface AttributeInfo {
  name: string;
  data: Uint8Array;
}

export interface MemberInfo {
  accessFlags: number;
  name: string;
  descriptor: string;
  attributes: AttributeInfo[];
  code?: CodeAttribute;
}

export interface ClassFile {
  magic: number;
  minorVersion: number;
  majorVersion: number;
  constantPool: Array<ConstantEntry | null>;
  accessFlags: number;
  thisClass: string;
  superClass: string | null;
  interfaces: string[];
  fields: MemberInfo[];
  methods: MemberInfo[];
  attributes: AttributeInfo[];
  sourceFile?: string;
}

class Reader {
  private view: DataView;
  pos = 0;
  constructor(readonly buf: Uint8Array, start = 0) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
  }
  need(n: number): void {
    if (this.pos + n > this.buf.length) throw new Error(`class file truncated at offset ${this.pos}`);
  }
  u1(): number { this.need(1); return this.view.getUint8(this.pos++); }
  s1(): number { this.need(1); return this.view.getInt8(this.pos++); }
  u2(): number { this.need(2); const v = this.view.getUint16(this.pos); this.pos += 2; return v; }
  s2(): number { this.need(2); const v = this.view.getInt16(this.pos); this.pos += 2; return v; }
  u4(): number { this.need(4); const v = this.view.getUint32(this.pos); this.pos += 4; return v; }
  s4(): number { this.need(4); const v = this.view.getInt32(this.pos); this.pos += 4; return v; }
  f4(): number { this.need(4); const v = this.view.getFloat32(this.pos); this.pos += 4; return v; }
  f8(): number { this.need(8); const v = this.view.getFloat64(this.pos); this.pos += 8; return v; }
  s8(): bigint { this.need(8); const v = this.view.getBigInt64(this.pos); this.pos += 8; return v; }
  bytes(n: number): Uint8Array { this.need(n); const v = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return v; }
}

function decodeModifiedUtf8(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const a = bytes[i++];
    if ((a & 0x80) === 0) {
      out += String.fromCharCode(a);
    } else if ((a & 0xe0) === 0xc0) {
      const b = bytes[i++] ?? 0;
      out += String.fromCharCode(((a & 0x1f) << 6) | (b & 0x3f));
    } else if ((a & 0xf0) === 0xe0) {
      const b = bytes[i++] ?? 0;
      const c = bytes[i++] ?? 0;
      out += String.fromCharCode(((a & 0x0f) << 12) | ((b & 0x3f) << 6) | (c & 0x3f));
    } else {
      out += '�';
    }
  }
  return out;
}

function readConstantPool(r: Reader): Array<ConstantEntry | null> {
  const count = r.u2();
  const pool: Array<ConstantEntry | null> = [null];
  for (let i = 1; i < count; i++) {
    const tag = r.u1();
    switch (tag) {
      case 1: pool.push({ tag: 'Utf8', value: decodeModifiedUtf8(r.bytes(r.u2())) }); break;
      case 3: pool.push({ tag: 'Integer', value: r.s4() }); break;
      case 4: pool.push({ tag: 'Float', value: r.f4() }); break;
      case 5: pool.push({ tag: 'Long', value: r.s8() }, null); i++; break;
      case 6: pool.push({ tag: 'Double', value: r.f8() }, null); i++; break;
      case 7: pool.push({ tag: 'Class', nameIndex: r.u2() }); break;
      case 8: pool.push({ tag: 'String', stringIndex: r.u2() }); break;
      case 9: pool.push({ tag: 'Fieldref', classIndex: r.u2(), nameAndTypeIndex: r.u2() }); break;
      case 10: pool.push({ tag: 'Methodref', classIndex: r.u2(), nameAndTypeIndex: r.u2() }); break;
      case 11: pool.push({ tag: 'InterfaceMethodref', classIndex: r.u2(), nameAndTypeIndex: r.u2() }); break;
      case 12: pool.push({ tag: 'NameAndType', nameIndex: r.u2(), descriptorIndex: r.u2() }); break;
      case 15: pool.push({ tag: 'MethodHandle', referenceKind: r.u1(), referenceIndex: r.u2() }); break;
      case 16: pool.push({ tag: 'MethodType', descriptorIndex: r.u2() }); break;
      case 17: pool.push({ tag: 'Dynamic', bootstrapMethodAttrIndex: r.u2(), nameAndTypeIndex: r.u2() }); break;
      case 18: pool.push({ tag: 'InvokeDynamic', bootstrapMethodAttrIndex: r.u2(), nameAndTypeIndex: r.u2() }); break;
      case 19: pool.push({ tag: 'Module', nameIndex: r.u2() }); break;
      case 20: pool.push({ tag: 'Package', nameIndex: r.u2() }); break;
      default: throw new Error(`unknown constant pool tag ${tag} at entry ${i}`);
    }
  }
  return pool;
}

function utf8(pool: Array<ConstantEntry | null>, index: number): string {
  const e = pool[index];
  if (!e || e.tag !== 'Utf8') throw new Error(`constant #${index} is not Utf8`);
  return e.value;
}

function className(pool: Array<ConstantEntry | null>, index: number): string {
  const e = pool[index];
  if (!e || e.tag !== 'Class') throw new Error(`constant #${index} is not a Class`);
  return utf8(pool, e.nameIndex);
}

function readAttributes(r: Reader, pool: Array<ConstantEntry | null>): AttributeInfo[] {
  const count = r.u2();
  const out: AttributeInfo[] = [];
  for (let i = 0; i < count; i++) {
    const name = utf8(pool, r.u2());
    out.push({ name, data: r.bytes(r.u4()) });
  }
  return out;
}

function parseCode(attr: AttributeInfo, pool: Array<ConstantEntry | null>): CodeAttribute {
  const r = new Reader(attr.data);
  const maxStack = r.u2();
  const maxLocals = r.u2();
  const code = r.bytes(r.u4());
  const exceptionTable: ExceptionEntry[] = [];
  const n = r.u2();
  for (let i = 0; i < n; i++) exceptionTable.push({ startPc: r.u2(), endPc: r.u2(), handlerPc: r.u2(), catchType: r.u2() });
  const attributes = readAttributes(r, pool);
  const lineNumbers: LineNumberEntry[] = [];
  for (const a of attributes) {
    if (a.name !== 'LineNumberTable') continue;
    const lr = new Reader(a.data);
    const len = lr.u2();
    for (let i = 0; i < len; i++) lineNumbers.push({ startPc: lr.u2(), line: lr.u2() });
  }
  return { maxStack, maxLocals, code, exceptionTable, lineNumbers, attributes };
}

function readMembers(r: Reader, pool: Array<ConstantEntry | null>): MemberInfo[] {
  const count = r.u2();
  const out: MemberInfo[] = [];
  for (let i = 0; i < count; i++) {
    const accessFlags = r.u2();
    const name = utf8(pool, r.u2());
    const descriptor = utf8(pool, r.u2());
    const attributes = readAttributes(r, pool);
    const codeAttr = attributes.find((a) => a.name === 'Code');
    out.push({ accessFlags, name, descriptor, attributes, code: codeAttr ? parseCode(codeAttr, pool) : undefined });
  }
  return out;
}

export function parseClassFile(buf: Uint8Array): ClassFile {
  const r = new Reader(buf);
  const magic = r.u4();
  if (magic !== 0xcafebabe) throw new Error(`bad magic 0x${magic.toString(16)}`);
  const minorVersion = r.u2();
  const majorVersion = r.u2();
  const constantPool = readConstantPool(r);
  const accessFlags = r.u2();
  const thisClass = className(constantPool, r.u2());
  const superIndex = r.u2();
  const superClass = superIndex ? className(constantPool, superIndex) : null;
  const interfaces: string[] = [];
  const ic = r.u2();
  for (let i = 0; i < ic; i++) interfaces.push(className(constantPool, r.u2()));
  const fields = readMembers(r, constantPool);
  const methods = readMembers(r, constantPool);
  const attributes = readAttributes(r, constantPool);
  const sf = attributes.find((a) => a.name === 'SourceFile');
  const sourceFile = sf && sf.data.length >= 2 ? utf8(constantPool, (sf.data[0] << 8) | sf.data[1]) : undefined;
  return { magic, minorVersion, majorVersion, constantPool, accessFlags, thisClass, superClass, interfaces, fields, methods, attributes, sourceFile };
}

const MNEMONICS: string[] = [
  'nop', 'aconst_null', 'iconst_m1', 'iconst_0', 'iconst_1', 'iconst_2', 'iconst_3', 'iconst_4', 'iconst_5',
  'lconst_0', 'lconst_1', 'fconst_0', 'fconst_1', 'fconst_2', 'dconst_0', 'dconst_1', 'bipush', 'sipush',
  'ldc', 'ldc_w', 'ldc2_w', 'iload', 'lload', 'fload', 'dload', 'aload',
  'iload_0', 'iload_1', 'iload_2', 'iload_3', 'lload_0', 'lload_1', 'lload_2', 'lload_3',
  'fload_0', 'fload_1', 'fload_2', 'fload_3', 'dload_0', 'dload_1', 'dload_2', 'dload_3',
  'aload_0', 'aload_1', 'aload_2', 'aload_3', 'iaload', 'laload', 'faload', 'daload', 'aaload', 'baload', 'caload', 'saload',
  'istore', 'lstore', 'fstore', 'dstore', 'astore',
  'istore_0', 'istore_1', 'istore_2', 'istore_3', 'lstore_0', 'lstore_1', 'lstore_2', 'lstore_3',
  'fstore_0', 'fstore_1', 'fstore_2', 'fstore_3', 'dstore_0', 'dstore_1', 'dstore_2', 'dstore_3',
  'astore_0', 'astore_1', 'astore_2', 'astore_3', 'iastore', 'lastore', 'fastore', 'dastore', 'aastore', 'bastore', 'castore', 'sastore',
  'pop', 'pop2', 'dup', 'dup_x1', 'dup_x2', 'dup2', 'dup2_x1', 'dup2_x2', 'swap',
  'iadd', 'ladd', 'fadd', 'dadd', 'isub', 'lsub', 'fsub', 'dsub', 'imul', 'lmul', 'fmul', 'dmul',
  'idiv', 'ldiv', 'fdiv', 'ddiv', 'irem', 'lrem', 'frem', 'drem', 'ineg', 'lneg', 'fneg', 'dneg',
  'ishl', 'lshl', 'ishr', 'lshr', 'iushr', 'lushr', 'iand', 'land', 'ior', 'lor', 'ixor', 'lxor', 'iinc',
  'i2l', 'i2f', 'i2d', 'l2i', 'l2f', 'l2d', 'f2i', 'f2l', 'f2d', 'd2i', 'd2l', 'd2f', 'i2b', 'i2c', 'i2s',
  'lcmp', 'fcmpl', 'fcmpg', 'dcmpl', 'dcmpg', 'ifeq', 'ifne', 'iflt', 'ifge', 'ifgt', 'ifle',
  'if_icmpeq', 'if_icmpne', 'if_icmplt', 'if_icmpge', 'if_icmpgt', 'if_icmple', 'if_acmpeq', 'if_acmpne',
  'goto', 'jsr', 'ret', 'tableswitch', 'lookupswitch', 'ireturn', 'lreturn', 'freturn', 'dreturn', 'areturn', 'return',
  'getstatic', 'putstatic', 'getfield', 'putfield', 'invokevirtual', 'invokespecial', 'invokestatic', 'invokeinterface', 'invokedynamic',
  'new', 'newarray', 'anewarray', 'arraylength', 'athrow', 'checkcast', 'instanceof', 'monitorenter', 'monitorexit',
  'wide', 'multianewarray', 'ifnull', 'ifnonnull', 'goto_w', 'jsr_w', 'breakpoint',
];

function mnemonic(op: number): string {
  if (op < MNEMONICS.length) return MNEMONICS[op];
  if (op === 254) return 'impdep1';
  if (op === 255) return 'impdep2';
  return `bad_${op}`;
}

const NEWARRAY_TYPES: Record<number, string> = { 4: 'boolean', 5: 'char', 6: 'float', 7: 'double', 8: 'byte', 9: 'short', 10: 'int', 11: 'long' };

const REF_KINDS: Record<number, string> = {
  1: 'REF_getField', 2: 'REF_getStatic', 3: 'REF_putField', 4: 'REF_putStatic', 5: 'REF_invokeVirtual',
  6: 'REF_invokeStatic', 7: 'REF_invokeSpecial', 8: 'REF_newInvokeSpecial', 9: 'REF_invokeInterface',
};

function quoteName(name: string): string {
  return name.startsWith('<') ? `"${name}"` : name;
}

function javaString(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
}

function formatFloat(v: number, suffix: string): string {
  if (Number.isNaN(v)) return `NaN${suffix}`;
  if (!Number.isFinite(v)) return `${v > 0 ? 'Infinity' : '-Infinity'}${suffix}`;
  const s = Number.isInteger(v) ? `${v}.0` : String(v);
  return `${s}${suffix}`;
}

function nameAndType(pool: Array<ConstantEntry | null>, index: number): string {
  const e = pool[index];
  if (!e || e.tag !== 'NameAndType') return `#${index}`;
  return `${quoteName(utf8(pool, e.nameIndex))}:${utf8(pool, e.descriptorIndex)}`;
}

function memberRef(pool: Array<ConstantEntry | null>, e: ConstantEntry, thisClass: string): string {
  if (e.tag !== 'Fieldref' && e.tag !== 'Methodref' && e.tag !== 'InterfaceMethodref') return '';
  const owner = className(pool, e.classIndex);
  const nt = nameAndType(pool, e.nameAndTypeIndex);
  return owner === thisClass ? nt : `${owner}.${nt}`;
}

function describeConstant(pool: Array<ConstantEntry | null>, index: number, thisClass: string): string {
  const e = pool[index];
  if (!e) return `#${index}`;
  switch (e.tag) {
    case 'Utf8': return `Utf8 ${e.value}`;
    case 'Integer': return `int ${e.value}`;
    case 'Float': return `float ${formatFloat(e.value, 'f')}`;
    case 'Long': return `long ${e.value}l`;
    case 'Double': return `double ${formatFloat(e.value, 'd')}`;
    case 'Class': {
      const n = utf8(pool, e.nameIndex);
      return `class ${n.startsWith('[') ? `"${n}"` : n}`;
    }
    case 'String': return `String ${javaString(utf8(pool, e.stringIndex))}`;
    case 'Fieldref': return `Field ${memberRef(pool, e, thisClass)}`;
    case 'Methodref': return `Method ${memberRef(pool, e, thisClass)}`;
    case 'InterfaceMethodref': return `InterfaceMethod ${memberRef(pool, e, thisClass)}`;
    case 'NameAndType': return `NameAndType ${nameAndType(pool, index)}`;
    case 'MethodHandle': {
      const ref = pool[e.referenceIndex];
      const target = ref ? memberRef(pool, ref, thisClass) : `#${e.referenceIndex}`;
      return `MethodHandle ${REF_KINDS[e.referenceKind] ?? e.referenceKind}:${target}`;
    }
    case 'MethodType': return `MethodType ${utf8(pool, e.descriptorIndex)}`;
    case 'Dynamic': return `Dynamic #${e.bootstrapMethodAttrIndex}:${nameAndType(pool, e.nameAndTypeIndex)}`;
    case 'InvokeDynamic': return `InvokeDynamic #${e.bootstrapMethodAttrIndex}:${nameAndType(pool, e.nameAndTypeIndex)}`;
    case 'Module': return `Module ${utf8(pool, e.nameIndex)}`;
    case 'Package': return `Package ${utf8(pool, e.nameIndex)}`;
  }
}

function fieldType(desc: string, pos: { i: number }): string {
  let dims = 0;
  while (desc[pos.i] === '[') { dims++; pos.i++; }
  const c = desc[pos.i++];
  let base: string;
  switch (c) {
    case 'B': base = 'byte'; break;
    case 'C': base = 'char'; break;
    case 'D': base = 'double'; break;
    case 'F': base = 'float'; break;
    case 'I': base = 'int'; break;
    case 'J': base = 'long'; break;
    case 'S': base = 'short'; break;
    case 'Z': base = 'boolean'; break;
    case 'V': base = 'void'; break;
    case 'L': {
      const end = desc.indexOf(';', pos.i);
      if (end < 0) throw new Error(`bad descriptor ${desc}`);
      base = desc.slice(pos.i, end).replace(/\//g, '.');
      pos.i = end + 1;
      break;
    }
    default: throw new Error(`bad descriptor ${desc}`);
  }
  return base + '[]'.repeat(dims);
}

export function descriptorToJava(desc: string): { params: string[]; returnType: string | null } {
  const pos = { i: 0 };
  if (desc[0] !== '(') return { params: [], returnType: fieldType(desc, pos) };
  pos.i = 1;
  const params: string[] = [];
  while (desc[pos.i] !== ')') {
    if (pos.i >= desc.length) throw new Error(`bad descriptor ${desc}`);
    params.push(fieldType(desc, pos));
  }
  pos.i++;
  return { params, returnType: fieldType(desc, pos) };
}

function flagWords(flags: number, table: Array<[number, string]>): string[] {
  return table.filter(([bit]) => flags & bit).map(([, w]) => w);
}

const ACCESS: Array<[number, string]> = [[0x0001, 'public'], [0x0002, 'private'], [0x0004, 'protected']];

function classHeader(cf: ClassFile): string {
  const f = cf.accessFlags;
  const words: string[] = [];
  if (f & 0x0001) words.push('public');
  const isInterface = (f & 0x0200) !== 0;
  const isModule = (f & 0x8000) !== 0;
  if (f & 0x0010) words.push('final');
  if ((f & 0x0400) && !isInterface) words.push('abstract');
  const name = cf.thisClass.replace(/\//g, '.');
  let kind = 'class';
  if (isModule) kind = 'module';
  else if (f & 0x2000) kind = '@interface';
  else if (isInterface) kind = 'interface';
  let header = `${[...words, kind].join(' ')} ${name}`;
  if (cf.superClass && cf.superClass !== 'java/lang/Object' && !isInterface) header += ` extends ${cf.superClass.replace(/\//g, '.')}`;
  if (cf.interfaces.length) header += ` ${isInterface ? 'extends' : 'implements'} ${cf.interfaces.map((i) => i.replace(/\//g, '.')).join(',')}`;
  return header;
}

function fieldHeader(m: MemberInfo): string {
  const words = flagWords(m.accessFlags, [...ACCESS, [0x0008, 'static'], [0x0010, 'final'], [0x0040, 'volatile'], [0x0080, 'transient']]);
  return `${[...words, fieldType(m.descriptor, { i: 0 })].join(' ')} ${m.name};`;
}

function methodHeader(m: MemberInfo, cf: ClassFile): string {
  if (m.name === '<clinit>') return 'static {};';
  const isInterface = (cf.accessFlags & 0x0200) !== 0;
  const table: Array<[number, string]> = [...ACCESS, [0x0400, 'abstract'], [0x0008, 'static'], [0x0010, 'final'], [0x0020, 'synchronized'], [0x0100, 'native'], [0x0800, 'strictfp']];
  const words = flagWords(m.accessFlags, table);
  if (isInterface && !(m.accessFlags & 0x0400) && !(m.accessFlags & 0x0008) && !(m.accessFlags & 0x0002)) words.push('default');
  const { params, returnType } = descriptorToJava(m.descriptor);
  const exceptions = exceptionsOf(m, cf);
  const throwsPart = exceptions.length ? ` throws ${exceptions.join(', ')}` : '';
  if (m.name === '<init>') return `${[...words, cf.thisClass.replace(/\//g, '.')].join(' ')}(${params.join(', ')})${throwsPart};`;
  return `${[...words, returnType ?? 'void'].join(' ')} ${m.name}(${params.join(', ')})${throwsPart};`;
}

function exceptionsOf(m: MemberInfo, cf: ClassFile): string[] {
  const attr = m.attributes.find((a) => a.name === 'Exceptions');
  if (!attr) return [];
  const r = new Reader(attr.data);
  const n = r.u2();
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(className(cf.constantPool, r.u2()).replace(/\//g, '.'));
  return out;
}

export interface Instruction {
  offset: number;
  opcode: number;
  mnemonic: string;
  operands: string;
  comment?: string;
  extra?: string[];
}

export function decodeInstructions(code: Uint8Array, pool: Array<ConstantEntry | null>, thisClass: string): Instruction[] {
  const r = new Reader(code);
  const out: Instruction[] = [];
  const cp = (index: number): string => describeConstant(pool, index, thisClass);
  while (r.pos < code.length) {
    const offset = r.pos;
    const op = r.u1();
    let name = mnemonic(op);
    let operands = '';
    let comment: string | undefined;
    let extra: string[] | undefined;
    if (op === 16) operands = String(r.s1());
    else if (op === 17) operands = String(r.s2());
    else if (op === 18) { const i = r.u1(); operands = `#${i}`; comment = cp(i); }
    else if (op === 19 || op === 20) { const i = r.u2(); operands = `#${i}`; comment = cp(i); }
    else if ((op >= 21 && op <= 25) || (op >= 54 && op <= 58) || op === 169) operands = String(r.u1());
    else if (op === 132) { const idx = r.u1(); const c = r.s1(); operands = `${idx}, ${c}`; }
    else if ((op >= 153 && op <= 168) || op === 198 || op === 199) operands = String(offset + r.s2());
    else if (op === 200 || op === 201) operands = String(offset + r.s4());
    else if (op === 170) {
      while (r.pos % 4 !== 0) r.u1();
      const def = offset + r.s4();
      const low = r.s4();
      const high = r.s4();
      if (high < low || high - low > 1_000_000) throw new Error(`bad tableswitch at ${offset}`);
      operands = `{ // ${low} to ${high}`;
      extra = [];
      for (let k = low; k <= high; k++) extra.push(`${String(k).padStart(12)}: ${offset + r.s4()}`);
      extra.push(`${'default'.padStart(12)}: ${def}`, '    }');
    } else if (op === 171) {
      while (r.pos % 4 !== 0) r.u1();
      const def = offset + r.s4();
      const n = r.s4();
      if (n < 0 || n > 1_000_000) throw new Error(`bad lookupswitch at ${offset}`);
      operands = `{ // ${n}`;
      extra = [];
      for (let k = 0; k < n; k++) {
        const key = r.s4();
        extra.push(`${String(key).padStart(12)}: ${offset + r.s4()}`);
      }
      extra.push(`${'default'.padStart(12)}: ${def}`, '    }');
    } else if ((op >= 178 && op <= 184) || op === 187 || op === 189 || op === 192 || op === 193) {
      const i = r.u2();
      operands = `#${i}`;
      comment = cp(i);
    } else if (op === 185) {
      const i = r.u2();
      const count = r.u1();
      r.u1();
      operands = `#${i},  ${count}`;
      comment = cp(i);
    } else if (op === 186) {
      const i = r.u2();
      r.u2();
      operands = `#${i},  0`;
      comment = cp(i);
    } else if (op === 188) {
      const atype = r.u1();
      operands = NEWARRAY_TYPES[atype] ?? `bad_type_${atype}`;
    } else if (op === 197) {
      const i = r.u2();
      const dims = r.u1();
      operands = `#${i},  ${dims}`;
      comment = cp(i);
    } else if (op === 196) {
      const inner = r.u1();
      name = `${mnemonic(inner)}_w`;
      if (inner === 132) {
        const idx = r.u2();
        const c = r.s2();
        operands = `${idx}, ${c}`;
      } else {
        operands = String(r.u2());
      }
    }
    out.push({ offset, opcode: op, mnemonic: name, operands, comment, extra });
  }
  return out;
}

function formatInstruction(ins: Instruction): string[] {
  let line = `${String(ins.offset).padStart(10)}: ${ins.mnemonic}`;
  if (ins.operands) line = `${String(ins.offset).padStart(10)}: ${ins.mnemonic.padEnd(13)} ${ins.operands}`;
  if (ins.comment) line = `${line.length < 45 ? line.padEnd(45) : `${line} `}// ${ins.comment}`;
  return [line, ...(ins.extra ?? []).map((e) => `      ${e}`)];
}

function exceptionTableLines(code: CodeAttribute, pool: Array<ConstantEntry | null>): string[] {
  if (!code.exceptionTable.length) return [];
  const lines = ['    Exception table:', '       from    to  target type'];
  for (const e of code.exceptionTable) {
    const type = e.catchType ? `Class ${className(pool, e.catchType)}` : 'any';
    lines.push(`${String(e.startPc).padStart(10)}${String(e.endPc).padStart(6)}${String(e.handlerPc).padStart(8)}   ${type}`);
  }
  return lines;
}

export function disassemble(buf: Uint8Array): string {
  const cf = parseClassFile(buf);
  const lines: string[] = [];
  if (cf.sourceFile) lines.push(`Compiled from "${cf.sourceFile}"`);
  lines.push(`${classHeader(cf)} {`);
  const members: string[][] = [];
  for (const f of cf.fields) members.push([`  ${fieldHeader(f)}`]);
  for (const m of cf.methods) {
    const block = [`  ${methodHeader(m, cf)}`];
    if (m.code) {
      block.push('    Code:');
      for (const ins of decodeInstructions(m.code.code, cf.constantPool, cf.thisClass)) block.push(...formatInstruction(ins));
      block.push(...exceptionTableLines(m.code, cf.constantPool));
      if (m.code.lineNumbers.length) {
        block.push('    LineNumberTable:');
        for (const ln of m.code.lineNumbers) block.push(`      line ${ln.line}: ${ln.startPc}`);
      }
    }
    members.push(block);
  }
  members.forEach((block, i) => {
    lines.push(...block);
    if (i < members.length - 1) lines.push('');
  });
  lines.push('}');
  return lines.join('\n') + '\n';
}

export function findDecompilerJar(jars: string[]): string | null {
  const name = (p: string) => p.split(/[\\/]/).pop() ?? p;
  return jars.find((j) => /cfr.*\.jar$/i.test(name(j))) ?? jars.find((j) => /procyon.*\.jar$/i.test(name(j))) ?? null;
}

export function decompileWithJar(classFile: string, jars: string[]): Promise<string | null> {
  const jar = findDecompilerJar(jars);
  if (!jar) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('java', ['-jar', jar, classFile], { timeout: 20_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err || !stdout) resolve(null);
      else resolve(stdout);
    });
  });
}
