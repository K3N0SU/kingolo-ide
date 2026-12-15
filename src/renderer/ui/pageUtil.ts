export function splitArgs(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && input[i + 1] === '"') cur += input[++i];
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else if (c === '\\' && (input[i + 1] === '"' || input[i + 1] === "'" || input[i + 1] === ' ')) {
      cur += input[++i];
      has = true;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}

export function joinArgs(args: string[]): string {
  return args
    .map((a) => {
      if (a === '') return '""';
      if (!/[\s"']/.test(a) && !a.endsWith('\\')) return a;
      if (!a.includes('"') && !a.endsWith('\\')) return `"${a}"`;
      if (!a.includes("'")) return `'${a}'`;
      return `"${a.replace(/"/g, '\\"')}"`;
    })
    .join(' ');
}

export function parseEnv(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!key) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1);
    env[key] = value;
  }
  return env;
}

export function formatEnv(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

export function relativeTime(ts: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return min === 1 ? '1 minute ago' : `${min} minutes ago`;
  const hr = Math.round(min / 60);
  if (hr < 24) return hr === 1 ? '1 hour ago' : `${hr} hours ago`;
  const day = Math.round(hr / 24);
  if (day === 1) return 'yesterday';
  if (day < 7) return `${day} days ago`;
  const wk = Math.round(day / 7);
  if (day < 30) return wk === 1 ? 'last week' : `${wk} weeks ago`;
  const mo = Math.round(day / 30);
  if (day < 365) return mo <= 1 ? 'last month' : `${mo} months ago`;
  const yr = Math.round(day / 365);
  return yr === 1 ? 'last year' : `${yr} years ago`;
}

export function matchesSetting(query: string, label: string, description = ''): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = `${label} ${description}`.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

export function formatKeys(keys: string): string[][] {
  return keys
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((chord) =>
      chord
        .split(/\+(?!$)/)
        .map((k) => k.trim())
        .filter(Boolean),
    );
}
