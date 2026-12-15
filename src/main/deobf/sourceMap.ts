import { SourceMapConsumer } from 'source-map-js';

export interface MappedSource {
  file: string;
  content: string | null;
}

export function findSourceMapUrl(code: string): string | null {
  const re = /(?:\/\/|\/\*)[#@][ \t]*sourceMappingURL=([^\s'"*]+)[ \t]*(?:\*\/)?/g;
  let last: string | null = null;
  for (const m of code.matchAll(re)) last = m[1];
  if (last === null) return null;
  const idx = code.lastIndexOf(last);
  const tail = code.slice(idx + last.length).replace(/\*\//, '');
  if (tail.trim().length > 0) return null;
  return last;
}

function decodeDataUrl(url: string): string | null {
  const m = /^data:([^,]*),(.*)$/s.exec(url);
  if (!m) return null;
  const meta = m[1];
  const data = m[2];
  try {
    if (/;base64/i.test(meta)) return Buffer.from(data, 'base64').toString('utf8');
    return decodeURIComponent(data);
  } catch {
    return null;
  }
}

export function resolveSourceMap(code: string, mapText: string | null): { sources: MappedSource[]; sourceMapUrl: string | null } {
  const sourceMapUrl = findSourceMapUrl(code);
  let text = mapText;
  if (text && text.startsWith('data:')) text = decodeDataUrl(text);
  if (!text && sourceMapUrl && sourceMapUrl.startsWith('data:')) text = decodeDataUrl(sourceMapUrl);
  if (!text) return { sources: [], sourceMapUrl };
  try {
    const raw = JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, ''));
    const consumer = new SourceMapConsumer(raw);
    const sources = consumer.sources.map((file) => {
      let content: string | null = null;
      try {
        content = consumer.sourceContentFor(file, true) ?? null;
      } catch {
        content = null;
      }
      return { file, content };
    });
    return { sources, sourceMapUrl };
  } catch {
    return { sources: [], sourceMapUrl };
  }
}
