import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  localBin,
  buildTestCommand,
  detectFrameworks,
  discoverTests,
  matchResult,
  parseCargoOutput,
  parseGoJson,
  parseJestJson,
  parseJunitXml,
  parseMochaJson,
  parseTestSource,
  runTests,
} from '../src/main/services/testing';
import { makeRepos } from './helpers';

const repoRoot = path.resolve(__dirname, '..');

describe('test framework detection', () => {
  it('detects frameworks from manifests', () => {
    const { roots } = makeRepos({
      vit: { 'package.json': JSON.stringify({ devDependencies: { vitest: '^5' } }) },
      jst: { 'package.json': JSON.stringify({ scripts: { test: 'jest --ci' } }) },
      moc: { 'package.json': JSON.stringify({ devDependencies: { mocha: '^11' } }) },
      py: { 'pyproject.toml': '[tool.pytest.ini_options]\naddopts = "-q"\n' },
      py2: { 'conftest.py': '' },
      rs: { 'Cargo.toml': '[package]\nname = "x"\n' },
      go: { 'go.mod': 'module x\n' },
      gr: { 'build.gradle.kts': '' },
      mvn: { 'pom.xml': '<project/>' },
      none: { 'README.md': '' },
    });
    expect(roots.map(detectFrameworks)).toEqual([['vitest'], ['jest'], ['mocha'], ['pytest'], ['pytest'], ['cargo'], ['go'], ['gradle'], ['maven'], []]);
  });
});

describe('test discovery in source', () => {
  it('finds nested describe/it blocks in JavaScript', () => {
    const src = "describe('math', () => {\n  it('adds', () => {});\n  describe('div', () => {\n    test.skip(\"by zero\", () => {});\n  });\n  it(`muls`, () => {});\n});\ntest('top', () => {});\n";
    expect(parseTestSource('vitest', src)).toEqual([
      { name: 'adds', fullName: 'math adds', segments: ['math', 'adds'], line: 2 },
      { name: 'by zero', fullName: 'math div by zero', segments: ['math', 'div', 'by zero'], line: 4 },
      { name: 'muls', fullName: 'math muls', segments: ['math', 'muls'], line: 6 },
      { name: 'top', fullName: 'top', segments: ['top'], line: 8 },
    ]);
  });

  it('finds pytest functions and class methods', () => {
    const src = 'def test_a():\n    pass\n\nclass TestB:\n    def test_c(self):\n        pass\n\ndef test_d():\n    pass\n';
    expect(parseTestSource('pytest', src).map((t) => t.fullName)).toEqual(['test_a', 'TestB::test_c', 'test_d']);
  });

  it('finds Go, Rust and JUnit tests', () => {
    expect(parseTestSource('go', 'func TestAdd(t *testing.T) {\n}\nfunc helper() {}\n').map((t) => t.name)).toEqual(['TestAdd']);
    const rs = 'pub fn add() {}\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() {}\n    mod inner {\n        #[test]\n        fn deep() {}\n    }\n}\n';
    expect(parseTestSource('cargo', rs).map((t) => [t.fullName, t.line])).toEqual([['tests::adds', 6], ['tests::inner::deep', 9]]);
    const java = 'class CalcTest {\n  @Test\n  void addsNumbers() {}\n  void helper() {}\n  @ParameterizedTest\n  public void many(int x) {}\n}\n';
    expect(parseTestSource('maven', java, '/x/src/test/java/CalcTest.java').map((t) => t.fullName)).toEqual(['CalcTest.addsNumbers', 'CalcTest.many']);
  });
});

describe('result parsers', () => {
  it('reads jest and vitest JSON', () => {
    const json = JSON.stringify({ testResults: [{ name: '/p/a.test.ts', assertionResults: [{ fullName: 'math adds', status: 'passed', duration: 3 }, { ancestorTitles: ['math'], title: 'subs', status: 'failed', failureMessages: ['expected 1 to be 2'] }, { fullName: 'todo', status: 'todo' }] }] });
    expect(parseJestJson(json)).toEqual([
      { fullName: 'math adds', file: '/p/a.test.ts', status: 'passed', message: undefined, durationMs: 3 },
      { fullName: 'math subs', file: '/p/a.test.ts', status: 'failed', message: 'expected 1 to be 2', durationMs: undefined },
      { fullName: 'todo', file: '/p/a.test.ts', status: 'skipped', message: undefined, durationMs: undefined },
    ]);
  });

  it('reads mocha JSON', () => {
    const json = 'noise\n' + JSON.stringify({ tests: [{ title: 'a', fullTitle: 's a', file: 'f.js', err: {} }, { title: 'b', fullTitle: 's b', err: { message: 'boom' } }, { title: 'c', fullTitle: 's c', err: {} }], pending: [{ fullTitle: 's c' }] });
    expect(parseMochaJson(json).map((r) => [r.fullName, r.status, r.message])).toEqual([['s a', 'passed', undefined], ['s b', 'failed', 'boom'], ['s c', 'skipped', undefined]]);
  });

  it('reads JUnit XML from pytest and from Gradle or Maven', () => {
    const py = '<testsuite><testcase classname="tests.test_m" name="test_a" time="0.01"/><testcase classname="tests.test_m.TestB" name="test_c" time="0.2"><failure message="assert 1 == 2">trace &amp; more</failure></testcase><testcase classname="t" name="test_s"><skipped/></testcase></testsuite>';
    expect(parseJunitXml(py, 'pytest')).toEqual([
      { fullName: 'test_a', status: 'passed', message: undefined, durationMs: 10 },
      { fullName: 'TestB::test_c', status: 'failed', message: 'assert 1 == 2\ntrace & more', durationMs: 200 },
      { fullName: 'test_s', status: 'skipped', message: undefined, durationMs: undefined },
    ]);
    const java = '<testsuite><testcase name="addsNumbers()" classname="com.x.CalcTest" time="0.003"/><testcase name="fails" classname="com.x.CalcTest"><error message="NPE"/></testcase></testsuite>';
    expect(parseJunitXml(java, 'java').map((r) => [r.fullName, r.status])).toEqual([['CalcTest.addsNumbers', 'passed'], ['CalcTest.fails', 'failed']]);
  });

  it('reads cargo and go test output', () => {
    const cargo = "running 2 tests\ntest tests::adds ... ok\ntest tests::fails ... FAILED\ntest tests::slow ... ignored\n\nfailures:\n\n---- tests::fails stdout ----\nassertion `left == right` failed\n\nfailures:\n    tests::fails\n\ntest result: FAILED. 1 passed; 1 failed\n";
    expect(parseCargoOutput(cargo)).toEqual([
      { fullName: 'tests::adds', status: 'passed', message: undefined },
      { fullName: 'tests::fails', status: 'failed', message: 'assertion `left == right` failed' },
      { fullName: 'tests::slow', status: 'skipped', message: undefined },
    ]);
    const go = ['{"Action":"run","Test":"TestA"}', '{"Action":"output","Test":"TestB","Output":"want 2\\n"}', '{"Action":"pass","Test":"TestA","Elapsed":0.01}', '{"Action":"fail","Test":"TestB","Elapsed":0}', '{"Action":"pass"}'].join('\n');
    expect(parseGoJson(go)).toEqual([
      { fullName: 'TestA', status: 'passed', message: undefined, durationMs: 10 },
      { fullName: 'TestB', status: 'failed', message: 'want 2\n', durationMs: 0 },
    ]);
  });

  it('builds commands for every scope', () => {
    const root = path.resolve('/proj');
    const file = path.join(root, 'tests', 'test_m.py');
    expect(buildTestCommand('pytest', root, {}, 'r.xml')).toBe('python -m pytest -q --junitxml="r.xml"');
    expect(buildTestCommand('pytest', root, { file, test: { fullName: 'TestB::test_c', name: 'test_c' } }, 'r.xml')).toBe('python -m pytest "tests/test_m.py::TestB::test_c" -q --junitxml="r.xml"');
    expect(buildTestCommand('cargo', root, { test: { fullName: 'tests::adds', name: 'adds' } }, '')).toBe('cargo test "tests::adds" -- --exact');
    expect(buildTestCommand('go', root, { file: path.join(root, 'pkg', 'a_test.go'), test: { fullName: 'TestA', name: 'TestA' } }, '')).toBe('go test -json ./pkg -run "^TestA$"');
    expect(buildTestCommand('maven', root, { test: { fullName: 'CalcTest.adds', name: 'adds' } }, '')).toBe('mvn -q test -Dtest="CalcTest#adds"');
    expect(buildTestCommand('vitest', root, { file: path.join(root, 'a.test.ts'), test: { fullName: 'math adds (x)', name: 'adds (x)', segments: ['math', 'adds (x)'] } }, 'o.json')).toContain('-t "math(?: > | )adds \\(x\\)$"');
  });
});

describe('running tests for real', () => {
  it('runs a vitest project: all, one file, one test', async () => {
    const { roots } = makeRepos({
      proj: {
        'package.json': JSON.stringify({ name: 'proj', type: 'module', devDependencies: { vitest: '*' } }),
        'math.test.js': "import { describe, it, expect } from 'vitest';\ndescribe('math', () => {\n  it('adds', () => { expect(1 + 1).toBe(2); });\n  it('fails', () => { expect(2 * 2).toBe(5); });\n});\n",
        'other.test.js': "import { it, expect } from 'vitest';\nit('other works', () => { expect(true).toBe(true); });\n",
      },
    });
    const root = roots[0];
    fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(root, 'node_modules'), 'junction');
    const items = await discoverTests(root, 'vitest');
    expect(items.map((i) => i.fullName).sort()).toEqual(['math adds', 'math fails', 'other works']);

    const all = await runTests('vitest', root, {});
    expect(all.results).toHaveLength(3);
    const fails = items.find((i) => i.name === 'fails')!;
    expect(matchResult(fails, all.results)?.status).toBe('failed');
    expect(matchResult(fails, all.results)?.message).toMatch(/expected 4 to be 5/);
    expect(matchResult(items.find((i) => i.name === 'adds')!, all.results)?.status).toBe('passed');
    expect(all.exitCode).not.toBe(0);

    const one = await runTests('vitest', root, { file: fails.file, test: fails });
    const ran = one.results.filter((r) => r.status !== 'skipped');
    expect(ran.map((r) => r.fullName)).toEqual(['math fails']);

    const file = await runTests('vitest', root, { file: path.join(root, 'other.test.js') });
    expect(file.results.map((r) => [r.fullName, r.status])).toEqual([['other works', 'passed']]);
    expect(file.exitCode).toBe(0);
  }, 120_000);

  let hasCargo = false;
  try {
    execSync('cargo --version', { stdio: 'ignore' });
    hasCargo = true;
  } catch {
  }

  it.skipIf(!hasCargo)('runs a cargo project and a single cargo test', async () => {
    const { roots } = makeRepos({
      crate: {
        'Cargo.toml': '[package]\nname = "calc"\nversion = "0.1.0"\nedition = "2021"\n',
        'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn adds() { assert_eq!(add(1, 2), 3); }\n    #[test]\n    fn broken() { assert_eq!(add(1, 1), 3); }\n}\n',
      },
    });
    const root = roots[0];
    const items = await discoverTests(root, 'cargo');
    expect(items.map((i) => i.fullName)).toEqual(['tests::adds', 'tests::broken']);
    const all = await runTests('cargo', root, {});
    expect(matchResult(items[0], all.results)?.status).toBe('passed');
    expect(matchResult(items[1], all.results)?.status).toBe('failed');
    expect(matchResult(items[1], all.results)?.message).toMatch(/left: 2/);
    const one = await runTests('cargo', root, { file: items[0].file, test: items[0] });
    expect(one.results.map((r) => r.fullName)).toEqual(['tests::adds']);
    expect(one.exitCode).toBe(0);
  }, 240_000);
});

describe('localBin', () => {
  it('finds a binary installed in a parent folder, as in a monorepo', () => {
    const nested = path.join(repoRoot, 'test', 'fixtures-missing', 'pkg');
    expect(localBin(nested, 'vitest')).toContain(path.join(repoRoot, 'node_modules', '.bin'));
  });

  it('falls back to npx when nothing is installed', () => {
    expect(localBin(path.parse(repoRoot).root, 'definitely-not-installed-tool')).toBe('npx --no-install definitely-not-installed-tool');
  });
});
