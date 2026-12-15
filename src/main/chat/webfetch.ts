import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface FetchUrlOptions {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  maxBytes?: number;
  maxChars?: number;
  timeoutMs?: number;
  allowPrivate?: boolean;
  maxRedirects?: number;
  lookup?: (host: string) => Promise<string[]>;
  userAgent?: string;
}

export interface FetchUrlResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title?: string;
  text: string;
  truncated: boolean;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function parseV4(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return nums.every((n) => n >= 0 && n <= 255) ? nums : null;
}

function isPrivateV4(ip: number[]): boolean {
  const [a, b] = ip;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

export function isPrivateAddress(address: string): boolean {
  const host = address.replace(/^\[|\]$/g, '').toLowerCase();
  const v4 = parseV4(host);
  if (v4) return isPrivateV4(v4);
  if (isIP(host) !== 6) return false;
  if (host === '::' || host === '::1') return true;
  const mapped = /^(?:0*:)*:?ffff:(.+)$/.exec(host);
  if (mapped) {
    const tail = mapped[1];
    const dotted = parseV4(tail);
    if (dotted) return isPrivateV4(dotted);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1], 16);
      const lo = parseInt(hex[2], 16);
      return isPrivateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
  }
  return /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || /^ff/.test(host);
}

async function defaultLookup(host: string): Promise<string[]> {
  const res = await dnsLookup(host, { all: true });
  return res.map((r) => r.address);
}

async function assertAllowed(url: URL, allowPrivate: boolean, lookup: (host: string) => Promise<string[]>): Promise<void> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Only http and https URLs are allowed (got ${url.protocol})`);
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost')) throw new Error(`Refusing to fetch private or local host "${host}"`);
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error(`Refusing to fetch private or local host "${host}"`);
    return;
  }
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch (err) {
    throw new Error(`Could not resolve host "${host}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (addresses.some(isPrivateAddress)) throw new Error(`Refusing to fetch "${host}": it resolves to a private or local address`);
}

async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.length > maxBytes) {
      parts.push(value.subarray(0, maxBytes - total));
      total = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    parts.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    bytes.set(p, off);
    off += p.length;
  }
  return { bytes, truncated };
}

function decodeBytes(bytes: Uint8Array, contentType: string, sniffHtml: boolean): string {
  let charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1];
  if (!charset && sniffHtml) {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
    charset = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', trade: '™',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', middot: '·', bull: '•', deg: '°', times: '×', divide: '÷',
  euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', shy: '', zwj: '',
  zwnj: '', larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', check: '✓', iexcl: '¡',
  iquest: '¿', plusmn: '±', micro: 'µ', frac12: '½', frac14: '¼', frac34: '¾', ensp: ' ',
  emsp: ' ', thinsp: ' ',
};

const LATIN1_NAMES =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';
const ENTITIES: Record<string, string> = Object.fromEntries(LATIN1_NAMES.split(' ').map((name, i) => [name, String.fromCharCode(160 + i)]));
Object.assign(ENTITIES, NAMED_ENTITIES);

export function decodeEntities(s: string): string {
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[A-Za-z][A-Za-z0-9]*);?/g, (m, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '�';
      return String.fromCodePoint(code);
    }
    const named = ENTITIES[body] ?? ENTITIES[body.toLowerCase()];
    if (named === undefined) return m;
    return named;
  });
}

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'header', 'footer', 'nav', 'main', 'aside', 'ul', 'ol', 'table', 'thead', 'tbody', 'tfoot',
  'tr', 'blockquote', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'form', 'fieldset', 'details', 'summary', 'address', 'hr',
]);

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
  if (!m) return undefined;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? '');
}

export function htmlToText(html: string, baseUrl?: string): { title?: string; text: string } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() || undefined : undefined;
  const body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|head|template|iframe|object)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(script|style|noscript|svg|head|template)\b[^>]*\/?>/gi, '');
  const preBlocks: string[] = [];
  let out = '';
  let preDepth = 0;
  let preBuf = '';
  const links: Array<{ href?: string; start: number }> = [];
  const emit = (s: string): void => {
    if (preDepth > 0) preBuf += s;
    else out += s;
  };
  const tagRe = /<(\/?)([a-zA-Z][\w:-]*)([^>]*)>|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>/g;
  let last = 0;
  for (let m = tagRe.exec(body); m; m = tagRe.exec(body)) {
    const raw = body.slice(last, m.index);
    last = tagRe.lastIndex;
    if (raw) emit(preDepth > 0 ? decodeEntities(raw) : decodeEntities(raw).replace(/\s+/g, ' '));
    if (!m[2]) continue;
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] ?? '';
    if (tag === 'pre') {
      if (!closing) {
        if (preDepth === 0) preBuf = '';
        preDepth++;
      } else if (preDepth > 0) {
        preDepth--;
        if (preDepth === 0) {
          preBlocks.push(preBuf.replace(/^\n/, '').replace(/\s+$/, ''));
          out += `\n\n\u0000${preBlocks.length - 1}\u0000\n\n`;
        }
      }
      continue;
    }
    if (preDepth > 0) {
      if (tag === 'br') preBuf += '\n';
      continue;
    }
    const heading = /^h([1-6])$/.exec(tag);
    if (heading) {
      out += closing ? '\n\n' : `\n\n${'#'.repeat(Number(heading[1]))} `;
    } else if (tag === 'li') {
      out += closing ? '\n' : '\n- ';
    } else if (tag === 'br') {
      out += '\n';
    } else if (tag === 'td' || tag === 'th') {
      if (!closing) out += ' | ';
    } else if (tag === 'code') {
      out += '`';
    } else if (tag === 'a') {
      if (!closing) links.push({ href: attr(attrs, 'href'), start: out.length });
      else {
        const link = links.pop();
        if (!link || !link.href) continue;
        const label = out.slice(link.start).trim();
        const href = link.href.trim();
        if (!label || /^(?:javascript|data|vbscript):/i.test(href) || href.startsWith('#')) continue;
        let abs = href;
        try {
          abs = new URL(href, baseUrl).href;
        } catch {
        }
        if (abs !== label) out += ` (${abs})`;
      }
    } else if (tag === 'img') {
      const alt = attr(attrs, 'alt');
      if (alt) out += `[${alt}]`;
    } else if (BLOCK_TAGS.has(tag)) {
      out += '\n\n';
    }
  }
  const tail = body.slice(last);
  if (tail) emit(preDepth > 0 ? decodeEntities(tail) : decodeEntities(tail).replace(/\s+/g, ' '));
  if (preDepth > 0) {
    preBlocks.push(preBuf.replace(/\s+$/, ''));
    out += `\n\n\u0000${preBlocks.length - 1}\u0000\n\n`;
  }
  const cleaned = out
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replace(/\u0000(\d+)\u0000/g, (_m, i: string) => '```\n' + preBlocks[Number(i)] + '\n```');
  return { title, text: cleaned };
}

function classify(mime: string): 'html' | 'json' | 'text' | null {
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  if (mime === 'application/json' || mime.endsWith('+json') || mime === 'text/json') return 'json';
  if (mime.startsWith('text/') || mime === 'application/xml' || mime.endsWith('+xml') || mime === 'application/javascript' || mime === 'application/x-javascript') return 'text';
  if (mime === '') return 'text';
  return null;
}

export async function fetchUrl(url: string, opts: FetchUrlOptions = {}): Promise<FetchUrlResult> {
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const maxChars = opts.maxChars ?? 40_000;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxRedirects = opts.maxRedirects ?? 5;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const lookup = opts.lookup ?? defaultLookup;
  let current: URL;
  try {
    current = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const onAbort = (): void => ctrl.abort();
  if (opts.signal?.aborted) ctrl.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    let res: Response;
    for (let hop = 0; ; hop++) {
      await assertAllowed(current, opts.allowPrivate === true, lookup);
      res = await doFetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        signal: ctrl.signal,
        headers: {
          'user-agent': opts.userAgent ?? 'Mozilla/5.0 (compatible; IDE-WebFetch/1.0)',
          accept: 'text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        },
      });
      const location = res.headers.get('location');
      if (!REDIRECTS.has(res.status) || !location) break;
      await res.body?.cancel().catch(() => undefined);
      if (hop >= maxRedirects) throw new Error(`Too many redirects (more than ${maxRedirects})`);
      current = new URL(location, current);
    }
    const contentType = res.headers.get('content-type') ?? '';
    const mime = contentType.split(';')[0].trim().toLowerCase();
    const kind = classify(mime);
    if (!kind) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`Unsupported content type "${mime}" at ${current.href}; only HTML, JSON and text can be read`);
    }
    const { bytes, truncated: byteCut } = await readCapped(res, maxBytes);
    const raw = decodeBytes(bytes, contentType, kind === 'html');
    let title: string | undefined;
    let text: string;
    if (kind === 'html') {
      const conv = htmlToText(raw, current.href);
      title = conv.title;
      text = conv.text;
    } else if (kind === 'json') {
      try {
        text = JSON.stringify(JSON.parse(raw), null, 2);
      } catch {
        text = raw;
      }
    } else text = raw;
    let truncated = byteCut;
    if (text.length > maxChars) {
      text = text.slice(0, maxChars);
      truncated = true;
    }
    const result: FetchUrlResult = { url, finalUrl: current.href, status: res.status, contentType, text, truncated };
    if (title) result.title = title;
    return result;
  } catch (err) {
    if (timedOut) throw new Error(`Timed out after ${timeoutMs} ms fetching ${url}`);
    if (opts.signal?.aborted) throw new Error('aborted');
    throw err;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
