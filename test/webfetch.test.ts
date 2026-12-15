import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeEntities, fetchUrl, htmlToText, isPrivateAddress } from '../src/main/chat/webfetch';

const PAGE = `<!doctype html>
<html><head><title>Test &amp; Page</title><style>.x{color:red}</style><script>var secret = 1;</script></head>
<body>
<noscript>enable js</noscript>
<svg><text>vector</text></svg>
<h1>Main   Heading</h1>
<p>Hello&nbsp;world &lt;tag&gt; &#169; &#x2603; caf&eacute;</p>
<h2>List</h2>
<ul><li>First</li><li>Second <a href="/docs/page?a=1&amp;b=2">docs link</a></li></ul>
<pre><code>const x = 1;
  indented();
</code></pre>
<p>Inline <code>call()</code> here. <a href="javascript:void(0)">js</a> <a href="#top">top</a></p>
<script>alert("gone")</script>
</body></html>`;

let server: http.Server;
let base = '';
let pending: http.ServerResponse[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    } else if (url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"a":1,"b":[true,null]}');
    } else if (url === '/plain') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('  just   text\nline2');
    } else if (url.startsWith('/redirect/')) {
      const n = Number(url.split('/')[2]);
      res.writeHead(n > 0 ? 302 : 301, { location: n > 0 ? `/redirect/${n - 1}` : '/plain' });
      res.end();
    } else if (url === '/loop') {
      res.writeHead(307, { location: '/loop' });
      res.end();
    } else if (url === '/to-file') {
      res.writeHead(302, { location: 'file:///etc/passwd' });
      res.end();
    } else if (url === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      const chunk = 'a'.repeat(1000);
      for (let i = 0; i < 100; i++) res.write(chunk);
      res.end();
    } else if (url === '/binary') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([137, 80, 78, 71]));
    } else if (url === '/slow') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('start');
      pending.push(res);
    } else if (url === '/hang') {
      pending.push(res);
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('missing');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const r of pending) r.destroy();
  pending = [];
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('fetchUrl', () => {
  it('converts HTML into readable text', async () => {
    const r = await fetchUrl(`${base}/page`, { allowPrivate: true });
    expect(r.status).toBe(200);
    expect(r.title).toBe('Test & Page');
    expect(r.truncated).toBe(false);
    expect(r.contentType).toContain('text/html');
    expect(r.text).toContain('# Main Heading');
    expect(r.text).toContain('## List');
    expect(r.text).toContain('Hello world <tag> © ☃ café');
    expect(r.text).toContain('- First');
    expect(r.text).toContain(`- Second docs link (${base}/docs/page?a=1&b=2)`);
    expect(r.text).toContain('```\nconst x = 1;\n  indented();\n```');
    expect(r.text).toContain('Inline `call()` here. js top');
    for (const gone of ['color:red', 'secret', 'alert', 'enable js', 'vector', 'javascript:']) expect(r.text).not.toContain(gone);
  });

  it('pretty-prints JSON and passes plain text through', async () => {
    const j = await fetchUrl(`${base}/json`, { allowPrivate: true });
    expect(j.text).toBe('{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}');
    const t = await fetchUrl(`${base}/plain`, { allowPrivate: true });
    expect(t.text).toBe('  just   text\nline2');
    const missing = await fetchUrl(`${base}/nope`, { allowPrivate: true });
    expect(missing).toMatchObject({ status: 404, text: 'missing' });
  });

  it('follows redirects manually and reports the final URL', async () => {
    const r = await fetchUrl(`${base}/redirect/3`, { allowPrivate: true });
    expect(r.finalUrl).toBe(`${base}/plain`);
    expect(r.url).toBe(`${base}/redirect/3`);
    expect(r.text).toContain('just');
    await expect(fetchUrl(`${base}/loop`, { allowPrivate: true })).rejects.toThrow(/Too many redirects/);
    await expect(fetchUrl(`${base}/redirect/5`, { allowPrivate: true, maxRedirects: 3 })).rejects.toThrow(/Too many redirects/);
    await expect(fetchUrl(`${base}/to-file`, { allowPrivate: true })).rejects.toThrow(/Only http and https/);
  });

  it('re-checks the host on every redirect hop', async () => {
    const seen: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      seen.push(String(url));
      if (String(url).startsWith('https://public.example/')) return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/admin' } });
      return new Response('secret', { status: 200, headers: { 'content-type': 'text/plain' } });
    }) as typeof fetch;
    await expect(fetchUrl('https://public.example/start', { fetch: fakeFetch, lookup: async () => ['93.184.216.34'] })).rejects.toThrow(/private or local/);
    expect(seen).toEqual(['https://public.example/start']);
  });

  it('caps the number of bytes read', async () => {
    const r = await fetchUrl(`${base}/big`, { allowPrivate: true, maxBytes: 2500 });
    expect(r.text.length).toBe(2500);
    expect(r.truncated).toBe(true);
    const c = await fetchUrl(`${base}/big`, { allowPrivate: true, maxChars: 10 });
    expect(c.text).toBe('a'.repeat(10));
    expect(c.truncated).toBe(true);
  });

  it('refuses non-text content types', async () => {
    await expect(fetchUrl(`${base}/binary`, { allowPrivate: true })).rejects.toThrow(/Unsupported content type "image\/png"/);
  });

  it('times out on stalled headers and stalled bodies', async () => {
    await expect(fetchUrl(`${base}/hang`, { allowPrivate: true, timeoutMs: 300 })).rejects.toThrow(/Timed out after 300 ms/);
    await expect(fetchUrl(`${base}/slow`, { allowPrivate: true, timeoutMs: 300 })).rejects.toThrow(/Timed out after 300 ms/);
  });

  it('honors an external abort signal', async () => {
    const ctrl = new AbortController();
    const p = fetchUrl(`${base}/hang`, { allowPrivate: true, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 50);
    await expect(p).rejects.toThrow(/aborted/);
  });

  it('refuses private and local hosts unless allowPrivate is set', async () => {
    for (const u of [`${base}/plain`, 'http://localhost/', 'http://foo.localhost/', 'http://10.1.2.3/', 'http://192.168.0.1/', 'http://172.20.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://0.0.0.0/', 'http://2130706433/']) {
      await expect(fetchUrl(u, { lookup: async () => ['93.184.216.34'] })).rejects.toThrow(/private or local/);
    }
    await expect(fetchUrl('http://internal.example/', { lookup: async () => ['10.0.0.5'] })).rejects.toThrow(/resolves to a private/);
    await expect(fetchUrl('ftp://example.com/', {})).rejects.toThrow(/Only http and https/);
    await expect(fetchUrl('not a url', {})).rejects.toThrow(/Invalid URL/);
  });
});

describe('helpers', () => {
  it('classifies private addresses', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.1.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '93.184.216.34', '2606:4700::1111']) expect(isPrivateAddress(ip)).toBe(false);
  });

  it('decodes named and numeric entities', () => {
    expect(decodeEntities('&lt;a&gt; &amp;amp; &#65;&#x42; &mdash; &unknown; &#0;')).toBe('<a> &amp; AB — &unknown; �');
  });

  it('resolves relative links against the base URL', () => {
    expect(htmlToText('<a href="../x">X</a>', 'https://e.example/a/b/c').text).toBe('X (https://e.example/a/x)');
  });
});
