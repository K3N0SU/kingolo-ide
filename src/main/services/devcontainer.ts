import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface DevContainerConfig {
  root: string;
  configFile: string | null;
  name: string;
  image?: string;
  dockerFile?: string;
  context?: string;
  workspaceFolder: string;
  remoteUser?: string;
  runArgs: string[];
  postCreateCommand?: string;
}

export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'workspace';

export function readDevContainer(root: string): DevContainerConfig | null {
  const candidates = [path.join(root, '.devcontainer', 'devcontainer.json'), path.join(root, '.devcontainer.json')];
  const base = path.basename(root);
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const raw = JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8'))) as Record<string, any>;
    const cfgDir = path.dirname(file);
    const build = (raw.build ?? {}) as Record<string, any>;
    const dockerFile = build.dockerfile ?? raw.dockerFile;
    const workspaceFolder = String(raw.workspaceFolder ?? `/workspaces/${base}`).replace('${localWorkspaceFolderBasename}', base);
    return {
      root,
      configFile: file,
      name: String(raw.name ?? base),
      image: typeof raw.image === 'string' ? raw.image : undefined,
      dockerFile: dockerFile ? path.resolve(cfgDir, dockerFile) : undefined,
      context: dockerFile ? path.resolve(cfgDir, build.context ?? '.') : undefined,
      workspaceFolder,
      remoteUser: raw.remoteUser ?? raw.containerUser,
      runArgs: Array.isArray(raw.runArgs) ? raw.runArgs.map(String) : [],
      postCreateCommand: typeof raw.postCreateCommand === 'string' ? raw.postCreateCommand : Array.isArray(raw.postCreateCommand) ? raw.postCreateCommand.join(' ') : undefined,
    };
  }
  const dockerfile = path.join(root, 'Dockerfile');
  if (fs.existsSync(dockerfile)) {
    return { root, configFile: null, name: base, dockerFile: dockerfile, context: root, workspaceFolder: `/workspaces/${base}`, runArgs: [] };
  }
  return null;
}

export function imageTag(cfg: DevContainerConfig): string {
  return cfg.image ?? `kingolo-dev-${slug(path.basename(cfg.root))}`;
}

export function buildArgs(cfg: DevContainerConfig): string[] | null {
  if (cfg.image || !cfg.dockerFile) return null;
  return ['build', '-t', imageTag(cfg), '-f', cfg.dockerFile, cfg.context ?? cfg.root];
}

export function runArgs(cfg: DevContainerConfig): string[] {
  return [
    'run', '-d', '--init',
    '--label', `kingolo.folder=${path.resolve(cfg.root)}`,
    '-v', `${path.resolve(cfg.root)}:${cfg.workspaceFolder}`,
    '-w', cfg.workspaceFolder,
    ...cfg.runArgs,
    imageTag(cfg),
    'sleep', 'infinity',
  ];
}

export function execArgs(cfg: DevContainerConfig, containerId: string): string[] {
  return ['exec', '-it', '-w', cfg.workspaceFolder, ...(cfg.remoteUser ? ['-u', cfg.remoteUser] : []), containerId, 'sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'];
}

export type DockerRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const dockerCli: DockerRunner = (args) =>
  new Promise((resolve) => {
    execFile('docker', args, { maxBuffer: 20_000_000, windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : '')) });
    });
  });

export async function ensureContainer(cfg: DevContainerConfig, docker: DockerRunner = dockerCli, log: (line: string) => void = () => {}): Promise<string> {
  const ver = await docker(['version', '--format', '{{.Server.Version}}']);
  if (ver.code !== 0) throw new Error(`Docker is not available: ${(ver.stderr || ver.stdout).trim().split('\n')[0]}`);
  const ps = await docker(['ps', '-q', '--filter', `label=kingolo.folder=${path.resolve(cfg.root)}`]);
  const running = ps.stdout.trim().split(/\s+/).filter(Boolean)[0];
  if (running) return running;
  const build = buildArgs(cfg);
  if (build) {
    log(`docker ${build.join(' ')}`);
    const b = await docker(build);
    if (b.code !== 0) throw new Error(`docker build failed: ${b.stderr.trim().slice(-800)}`);
  }
  const args = runArgs(cfg);
  log(`docker ${args.join(' ')}`);
  const r = await docker(args);
  if (r.code !== 0) throw new Error(`docker run failed: ${r.stderr.trim().slice(-800)}`);
  const id = r.stdout.trim().split('\n').pop()!.trim();
  if (cfg.postCreateCommand) {
    log(`docker exec ${id} sh -c ${cfg.postCreateCommand}`);
    await docker(['exec', '-w', cfg.workspaceFolder, id, 'sh', '-c', cfg.postCreateCommand]);
  }
  return id;
}

export function sshArgs(host: string): string[] {
  const m = /^(?:(.+?)@)?([^:\s]+)(?::(\d+))?$/.exec(host.trim());
  if (!m) throw new Error(`not a host: ${host}`);
  return [...(m[3] ? ['-p', m[3]] : []), m[1] ? `${m[1]}@${m[2]}` : m[2]];
}
