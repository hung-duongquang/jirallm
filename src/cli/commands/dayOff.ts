/**
 * `jirallm dayoff`: days the user does not work (2026-12-29: a day off counted as a workday, so the budget kept
 * room for a day job that did nothing, and review prep and the Slack triage had to be stopped by hand). On such
 * a day the budget counts no working hours (usage.ts), and the watch starts no review prep, no Slack triage and
 * no work session; pinned projects go on as usual. A day ends by itself at midnight.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** JIRALLM_DAYS_OFF_FILE: another file ('' = no days off, for tests). */
export const daysOffFile = () => process.env.JIRALLM_DAYS_OFF_FILE ?? path.join(os.homedir(), '.config', 'jirallm', 'days-off.json');

/** A time's local date, YYYY-MM-DD. */
export const localDate = (t: number): string => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function readDaysOff(file = daysOffFile()): string[] {
  try {
    const days = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(days) ? days.filter((d): d is string => typeof d === 'string') : [];
  } catch {
    return [];
  }
}

/** Whether the local day of `t` is a day off. */
export const isDayOff = (t = Date.now(), days = readDaysOff()): boolean => days.includes(localDate(t));

/** "today", "tomorrow" or YYYY-MM-DD (a real date, not past) as YYYY-MM-DD. */
export function parseDay(text: string, now = Date.now()): string {
  const word = text.trim().toLowerCase();
  if (word === 'today') return localDate(now);
  if (word === 'tomorrow') return localDate(new Date(now).setDate(new Date(now).getDate() + 1));
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(word);
  const day = m ? localDate(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime()) : '';
  if (!day || day !== word) throw new Error(`Not a date: ${text} (use today, tomorrow or YYYY-MM-DD)`);
  if (day < localDate(now)) throw new Error(`${day} is in the past`);
  return day;
}

/** Adds or removes days; past ones are dropped. Returns the days kept. */
export function setDaysOff(days: string[], on: boolean, opts: { now?: number; file?: string } = {}): string[] {
  const file = opts.file ?? daysOffFile();
  const today = localDate(opts.now ?? Date.now());
  const old = readDaysOff(file).filter((d) => d >= today);
  const next = on ? [...new Set([...old, ...days])].sort() : old.filter((d) => !days.includes(d));
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(next));
  return next;
}

/** `jirallm dayoff [days...]`: today without arguments. */
export function runDayOff(days: string[], opts: { cancel?: boolean; list?: boolean; now?: number; file?: string } = {}): string {
  const now = opts.now ?? Date.now();
  const show = (l: string[]) => (l.length ? `Days off: ${l.join(', ')}` : 'No days off set');
  if (opts.list) return show(readDaysOff(opts.file).filter((d) => d >= localDate(now)));
  const kept = setDaysOff((days.length ? days : ['today']).map((d) => parseDay(d, now)), !opts.cancel, { now, file: opts.file });
  return opts.cancel
    ? show(kept)
    : `${show(kept)}. On these days the budget counts no working hours, and the watch starts no review prep, Slack triage or work sessions; pinned projects go on. Work sessions already open stay open.`;
}
