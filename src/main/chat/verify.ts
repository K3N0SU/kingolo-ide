import fs from 'node:fs';
import path from 'node:path';

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const has = (root: string, f: string) => fs.existsSync(path.join(root, f));

export function packageRunner(root: string): string {
  if (has(root, 'pnpm-lock.yaml')) return 'pnpm';
  if (has(root, 'yarn.lock')) return 'yarn';
  if (has(root, 'bun.lockb') || has(root, 'bun.lock')) return 'bun';
  return 'npm';
}

export function verifyCommands(root: string): string[] {
  const out: string[] = [];
  const pkg = readJson(path.join(root, 'package.json'));
  if (pkg) {
    const scripts = (pkg.scripts ?? {}) as Record<string, string>;
    const runner = packageRunner(root);
    const run = (name: string) => (runner === 'npm' ? `npm run ${name} --silent` : `${runner} run ${name}`);
    for (const name of ['typecheck', 'lint']) if (scripts[name]) out.push(run(name));
    if (scripts.test && !/no test specified/.test(scripts.test)) out.push(runner === 'npm' ? 'npm test --silent' : `${runner} test`);
    return out;
  }
  if (has(root, 'Cargo.toml')) return ['cargo test --quiet'];
  if (has(root, 'go.mod')) return ['go vet ./...', 'go test ./...'];
  if (has(root, 'pyproject.toml') || has(root, 'pytest.ini') || has(root, 'setup.cfg') || has(root, 'conftest.py')) return ['python -m pytest -q'];
  if (has(root, 'gradlew') || has(root, 'gradlew.bat')) return [process.platform === 'win32' ? 'gradlew.bat test --quiet' : './gradlew test --quiet'];
  if (has(root, 'build.gradle') || has(root, 'build.gradle.kts')) return ['gradle test --quiet'];
  if (has(root, 'pom.xml')) return ['mvn -q test'];
  return out;
}

export function failureDigest(output: string, max = 6000): string {
  const lines = output.split(/\r?\n/);
  const interesting = lines.filter((l) => /error|fail|assert|expected|✗|×|panic|exception|traceback|cannot|not found/i.test(l));
  const head = interesting.slice(0, 60).join('\n');
  const tail = output.slice(-Math.max(1000, max - head.length));
  return (head ? `${head}\n...\n${tail}` : tail).slice(-max);
}
