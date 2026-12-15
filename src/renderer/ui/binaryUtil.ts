export const HEX_ROW_BYTES = 16;

const BINARY_EXTS = new Set(['class', 'bin', 'dat', 'exe', 'dll', 'so', 'dylib', 'wasm', 'png', 'jpg', 'jpeg', 'gif', 'ico', 'pdf', 'zip', 'gz', 'o', 'obj']);

export function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? path;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function isBinaryPath(path: string): boolean {
  return BINARY_EXTS.has(extensionOf(path));
}

export function isClassFile(path: string): boolean {
  return extensionOf(path) === 'class';
}

export function parseOffset(input: string): number | null {
  const s = input.trim().toLowerCase().replace(/_/g, '');
  if (!s) return null;
  let n: number;
  if (/^0x[0-9a-f]+$/.test(s)) n = parseInt(s.slice(2), 16);
  else if (/^[0-9a-f]+h$/.test(s)) n = parseInt(s.slice(0, -1), 16);
  else if (/^\d+$/.test(s)) n = parseInt(s, 10);
  else if (/^[0-9a-f]+$/.test(s)) n = parseInt(s, 16);
  else return null;
  return Number.isSafeInteger(n) ? n : null;
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

export function hexOffset(n: number): string {
  return n.toString(16).toUpperCase().padStart(8, '0');
}

export function hexByte(n: number): string {
  return n.toString(16).toUpperCase().padStart(2, '0');
}

export function printableChar(b: number): string {
  return b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.';
}

export function javaVersionForMajor(major: number): string | null {
  if (!Number.isInteger(major) || major < 45) return null;
  if (major <= 48) return `1.${major - 44}`;
  return String(major - 44);
}

export function describeClassVersion(version: string): string {
  const [majStr, minStr = '0'] = version.split('.');
  const major = Number(majStr);
  const java = javaVersionForMajor(major);
  const preview = java && major >= 56 && Number(minStr) === 0xffff ? ' preview' : '';
  return java ? `Java ${java}${preview} (class file ${major}.${minStr})` : `class file ${version}`;
}

export function totalRows(size: number): number {
  return Math.max(0, Math.ceil(size / HEX_ROW_BYTES));
}

export function visibleRowRange(scrollTop: number, viewportHeight: number, rowHeight: number, rowCount: number, overscan = 8): { start: number; end: number } {
  if (rowCount <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  const first = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visible = Math.ceil(Math.max(0, viewportHeight) / rowHeight) + 1;
  const start = Math.max(0, Math.min(rowCount - 1, first - overscan));
  const end = Math.min(rowCount, first + visible + overscan);
  return { start, end: Math.max(start, end) };
}

export function pagesForRange(start: number, end: number, pageRows: number): number[] {
  if (end <= start || pageRows <= 0) return [];
  const pages: number[] = [];
  for (let p = Math.floor(start / pageRows); p <= Math.floor((end - 1) / pageRows); p++) pages.push(p);
  return pages;
}

export function rowForOffset(offset: number): number {
  return Math.floor(Math.max(0, offset) / HEX_ROW_BYTES);
}

export function scrollTopForRow(row: number, rowHeight: number, viewportHeight: number): number {
  return Math.max(0, row * rowHeight - Math.max(0, viewportHeight / 2 - rowHeight / 2));
}

export const MAX_SCROLL_PX = 8_000_000;

export function spacerHeight(contentPx: number, maxPx = MAX_SCROLL_PX): number {
  return Math.max(0, Math.min(contentPx, maxPx));
}

export function toVirtualScroll(scrollTop: number, viewportHeight: number, contentPx: number, spacerPx: number): number {
  const realRange = spacerPx - viewportHeight;
  const virtRange = contentPx - viewportHeight;
  if (realRange <= 0 || virtRange <= 0) return 0;
  if (spacerPx >= contentPx) return Math.min(Math.max(0, scrollTop), virtRange);
  return (Math.min(Math.max(0, scrollTop), realRange) / realRange) * virtRange;
}

export function fromVirtualScroll(virtual: number, viewportHeight: number, contentPx: number, spacerPx: number): number {
  const realRange = spacerPx - viewportHeight;
  const virtRange = contentPx - viewportHeight;
  if (realRange <= 0 || virtRange <= 0) return 0;
  const v = Math.min(Math.max(0, virtual), virtRange);
  if (spacerPx >= contentPx) return v;
  return (v / virtRange) * realRange;
}
