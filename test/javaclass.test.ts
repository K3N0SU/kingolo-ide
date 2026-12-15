import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { parseClassFile, disassemble, decompileWithJar } from '../src/main/deobf/index';

const JDK_BIN = 'C:\\Program Files\\Java\\jdk-26.0.2\\bin';

function findTool(name: string): string | null {
  for (const candidate of [name, path.join(JDK_BIN, `${name}.exe`)]) {
    const r = spawnSync(candidate, ['-version'], { encoding: 'utf8', windowsHide: true });
    if (!r.error && r.status === 0) return candidate;
  }
  return null;
}

const javac = findTool('javac');
const javap = findTool('javap');
const hasJdk = javac !== null && javap !== null;

const SAMPLE = `import java.util.function.Function;

public class Sample {
  private int count;
  protected static final long BIG = 123456789012L;
  public double ratio = 3.14159;
  static String label = "lbl";
  volatile transient float temp = 1.25f;

  public Sample(int c) { count = c; }

  public static void main(String[] args) {
    String who = args.length > 0 ? args[0] : "world";
    String msg = "hello " + who + " " + args.length;
    System.out.println(msg);
    long l = 9876543210L;
    double d = 2.718281828;
    float f = 1.5f;
    System.out.println(l + d + f + BIG);
    Runnable r = () -> System.out.println("lambda");
    r.run();
    Function<Integer, Integer> sq = x -> x * x;
    System.out.println(sq.apply(7));
    System.out.println(dense(2) + sparse(1000) + strSwitch("bb"));
    try {
      Integer.parseInt(who);
    } catch (NumberFormatException e) {
      System.out.println("nfe");
    } finally {
      System.out.println("fin");
    }
    int[] arr = new int[3];
    int[][] grid = new int[2][3];
    String[] ss = new String[1];
    Object o = ss;
    if (o instanceof String[]) System.out.println(((String[]) o).length + arr.length + grid.length);
    synchronized (Sample.class) { label = label + "!"; }
  }

  static int dense(int k) {
    switch (k) { case 1: return 10; case 2: return 20; case 3: return 30; case 4: return 40; default: return 0; }
  }

  static int sparse(int k) {
    switch (k) { case 1: return 1; case 1000: return 2; case 100000: return 3; default: return -1; }
  }

  static String strSwitch(String s) {
    switch (s) { case "a": return "A"; case "bb": return "B"; default: return "?"; }
  }

  public synchronized int getCount() { return count; }

  interface Shape { double area(); default String name() { return "shape"; } }
}
`;

const SHAPES = `public abstract class Shapes implements Comparable<Shapes> {
  protected final double size;
  protected Shapes(double size) { this.size = size; }
  public abstract double area();
  public int compareTo(Shapes other) { return Double.compare(area(), other.area()); }
  public static Shapes square(double s) {
    return new Shapes(s) { public double area() { return size * size; } };
  }
  static native void nothing();
  static strictfp double precise(double a, char c, byte b, short h, boolean z) { return z ? a * c : b + h; }
}
`;

function wideSource(): string {
  const decls = Array.from({ length: 300 }, (_, i) => `int v${i} = ${i};`).join(' ');
  return `public class Wide { static int f() { ${decls} v299 += 5; v298 += 1000; long q = 5L; q++; return v299 + v1 + (int) q; } }\n`;
}

type Ops = string[][];

function opcodeSequences(text: string): Ops {
  const methods: Ops = [];
  let current: string[] | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s+Code:\s*$/.test(line)) {
      current = [];
      methods.push(current);
      continue;
    }
    if (current === null) continue;
    if (/^\s+(Exception table|LineNumberTable|LocalVariableTable|StackMapTable):/.test(line) || /^\s*$/.test(line) || line.startsWith('}')) {
      current = null;
      continue;
    }
    const m = /^\s+(\d+): ([a-z][a-z0-9_]*)/.exec(line);
    if (m) current.push(`${m[1]}:${m[2]}`);
  }
  return methods;
}

let dir = '';

describe.skipIf(!hasJdk)('java class disassembler against javap', () => {
  let classFiles: string[] = [];

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'javaclass-'));
    fs.writeFileSync(path.join(dir, 'Sample.java'), SAMPLE);
    fs.writeFileSync(path.join(dir, 'Shapes.java'), SHAPES);
    fs.writeFileSync(path.join(dir, 'Wide.java'), wideSource());
    const r = spawnSync(javac as string, ['--release', '21', '-d', dir, 'Sample.java', 'Shapes.java', 'Wide.java'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`javac failed: ${r.stderr}`);
    classFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.class')).sort();
  }, 120_000);

  afterAll(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('parses the class file structure', () => {
    expect(classFiles).toEqual(expect.arrayContaining(['Sample.class', 'Sample$Shape.class', 'Shapes.class', 'Shapes$1.class', 'Wide.class']));
    const cf = parseClassFile(fs.readFileSync(path.join(dir, 'Sample.class')));
    expect(cf.magic).toBe(0xcafebabe);
    expect(cf.majorVersion).toBe(65);
    expect(cf.thisClass).toBe('Sample');
    expect(cf.superClass).toBe('java/lang/Object');
    expect(cf.sourceFile).toBe('Sample.java');
    expect(cf.fields.map((f) => f.name)).toEqual(['count', 'BIG', 'ratio', 'label', 'temp']);
    const tags = new Set(cf.constantPool.filter((e) => e !== null).map((e) => e.tag));
    for (const tag of ['Utf8', 'Long', 'Double', 'Float', 'Class', 'String', 'Fieldref', 'Methodref', 'InterfaceMethodref', 'NameAndType', 'MethodHandle', 'MethodType', 'InvokeDynamic']) expect(tags.has(tag as never)).toBe(true);
    const main = cf.methods.find((m) => m.name === 'main');
    expect(main?.code?.exceptionTable.length).toBeGreaterThanOrEqual(2);
    expect(main?.code?.lineNumbers.length).toBeGreaterThan(5);
    const shapes = parseClassFile(fs.readFileSync(path.join(dir, 'Shapes.class')));
    expect(shapes.interfaces).toEqual(['java/lang/Comparable']);
  });

  it('matches javap -c -p opcode sequences and offsets for every method', () => {
    for (const file of classFiles) {
      const full = path.join(dir, file);
      const ref = spawnSync(javap as string, ['-c', '-p', full], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
      expect(ref.status).toBe(0);
      const expected = opcodeSequences(ref.stdout);
      const actual = opcodeSequences(disassemble(fs.readFileSync(full)));
      expect(expected.length).toBeGreaterThan(0);
      expect(actual, file).toEqual(expected);
    }
  });

  it('covers switches, invokedynamic, wide and array opcodes', () => {
    const text = classFiles.map((f) => disassemble(fs.readFileSync(path.join(dir, f)))).join('\n');
    for (const op of ['tableswitch', 'lookupswitch', 'invokedynamic', 'invokeinterface', 'invokespecial', 'invokestatic', 'invokevirtual', 'multianewarray', 'anewarray', 'newarray', 'instanceof', 'checkcast', 'monitorenter', 'monitorexit', 'athrow', 'ldc2_w', 'istore_w', 'iinc_w', 'lookupswitch', 'getstatic', 'putfield']) {
      expect(text, op).toMatch(new RegExp(`\\d+: ${op}\\b`));
    }
  });

  it('prints javap-style headers, operands and constant comments', () => {
    const text = disassemble(fs.readFileSync(path.join(dir, 'Sample.class')));
    expect(text).toContain('Compiled from "Sample.java"');
    expect(text).toContain('public class Sample {');
    expect(text).toContain('  public static void main(java.lang.String[]);');
    expect(text).toContain('  public Sample(int);');
    expect(text).toContain('  protected static final long BIG;');
    expect(text).toContain('  volatile transient float temp;');
    expect(text).toContain('  public synchronized int getCount();');
    expect(text).toContain('  static {};');
    expect(text).toContain('// Method java/io/PrintStream.println:(Ljava/lang/String;)V');
    expect(text).toContain('// Field java/lang/System.out:Ljava/io/PrintStream;');
    expect(text).toContain('// long 9876543210l');
    expect(text).toContain('// double 2.718281828d');
    expect(text).toContain('// String world');
    expect(text).toMatch(/invokedynamic #\d+,\s+0\s+\/\/ InvokeDynamic #\d+:makeConcatWithConstants/);
    expect(text).toMatch(/invokeinterface #\d+,\s+1\s+\/\/ InterfaceMethod java\/lang\/Runnable\.run:\(\)V/);
    expect(text).toMatch(/newarray\s+int/);
    expect(text).toMatch(/multianewarray #\d+,\s+2\s+\/\/ class "\[\[I"/);
    expect(text).toContain('Exception table:');
    expect(text).toMatch(/Class java\/lang\/NumberFormatException/);
    expect(text).toMatch(/tableswitch\s+\{ \/\/ 1 to 4/);
    expect(text).toMatch(/lookupswitch\s+\{ \/\/ 3/);
    const shapes = disassemble(fs.readFileSync(path.join(dir, 'Shapes.class')));
    expect(shapes).toContain('public abstract class Shapes implements java.lang.Comparable {');
    expect(shapes).toContain('  public abstract double area();');
    expect(shapes).toContain('  static native void nothing();');
    expect(shapes).toContain('  static double precise(double, char, byte, short, boolean);');
    const iface = disassemble(fs.readFileSync(path.join(dir, 'Sample$Shape.class')));
    expect(iface).toContain('interface Sample$Shape {');
    expect(iface).toContain('  public abstract double area();');
    expect(iface).toContain('  public default java.lang.String name();');
  });
});

describe('class file errors and decompiler lookup', () => {
  it('rejects bad magic and truncated input', () => {
    expect(() => parseClassFile(new Uint8Array([0, 1, 2, 3, 0, 0, 0, 65]))).toThrow(/magic/);
    expect(() => parseClassFile(new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 0, 0]))).toThrow(/truncated/);
  });

  it('returns null when no CFR or Procyon jar is among the candidates', async () => {
    expect(await decompileWithJar('Missing.class', [])).toBeNull();
    expect(await decompileWithJar('Missing.class', ['C:/libs/guava-33.jar', 'C:/libs/cfr-notes.txt'])).toBeNull();
  });

  it('returns null when the decompiler jar cannot run', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'javaclass-jar-'));
    const fake = path.join(tmp, 'cfr-0.152.jar');
    fs.writeFileSync(fake, 'not a jar');
    try {
      expect(await decompileWithJar(path.join(tmp, 'Missing.class'), [fake])).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
