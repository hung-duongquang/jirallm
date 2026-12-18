/**
 * `jirallm usage`: token use per project folder from Claude Code's own session logs, and caps per pinned
 * project (2026-12-17: one pinned side project used ~80% of a day's tokens across all projects, while the
 * day job shares the same weekly limit).
 * "Units" weigh tokens by price relative to an Opus input token: input 1, cache write 1.25, cache read 0.1,
 * output 5; Sonnet x0.6, Haiku x0.2. Each API response is counted once (message.id + requestId: a response
 * repeats once per content block), subagent transcripts included. Days are local days.
 * Caps live in ~/.config/jirallm/budgets.json per folder, in units or as % of the weekly limit once
 * `usage --calibrate` has stored units per % (the % /usage shows).
 * Only pinned projects are held back by a cap; ticket sessions never are.
 */
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY_MS = 24 * 3600_000;

/** day/week: units or "n%"; pace: hold the project while the account's weekly limit is used ahead of its pace. */
export type Cap = { day?: string; week?: string; pace?: boolean };
export type Budgets = { caps: Record<string, Cap>; unitsPerPercent?: number; calibratedAt?: string };

export const budgetsFile = () => path.join(os.homedir(), '.config', 'jirallm', 'budgets.json');
export const claudeProjectsDir = () => path.join(os.homedir(), '.claude', 'projects');
/** Claude Code's log folder name for a working folder. */
export const encodeFolder = (folder: string) => path.resolve(folder).replace(/[^a-zA-Z0-9]/g, '-');
const folderKey = (folder: string) => encodeFolder(folder).toLowerCase();

export const localDay = (ms: number) => {
  const t = new Date(ms);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
};

const factor = (model: string) => (/haiku/i.test(model) ? 0.2 : /sonnet/i.test(model) ? 0.6 : 1);

type Usage = { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };

/** Price-weighted units of one usage record. */
export function unitsOf(u: Usage, model = ''): number {
  return factor(model) * ((u.input_tokens ?? 0) + 1.25 * (u.cache_creation_input_tokens ?? 0) + 0.1 * (u.cache_read_input_tokens ?? 0) + 5 * (u.output_tokens ?? 0));
}

/** Units per local day in the logs below `dirs` (recursively), from `sinceMs` up to `untilMs`. */
export function usageByDay(dirs: string[], sinceMs = 0, untilMs = Infinity): Record<string, number> {
  const byDay: Record<string, number> = {};
  const seen = new Set<string>();
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) {
        try {
          if (statSync(p).mtimeMs < sinceMs) continue;
        } catch {
          continue;
        }
        let text: string;
        try {
          text = readFileSync(p, 'utf8');
        } catch {
          continue;
        }
        for (const line of text.split('\n')) {
          if (!line.includes('"usage"')) continue;
          let r: { timestamp?: string; requestId?: string; message?: { id?: string; model?: string; usage?: Usage } };
          try {
            r = JSON.parse(line) as typeof r;
          } catch {
            continue;
          }
          const m = r.message;
          if (!m?.usage || !r.timestamp) continue;
          const at = Date.parse(r.timestamp);
          if (!(at >= sinceMs && at <= untilMs)) continue;
          const id = `${m.id ?? ''}${r.requestId ?? ''}`;
          if (id) {
            if (seen.has(id)) continue;
            seen.add(id);
          }
          const day = localDay(at);
          byDay[day] = (byDay[day] ?? 0) + unitsOf(m.usage, m.model);
        }
      }
    }
  };
  for (const d of dirs) walk(d);
  return byDay;
}

/** Log folders of `folder` (case-insensitive: Windows drive letters differ between sessions), or all. */
export function logDirs(folder?: string, root = claudeProjectsDir()): string[] {
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  if (folder) names = names.filter((n) => n.toLowerCase() === folderKey(folder));
  return names.map((n) => path.join(root, n));
}

export type UsageReport = { today: number; week: number; days: Record<string, number> };

/** Today and the rolling 7 days (today and the 6 days before it). */
export function usageReport(folder: string | undefined, opts: { now?: number; days?: number; root?: string } = {}): UsageReport {
  const now = opts.now ?? Date.now();
  const n = Math.max(opts.days ?? 7, 7);
  const start = new Date(now - (n - 1) * DAY_MS);
  start.setHours(0, 0, 0, 0);
  const byDay = usageByDay(logDirs(folder, opts.root), start.getTime());
  const days: Record<string, number> = {};
  for (let i = n - 1; i >= 0; i--) {
    const d = localDay(now - i * DAY_MS);
    days[d] = byDay[d] ?? 0;
  }
  const week = [...Array(7).keys()].reduce((s, i) => s + (byDay[localDay(now - i * DAY_MS)] ?? 0), 0);
  return { today: byDay[localDay(now)] ?? 0, week, days };
}

export function readBudgets(file = budgetsFile()): Budgets {
  try {
    const b = JSON.parse(readFileSync(file, 'utf8')) as Budgets;
    return { ...b, caps: b.caps ?? {} };
  } catch {
    return { caps: {} };
  }
}

function writeBudgets(b: Budgets, file = budgetsFile()) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(b, null, 2));
}

/** "12M", "500k", "3000000" or "5%" → a stored cap value; throws on anything else. */
export function parseCap(value: string): string {
  const v = value.trim();
  if (/^\d+(?:\.\d+)?%$/.test(v)) return v;
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(v);
  if (!m) throw new Error(`Not a cap: "${value}" (units such as 12M or 500k, or a % of the weekly limit such as 5%)`);
  return String(Math.round(Number(m[1]) * (m[2]?.toLowerCase() === 'm' ? 1e6 : m[2]?.toLowerCase() === 'k' ? 1e3 : 1)));
}

/** A cap in units; undefined when unset, or a % with no calibration yet. */
export function capUnits(cap: string | undefined, b: Budgets): number | undefined {
  if (!cap) return undefined;
  if (cap.endsWith('%')) return b.unitsPerPercent ? Number(cap.slice(0, -1)) * b.unitsPerPercent : undefined;
  return Number(cap);
}

/** Sets (or with "off" clears) the day and week caps of a folder. */
export function setBudget(folder: string, caps: { day?: string; week?: string; pace?: boolean }, file = budgetsFile()): Cap | undefined {
  const b = readBudgets(file);
  const key = folderKey(folder);
  const cap: Cap = { ...b.caps[key] };
  for (const k of ['day', 'week'] as const) {
    const v = caps[k];
    if (v === undefined) continue;
    if (v === 'off') delete cap[k];
    else cap[k] = parseCap(v);
  }
  if (caps.pace === true) cap.pace = true;
  else if (caps.pace === false) delete cap.pace;
  if (cap.day || cap.week || cap.pace) b.caps[key] = cap;
  else delete b.caps[key];
  writeBudgets(b, file);
  return b.caps[key];
}

/** Stores units per % of the weekly limit, from all projects' units over the window /usage counts. */
export function calibrate(percent: number, opts: { since?: number; now?: number; root?: string; file?: string } = {}): { units: number; unitsPerPercent: number } {
  if (!(percent > 0 && percent <= 100)) throw new Error('Give the % of the weekly limit /usage shows as used, e.g. 42');
  const now = opts.now ?? Date.now();
  const since = opts.since ?? now - 7 * DAY_MS;
  const units = Object.values(usageByDay(logDirs(undefined, opts.root), since)).reduce((s, u) => s + u, 0);
  if (!units) throw new Error('No token use found in that window');
  const b = readBudgets(opts.file);
  b.unitsPerPercent = units / percent;
  b.calibratedAt = new Date(now).toISOString();
  writeBudgets(b, opts.file);
  return { units, unitsPerPercent: b.unitsPerPercent };
}

export const fmtUnits = (u: number) => (u >= 1e6 ? `${(u / 1e6).toFixed(2)}M` : `${Math.round(u / 1e3)}k`);

/*
 * The account's real limits: Claude Code hands the status line `rate_limits` (claude.ai plans) with the
 * % used of the 5-hour and 7-day windows and when each resets. `jirallm status-line` records them, so
 * the gate knows the exact % instead of guessing it from units.
 */
export type LimitSample = { at: string; week?: number; weekResets?: string; five?: number; fiveResets?: string };
type RateLimits = { seven_day?: { used_percentage?: number; resets_at?: string | number }; five_hour?: { used_percentage?: number; resets_at?: string | number } };

export const limitsFile = () => path.join(os.homedir(), '.config', 'jirallm', 'rate-limits.jsonl');
const RECORD_EVERY_MS = 5 * 60_000;
const KEEP_MS = 14 * DAY_MS;
/** A sample older than this (laptop off, no session open) is not trusted: the units caps decide alone. */
export const SAMPLE_FRESH_MS = 6 * 3600_000;
/** Pace: a side project works only while the week is used no faster than RESERVE of an even pace, plus HEADROOM points. */
export const PACE_RESERVE = 0.9;
export const PACE_HEADROOM = 5;
/** ...and the 5-hour window is below this %, so the day job keeps its window. */
export const FIVE_HOUR_MAX = 70;

const isoOf = (v: string | number | undefined) => (v === undefined || v === '' ? undefined : new Date(typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : v).toISOString());

export function readLimitSamples(file = limitsFile()): LimitSample[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l) as LimitSample;
        } catch {
          return undefined;
        }
      })
      .filter((s): s is LimitSample => !!s?.at);
  } catch {
    return [];
  }
}

/** Appends the status line's rate limits (at most every 5 minutes unless they changed); keeps two weeks. */
export function recordRateLimits(rl: RateLimits | undefined, now = Date.now(), file = limitsFile()): boolean {
  const week = rl?.seven_day?.used_percentage;
  const five = rl?.five_hour?.used_percentage;
  if (typeof week !== 'number' && typeof five !== 'number') return false;
  const sample: LimitSample = { at: new Date(now).toISOString(), week, weekResets: isoOf(rl?.seven_day?.resets_at), five, fiveResets: isoOf(rl?.five_hour?.resets_at) };
  // The status line runs often: read only the last line, and the whole file only now and then to prune it.
  let last: LimitSample | undefined;
  let size = 0;
  try {
    size = statSync(file).size;
    const fd = openSync(file, 'r');
    try {
      const n = Math.min(size, 1024);
      const buf = Buffer.alloc(n);
      readSync(fd, buf, 0, n, size - n);
      last = JSON.parse(buf.toString('utf8').trimEnd().split('\n').at(-1) ?? '') as LimitSample;
    } finally {
      closeSync(fd);
    }
  } catch {
    last = undefined;
  }
  if (last && last.week === week && last.five === five && now - Date.parse(last.at) < RECORD_EVERY_MS) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(sample) + '\n');
  if (size > 256 * 1024) {
    const kept = readLimitSamples(file).filter((s) => now - Date.parse(s.at) < KEEP_MS);
    writeFileSync(file, kept.map((s) => JSON.stringify(s)).join('\n') + '\n');
  }
  return true;
}

/** The newest sample, when fresh enough to trust. */
export function freshSample(now = Date.now(), file = limitsFile()): LimitSample | undefined {
  const s = readLimitSamples(file).at(-1);
  return s && now - Date.parse(s.at) < SAMPLE_FRESH_MS ? s : undefined;
}

/** The % of the 7-day window an even pace allows by now (reserve and headroom applied); undefined without a reset time. */
export function paceAllowance(s: LimitSample, now = Date.now()): number | undefined {
  if (!s.weekResets) return undefined;
  const elapsed = Math.min(1, Math.max(0, 1 - (Date.parse(s.weekResets) - now) / (7 * DAY_MS)));
  return Math.min(100, 100 * elapsed * PACE_RESERVE + PACE_HEADROOM);
}

/** Why the account's limits hold a side project now ('' = go ahead), and one line on where they stand. */
export function paceCheck(s: LimitSample, now = Date.now()): { over: string; line: string } {
  const allowed = paceAllowance(s, now);
  const over: string[] = [];
  if (typeof s.week === 'number' && allowed !== undefined && s.week > allowed) over.push(`week ${s.week.toFixed(0)}% used > ${allowed.toFixed(0)}% pace`);
  if (typeof s.five === 'number' && s.five >= FIVE_HOUR_MAX) over.push(`5-hour window ${s.five.toFixed(0)}% ≥ ${FIVE_HOUR_MAX}%`);
  const resets = s.weekResets ? `, resets ${new Date(s.weekResets).toLocaleString()}` : '';
  const line = `week ${typeof s.week === 'number' ? `${s.week.toFixed(0)}%` : '?'}${allowed !== undefined ? ` of ${allowed.toFixed(0)}% pace` : ''}${resets}; 5-hour ${typeof s.five === 'number' ? `${s.five.toFixed(0)}%` : '?'}`;
  return { over: over.join('; '), line };
}

/** Units per % from the samples: two samples of the same week window, at least 2 points apart. */
export function unitsPerPercentFromSamples(samples: LimitSample[], root?: string): number | undefined {
  const last = samples.filter((s) => typeof s.week === 'number').at(-1);
  if (!last) return undefined;
  const first = samples.find((s) => typeof s.week === 'number' && s.weekResets === last.weekResets);
  if (!first || last.week! - first.week! < 2) return undefined;
  const units = Object.values(usageByDay(logDirs(undefined, root), Date.parse(first.at), Date.parse(last.at))).reduce((t, u) => t + u, 0);
  return units > 0 ? units / (last.week! - first.week!) : undefined;
}

export type Gate = { over: boolean; capped: boolean; line: string };

/** Whether `folder` is over its caps (units, and with pace on the account's limits); one line saying so. */
export function gate(folder: string, opts: { now?: number; root?: string; file?: string; limits?: string } = {}): Gate {
  const now = opts.now ?? Date.now();
  const b = readBudgets(opts.file);
  const cap = b.caps[folderKey(folder)];
  const day = capUnits(cap?.day, b);
  const week = capUnits(cap?.week, b);
  const sample = cap?.pace ? freshSample(now, opts.limits) : undefined;
  if (day === undefined && week === undefined && !sample) {
    const why = cap?.pace
      ? ' (pace on, but no fresh limits: an open Claude Code session with `jirallm status-line` records them)'
      : (cap?.day ?? cap?.week)?.endsWith('%')
        ? ' (a % cap needs `jirallm usage --calibrate <percent>` first)'
        : '';
    return { over: false, capped: false, line: `OK: no cap for ${folder}${why}` };
  }
  const over: string[] = [];
  const parts: string[] = [];
  // A fresh sample of the account's real limits decides alone: transcript units map poorly onto them,
  // so unit caps are only the fallback for when no fresh sample exists.
  if (day !== undefined || week !== undefined) {
    const r = usageReport(folder, { now, root: opts.root });
    if (!sample && day !== undefined && r.today > day) over.push(`today ${fmtUnits(r.today)} > day cap ${fmtUnits(day)}`);
    if (!sample && week !== undefined && r.week > week) over.push(`7 days ${fmtUnits(r.week)} > week cap ${fmtUnits(week)}`);
    const of = (u: number, c?: number) => (c === undefined ? fmtUnits(u) : `${fmtUnits(u)}/${fmtUnits(c)}`);
    parts.push(`today ${of(r.today, day)}, 7 days ${of(r.week, week)}`);
  }
  if (sample) {
    const p = paceCheck(sample, now);
    if (p.over) over.push(p.over);
    parts.push(`limits: ${p.line}`);
  }
  return over.length ? { over: true, capped: true, line: `OVER BUDGET: ${over.join('; ')}` } : { over: false, capped: true, line: `OK: ${parts.join('; ')}` };
}

/** Why jirallm must not start this pinned project now ('' = go ahead). Never throws. */
export function overBudget(folder: string | undefined, opts: { now?: number; root?: string; file?: string; limits?: string } = {}): string {
  if (!folder) return '';
  try {
    if (!Object.keys(readBudgets(opts.file).caps).length) return '';
    const g = gate(folder, opts);
    return g.over ? g.line.replace(/^OVER BUDGET: /, '') : '';
  } catch {
    return '';
  }
}

/** `jirallm usage` */
export function runUsage(opts: { project?: string; all?: boolean; days?: string; json?: boolean; gate?: boolean; calibrate?: string; since?: string }): number {
  const folder = opts.all ? undefined : path.resolve(opts.project ?? process.cwd());
  if (opts.calibrate === 'auto') {
    const upp = unitsPerPercentFromSamples(readLimitSamples());
    if (!upp) throw new Error('Not enough recorded limits yet: the status line records them; it needs two samples of this week at least 2% apart');
    const b = readBudgets();
    b.unitsPerPercent = upp;
    b.calibratedAt = new Date().toISOString();
    writeBudgets(b);
    console.log(`Calibrated from the recorded limits: 1% of the week = ${fmtUnits(upp)}. Caps can now be given as %.`);
    return 0;
  }
  if (opts.calibrate !== undefined) {
    const since = opts.since ? Date.parse(opts.since) : undefined;
    if (opts.since && Number.isNaN(since)) throw new Error(`Not a time: ${opts.since}`);
    const c = calibrate(Number(String(opts.calibrate).replace('%', '')), { since });
    console.log(`Calibrated: ${fmtUnits(c.units)} units over all projects = ${opts.calibrate.replace('%', '')}% of the week, so 1% = ${fmtUnits(c.unitsPerPercent)}. Caps can now be given as %.`);
    return 0;
  }
  if (opts.gate) {
    if (!folder) throw new Error('--gate checks one project folder (--project, default the current folder)');
    const g = gate(folder);
    console.log(g.line);
    return g.over ? 2 : 0;
  }
  const r = usageReport(folder, { days: opts.days ? Number(opts.days) : undefined });
  const b = readBudgets();
  const cap = folder ? b.caps[folderKey(folder)] : undefined;
  const sample = readLimitSamples().at(-1);
  if (opts.json) {
    console.log(JSON.stringify({ folder: folder ?? 'all', ...r, cap, capUnits: cap && { day: capUnits(cap.day, b), week: capUnits(cap.week, b) }, unitsPerPercent: b.unitsPerPercent, limits: sample, pace: sample && paceAllowance(sample) }, null, 2));
    return 0;
  }
  const pct = (u: number) => (b.unitsPerPercent ? ` (${(u / b.unitsPerPercent).toFixed(1)}%)` : '');
  console.log(`Token use of ${folder ?? 'all projects'} (units ≈ Opus input tokens by price):`);
  for (const [d, u] of Object.entries(r.days)) console.log(`  ${d}  ${fmtUnits(u).padStart(8)}${pct(u)}`);
  console.log(`Today ${fmtUnits(r.today)}${pct(r.today)}, rolling 7 days ${fmtUnits(r.week)}${pct(r.week)}`);
  if (sample) console.log(`Account limits (${new Date(sample.at).toLocaleString()}${Date.now() - Date.parse(sample.at) > SAMPLE_FRESH_MS ? ', stale' : ''}): ${paceCheck(sample).line}`);
  if (cap) console.log(`Caps: day ${cap.day ?? '-'}, week ${cap.week ?? '-'}, pace ${cap.pace ? 'on' : 'off'}  →  ${gate(folder!).line}`);
  return 0;
}
