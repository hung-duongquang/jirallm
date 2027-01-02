/**
 * Which model ramp work should run on (2026-12-21). Some plans give a model its own weekly allowance
 * (Fable) next to the all-models week; the status line's rate_limits leave it out, so on a day the shared
 * week was far behind pace the Fable allowance stood at 0-4% unused. Claude Code's own /usage screen shows
 * every bucket: `claude -p /usage` prints it without a model call (no tokens), and with no setting sources
 * and no session persistence it runs no hooks and leaves no transcript. The reading is cached for
 * SCREEN_MAX_AGE_MS so the watch and the timers' gate calls don't run claude each time.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noteFreeReset, weekElapsed } from './usage.js';

export type UsageScreen = { at: string; session?: number; week?: number; models: Record<string, number> };

export const SCREEN_MAX_AGE_MS = 15 * 60_000;
/** A model's own week counts as spare while it is this many points below 90% of an even pace. */
export const MODEL_SPARE_MARGIN = 10;

export const usageScreenFile = () => path.join(os.homedir(), '.config', 'jirallm', 'usage-screen.json');

/** The percentages on the /usage screen: "Current session", "Current week (all models)", "Current week (<model>)". */
export function parseUsageScreen(text: string, at = new Date().toISOString()): UsageScreen | undefined {
  const out: UsageScreen = { at, models: {} };
  for (const line of text.split(/\r?\n/)) {
    const session = /^\s*Current session:\s*(\d+(?:\.\d+)?)% used/i.exec(line);
    if (session) out.session = Number(session[1]);
    const week = /^\s*Current week \(([^)]+)\):\s*(\d+(?:\.\d+)?)% used/i.exec(line);
    if (!week) continue;
    const name = week[1]!.trim().toLowerCase();
    if (name === 'all models') out.week = Number(week[2]);
    else out.models[name.split(/\s+/)[0]!] = Number(week[2]);
  }
  return out.week === undefined && out.session === undefined && !Object.keys(out.models).length ? undefined : out;
}

function runScreen(): string {
  return execFileSync('claude', ['-p', '/usage', '--no-session-persistence', '--setting-sources', ''], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...process.env, MSYS_NO_PATHCONV: '1' },
  });
}

/** The /usage screen, from the cache while it is fresh, else read again. Never throws. */
export function readUsageScreen(opts: { now?: number; file?: string; run?: () => string; maxAgeMs?: number } = {}): UsageScreen | undefined {
  const now = opts.now ?? Date.now();
  const file = opts.file ?? usageScreenFile();
  let cached: UsageScreen | undefined;
  try {
    cached = JSON.parse(readFileSync(file, 'utf8')) as UsageScreen;
  } catch {
    cached = undefined;
  }
  if (cached && now - Date.parse(cached.at) < (opts.maxAgeMs ?? SCREEN_MAX_AGE_MS)) return cached;
  try {
    const fresh = parseUsageScreen((opts.run ?? runScreen)(), new Date(now).toISOString());
    if (!fresh) return cached;
    if (!opts.file) noteFreeReset(fresh.week, now);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(fresh));
    return fresh;
  } catch {
    return cached;
  }
}

export type ModelAdvice = { model?: string; line: string };

/**
 * With no model's own week spare, subagents used to start on Claude Code's default (Opus): 58% of the side
 * project's 1,937 subagents in 16 Dec-2 Jan never named a model and took 607M of its 802M subagent units, most
 * of it checks, judging and page reading (2027-01-02 audit). The line now names Sonnet and splits by task.
 * `model` stays unset, so callers that run their own work (review prep) keep Claude Code's default.
 */
export const ROUTINE_MODEL = 'sonnet';
const SPLIT = 'judging, scoring, fetching or reading pages on haiku; opus only for code and text that gets published';

/**
 * The model for ramp work: one whose own weekly allowance is spare (well below an even pace), Fable first,
 * else Sonnet for subagents (ROUTINE_MODEL). `weekResets` comes from the recorded limits (the buckets share the reset).
 */
export function modelAdvice(screen: UsageScreen | undefined, weekResets: string | undefined, now = Date.now()): ModelAdvice {
  if (!screen || !Object.keys(screen.models).length) return { line: `MODEL: ${ROUTINE_MODEL} (no per-model week on the /usage screen: subagents on ${ROUTINE_MODEL}, ${SPLIT})` };
  const resets = weekResets ? Date.parse(weekResets) : NaN;
  const elapsed = Number.isNaN(resets) ? undefined : weekElapsed(resets, now);
  const pace = elapsed === undefined ? undefined : 100 * elapsed * 0.9;
  const order = Object.keys(screen.models).sort((a, b) => (a === 'fable' ? -1 : b === 'fable' ? 1 : 0));
  const parts = order.map((m) => `${m} ${screen.models[m]}%`).join(', ');
  const paceText = pace === undefined ? 'pace unknown' : `${(100 * elapsed!).toFixed(0)}% of the week's working hours gone`;
  for (const m of order) {
    const used = screen.models[m]!;
    // Early in the week or over days off the pace is ~0, and Fable stood unused at 0% while subagents ran on the
    // shared week (2027-01-02): a model whose own week is nearly untouched counts as spare either way.
    if (pace !== undefined ? used <= Math.max(pace - MODEL_SPARE_MARGIN, MODEL_SPARE_MARGIN) : used < 50) {
      return { model: m, line: `MODEL: ${m} (its own week ${used}% used, ${paceText}: spare, so ramp work and subagents use ${m}; ${parts})` };
    }
  }
  return { line: `MODEL: ${ROUTINE_MODEL} (no model's own week is spare: ${parts}; ${paceText}; subagents on ${ROUTINE_MODEL}, ${SPLIT})` };
}
