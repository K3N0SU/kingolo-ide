export interface HunkLayout {
  anchorLine: number;
  marked: number[];
  zones: Array<{ afterLine: number; lines: string[] }>;
}

export function parseHunkHeader(header: string): { oldStart: number; newStart: number } | null {
  const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
  return m ? { oldStart: Number(m[1]), newStart: Number(m[2]) } : null;
}

export function layoutHunk(header: string, lines: string[], onDisk: boolean): HunkLayout | null {
  const start = parseHunkHeader(header);
  if (!start) return null;
  let line = onDisk ? start.newStart : start.oldStart;
  const markPrefix = onDisk ? '+' : '-';
  const zonePrefix = onDisk ? '-' : '+';
  const marked: number[] = [];
  const zones: HunkLayout['zones'] = [];
  let pending: string[] = [];
  let pendingAfter = 0;
  let firstChange: number | null = null;
  const flush = () => {
    if (pending.length) zones.push({ afterLine: pendingAfter, lines: pending });
    pending = [];
  };
  for (const raw of lines) {
    const p = raw[0];
    const text = raw.slice(1);
    if (p === '\\') continue;
    if (p === markPrefix) {
      firstChange ??= line;
      marked.push(line);
      line++;
    } else if (p === zonePrefix) {
      firstChange ??= Math.max(1, line);
      if (!pending.length) pendingAfter = Math.max(0, line - 1);
      pending.push(text);
    } else {
      flush();
      line++;
    }
  }
  flush();
  return { anchorLine: Math.max(1, firstChange ?? (onDisk ? start.newStart : start.oldStart)), marked, zones };
}
