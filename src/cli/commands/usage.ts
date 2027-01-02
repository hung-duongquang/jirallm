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
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDayOff, readDaysOff } from './dayOff.js';
import { modelAdvice, readUsageScreen } from './modelAdvice.js';
import { expectedOnHours, patternLines, presenceFile, presenceProfile, PRESENCE_DAYS, readPresence } from './presence.js';
import { userActiveLine } from './userActive.js';
import { capForUserWaits, staleUserTasks } from './userWaits.js';
import { workloadFactor } from './workload.js';

const DAY_MS = 24 * 3600_000;

/** day/week: units, "n%" or "auto" (worked out each day from the history, see autoCaps); pace: hold the project while the account's weekly limit is used ahead of its pace. */
export type Cap = { day?: string; week?: string; pace?: boolean; folder?: string };
/** Overdrive (2026-12-23): the user's switch to use up the week's spare part before the reset (`pin --overdrive until-reset`). */
export type Overdrive = { until: string; setAt: string; folders?: string[] };
export type Budgets = { caps: Record<string, Cap>; unitsPerPercent?: number; calibratedAt?: string; overdrive?: Overdrive };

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

/**
 * Personal sessions (2026-12-21: voucher hunting and a bike sale run beside the day job and the side project):
 * `<id>.personal` (`jirallm personal`), or a pinned project unless marked work (`<id>.work`). Their tokens are
 * not the day job's, so the day job's expected use (autoCaps, headroom) leaves them out.
 */
export function personalSessionIds(sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): Set<string> {
  const ids = new Set<string>();
  let files: string[];
  try {
    files = readdirSync(sessionsDir);
  } catch {
    return ids;
  }
  const has = new Set(files);
  for (const f of files) {
    const m = /^([0-9a-f-]{36})\.(personal|project)$/i.exec(f);
    if (m && (m[2] === 'personal' || !has.has(`${m[1]}.work`))) ids.add(m[1]!.toLowerCase());
  }
  return ids;
}

/*
 * Usage records per transcript, kept between calls (2026-12-28): every check re-read every transcript (gigabytes,
 * one session alone over 100 MB) and the ui's work queue took minutes. A file is read again only from where it
 * was read up to (transcripts only grow); a smaller file (rewritten) is read whole.
 */
type FileUsage = { bytes: number; ids: string[]; at: number[]; units: number[] };
const fileUsage = new Map<string, FileUsage>();

/*
 * The same records on disk (2026-12-28): the scheduled `watch --quiet` is a new process every minute, so with only
 * the map above each run read a week of transcripts again (3.9 GB a minute, plus the virus scanner on top) and the
 * laptop ran hot all day. Raise the version when unitsOf or parseUsage changes: the units are stored, not the tokens.
 */
const USAGE_CACHE_VERSION = 1;
/** Written only after this much was read: re-reading the last few MB costs less than writing the file each minute. */
const USAGE_CACHE_MIN_READ = 16 * 1024 * 1024;
export const usageCacheFile = () => path.join(os.homedir(), '.config', 'jirallm', 'usage-cache.json');
let cacheLoaded = false;
let unsavedBytes = 0;

const isFileUsage = (u: Partial<FileUsage> | null | undefined): u is FileUsage =>
  typeof u?.bytes === 'number' && Array.isArray(u.ids) && Array.isArray(u.at) && Array.isArray(u.units) && u.ids.length === u.at.length && u.at.length === u.units.length;

/** Adds the stored records of files this process has not read yet; a missing, damaged or older cache is ignored. */
export function loadUsageCache(file = usageCacheFile(), into = fileUsage): void {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8')) as { version?: number; files?: Record<string, Partial<FileUsage>> };
    if (c.version !== USAGE_CACHE_VERSION) return;
    for (const [p, u] of Object.entries(c.files ?? {})) if (!into.has(p) && isFileUsage(u)) into.set(p, u);
  } catch {
    // Read from the transcripts again.
  }
}

/** Stores the records of the transcripts that still exist, in one rename so that a reader never sees half a file. */
export function saveUsageCache(file = usageCacheFile(), from = fileUsage): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const files = Object.fromEntries([...from].filter(([p]) => existsSync(p)));
    writeFileSync(tmp, JSON.stringify({ version: USAGE_CACHE_VERSION, files }));
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true }); // Another run had it open: saved next time.
  }
}

function parseUsage(text: string, into: FileUsage): void {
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
    if (Number.isNaN(at)) continue;
    into.ids.push(`${m.id ?? ''}${r.requestId ?? ''}`);
    into.at.push(at);
    into.units.push(unitsOf(m.usage, m.model));
  }
}

/** The usage records of one transcript, read on from where the last call stopped; undefined when unreadable. */
function usageOfFile(p: string, size: number): FileUsage | undefined {
  let cached = fileUsage.get(p);
  if (cached && cached.bytes === size) return cached;
  if (!cached || size < cached.bytes) cached = { bytes: 0, ids: [], at: [], units: [] };
  let fd: number | undefined;
  try {
    fd = openSync(p, 'r');
    const buf = Buffer.alloc(size - cached.bytes);
    const n = readSync(fd, buf, 0, buf.length, cached.bytes);
    // Whole lines only: a last line still being written is read next time. One that already parses (a file not
    // ending in a newline) counts now.
    let end = n > 0 ? buf.lastIndexOf(10, n - 1) + 1 : 0;
    if (end < n) {
      try {
        JSON.parse(buf.subarray(end, n).toString('utf8'));
        end = n;
      } catch {
        // Unfinished: next time.
      }
    }
    if (!end) return cached;
    parseUsage(buf.subarray(0, end).toString('utf8'), cached);
    cached.bytes += end;
    unsavedBytes += end;
    fileUsage.set(p, cached);
    return cached;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Units per local day in the logs below `dirs` (recursively), from `sinceMs` up to `untilMs`; `skip`: session ids left out. */
export function usageByDay(dirs: string[], sinceMs = 0, untilMs = Infinity, skip?: Set<string>): Record<string, number> {
  // Only Claude Code's own logs are stored, not the folders tests make.
  const stored = dirs.some((d) => path.dirname(d) === claudeProjectsDir());
  if (stored && !cacheLoaded) {
    cacheLoaded = true;
    loadUsageCache();
  }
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
      // A skipped session: its transcript <id>.jsonl and its subagents' folder <id>/.
      if (skip?.has(e.name.replace(/\.jsonl$/, '').toLowerCase())) continue;
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) {
        let st;
        try {
          st = statSync(p);
        } catch {
          continue;
        }
        if (st.mtimeMs < sinceMs) continue;
        const u = usageOfFile(p, st.size);
        if (!u) continue;
        for (let i = 0; i < u.at.length; i++) {
          const at = u.at[i]!;
          if (!(at >= sinceMs && at <= untilMs)) continue;
          const id = u.ids[i]!;
          if (id) {
            if (seen.has(id)) continue;
            seen.add(id);
          }
          const day = localDay(at);
          byDay[day] = (byDay[day] ?? 0) + u.units[i]!;
        }
      }
    }
  };
  for (const d of dirs) walk(d);
  if (stored && unsavedBytes >= USAGE_CACHE_MIN_READ) {
    unsavedBytes = 0;
    saveUsageCache();
  }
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
  if (/^auto$/i.test(v)) return 'auto';
  if (/^\d+(?:\.\d+)?%$/.test(v)) return v;
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM]?)$/.exec(v);
  if (!m) throw new Error(`Not a cap: "${value}" (units such as 12M or 500k, or a % of the weekly limit such as 5%)`);
  return String(Math.round(Number(m[1]) * (m[2]?.toLowerCase() === 'm' ? 1e6 : m[2]?.toLowerCase() === 'k' ? 1e3 : 1)));
}

/** A cap in units; undefined when unset, a % with no calibration yet, or "auto" (see autoCaps). */
export function capUnits(cap: string | undefined, b: Budgets): number | undefined {
  if (!cap || cap === 'auto') return undefined;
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
  cap.folder = path.resolve(folder);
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

export function readLimitSamples(file = limitsFile(), resetAt = readFreeReset().usedAt): LimitSample[] {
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
      .filter((s): s is LimitSample => !!s?.at)
      .sort((x, y) => x.at.localeCompare(y.at))
      .reduce(monotonic(resetAt), [] as LimitSample[]);
  } catch {
    return [];
  }
}

/**
 * Each open session's status line records the limits from its own last API response, so an idle session
 * writes old, lower numbers: at one second on 2026-12-21 the file held week 23, 24, 26, 28, 32, 36 and 37%,
 * and the burn rate against those made the ramp stop. Within one window use only goes up: each sample
 * keeps the highest reading so far for its week (and its 5-hour) window.
 */
/** The most the week can rise per hour (a 5-hour window is ~6% of a week in the 2x promotion, ~12% outside it). */
export const POST_RESET_RISE_PER_HOUR = 6;

function monotonic(resetAt = readFreeReset().usedAt) {
  const week = new Map<string, number>();
  const five = new Map<string, number>();
  // A free limit reset clears the windows without moving their reset times: readings after it start over.
  const after = (s: LimitSample) => (resetAt && s.at >= resetAt ? '+' : '');
  // Idle sessions go on writing their last, pre-reset reading after it: 60% of the week read as used minutes after
  // the reset brought it to 1%, and the gate asked for 0.4%/h (2026-12-25). After the reset a reading above the
  // lowest one since by more than the week can rise in the time between is stale.
  let low: { week: number; at: number } | undefined;
  const stale = (s: LimitSample) => {
    if (!after(s) || typeof s.week !== 'number') return false;
    const at = Date.parse(s.at);
    if (!low || s.week < low.week) {
      // A lower reading: what was kept before it in the window after the reset was stale.
      if (low) for (const k of [...week.keys()]) if (k.endsWith('+')) week.delete(k);
      low = { week: s.week, at };
      return false;
    }
    return s.week > low.week + 2 + POST_RESET_RISE_PER_HOUR * Math.max(0, (at - low.at) / 3600_000);
  };
  // Any reading that raises the kept one by more than the week can rise since it was last raised is an idle
  // session's old number: one 40% stuck while the week was at 37%, and the burn read 0%/h (2026-12-26).
  const raisedAt = new Map<string, number>();
  let lastFive: { five: number; fiveResets: string } | undefined;
  const jump = (k: string, s: LimitSample) => {
    const kept = week.get(k);
    if (kept === undefined || s.week! <= kept) return false;
    const at = Date.parse(s.at);
    const hours = Math.max(0, (at - (raisedAt.get(k) ?? at)) / 3600_000);
    return s.week! > kept + 2 + (2 * POST_RESET_RISE_PER_HOUR * hours) / usageMultiplier(at);
  };
  return (out: LimitSample[], s: LimitSample): LimitSample[] => {
    if (stale(s)) return out;
    if (typeof s.week === 'number' && s.weekResets && jump(s.weekResets + after(s), s)) return out;
    const r = { ...s };
    if (typeof s.week === 'number' && s.weekResets) {
      const k = s.weekResets + after(s);
      if (s.week > (week.get(k) ?? -1)) raisedAt.set(k, Date.parse(s.at));
      r.week = Math.max(s.week, week.get(k) ?? -1);
      week.set(k, r.week);
    }
    if (typeof s.five === 'number' && s.fiveResets) {
      const k = s.fiveResets + after(s);
      r.five = Math.max(s.five, five.get(k) ?? -1);
      five.set(k, r.five);
      lastFive = { five: r.five, fiveResets: s.fiveResets };
    } else if (typeof s.five !== 'number' && lastFive && Date.parse(lastFive.fiveResets) > Date.parse(s.at)) {
      // A writer that records the week only: the 5-hour of its window carries on (as the newest reading it made
      // the 5-hour read 0% and the burn 0%/h, 2026-12-26).
      r.five = lastFive.five;
      r.fiveResets = lastFive.fiveResets;
    }
    out.push(r);
    return out;
  };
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
/**
 * Working hours (2026-12-21): the week's use happens on weekdays between these hours (local time), not
 * evenly over 168 hours; the pace and the ramp count only them. JIRALLM_WORK_HOURS="8-17" (default),
 * "0-24" for an even week.
 */
export function workHours(): { start: number; end: number; weekends: boolean } {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(process.env.JIRALLM_WORK_HOURS ?? '');
  const start = m ? Number(m[1]) : 8;
  const end = m ? Number(m[2]) : 17;
  // "0-24" means every hour of every day.
  return start < end && end <= 24 ? { start, end, weekends: start === 0 && end === 24 } : { start: 8, end: 17, weekends: false };
}

/** Working milliseconds between two times. */
export function workMs(from: number, to: number, hours = workHours()): number {
  let total = 0;
  const off = readDaysOff();
  for (let t = from; t < to; ) {
    const d = new Date(t);
    const next = new Date(d);
    next.setHours(24, 0, 0, 0);
    const dayEnd = Math.min(next.getTime(), to);
    if (hours.weekends || (d.getDay() !== 0 && d.getDay() !== 6 && !isDayOff(t, off))) {
      const open = new Date(d).setHours(hours.start, 0, 0, 0);
      const close = new Date(d).setHours(hours.end, 0, 0, 0);
      total += Math.max(0, Math.min(dayEnd, close) - Math.max(t, open));
    }
    t = dayEnd;
  }
  return total;
}

/** How much of the week's working time has gone (0..1); the wall clock when the week has none. */
export function weekElapsed(resets: number, now: number): number {
  const start = resets - 7 * DAY_MS;
  const all = workMs(start, resets);
  const frac = all > 0 ? workMs(start, Math.min(now, resets)) / all : (now - start) / (7 * DAY_MS);
  return Math.min(1, Math.max(0, frac));
}

/** The week's % used per hour over about the last hour of samples (same week window); undefined without one. */
export function burnRate(samples: LimitSample[], latest: LimitSample, now = Date.now(), resetAt = readFreeReset().usedAt): number | undefined {
  if (typeof latest.week !== 'number') return undefined;
  const at = Date.parse(latest.at);
  // After a free reset a reading from before it (55%) against one after (2%) read as 0%/h for an hour
  // (2026-12-25): only readings since the reset count, the first one 15 minutes on.
  if (resetAt && latest.at >= resetAt) {
    const since = samples.filter((x) => x.at >= resetAt && x.weekResets === latest.weekResets && typeof x.week === 'number');
    const first = since[0];
    if (first && at - Date.parse(first.at) < 3600_000) {
      if (at - Date.parse(first.at) < 15 * 60_000 || now - at > 3600_000) return undefined;
      return finerRate(latest, first, at);
    }
    samples = since;
  }
  // The newest sample at least an hour old (45 min when there is none); a morning burst three hours back
  // kept the ramp off long after it ended when this took the oldest one within 3 h (2026-12-21).
  const same = samples.filter((x) => x.weekResets === latest.weekResets && typeof x.week === 'number' && at - Date.parse(x.at) <= 3 * 3600_000);
  // Prefer readings with the 5-hour in the same window: the finer rate needs it (some writers record the week only).
  const withFive = same.filter((x) => typeof x.five === 'number' && x.fiveResets === latest.fiveResets);
  const pick = (from: LimitSample[]) => from.filter((x) => at - Date.parse(x.at) >= 3600_000).at(-1) ?? from.filter((x) => at - Date.parse(x.at) >= 45 * 60_000).at(-1);
  const old = pick(withFive) ?? pick(same);
  if (!old || now - at > 3600_000) return undefined;
  return finerRate(latest, old, at, same);
}

/** % of the 5-hour window per 1% of the week in the 2x promotion (2026-12-25: week 1 → 5% while the 5-hour went 4 → 30%). */
export const FIVE_PER_WEEK_PROMO = 6;

/**
 * The week's rise per hour between two readings. The week reads in whole percent, so an hour of ~1%/h often read
 * 0%/h and jirallm nudged a working session every 15 minutes (2026-12-25); in the 2x promotion the 5-hour window
 * of the same window rises ~6x finer and counts when it says more.
 */
function finerRate(latest: LimitSample, old: LimitSample, at: number, between: LimitSample[] = []): number {
  const hours = (at - Date.parse(old.at)) / 3600_000;
  const week = Math.max(0, (latest.week! - old.week!) / hours);
  if (usageMultiplier(at) <= 1 || typeof latest.five !== 'number' || typeof old.five !== 'number' || !latest.fiveResets || !old.fiveResets) return week;
  if (latest.fiveResets === old.fiveResets) return Math.max(week, (latest.five - old.five) / FIVE_PER_WEEK_PROMO / hours);
  // Across a refill: the old window's rise to its last reading plus the new window's from 0. Without it the hour
  // after every refill read 0%/h and the watch called a working project behind (2026-12-27 02:28).
  const lastOld = between.filter((x) => x.fiveResets === old.fiveResets && typeof x.five === 'number').at(-1);
  if (!lastOld || Date.parse(old.fiveResets) > at) return week;
  return Math.max(week, (Math.max(0, lastOld.five! - old.five) + latest.five) / FIVE_PER_WEEK_PROMO / hours);
}

export function paceAllowance(s: LimitSample, now = Date.now()): number | undefined {
  if (!s.weekResets) return undefined;
  const elapsed = weekElapsed(Date.parse(s.weekResets), now);
  return Math.min(100, 100 * elapsed * PACE_RESERVE + PACE_HEADROOM);
}

/** Why the account's limits hold a side project now ('' = go ahead), and one line on where they stand. */
export function paceCheck(s: LimitSample, now = Date.now(), overdriveStop?: number, fiveMax = FIVE_HOUR_MAX, measuredStop?: number): { over: string; line: string } {
  const pace = paceAllowance(s, now);
  // In the user's overdrive the stop line replaces the pace: it may lie past it (see overdriveStop).
  // Without it, the measured stop line (normalStop) when that lies past the pace: a weekend ahead of the pace
  // held the side project all Monday while 20% of the week was spare after the day job's share (2026-12-28).
  const measured = overdriveStop === undefined && measuredStop !== undefined && pace !== undefined && measuredStop > pace ? measuredStop : undefined;
  const allowed = overdriveStop ?? measured ?? pace;
  const kind = overdriveStop !== undefined ? 'overdrive stop line' : measured !== undefined ? 'stop line (day job kept)' : 'pace';
  const over: string[] = [];
  if (typeof s.week === 'number' && allowed !== undefined && s.week > allowed) over.push(`week ${s.week.toFixed(0)}% used > ${allowed.toFixed(0)}% ${kind}`);
  if (typeof s.five === 'number' && s.five >= fiveMax) over.push(`5-hour window ${s.five.toFixed(0)}% ≥ ${fiveMax}%`);
  const resets = s.weekResets ? `, resets ${new Date(s.weekResets).toLocaleString()}` : '';
  const line = `week ${typeof s.week === 'number' ? `${s.week.toFixed(0)}%` : '?'}${allowed !== undefined ? ` of ${allowed.toFixed(0)}% ${kind === 'pace' ? 'pace' : `${kind} (pace ${pace?.toFixed(0) ?? '?'}%)`}` : ''}${resets}; 5-hour ${typeof s.five === 'number' ? `${s.five.toFixed(0)}%` : '?'}`;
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

/*
 * "auto" caps (2026-12-19): hand-set caps were guesses, about half of what the week left the side project.
 * Each day jirallm works them out from the history: what 1% of the weekly limit costs in units (the recorded
 * limits against all projects' units over the same hours), what the other work uses on a weekday and on a
 * weekend day (the last 14 full days, days without use left out), and gives the project what is left of
 * PACE_RESERVE of the week. The day cap is a fifth of that, so a day may take a weekday's share.
 */
export type AutoCaps = { day: number; week: number; unitsPerPercent: number; otherWeekday: number; otherWeekend: number; hours: number };
/** Recorded limits must cover this much time, and at least AUTO_MIN_POINTS of the week, before auto caps count. */
export const AUTO_MIN_SPAN_MS = DAY_MS;
export const AUTO_MIN_POINTS = 2;
export const autoCapsFile = () => path.join(os.homedir(), '.config', 'jirallm', 'auto-caps.json');

/** Units per % over every week window the samples cover (first to last sample of each), with the hours covered. */
export function unitsPerPercentHistory(samples: LimitSample[], root?: string): { unitsPerPercent: number; hours: number; points: number } | undefined {
  const windows = new Map<string, LimitSample[]>();
  for (const s of samples) if (typeof s.week === 'number' && s.weekResets) windows.set(s.weekResets, [...(windows.get(s.weekResets) ?? []), s]);
  let units = 0;
  let points = 0;
  let ms = 0;
  const all = logDirs(undefined, root);
  for (const w of windows.values()) {
    const first = w[0];
    const last = w.at(-1)!;
    const d = last.week! - first.week!;
    if (d <= 0) continue;
    units += Object.values(usageByDay(all, Date.parse(first.at), Date.parse(last.at))).reduce((t, u) => t + u, 0);
    points += d;
    ms += Date.parse(last.at) - Date.parse(first.at);
  }
  return points > 0 && units > 0 ? { unitsPerPercent: units / points, hours: ms / 3600_000, points } : undefined;
}

/** The caps "auto" stands for today; undefined while the recorded limits are too few. Cached per local day. */
export function autoCaps(folder: string, opts: { now?: number; root?: string; limits?: string; cache?: string; personal?: Set<string> } = {}): AutoCaps | undefined {
  const now = opts.now ?? Date.now();
  const today = localDay(now);
  const key = folderKey(folder);
  const cacheFile = opts.cache ?? autoCapsFile();
  let cache: Record<string, { day: string; caps?: AutoCaps; last?: AutoCaps }> = {};
  try {
    cache = JSON.parse(readFileSync(cacheFile, 'utf8')) as typeof cache;
  } catch {
    cache = {};
  }
  if (cache[key]?.day === today) return cache[key].caps ?? cache[key].last;
  let caps: AutoCaps | undefined;
  const h = unitsPerPercentHistory(readLimitSamples(opts.limits), opts.root);
  if (h && h.hours * 3600_000 >= AUTO_MIN_SPAN_MS && h.points >= AUTO_MIN_POINTS) {
    const start = new Date(now - 14 * DAY_MS);
    start.setHours(0, 0, 0, 0);
    // The day job: every session but this project's and the personal ones.
    const personal = opts.personal ?? personalSessionIds();
    const all = usageByDay(logDirs(undefined, opts.root), start.getTime(), Infinity, personal);
    const mine = usageByDay(logDirs(folder, opts.root), start.getTime(), Infinity, personal);
    const weekday: number[] = [];
    const weekend: number[] = [];
    for (let i = 1; i <= 14; i++) {
      const t = now - i * DAY_MS;
      const other = (all[localDay(t)] ?? 0) - (mine[localDay(t)] ?? 0);
      if (other <= 0) continue;
      const wd = new Date(t).getDay();
      (wd === 0 || wd === 6 ? weekend : weekday).push(other);
    }
    const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const otherWeekday = mean(weekday);
    const otherWeekend = mean(weekend);
    const week = Math.max(0, 100 * PACE_RESERVE * h.unitsPerPercent - (5 * otherWeekday + 2 * otherWeekend));
    caps = { day: Math.round(week / 5), week: Math.round(week), unitsPerPercent: h.unitsPerPercent, otherWeekday, otherWeekend, hours: h.hours };
  }
  try {
    mkdirSync(path.dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify({ ...cache, [key]: { day: today, caps, last: caps ?? cache[key]?.last } }, null, 2));
  } catch {
    // Computed again next time.
  }
  // A day the history falls short (the limits file trimmed, a reset starting a new window): the last good caps.
  // Without them the day job's reserve read 0% and overdrive would have used the week to 99% by Sunday (2026-12-26).
  return caps ?? cache[key]?.last;
}

/** One line on how the auto caps came about. */
export const autoLine = (a: AutoCaps) =>
  `auto: 1% of the week ≈ ${fmtUnits(a.unitsPerPercent)} (${Math.round(a.hours)} h of recorded limits), other work ≈ ${fmtUnits(a.otherWeekday)} a weekday and ${fmtUnits(a.otherWeekend)} a weekend day → week ${fmtUnits(a.week)}, day ${fmtUnits(a.day)}`;

export type Gate = { over: boolean; capped: boolean; line: string };

/** Whether `folder` is over its caps (units, and with pace on the account's limits); one line saying so. */
export function gate(folder: string, opts: { now?: number; root?: string; file?: string; limits?: string; cache?: string; workload?: string; factor?: { factor: number }; freeReset?: FreeReset } = {}): Gate {
  const now = opts.now ?? Date.now();
  const b = readBudgets(opts.file);
  const cap = b.caps[folderKey(folder)];
  const auto = cap?.day === 'auto' || cap?.week === 'auto' ? autoCaps(folder, { now, root: opts.root, limits: opts.limits, cache: opts.cache }) : undefined;
  const day = cap?.day === 'auto' ? auto?.day : capUnits(cap?.day, b);
  const week = cap?.week === 'auto' ? auto?.week : capUnits(cap?.week, b);
  const sample = cap?.pace ? freshSample(now, opts.limits) : undefined;
  if (day === undefined && week === undefined && !sample) {
    const why = cap?.pace
      ? ' (pace on, but no fresh limits: an open Claude Code session with `jirallm status-line` records them)'
      : cap?.day === 'auto' || cap?.week === 'auto'
        ? ' (auto caps need a day of recorded limits: the status line records them)'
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
    // With a fresh limits sample the unit caps decide nothing: printed as "125M/126M" they read as a cap about to
    // stop the work, and the side project said "the 7-day total is almost at its cap" at 61% of the week (2026-12-23).
    const of = (u: number, c?: number) => (c === undefined || sample ? fmtUnits(u) : `${fmtUnits(u)}/${fmtUnits(c)}`);
    parts.push(`today ${of(r.today, day)}, 7 days ${of(r.week, week)}${sample ? ' (token counts only: the account limits below decide)' : ''}`);
  }
  if (sample) {
    const stop = overdriveStopFor(folder, now, sample, opts);
    const p = paceCheck(sample, now, stop, stop === undefined ? undefined : overdriveFiveMax(now, opts.freeReset ?? readFreeReset()), stop === undefined ? normalStopFor(folder, now, sample, opts) : undefined);
    if (p.over) over.push(p.over);
    parts.push(`limits: ${p.line}`);
  }
  return over.length ? { over: true, capped: true, line: `OVER BUDGET: ${over.join('; ')}` } : { over: false, capped: true, line: `OK: ${parts.join('; ')}` };
}

/*
 * Headroom (2026-12-21): the gate only brakes. With the week at 23% against a 59% pace and the reset three days
 * off, the side project kept to one item per cycle and most of the week went unused. The level tells it how
 * hard to work: the spare part of the week until the reset is PACE_RESERVE of it, minus what is used, minus
 * what the day job is expected to use until then (its usual weekday and weekend use from autoCaps, weekdays
 * scaled by the Jira workload factor). ramp: at least RAMP_SPARE points spare and the 5-hour window below
 * RAMP_FIVE_MAX; hold: over the gate; normal otherwise, or without the history to judge.
 */
/*
 * Usage promotions (2026-12-22, the holiday offer): from Dec 21 11am PT to Jan 3 4pm PT everything counts half
 * toward the 5-hour and weekly limits, Fable included, and each account gets one free reset of both windows to
 * use by Dec 24 11:59pm PT (reset times stay). The percentages already show the half cost; what the history
 * does not know is that the day job's usual use now costs half as many points.
 */
export const PROMOS: { x: number; from: string; until: string }[] = [{ x: 2, from: '2026-12-21T19:00:00Z', until: '2027-01-04T00:00:00Z' }];

/** How many times further usage goes at time t (2 = counts half), 1 outside a promotion. */
export function usageMultiplier(t: number, promos = PROMOS): number {
  return promos.find((p) => t >= Date.parse(p.from) && t < Date.parse(p.until))?.x ?? 1;
}

export const freeResetFile = () => path.join(os.homedir(), '.config', 'jirallm', 'free-reset.json');
export type FreeReset = { by?: string; usedAt?: string; remindedAt?: string };

export function readFreeReset(file = freeResetFile()): FreeReset {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as FreeReset;
  } catch {
    return {};
  }
}

export function writeFreeReset(r: FreeReset, file = freeResetFile()): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(r, null, 2));
}

/** Pressing the reset this many minutes before its deadline at the latest. */
export const FREE_RESET_MARGIN_MIN = 45;
/** In the free window, ramp while the week stays below this (the day job must not hit the limit before the reset). */
export const FREE_WEEK_MAX = 85;

/**
 * The end of the free window, else undefined: an unused free reset whose deadline falls inside the current
 * week. Everything the week uses before it is pressed is cleared, so the best moment is just before the
 * deadline, and until then spare usage costs nothing.
 */
export function freeWindowEnd(sample: Pick<LimitSample, 'weekResets'> | undefined, now: number, r: FreeReset = readFreeReset()): number | undefined {
  if (!r.by || r.usedAt || !sample?.weekResets) return undefined;
  const end = Date.parse(r.by) - FREE_RESET_MARGIN_MIN * 60_000;
  return now < end && Date.parse(sample.weekResets) > Date.parse(r.by) ? end : undefined;
}

/**
 * The /usage screen (fresh, not a stale status line) far below the recorded week: the free reset was pressed.
 * From then on readings start over (monotonic) and the free window ends.
 */
export function noteFreeReset(screenWeek: number | undefined, now: number, opts: { file?: string; limits?: string } = {}): boolean {
  const r = readFreeReset(opts.file);
  if (!r.by || r.usedAt || screenWeek === undefined) return false;
  const last = readLimitSamples(opts.limits).at(-1);
  if (!last || typeof last.week !== 'number' || !last.weekResets || Date.parse(last.weekResets) <= now || screenWeek > last.week - 15) return false;
  writeFreeReset({ ...r, usedAt: new Date(now).toISOString() }, opts.file);
  return true;
}

/**
 * The reminder to press the free reset, once: in the last hour and a quarter before its deadline, or earlier
 * when a limit is about to block (5-hour or week at 90%). Undefined when there is nothing to say.
 */
export function freeResetReminder(now: number, opts: { file?: string; limits?: string } = {}): string | undefined {
  const r = readFreeReset(opts.file);
  if (!r.by || r.usedAt) return undefined;
  const by = Date.parse(r.by);
  if (now >= by) return undefined;
  const last = readLimitSamples(opts.limits).at(-1);
  const live = last && (!last.weekResets || Date.parse(last.weekResets) > now);
  // In overdrive the week is meant to fill up before the press: only the stop line counts (2026-12-24 plan).
  const od = live && activeOverdrive(now, readBudgets(), last);
  const blocking = live && (od ? (last.week ?? 0) >= OVERDRIVE_WEEK_MAX - 2 : (last.five ?? 0) >= 90 || (last.week ?? 0) >= 90);
  const due = now >= by - (FREE_RESET_MARGIN_MIN + 30) * 60_000;
  const since = r.remindedAt ? now - Date.parse(r.remindedAt) : Infinity;
  if (!(due && since > 2 * 3600_000) && !(blocking && since > 5 * 3600_000)) return undefined;
  writeFreeReset({ ...r, remindedAt: new Date(now).toISOString() }, opts.file);
  const when = new Date(by).toLocaleString();
  return blocking
    ? `Claude usage: a limit is nearly full (5-hour ${(last!.five ?? 0).toFixed(0)}%, week ${(last!.week ?? 0).toFixed(0)}%). Press Reset for free in Claude Settings > Usage now (it expires ${when}).`
    : `Claude usage: press Reset for free in Claude Settings > Usage now: it clears this week's use so far and expires ${when}.`;
}

/** The % of the week the day job is expected to use from now to the reset, day by day (the rest of today, then whole days). */
/** The day job's use of the week per weekday when no auto caps exist, before a promotion's multiplier. */
// Measured 2026-12-26: the day job averaged ~3.9% of the week a weekday in the 2x promotion (7-25 Dec, 22M tokens at
// 5.7M per %), peaks near 9%; 8% before the multiplier covers the average with some room.
export const DAY_JOB_FALLBACK_WEEKDAY_PCT = 8;

/** The fallback reserve: DAY_JOB_FALLBACK_WEEKDAY_PCT for each weekday (part) left, nothing on weekends. */
export function fallbackDayJobReserve(now: number, resets: number): number {
  let pct = 0;
  for (let t = now; t < resets; ) {
    const d = new Date(t);
    const end = new Date(d);
    end.setHours(24, 0, 0, 0);
    const until = Math.min(end.getTime(), resets);
    if (d.getDay() !== 0 && d.getDay() !== 6 && !isDayOff(t)) pct += ((until - t) / DAY_MS) * DAY_JOB_FALLBACK_WEEKDAY_PCT / usageMultiplier(t);
    t = until;
  }
  return pct;
}

export function dayJobReserve(a: AutoCaps, now: number, resets: number, factor: number): number {
  let units = 0;
  for (let t = now; t < resets; ) {
    const d = new Date(t);
    const end = new Date(d);
    end.setHours(24, 0, 0, 0);
    const until = Math.min(end.getTime(), resets);
    const part = (until - t) / DAY_MS;
    const weekend = d.getDay() === 0 || d.getDay() === 6 || isDayOff(t); // A day off is used like a weekend day.
    // A promotion's multiplier: the same work costs fewer points.
    units += (part * (weekend ? a.otherWeekend : a.otherWeekday * factor)) / usageMultiplier(t);
    t = until;
  }
  return units / a.unitsPerPercent;
}

/*
 * Overdrive (2026-12-23, asked for by the user through the side project: week 83%, ~6% spare, 8 h to the
 * reset, and the gate said normal). Only the user switches it on (`jirallm pin --overdrive until-reset`); it
 * is the account's, so the side project and review prep share it (spare-usage-even-split), and it ends by
 * itself at the weekly reset or when the free reset is used. The day job keeps its expected use plus a margin.
 */
/**
 * One point kept free for the agents still running when the line is reached, and the stop line's ceiling
 * (user, 2026-12-23: "no need to keep 4% if overdrive"; it was 3 points plus a cap at 97).
 */
export const OVERDRIVE_MARGIN = 1;
export const OVERDRIVE_WEEK_MAX = 99;
/** Above this share of the CPU in use, no more agents. */
export const BUSY_CPU = 0.85;

/**
 * Switches overdrive on until this week's reset, or off. With a folder (user, 2026-12-23: "overdrive specific
 * task type … now i want to overdrive the side income") only that pinned project overdrives and review prep
 * keeps its normal level; without one the whole account does, review prep included.
 */
export function setOverdrive(on: boolean, opts: { now?: number; file?: string; limits?: string; folder?: string } = {}): Overdrive | undefined {
  const now = opts.now ?? Date.now();
  const b = readBudgets(opts.file);
  const key = opts.folder ? folderKey(opts.folder) : undefined;
  if (!on) {
    const rest = key && b.overdrive?.folders ? b.overdrive.folders.filter((k) => k !== key) : [];
    if (rest.length) b.overdrive = { ...b.overdrive!, folders: rest };
    else delete b.overdrive;
    writeBudgets(b, opts.file);
    return b.overdrive;
  }
  const s = freshSample(now, opts.limits);
  if (!s?.weekResets) throw new Error('Overdrive needs a fresh reading of the account limits: an open Claude Code session with `jirallm status-line` records them');
  const until = new Date(s.weekResets).toISOString();
  // Adding a project to a scoped overdrive of this week keeps the others; an account-wide one stays account-wide.
  const same = b.overdrive && b.overdrive.until === until && activeOverdrive(now, b, s) ? b.overdrive : undefined;
  const folders = !key ? undefined : same && !same.folders ? undefined : [...new Set([...(same?.folders ?? []), key])];
  b.overdrive = { until, setAt: same?.setAt ?? new Date(now).toISOString(), ...(folders ? { folders } : {}) };
  writeBudgets(b, opts.file);
  return b.overdrive;
}

/** The overdrive in force now: before its reset, in the same week window, and no free reset used since it was switched on. */
export function activeOverdrive(now: number, b: Budgets, sample?: LimitSample, freeReset?: FreeReset, folder?: string): Overdrive | undefined {
  const o = b.overdrive;
  if (!o) return undefined;
  // A scoped overdrive holds only for its projects; the account (folder undefined) only for an unscoped one.
  if (o.folders && !(folder && o.folders.includes(folderKey(folder)))) return undefined;
  const until = Date.parse(o.until);
  if (!(now < until)) return undefined;
  if (sample?.weekResets && Math.abs(Date.parse(sample.weekResets) - until) > 3600_000) return undefined;
  // The free reset no longer ends it (2026-12-24 plan): the week starts over and overdrive paces the new room.
  void freeReset;
  return o;
}

/** The week % overdrive stops at: what the day job still needs stays free. */
export const overdriveStop = (reserve: number) => Math.min(OVERDRIVE_WEEK_MAX, 100 - reserve - OVERDRIVE_MARGIN);

/** The stop line for the gate when overdrive is on (undefined: the normal pace applies). */
function overdriveStopFor(folder: string, now: number, sample: LimitSample, opts: { root?: string; file?: string; limits?: string; cache?: string; workload?: string; factor?: { factor: number }; freeReset?: FreeReset }): number | undefined {
  if (!sample.weekResets || !activeOverdrive(now, readBudgets(opts.file), sample, opts.freeReset, folder)) return undefined;
  const a = autoCaps(folder, { now, root: opts.root, limits: opts.limits, cache: opts.cache });
  return overdriveStop(overdriveReserve(folder, now, Date.parse(sample.weekResets), a, (opts.factor ?? workloadFactor(now, opts.workload)).factor, opts));
}

/*
 * Out of overdrive the side project may still go past the linear pace, up to the line that keeps the day job's
 * measured share until the reset (overdriveReserve) and the usual PACE_RESERVE margin: the same spare the
 * headroom level counts, so the gate no longer holds while the level says there is room.
 */
export const normalStop = (reserve: number) => Math.min(overdriveStop(reserve), 100 * PACE_RESERVE - reserve);

function normalStopFor(folder: string, now: number, sample: LimitSample, opts: { root?: string; file?: string; limits?: string; cache?: string; workload?: string; factor?: { factor: number } }): number | undefined {
  if (!sample.weekResets) return undefined;
  try {
    const a = autoCaps(folder, { now, root: opts.root, limits: opts.limits, cache: opts.cache });
    return normalStop(overdriveReserve(folder, now, Date.parse(sample.weekResets), a, (opts.factor ?? workloadFactor(now, opts.workload)).factor, opts));
  } catch {
    return undefined;
  }
}

/** The share of the CPU in use over `ms` (0..1); undefined when it cannot be read. Blocks for `ms`. */
export function cpuBusy(ms = 400): number | undefined {
  const total = () => os.cpus().reduce((t, c) => {
    const x = c.times;
    t.idle += x.idle;
    t.all += x.user + x.nice + x.sys + x.irq + x.idle;
    return t;
  }, { idle: 0, all: 0 });
  try {
    const a = total();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const b = total();
    const all = b.all - a.all;
    return all > 0 ? 1 - (b.idle - a.idle) / all : undefined;
  } catch {
    return undefined;
  }
}

/** Free memory below which no new local heavy work should start. */
export const LOW_MEMORY_GB = 10;

/**
 * For the gate: what to leave alone while little memory is free, '' otherwise. Agents run remotely; renders and
 * containers do not (2026-12-29: six render containers took a 48 GB laptop to 7 GB free).
 */
export function memoryAdvice(free = os.freemem()): string {
  const gb = free / 2 ** 30;
  return gb < LOW_MEMORY_GB ? `MEMORY: ${gb.toFixed(1)} GB free: start no new render, Docker container or test suite until ${LOW_MEMORY_GB} GB is free; let the running ones finish` : '';
}

/** How many agents to run, against the ones running now: more when behind the pace, fewer when ahead or the computer is busy. */
/** Overdrive behind pace: how many agents at once, as a number (a "2x" read as "the six I already run" changed nothing, 2026-12-24). */
export const overdriveAgents = (now: number) => (workMs(now, now + 60_000) > 0 && !isHolidayLull(now) ? 6 : 8);

export function agentAdvice(need: number, burn: number | undefined, cpu: number | undefined, max = 3, now = Date.now()): string {
  // Overdrive (max > 3): Claude agents run remotely and barely load this computer, so a busy CPU only rules out
  // local heavy work (2026-12-24: "no more agents, CPU 87%" kept the side project at 0 agents and 1%/h while
  // overdrive needed 3.8%/h).
  if (max > 3 && cpu !== undefined && cpu >= BUSY_CPU) {
    const plain = agentAdvice(need, burn, undefined, max, now);
    return `${plain}; computer busy (CPU ${(cpu * 100).toFixed(0)}%): agents that write, research or review are fine, run no Docker or test suites side by side`;
  }
  const busy = cpu !== undefined && cpu >= BUSY_CPU ? `computer busy (CPU ${(cpu * 100).toFixed(0)}%)` : '';
  if (burn === undefined) return busy ? `${busy}: no more agents` : 'no last-hour reading yet: start 3 agents side by side';
  if (need <= 0) return 'nothing left to use: finish what runs';
  const ratio = burn > 0 ? need / burn : 3;
  if (ratio > 1.2) {
    const x = Math.min(max, Math.round(ratio * 2) / 2);
    if (max > 3) return `behind the pace: keep at least ${overdriveAgents(now)} agents running at once, all night and day until the deadline (about ${x}x the burn of the last hour)`;
    return busy ? `behind the pace, but ${busy}: no more agents, let them finish` : `behind the pace: about ${x}x the agents running now (e.g. 2 → ${Math.max(3, Math.round(2 * x))})`;
  }
  if (ratio < 0.8) return `ahead of the pace: fewer agents (about ${Math.max(0.5, Math.round(ratio * 2) / 2)}x)`;
  return busy ? `on pace, ${busy}: keep the agents, add none` : 'on pace: keep the agents running now';
}

/**
 * When overdrive should have used the week up: the first of the free reset (an unused one, 45 min before it
 * expires: pressing it then clears what was used), the end of a promotion (usage after it counts double),
 * and the weekly reset (2026-12-24 plan: "use all of it").
 */
export function overdriveDeadline(now: number, resets: number, free: FreeReset, promos = PROMOS): { at: number; why: string } {
  const cands: { at: number; why: string }[] = [{ at: resets, why: 'the weekly reset' }];
  if (free.by && !free.usedAt) cands.push({ at: Date.parse(free.by) - FREE_RESET_MARGIN_MIN * 60_000, why: 'pressing the free reset (it clears what the week used)' });
  for (const p of promos) if (now >= Date.parse(p.from) && now < Date.parse(p.until)) cands.push({ at: Date.parse(p.until), why: `the end of the ${p.x}x promotion (usage after it counts ${p.x}x as much)` });
  return cands.filter((c) => c.at > now && c.at <= resets).sort((x, y) => x.at - y.at)[0] ?? cands[0];
}

/** The 5-hour window overdrive may fill: the day job's working hours keep the usual 70%, the rest of the day 90%. */
export const OVERDRIVE_FIVE_MAX = 90;
/** At night overdrive fills the five-hour window almost up: nobody works then (user, 2026-12-24: "ramp even harder to use all"). */
export const OVERDRIVE_NIGHT_FIVE_MAX = 98;
/** The most the agents hint multiplies by in overdrive. */
export const OVERDRIVE_AGENTS_MAX = 5;
/**
 * Christmas to New Year (24 Dec – 1 Jan, local): day work is low (user, 2026-12-24: "Day work during christmas
 * is low"), so overdrive's five-hour line is the night one all day.
 */
export function isHolidayLull(now: number): boolean {
  const d = new Date(now);
  return (d.getMonth() === 11 && d.getDate() >= 24) || (d.getMonth() === 0 && d.getDate() === 1);
}

export function overdriveFiveMax(now: number, free?: FreeReset): number {
  // The last window before a free reset: what is left of it is lost at the reset, so burn it to the brim
  // (user, 2026-12-25: "burn all 5 hour window before the reset").
  const by = free?.by && !free.usedAt ? Date.parse(free.by) : NaN;
  if (by > now && by - now <= 5 * 3600_000) return OVERDRIVE_NIGHT_FIVE_MAX;
  const h = new Date(now).getHours();
  if (h >= 22 || h < 7) return OVERDRIVE_NIGHT_FIVE_MAX;
  return workMs(now, now + 60_000) > 0 && !isHolidayLull(now) ? FIVE_HOUR_MAX : OVERDRIVE_FIVE_MAX;
}

/**
 * The hours overdrive plans to use the spare week in: with more than a day left, the first 60% of the time (at
 * least a day), so reboots, sleep and stalls eat the buffer and not the week. Spread evenly to the deadline the
 * target read 0.7%/h after a reset, the session felt ahead, and the week ended at 56% (2026-12-25).
 */
export const OVERDRIVE_FRONTLOAD = 0.6;
export function overdrivePlanHours(left: number, onLeft?: number): number {
  // With a day or more of on/off marks: the hours the laptop is expected to be on (commutes and restarts out),
  // less a fifth for stalls; under a day left, all of them.
  if (onLeft !== undefined) return Math.max(0.25, Math.min(left, left <= 24 ? onLeft : onLeft * OVERDRIVE_STALL_BUFFER));
  if (left <= 24) return Math.max(0.25, left);
  return Math.max(24, left * OVERDRIVE_FRONTLOAD);
}
export const OVERDRIVE_STALL_BUFFER = 0.8;

function overdriveHeadroom(sample: LimitSample, unitsPerPercent: number | undefined, reserve: number, now: number, samples: LimitSample[], cpu: number | undefined, free: FreeReset): Headroom {
  const resets = Date.parse(sample.weekResets!);
  const stop = overdriveStop(reserve);
  const spare = stop - sample.week!;
  const by = overdriveDeadline(now, resets, free);
  const profile = presenceProfile(readPresence(presenceFile(), now - PRESENCE_DAYS * 24 * 3600_000), now);
  const onLeft = profile.days >= 1 ? expectedOnHours(now, by.at, profile) : undefined;
  const hours = overdrivePlanHours((by.at - now) / 3600_000, onLeft);
  const need = Math.max(0, spare) / hours;
  const burn = burnRate(samples, sample, now);
  const five = sample.five ?? 0;
  const fiveMax = overdriveFiveMax(now, free);
  const pace = paceAllowance(sample, now);
  const level = spare > 0 && five < fiveMax ? 'overdrive' : 'normal';
  const u = (pct: number) => (unitsPerPercent ? ` (≈ ${fmtUnits(Math.max(0, pct) * unitsPerPercent)})` : '');
  const why = [
    `counts as ramp; switched on by the user until the reset ${new Date(resets).toLocaleString()}`,
    `~${spare.toFixed(1)}%${u(spare)} to use in ${hours.toFixed(1)} h${onLeft !== undefined ? ` (laptop on ~${onLeft.toFixed(0)} of the ${((by.at - now) / 3600_000).toFixed(0)} h left, from ${profile.days.toFixed(0)} days of on/off marks)` : ''}, by ${by.why} ${new Date(by.at).toLocaleString()}: need ${need.toFixed(1)}%/h${u(need)}`,
    `last hour ${burn === undefined ? '?' : `${burn.toFixed(1)}%/h${u(burn)}`}`,
    `stop line ${stop.toFixed(0)}% of the week (${pace !== undefined && stop > pace ? `past the normal ${pace.toFixed(0)}% pace, allowed in overdrive` : 'the normal pace'}; ~${reserve.toFixed(0)}% kept for the day job + ${OVERDRIVE_MARGIN})`,
    `5-hour ${five.toFixed(0)}% (normal from ${fiveMax}%${fiveMax > FIVE_HOUR_MAX ? (fiveMax !== overdriveFiveMax(now) ? ', last window before the free reset: burn it all' : isHolidayLull(now) ? ', Christmas lull' : ', outside working hours') : ''})`,
    // Overdrive goes all in (user, 2026-12-24: "do an insane ramp up for burning"): up to 5x the agents.
    // 2026-12-24: a session started each agent in the foreground and waited, so only one ran at a time.
    `agents: ${agentAdvice(level === 'overdrive' ? need : 0, burn, cpu, OVERDRIVE_AGENTS_MAX, now)} (in the background, side by side: run_in_background or several Agent calls in one message; a foreground agent blocks the session and runs alone)`,
  ];
  return { level, spare, reserve, burn, target: need, line: `LEVEL: ${level} (${why.join('; ')})` };
}

export const RAMP_SPARE = 15;
export const RAMP_FIVE_MAX = 50;
export type Headroom = { level: 'overdrive' | 'ramp' | 'normal' | 'hold'; spare?: number; reserve?: number; line: string; burn?: number; target?: number };

/**
 * The side project and spare-room review prep share the spare part evenly (user, 2026-12-23: "in the long
 * term prioritizing just the side project is not healthy. So divide the work evenly"; until then the side
 * project went first, 1.25 against 0.7): both ramp while the last hour ran below the even rate.
 */
export const SIDE_PRIORITY = 1;
export const PREP_SHARE = 1;

export function headroom(
  folder: string,
  opts: { now?: number; root?: string; file?: string; limits?: string; cache?: string; workload?: string; factor?: { factor: number; why: string }; freeReset?: FreeReset; cpu?: number } = {}
): Headroom {
  const now = opts.now ?? Date.now();
  const g = gate(folder, opts);
  if (g.over) return { level: 'hold', line: `LEVEL: hold (${g.line.replace(/^OVER BUDGET: /, '')})` };
  const sample = freshSample(now, opts.limits);
  if (!sample || typeof sample.week !== 'number' || !sample.weekResets) return { level: 'normal', line: 'LEVEL: normal (no recent reading of the account limits)' };
  const a = autoCaps(folder, { now, root: opts.root, limits: opts.limits, cache: opts.cache });
  const w = opts.factor ?? workloadFactor(now, opts.workload);
  const resets = Date.parse(sample.weekResets);
  // The user's overdrive goes before everything else, the free window included. A new week has too few
  // recorded limits for auto caps (2026-12-24 07:30: week 0%, LEVEL normal): overdrive goes on without them.
  const b = readBudgets(opts.file);
  if (activeOverdrive(now, b, sample, opts.freeReset, folder)) {
    const reserve = overdriveReserve(folder, now, resets, a, w.factor, opts);
    return overdriveHeadroom(sample, a?.unitsPerPercent ?? b.unitsPerPercent, reserve, now, readLimitSamples(opts.limits), opts.cpu, opts.freeReset ?? readFreeReset());
  }
  if (!a) return { level: 'normal', line: 'LEVEL: normal (not enough recorded limits yet to judge the spare part of the week)' };
  const reserve = dayJobReserve(a, now, resets, w.factor);
  const free = freeWindowEnd(sample, now, opts.freeReset);
  if (free !== undefined) {
    const five = sample.five ?? 0;
    const level = sample.week < FREE_WEEK_MAX && five < RAMP_FIVE_MAX ? 'ramp' : 'normal';
    return { level, line: `LEVEL: ${level} (free until ${new Date(free).toLocaleString()}: the unused free limit reset clears what this week uses before you press it, so it is pressed then; week ${sample.week.toFixed(0)}% (ramp below ${FREE_WEEK_MAX}%), 5-hour ${five.toFixed(0)}%)` };
  }
  const spare = 100 * PACE_RESERVE - sample.week - reserve;
  const five = sample.five ?? 0;
  // Spread the spare part over the working hours left: ramp only while the last hour used less than that
  // rate. Review prep and the side project used 8 points in under two hours (2026-12-21), which would have
  // spent the week's spare by the next afternoon and then held everything until the reset.
  const hoursLeft = workMs(now, resets) / 3600_000;
  // The last hour's use includes the day job's, so the aim does too.
  const target = hoursLeft > 0 ? Math.max(0, spare + reserve) / hoursLeft : undefined;
  const burn = burnRate(readLimitSamples(opts.limits), sample, now);
  const fast = target !== undefined && burn !== undefined && burn > target * SIDE_PRIORITY;
  const level = spare >= RAMP_SPARE && five < RAMP_FIVE_MAX && !fast ? 'ramp' : 'normal';
  const rate = target === undefined ? '' : `; aim ≤ ${(target * SIDE_PRIORITY).toFixed(1)}%/working hour (day job included) over ${hoursLeft.toFixed(0)} h left${burn === undefined ? '' : `, last hour ${burn.toFixed(1)}%${fast ? ' (too fast: normal until it slows)' : ''}`}`;
  const when = new Date(resets).toLocaleString();
  const why = `~${spare.toFixed(0)}% of the week (≈ ${fmtUnits(Math.max(0, spare) * a.unitsPerPercent)}) spare until the reset ${when}: ${sample.week.toFixed(0)}% used, ~${reserve.toFixed(0)}% kept for the day job (workload x${w.factor.toFixed(2)}: ${w.why}${usageMultiplier(now) > 1 ? `; usage counts 1/${usageMultiplier(now)} in the promotion` : ''}); 5-hour ${five.toFixed(0)}%${rate}`;
  return { level, spare, reserve, burn, target, line: `LEVEL: ${level} (${why})` };
}

/** The account's level now, from the first pinned project with pace on (its folder recorded by `pin --budget…`); normal without one. */
export function accountLevel(opts: { now?: number; file?: string } = {}): Headroom['level'] {
  return accountHeadroom(opts).level;
}

/** accountLevel with the numbers behind it. */
export function accountHeadroom(opts: { now?: number; file?: string } = {}): Headroom {
  try {
    const cap = Object.values(readBudgets(opts.file).caps).find((c) => c.pace && c.folder);
    return cap ? headroom(cap.folder!, { now: opts.now, file: opts.file }) : { level: 'normal', line: '' };
  } catch {
    return { level: 'normal', line: '' };
  }
}

/** The level for spare-room review prep: ramp only while the last hour left the side project its share. */
export function prepLevel(opts: { now?: number; file?: string } = {}): Headroom['level'] {
  // Review prep is day work: outside working hours only the side project works (user, 2026-12-24 22:00: "The
  // review prep is working too much this is out of work hour already just the side giggs should be working").
  const at = opts.now ?? Date.now();
  if (workMs(at, at + 60_000) === 0) return 'hold';
  const h = accountHeadroom(opts);
  // An account-wide overdrive includes review prep; one for a project alone leaves prep at normal.
  if (h.level === 'overdrive') return activeOverdrive(opts.now ?? Date.now(), readBudgets(opts.file), freshSample(opts.now)) ? 'ramp' : 'normal';
  if (h.level !== 'ramp') return h.level;
  return h.burn !== undefined && h.target !== undefined && h.burn > h.target * PREP_SHARE ? 'normal' : 'ramp';
}

/** Why jirallm must not start this pinned project now ('' = go ahead). Never throws. */
const overCache = new Map<string, { at: number; v: string }>();
/** How long a real-files answer of overBudget is reused: the work queue asks it for every session of a folder. */
const OVER_CACHE_MS = 60_000;

export function overBudget(folder: string | undefined, opts: { now?: number; root?: string; file?: string; limits?: string; cache?: string } = {}): string {
  if (!folder) return '';
  const real = opts.root === undefined && opts.file === undefined && opts.limits === undefined && opts.cache === undefined;
  const now = opts.now ?? Date.now();
  const hit = real ? overCache.get(folder) : undefined;
  if (hit && Math.abs(now - hit.at) < OVER_CACHE_MS) return hit.v;
  let v = '';
  try {
    if (Object.keys(readBudgets(opts.file).caps).length) {
      const g = gate(folder, opts);
      v = g.over ? g.line.replace(/^OVER BUDGET: /, '') : '';
    }
  } catch {
    v = '';
  }
  if (real) overCache.set(folder, { at: now, v });
  return v;
}

/** `jirallm usage` */
export function runUsage(opts: { project?: string; all?: boolean; days?: string; json?: boolean; gate?: boolean; calibrate?: string; since?: string; pattern?: boolean; plan?: boolean }): number {
  if (opts.plan) {
    for (const l of usagePlan(path.resolve(opts.project ?? process.cwd()))) console.log(l);
    return 0;
  }
  if (opts.pattern) {
    const now = Date.now();
    const p = presenceProfile(readPresence(presenceFile(), now - PRESENCE_DAYS * 24 * 3600_000), now);
    for (const l of patternLines(p, burnByHourOfDay(readLimitSamples(), now))) console.log(l);
    return 0;
  }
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
    // The level for the project's timers: ramp (spare room this week), normal, or hold.
    console.log(g.line);
    // The user is prompting in this session right now: the timer's round waits (exit 2, as when over).
    const active = userActiveLine(process.env.CLAUDE_CODE_SESSION_ID);
    if (active) {
      console.log(active);
      return 2;
    }
    if (!g.over && readBudgets().caps[folderKey(folder)]?.pace) {
      console.log(capForUserWaits(headroom(folder, { cpu: cpuBusy() }).line, staleUserTasks(folder)));
      // Which model the ramp work should use: one whose own weekly allowance is spare (the /usage screen).
      console.log(modelAdvice(readUsageScreen(), readLimitSamples().at(-1)?.weekResets).line);
    }
    const memory = memoryAdvice();
    if (memory) console.log(memory);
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
  if (cap && (cap.day === 'auto' || cap.week === 'auto')) {
    const a = autoCaps(folder!);
    console.log(a ? autoLine(a) : 'auto: not yet, the recorded limits must cover a day and 2% of the week');
  }
  if (cap?.pace) {
    console.log(headroom(folder!).line);
    console.log(modelAdvice(readUsageScreen(), sample?.weekResets).line);
  }
  return 0;
}

/** The week's average rise per hour of the day over the last 28 days of samples (consecutive samples up to 2 h apart). */
export function burnByHourOfDay(samples: LimitSample[], now = Date.now(), days = PRESENCE_DAYS): number[] {
  const sum = new Array<number>(24).fill(0);
  const hrs = new Array<number>(24).fill(0);
  const s = samples.filter((x) => typeof x.week === 'number' && Date.parse(x.at) >= now - days * 24 * 3600_000);
  for (let i = 1; i < s.length; i++) {
    const a = s[i - 1]!, b = s[i]!;
    const dt = (Date.parse(b.at) - Date.parse(a.at)) / 3600_000;
    if (dt <= 0 || dt > 2 || a.weekResets !== b.weekResets) continue;
    const h = new Date(a.at).getHours();
    sum[h]! += Math.max(0, b.week! - a.week!);
    hrs[h]! += dt;
  }
  return sum.map((v, h) => (hrs[h] ? v / hrs[h]! : 0));
}

/**
 * The day job's measured use (user, 2026-12-26: "If guess I feel it quite risky"): all Claude use outside the
 * project over the last 14 days, per day, at the units per % the recorded limits give now. A weekday counts at the
 * upper quartile of the weekdays, not the mean, so a busy Monday still fits. The rate is measured in whatever
 * promotion the samples ran in, so it is not divided by the promotion again (dayJobReserve did, and kept half the
 * day job: ~5% for Mon-Wed where the measured use is ~12%).
 */
export type DayJobEstimate = { weekdayPct: number; weekendPct: number; weekdayAvgPct?: number; weekdayHighPct?: number; weekdays: number; source: 'measured' | 'fallback'; unitsPerPercent?: number };

/*
 * The estimate reads 14 days of every transcript (tens of seconds). The gate asks for it on every check, and
 * Get back to work checks each pinned session: with a dozen side-income sessions the ui's work queue took
 * two minutes a refresh and its question bar and Slack list stopped updating (2026-12-28). It changes slowly:
 * kept for DAY_JOB_CACHE_MS when read from the real files.
 */
const DAY_JOB_CACHE_MS = 15 * 60_000;
const dayJobCache = new Map<string, { at: number; e: DayJobEstimate }>();

export function dayJobEstimate(folder: string, opts: { now?: number; root?: string; limits?: string; file?: string } = {}): DayJobEstimate {
  const now = opts.now ?? Date.now();
  const real = opts.root === undefined && opts.limits === undefined && opts.file === undefined;
  const hit = real ? dayJobCache.get(folder) : undefined;
  if (hit && Math.abs(now - hit.at) < DAY_JOB_CACHE_MS) return hit.e;
  const e = measureDayJob(folder, now, opts);
  if (real) dayJobCache.set(folder, { at: now, e });
  return e;
}

function measureDayJob(folder: string, now: number, opts: { root?: string; limits?: string; file?: string }): DayJobEstimate {
  const samples = readLimitSamples(opts.limits);
  const upp = unitsPerPercentHistory(samples, opts.root)?.unitsPerPercent ?? readBudgets(opts.file).unitsPerPercent;
  if (!upp) return { weekdayPct: DAY_JOB_FALLBACK_WEEKDAY_PCT / usageMultiplier(now), weekendPct: 0, weekdays: 0, source: 'fallback' };
  const measuredX = usageMultiplier(samples.length ? Date.parse(samples.at(-1)!.at) : now);
  const start = new Date(now - 14 * DAY_MS);
  start.setHours(0, 0, 0, 0);
  const personal = personalSessionIds();
  const all = usageByDay(logDirs(undefined, opts.root), start.getTime(), Infinity, personal);
  const mine = usageByDay(logDirs(folder, opts.root), start.getTime(), Infinity, personal);
  const weekday: number[] = [];
  const weekend: number[] = [];
  for (let i = 1; i <= 14; i++) {
    const t = now - i * DAY_MS;
    const other = Math.max(0, (all[localDay(t)] ?? 0) - (mine[localDay(t)] ?? 0));
    const wd = new Date(t).getDay();
    (wd === 0 || wd === 6 ? weekend : weekday).push(other);
  }
  // At today's multiplier: units measured at measuredX per %.
  const pct = (u: number) => (u / upp) * (measuredX / usageMultiplier(now));
  const sorted = [...weekday].sort((x, y) => x - y);
  const q75 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))]! : 0;
  const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  return {
    weekdayPct: pct(q75),
    weekendPct: pct(mean(weekend)),
    weekdayAvgPct: pct(mean(weekday)),
    weekdayHighPct: pct(sorted.at(-1) ?? 0),
    weekdays: weekday.length,
    source: 'measured',
    unitsPerPercent: upp,
  };
}

/** The % of the week to keep for the day job from now to the reset, day by day (the rest of today, then whole days). */
export function reserveFromEstimate(e: DayJobEstimate, now: number, resets: number, factor = 1): number {
  let pct = 0;
  for (let t = now; t < resets; ) {
    const d = new Date(t);
    const end = new Date(d);
    end.setHours(24, 0, 0, 0);
    const until = Math.min(end.getTime(), resets);
    const weekend = d.getDay() === 0 || d.getDay() === 6 || isDayOff(t); // A day off is used like a weekend day.
    // A different multiplier that day (a promotion ending): the same work costs more or less of the week.
    pct += ((until - t) / DAY_MS) * (weekend ? e.weekendPct : e.weekdayPct * factor) * (usageMultiplier(now) / usageMultiplier(t));
    t = until;
  }
  return pct;
}

/** The reserve overdrive keeps: the measured estimate, or the auto caps' if that is more. */
export function overdriveReserve(folder: string, now: number, resets: number, a: AutoCaps | undefined, factor: number, opts: { root?: string; limits?: string; file?: string } = {}): number {
  const measured = reserveFromEstimate(dayJobEstimate(folder, { now, root: opts.root, limits: opts.limits, file: opts.file }), now, resets, factor);
  return a ? Math.max(measured, dayJobReserve(a, now, resets, factor)) : measured;
}

/**
 * `jirallm usage --plan`: the whole calculation behind the overdrive cap and pushes, so the user, a Claude session
 * and jirallm work from the same numbers (user, 2026-12-26: "the cap and push is semi automated with me you and
 * jirallm tooling").
 */
export function usagePlan(folder: string, now = Date.now()): string[] {
  const samples = readLimitSamples();
  const sample = samples.at(-1);
  if (!sample || typeof sample.week !== 'number' || !sample.weekResets) return ['No recorded limits yet: the status line records them once a Claude session runs.'];
  const resets = Date.parse(sample.weekResets);
  const when = (t: number) => new Date(t).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
  const leftH = (resets - now) / 3600_000;
  const b = readBudgets();
  const free = readFreeReset();
  const od = activeOverdrive(now, b, sample, free, folder);
  const e = dayJobEstimate(folder, { now });
  const w = workloadFactor(now);
  const a = autoCaps(folder, { now });
  const reserve = overdriveReserve(folder, now, resets, a, w.factor);
  const stop = overdriveStop(reserve);
  const spare = stop - sample.week;
  const by = overdriveDeadline(now, resets, free);
  const profile = presenceProfile(readPresence(presenceFile(), now - PRESENCE_DAYS * 24 * 3600_000), now);
  const onLeft = profile.days >= 1 ? expectedOnHours(now, by.at, profile) : undefined;
  const hours = overdrivePlanHours((by.at - now) / 3600_000, onLeft);
  const need = Math.max(0, spare) / hours;
  const burn = burnRate(samples, sample, now);
  const fiveMax = overdriveFiveMax(now, free);
  const lines: string[] = [];
  lines.push(`Usage plan for ${folder}${od ? ` (overdrive on until ${when(Date.parse(od.until))})` : ' (overdrive off: the normal pace applies)'}`);
  lines.push(`- Week: ${sample.week.toFixed(0)}% used, resets ${when(resets)} (${leftH.toFixed(0)} h left); 5-hour ${(sample.five ?? 0).toFixed(0)}%${sample.fiveResets ? `, refills ${when(Date.parse(sample.fiveResets))}` : ''}${usageMultiplier(now) > 1 ? `; ${usageMultiplier(now)}x promotion` : ''}`);
  if (e.source === 'measured') {
    lines.push(`- 1% of the week ≈ ${fmtUnits(e.unitsPerPercent!)} (from the recorded limits)`);
    lines.push(`- Day job (Claude use outside this folder, last 14 days): weekday avg ${e.weekdayAvgPct!.toFixed(1)}%, busiest ${e.weekdayHighPct!.toFixed(1)}%, counted at ${e.weekdayPct.toFixed(1)}% (upper quartile); weekend ${e.weekendPct.toFixed(1)}%${w.factor !== 1 ? `; workload x${w.factor.toFixed(2)} (${w.why})` : ''}`);
  } else {
    lines.push(`- Day job: no units-per-% yet, so a fallback of ${e.weekdayPct.toFixed(1)}% a weekday (${DAY_JOB_FALLBACK_WEEKDAY_PCT}% before the promotion)`);
  }
  lines.push(`- Kept for the day job until the reset: ${reserve.toFixed(1)}% (+${OVERDRIVE_MARGIN} margin) → stop line ${stop.toFixed(0)}%; spare for this project ${Math.max(0, spare).toFixed(1)}%`);
  lines.push(onLeft !== undefined
    ? `- Laptop expected on: ${onLeft.toFixed(0)} of the ${((by.at - now) / 3600_000).toFixed(0)} h to ${by.why} (from ${profile.days.toFixed(1)} days of marks; hours not seen yet count as on)`
    : '- Laptop on/off: under a day of marks yet, so the plan uses the first 60% of the time left');
  lines.push(`- Plan: use the spare in ${hours.toFixed(0)} h → need ${need.toFixed(1)}%/h; last hour ${burn === undefined ? '?' : `${burn.toFixed(1)}%/h`}${burn !== undefined && need > 0 ? (burn >= need ? ' (ahead)' : burn >= need * 0.8 ? ' (on pace)' : ' (behind)') : ''}; 5-hour window up to ${fiveMax}% now`);
  if (burn && burn > 0 && spare > 0) lines.push(`- At the last hour's pace the stop line is reached about ${when(now + (spare / burn) * 3600_000)}; then the project waits for the reset.`);
  try {
    const screen = JSON.parse(readFileSync(path.join(os.homedir(), '.config', 'jirallm', 'usage-screen.json'), 'utf8')) as { at?: string; models?: Record<string, number> };
    const fable = screen.models?.fable;
    if (typeof fable === 'number' && now - Date.parse(screen.at ?? '') < DAY_MS) {
      const fr = (free as FreeReset & { fableResets?: number; fableExpires?: string });
      lines.push(`- Fable: ${fable}% of the week (as /usage showed ${when(Date.parse(screen.at!))})${fr.fableResets ? `; ${fr.fableResets} Fable reset(s) left${fr.fableExpires ? ` until ${new Date(fr.fableExpires).toLocaleDateString()}` : ''}: each gives back Fable's share, so press one when the week nears the stop line or a 5-hour window blocks` : ''}`);
    }
  } catch {
    // No /usage reading.
  }
  lines.push('- Who does what: jirallm nudges the project every 15 min when behind or idle and reopens it; a Claude session reads this plan and pushes; you press resets, approve what goes out in your name, and keep Windows from restarting at night.');
  return lines;
}
