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
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DAY_MS = 24 * 3600_000;

export type Cap = { day?: string; week?: string };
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

/** Units per local day in the logs below `dirs` (recursively), from `sinceMs` on. */
export function usageByDay(dirs: string[], sinceMs = 0): Record<string, number> {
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
          if (!(at >= sinceMs)) continue;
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
export function setBudget(folder: string, caps: { day?: string; week?: string }, file = budgetsFile()): Cap | undefined {
  const b = readBudgets(file);
  const key = folderKey(folder);
  const cap: Cap = { ...b.caps[key] };
  for (const k of ['day', 'week'] as const) {
    const v = caps[k];
    if (v === undefined) continue;
    if (v === 'off') delete cap[k];
    else cap[k] = parseCap(v);
  }
  if (cap.day || cap.week) b.caps[key] = cap;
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

export type Gate = { over: boolean; capped: boolean; line: string };

/** Whether `folder` is over its caps; one line saying so. */
export function gate(folder: string, opts: { now?: number; root?: string; file?: string } = {}): Gate {
  const b = readBudgets(opts.file);
  const cap = b.caps[folderKey(folder)];
  const day = capUnits(cap?.day, b);
  const week = capUnits(cap?.week, b);
  if (day === undefined && week === undefined) {
    const pct = (cap?.day ?? cap?.week)?.endsWith('%') ? ' (a % cap needs `jirallm usage --calibrate <percent>` first)' : '';
    return { over: false, capped: false, line: `OK: no cap for ${folder}${pct}` };
  }
  const r = usageReport(folder, { now: opts.now, root: opts.root });
  const over: string[] = [];
  if (day !== undefined && r.today > day) over.push(`today ${fmtUnits(r.today)} > day cap ${fmtUnits(day)}`);
  if (week !== undefined && r.week > week) over.push(`7 days ${fmtUnits(r.week)} > week cap ${fmtUnits(week)}`);
  const of = (u: number, c?: number) => (c === undefined ? fmtUnits(u) : `${fmtUnits(u)}/${fmtUnits(c)}`);
  return over.length
    ? { over: true, capped: true, line: `OVER BUDGET: ${over.join('; ')}` }
    : { over: false, capped: true, line: `OK: today ${of(r.today, day)}, 7 days ${of(r.week, week)}` };
}

/** Why jirallm must not start this pinned project now ('' = go ahead). Never throws. */
export function overBudget(folder: string | undefined, opts: { now?: number; root?: string; file?: string } = {}): string {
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
  if (opts.json) {
    console.log(JSON.stringify({ folder: folder ?? 'all', ...r, cap, capUnits: cap && { day: capUnits(cap.day, b), week: capUnits(cap.week, b) }, unitsPerPercent: b.unitsPerPercent }, null, 2));
    return 0;
  }
  const pct = (u: number) => (b.unitsPerPercent ? ` (${(u / b.unitsPerPercent).toFixed(1)}%)` : '');
  console.log(`Token use of ${folder ?? 'all projects'} (units ≈ Opus input tokens by price):`);
  for (const [d, u] of Object.entries(r.days)) console.log(`  ${d}  ${fmtUnits(u).padStart(8)}${pct(u)}`);
  console.log(`Today ${fmtUnits(r.today)}${pct(r.today)}, rolling 7 days ${fmtUnits(r.week)}${pct(r.week)}`);
  if (cap) console.log(`Caps: day ${cap.day ?? '-'}, week ${cap.week ?? '-'}  →  ${gate(folder!).line}`);
  return 0;
}
