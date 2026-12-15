export interface HexRow {
  offset: number;
  bytes: number[];
  ascii: string;
}

function asciiOf(bytes: ArrayLike<number>): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    s += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.';
  }
  return s;
}

function hex2(b: number): string {
  return b.toString(16).padStart(2, '0');
}

export function hexRows(buf: Uint8Array, start: number, count: number, width = 16): HexRow[] {
  const w = Math.max(1, Math.floor(width));
  const rows: HexRow[] = [];
  const first = Math.max(0, Math.floor(start));
  for (let r = 0; r < count; r++) {
    const offset = first + r * w;
    if (offset >= buf.length) break;
    const bytes = Array.from(buf.subarray(offset, Math.min(buf.length, offset + w)));
    rows.push({ offset, bytes, ascii: asciiOf(bytes) });
  }
  return rows;
}

export function hexDump(buf: Uint8Array, offset = 0, length = buf.length, width = 16): string {
  const w = Math.max(1, Math.floor(width));
  const start = Math.max(0, Math.min(buf.length, Math.floor(offset)));
  const end = Math.max(start, Math.min(buf.length, start + Math.max(0, Math.floor(length))));
  const hexWidth = w * 3 + Math.floor((w - 1) / 8);
  const lines: string[] = [];
  for (let pos = start; pos < end; pos += w) {
    const chunk = buf.subarray(pos, Math.min(end, pos + w));
    const groups: string[] = [];
    for (let g = 0; g < chunk.length; g += 8) groups.push(Array.from(chunk.subarray(g, g + 8), hex2).join(' '));
    const hex = groups.join('  ');
    lines.push(`${pos.toString(16).padStart(8, '0')}  ${hex.padEnd(hexWidth - 1)} |${asciiOf(chunk)}|`);
  }
  return lines.join('\n');
}
