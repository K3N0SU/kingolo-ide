import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { McpClient, McpManager, flattenContent, qualifyToolName, type McpServerConfig } from '../src/main/services/mcp';
import { tempDir } from './helpers';

const dir = tempDir('kingolo-mcp-');
const serverPath = path.join(dir, 'fake-server.mjs');
fs.writeFileSync(
  serverPath,
  `
import readline from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const log = (s) => process.stderr.write(s + '\\n');
log('fake server booting');
const page1 = [
  { name: 'echo', description: 'Echo a message', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } },
  { name: 'fail', description: 'Always fails', inputSchema: { type: 'object' } },
];
const page2 = [
  { name: 'slow', description: 'Sleeps', inputSchema: { type: 'object' } },
  { name: 'crash', description: 'Exits', inputSchema: { type: 'object' } },
  { name: 'mixed.content', description: 'Mixed blocks', inputSchema: { type: 'object' } },
];
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    if (msg.id === 'srv-ping') log('ping-reply ' + JSON.stringify(msg.result));
    if (msg.id === 'srv-sample') log('sample-reply ' + JSON.stringify(msg.error));
    return;
  }
  switch (msg.method) {
    case 'initialize':
      log('client ' + JSON.stringify(msg.params));
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: '0.1' } } });
      break;
    case 'notifications/initialized':
      log('initialized-notification');
      send({ jsonrpc: '2.0', id: 'srv-ping', method: 'ping' });
      send({ jsonrpc: '2.0', id: 'srv-sample', method: 'sampling/createMessage', params: {} });
      process.stdout.write('not json at all\\n');
      break;
    case 'notifications/cancelled':
      log('cancelled ' + msg.params.requestId);
      break;
    case 'tools/list':
      if (!msg.params || !msg.params.cursor) send({ jsonrpc: '2.0', id: msg.id, result: { tools: page1, nextCursor: 'page-2' } });
      else if (msg.params.cursor === 'page-2') send({ jsonrpc: '2.0', id: msg.id, result: { tools: page2 } });
      else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'bad cursor' } });
      break;
    case 'tools/call': {
      const { name, arguments: args } = msg.params;
      if (name === 'echo') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echo:' + args.msg }] } });
      else if (name === 'fail') send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'bad thing happened' }], isError: true } });
      else if (name === 'slow') setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'finally' }] } }), args.ms ?? 5000);
      else if (name === 'crash') setTimeout(() => process.exit(7), 20);
      else if (name === 'mixed.content')
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [
          { type: 'text', text: 'pic:' },
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
          { type: 'resource', resource: { uri: 'file:///a.txt', text: 'resource body' } },
          { type: 'resource', resource: { uri: 'file:///b.bin', blob: 'AAAA' } },
        ] } });
      else send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Unknown tool: ' + name } });
      break;
    }
    default:
      if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } });
  }
});
`,
);

const config = (name: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({ name, command: 'node', args: [serverPath], cwd: dir, ...extra });
const clients: McpClient[] = [];
const managers: McpManager[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  await Promise.all(managers.splice(0).map((m) => m.dispose()));
});

async function started(): Promise<McpClient> {
  const c = new McpClient(config('fake'), 10_000);
  clients.push(c);
  await c.start();
  return c;
}

function until(probe: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (probe()) resolve();
      else if (Date.now() > deadline) reject(new Error(`timed out waiting for ${label}`));
      else setTimeout(tick, 20);
    };
    tick();
  });
}

describe('McpClient', () => {
  it('performs the initialize handshake and answers server requests', async () => {
    const c = await started();
    expect(c.serverInfo).toEqual({ name: 'fake', version: '0.1' });
    expect(c.protocolVersion).toBe('2025-06-18');
    expect(c.capabilities).toEqual({ tools: { listChanged: true } });
    await until(() => c.stderrLog.includes('sample-reply'), 'server request replies');
    const log = c.stderrLog;
    expect(log).toContain('fake server booting');
    expect(log).toContain('"protocolVersion":"2025-06-18"');
    expect(log).toContain('"clientInfo":{"name":"kingolo-ide"');
    expect(log).toContain('initialized-notification');
    expect(log).toContain('ping-reply {}');
    expect(log).toMatch(/sample-reply \{"code":-32601/);
    expect(log).toContain('[stdout] not json at all');
  });

  it('lists tools across pages and calls them', async () => {
    const c = await started();
    const tools = await c.listTools();
    expect(tools.map((t) => t.name)).toEqual(['echo', 'fail', 'slow', 'crash', 'mixed.content']);
    expect(await c.callTool('echo', { msg: 'hi there' })).toEqual({ text: 'echo:hi there', isError: false });
    expect(await c.callTool('fail')).toEqual({ text: 'bad thing happened', isError: true });
    expect(await c.callTool('mixed.content')).toEqual({ text: 'pic:\n[image image/png]\nresource body\nfile:///b.bin', isError: false });
    await expect(c.callTool('nope')).rejects.toThrow('Unknown tool: nope');
  });

  it('rejects on timeout and abort and sends cancellation', async () => {
    const c = await started();
    await expect(c.callTool('slow', { ms: 5000 }, { timeoutMs: 150 })).rejects.toThrow(/timed out after 150ms/);
    const ac = new AbortController();
    const p = c.callTool('slow', { ms: 5000 }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toThrow(/aborted/);
    const pre = new AbortController();
    pre.abort();
    await expect(c.callTool('echo', { msg: 'x' }, { signal: pre.signal })).rejects.toThrow(/aborted/);
    await until(() => (c.stderrLog.match(/cancelled \d+/g) ?? []).length >= 2, 'cancellation notifications');
    expect(await c.callTool('slow', { ms: 10 })).toEqual({ text: 'finally', isError: false });
  });

  it('rejects pending calls when the server crashes', async () => {
    const c = await started();
    const slow = c.callTool('slow', { ms: 5000 });
    const crash = c.callTool('crash');
    await expect(slow).rejects.toThrow(/exited \(code 7\)/);
    await expect(crash).rejects.toThrow(/exited \(code 7\)/);
    await expect(c.callTool('echo', { msg: 'x' })).rejects.toThrow(/exited/);
    expect(c.running).toBe(false);
  });

  it('fails to start when the command does not exist', async () => {
    const c = new McpClient({ name: 'missing', command: path.join(dir, 'definitely-missing.exe') }, 5000);
    clients.push(c);
    await expect(c.start()).rejects.toThrow(/missing/);
  });

  it('flattens content blocks and qualifies names', () => {
    expect(flattenContent([{ type: 'resource_link', uri: 'file:///z' }, { type: 'audio', mimeType: 'audio/wav' }])).toBe('file:///z\n[audio audio/wav]');
    expect(qualifyToolName('my server.v2', 'do/thing')).toBe('mcp__my_server_v2__do_thing');
  });
});

describe('McpManager', () => {
  it('syncs servers, exposes qualified tools, routes calls and tracks status', async () => {
    const m = new McpManager();
    managers.push(m);
    await m.sync([config('alpha'), config('beta.srv'), config('off', { enabled: false })]);
    expect(m.status()).toEqual([
      { name: 'alpha', state: 'ready', toolCount: 5 },
      { name: 'beta.srv', state: 'ready', toolCount: 5 },
    ]);
    const tools = m.tools();
    expect(tools).toHaveLength(10);
    expect(tools.map((t) => t.qualified)).toContain('mcp__beta_srv__mixed_content');
    expect(tools.find((t) => t.qualified === 'mcp__alpha__echo')).toEqual({
      server: 'alpha',
      name: 'echo',
      qualified: 'mcp__alpha__echo',
      description: 'Echo a message',
      inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
    });
    expect(await m.call('mcp__beta_srv__echo', { msg: 'routed' })).toEqual({ text: 'echo:routed', isError: false });
    expect((await m.call('mcp__beta_srv__mixed_content')).text).toContain('[image image/png]');
    await expect(m.call('mcp__nobody__echo')).rejects.toThrow(/unknown MCP tool/);

    await m.sync([config('alpha')]);
    expect(m.status()).toEqual([{ name: 'alpha', state: 'ready', toolCount: 5 }]);
    expect(m.tools().every((t) => t.server === 'alpha')).toBe(true);

    await expect(m.call('mcp__alpha__crash')).rejects.toThrow(/exited/);
    await until(() => m.status()[0].state === 'error', 'error status');
    expect(m.status()[0]).toMatchObject({ name: 'alpha', state: 'error', toolCount: 0 });
    expect(m.status()[0].error).toMatch(/code 7/);
    expect(m.tools()).toEqual([]);

    await m.sync([config('alpha')]);
    expect(m.status()).toEqual([{ name: 'alpha', state: 'ready', toolCount: 5 }]);
    expect(await m.call('mcp__alpha__echo', { msg: 'back' })).toEqual({ text: 'echo:back', isError: false });

    await m.sync([config('alpha', { env: { RESTART: '1' } })]);
    expect(m.status()).toEqual([{ name: 'alpha', state: 'ready', toolCount: 5 }]);

    await m.sync([config('alpha', { env: { RESTART: '1' }, enabled: false })]);
    expect(m.status()).toEqual([]);
    expect(m.tools()).toEqual([]);
  });

  it('reports a server that fails to start as error', async () => {
    const m = new McpManager();
    managers.push(m);
    await m.sync([{ name: 'broken', command: 'node', args: ['-e', 'process.exit(2)'] }]);
    expect(m.status()[0]).toMatchObject({ name: 'broken', state: 'error', toolCount: 0 });
    expect(m.status()[0].error).toMatch(/code 2/);
  });
});
