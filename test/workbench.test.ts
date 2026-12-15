import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildArgs, ensureContainer, execArgs, readDevContainer, runArgs, sshArgs, stripJsonc, type DockerRunner } from '../src/main/services/devcontainer';
import { LocalHistory } from '../src/main/services/history';
import { makeRepos, tempDir } from './helpers';

describe('local history', () => {
  it('records snapshots, skips duplicates, lists newest first and caps the count', () => {
    const h = new LocalHistory(tempDir('kingolo-hist-'), 3);
    const file = path.join(tempDir(), 'a.txt');
    expect(h.record(file, 'one')).not.toBeNull();
    expect(h.record(file, 'one')).toBeNull();
    h.record(file, 'two');
    h.record(file, 'three', 'before agent edit');
    h.record(file, 'four');
    const list = h.list(file);
    expect(list).toHaveLength(3);
    expect(list.map((e) => h.read(file, e.id))).toEqual(['four', 'three', 'two']);
    expect(list[1].label).toBe('before agent edit');
    expect(() => h.read(file, '../x')).toThrow();
    expect(h.list(path.join(tempDir(), 'other.txt'))).toEqual([]);
  });

  it('snapshots the file on disk', () => {
    const h = new LocalHistory(tempDir('kingolo-hist-'));
    const file = path.join(tempDir(), 'b.txt');
    fs.writeFileSync(file, 'disk');
    h.recordFromDisk(file);
    expect(h.read(file, h.list(file)[0].id)).toBe('disk');
    expect(h.recordFromDisk(path.join(tempDir(), 'missing'))).toBeNull();
  });
});

describe('dev containers', () => {
  it('strips JSONC comments and trailing commas but not URLs in strings', () => {
    expect(JSON.parse(stripJsonc('{\n  // c\n  "a": "http://x/*y*/", /* b */\n  "b": [1, 2,],\n}'))).toEqual({ a: 'http://x/*y*/', b: [1, 2] });
  });

  it('reads devcontainer.json with a Dockerfile build and builds docker arguments', () => {
    const { roots } = makeRepos({
      proj: {
        '.devcontainer/devcontainer.json': '{\n  // dev box\n  "name": "Proj",\n  "build": { "dockerfile": "Dockerfile", "context": ".." },\n  "remoteUser": "node",\n  "runArgs": ["--cap-add=SYS_PTRACE"],\n  "postCreateCommand": ["npm", "ci"],\n}',
        '.devcontainer/Dockerfile': 'FROM node:24\n',
      },
    });
    const cfg = readDevContainer(roots[0])!;
    expect(cfg.name).toBe('Proj');
    expect(cfg.dockerFile).toBe(path.join(roots[0], '.devcontainer', 'Dockerfile'));
    expect(cfg.context).toBe(roots[0]);
    expect(cfg.workspaceFolder).toBe('/workspaces/proj');
    expect(cfg.postCreateCommand).toBe('npm ci');
    expect(buildArgs(cfg)).toEqual(['build', '-t', 'kingolo-dev-proj', '-f', cfg.dockerFile, roots[0]]);
    expect(runArgs(cfg)).toEqual(['run', '-d', '--init', '--label', `kingolo.folder=${roots[0]}`, '-v', `${roots[0]}:/workspaces/proj`, '-w', '/workspaces/proj', '--cap-add=SYS_PTRACE', 'kingolo-dev-proj', 'sleep', 'infinity']);
    expect(execArgs(cfg, 'abc').slice(0, 7)).toEqual(['exec', '-it', '-w', '/workspaces/proj', '-u', 'node', 'abc']);
  });

  it('uses an image directly and falls back to a root Dockerfile', () => {
    const { roots } = makeRepos({ img: { '.devcontainer.json': '{"image":"mcr.microsoft.com/devcontainers/base:ubuntu","workspaceFolder":"/src"}' }, df: { Dockerfile: 'FROM alpine\n' }, none: { 'a.txt': '' } });
    const img = readDevContainer(roots[0])!;
    expect(buildArgs(img)).toBeNull();
    expect(runArgs(img)).toContain('mcr.microsoft.com/devcontainers/base:ubuntu');
    expect(img.workspaceFolder).toBe('/src');
    expect(readDevContainer(roots[1])?.dockerFile).toBe(path.join(roots[1], 'Dockerfile'));
    expect(readDevContainer(roots[2])).toBeNull();
  });

  it('reuses a running container, otherwise builds, runs and runs postCreate', async () => {
    const { roots } = makeRepos({ p: { Dockerfile: 'FROM alpine\n' } });
    const cfg = { ...readDevContainer(roots[0])!, postCreateCommand: 'echo hi' };
    const calls: string[][] = [];
    const fake = (running: string): DockerRunner => async (args) => {
      calls.push(args);
      if (args[0] === 'version') return { code: 0, stdout: '29.0', stderr: '' };
      if (args[0] === 'ps') return { code: 0, stdout: running, stderr: '' };
      if (args[0] === 'run') return { code: 0, stdout: 'newid\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    expect(await ensureContainer(cfg, fake('abc123\n'))).toBe('abc123');
    expect(calls.map((c) => c[0])).toEqual(['version', 'ps']);
    calls.length = 0;
    expect(await ensureContainer(cfg, fake(''))).toBe('newid');
    expect(calls.map((c) => c[0])).toEqual(['version', 'ps', 'build', 'run', 'exec']);
    const down: DockerRunner = async () => ({ code: 1, stdout: '', stderr: 'failed to connect to the docker API\nmore' });
    await expect(ensureContainer(cfg, down)).rejects.toThrow('Docker is not available: failed to connect to the docker API');
  });

  it('parses ssh hosts', () => {
    expect(sshArgs('me@box.example.com:2222')).toEqual(['-p', '2222', 'me@box.example.com']);
    expect(sshArgs('devbox')).toEqual(['devbox']);
    expect(() => sshArgs('a b')).toThrow();
  });
});
