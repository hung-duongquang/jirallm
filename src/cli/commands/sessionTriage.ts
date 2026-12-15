/**
 * Which Claude sessions are worth having open: one verdict per session, with the reason, from what
 * jirallm already knows (the tickets' status in their export, the PRs `watch` follows, changes not yet
 * handed over, the last prompt). Closing a session loses nothing: its tickets, follows and delivery log
 * stay, and `watch --closed-sessions` brings news for it back (a toast, and a line at the next prompt).
 * So only sessions with something to do now need to be open.
 */
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { frontmatter } from './watch.js';

export type Verdict = 'act' | 'working' | 'waiting' | 'done' | 'idle';
export type Triage = { verdict: Verdict; why: string };

/** Verdicts whose sessions are worth (re)opening; the others can stay closed. */
export const KEEP: ReadonlySet<Verdict> = new Set(['act', 'working']);

export const VERDICT_LABEL: Record<Verdict, string> = {
  act: 'needs you',
  working: 'in progress',
  waiting: 'waiting on others: can close',
  done: 'done: close',
  idle: 'idle: close',
};

const DONE = /resolved|done|closed|released|ready for release|gesloten|afgerond|opgeleverd|cancel/i;
/** The ticket is in someone else's hands: a reviewer, a tester, the release. */
const OTHERS = /review|test|qa|ready for release|accept/i;
const TICKET = /^[A-Z][A-Z0-9]+-\d+$/;
const HOUR = 3600_000;
/** Waiting tickets with no prompt for this long: the session is only waiting too. */
const WAITING_AFTER_MS = 3 * HOUR;
/** No prompt for this long, nothing to do: idle. */
const IDLE_AFTER_MS = 2 * 24 * HOUR;
/** A session without tickets with no prompt for this long (overnight): idle, so a resume next morning leaves it closed. */
const IDLE_NO_TICKET_MS = 12 * HOUR;

export type PrSignal = { number: number; key?: string; reviewing?: boolean; failed?: string[]; awaiting?: number; reviews?: Record<string, string>; state?: string };

export type TriageInput = {
  keys: string[];
  /** Status per ticket key, from its export ('' when not exported). */
  status: Record<string, string>;
  /** PRs of the session's tickets (or that it follows), as `watch` last saw them. */
  prs: PrSignal[];
  /** Changes to its tickets not handed to it yet. */
  waiting: number;
  /** Its last prompt (ms), 0 when unknown. */
  lastPrompt: number;
  now: number;
  /** The question its last answer ended on, while the user has not written in it since. */
  asks?: string;
  /** Its last answer said it is finished ("You can close this session", `<id>.finished` from the Stop hook). */
  finished?: boolean;
};

/** The session has tickets, all of them done (resolved, released, …), and none of their PRs is open. */
function allDone(tickets: string[], status: Record<string, string>, openPrs: PrSignal[]): boolean {
  return tickets.length > 0 && tickets.every((k) => DONE.test(status[k] ?? '')) && openPrs.length === 0;
}

/** For the closed-sessions news: every ticket of the session done and no PR of them open, as the export and `watch` last saw. */
export function sessionDone(outputDir: string, keys: string[]): boolean {
  const tickets = keys.filter((k) => TICKET.test(k));
  const status = Object.fromEntries(tickets.map((k) => [k, exportedStatus(outputDir, k)]));
  return allDone(tickets, status, sessionPrs(outputDir, keys).filter((p) => !p.state || p.state === 'OPEN'));
}

const ago = (ms: number) => (ms >= 48 * HOUR ? `${Math.round(ms / (24 * HOUR))} days` : ms >= HOUR ? `${Math.round(ms / HOUR)} h` : `${Math.max(1, Math.round(ms / 60_000))} min`);

/** The verdict for one session, most pressing first: something to act on, then done, idle, waiting, working. */
export function triage(t: TriageInput): Triage {
  const tickets = t.keys.filter((k) => TICKET.test(k));
  const open = t.prs.filter((p) => !p.state || p.state === 'OPEN');
  const states = tickets.map((k) => `${k} ${t.status[k] || '?'}`).join(', ');
  // It asked the user something and waits: that comes first, whatever its tickets.
  if (t.asks) return { verdict: 'act', why: `asks: ${t.asks}` };
  // Every ticket done and no PR open: news still unseen there (CI of a merged PR, an old tag) is history.
  if (allDone(tickets, t.status, open)) {
    return { verdict: 'done', why: `${states}${t.waiting ? `; ${t.waiting} old change(s) not seen` : ''}` };
  }
  const act: string[] = [];
  if (t.waiting) act.push(`${t.waiting} change(s) not seen yet`);
  for (const p of open) {
    const label = `PR #${p.number}${p.key ? ` (${p.key})` : ''}`;
    if (!p.reviewing && p.failed?.length) act.push(`${label}: CI failed`);
    if (p.awaiting) act.push(`${label}: ${p.awaiting} thread(s) waiting for your reply`);
    if (!p.reviewing && Object.values(p.reviews ?? {}).some((r) => r.startsWith('CHANGES_REQUESTED'))) act.push(`${label}: changes requested`);
  }
  if (act.length) return { verdict: 'act', why: act.join('; ') };
  // It told the user it is finished: news (above) brings it back, but it has no work left on its own (2026-12-15:
  // a Slack-tag session that said so came back in Get back to work as 'in progress').
  if (t.finished) return { verdict: 'done', why: 'said it is finished' };
  const idleFor = t.lastPrompt ? t.now - t.lastPrompt : Infinity;
  if (!tickets.length) {
    return idleFor >= IDLE_NO_TICKET_MS
      ? { verdict: 'idle', why: `no ticket, last prompt ${ago(idleFor)} ago` }
      : { verdict: 'working', why: `no ticket, last prompt ${ago(idleFor)} ago` };
  }
  if (idleFor >= IDLE_AFTER_MS) return { verdict: 'idle', why: `${states}; last prompt ${ago(idleFor)} ago` };
  // A ticket only mentioned in passing is never exported (status unknown): judge by the ones that are.
  const known = tickets.filter((k) => t.status[k]);
  const withOthers = known.length > 0 && known.every((k) => DONE.test(t.status[k]) || OTHERS.test(t.status[k]));
  if (withOthers && idleFor >= WAITING_AFTER_MS) return { verdict: 'waiting', why: `${states}; news reopens it` };
  return { verdict: 'working', why: `${states}; last prompt ${ago(idleFor)} ago` };
}

const readJson = <T>(file: string): T | undefined => {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as T) : undefined;
  } catch {
    return undefined;
  }
};

/** The status of a ticket in its local export, '' when not exported. */
export function exportedStatus(outputDir: string, key: string): string {
  try {
    return frontmatter(readFileSync(path.join(outputDir, key.toLowerCase(), 'task.md'), 'utf8')).status ?? '';
  } catch {
    return '';
  }
}

/** The PRs `watch` last saw (its own repo, other repos), for the session's tickets and followed PRs. */
export function sessionPrs(outputDir: string, keys: string[]): PrSignal[] {
  const tickets = new Set(keys.filter((k) => TICKET.test(k)));
  const followed = new Set(keys.map((k) => k.toLowerCase()));
  const local = readJson<{ meta?: { repo?: string }; prs?: Record<string, PrSignal> }>(path.join(outputDir, '.prs.json'));
  const repo = local?.meta?.repo?.toLowerCase();
  const other = readJson<Record<string, PrSignal>>(path.join(outputDir, '.repo-prs.json')) ?? {};
  const out: PrSignal[] = [];
  for (const [n, p] of Object.entries(local?.prs ?? {})) {
    if ((p.key && tickets.has(p.key)) || followed.has(`pr/${n}`) || (repo && followed.has(`pr/${repo}/${n}`))) out.push({ ...p, number: Number(n) });
  }
  for (const [item, p] of Object.entries(other)) if ((p.key && tickets.has(p.key)) || followed.has(item.toLowerCase())) out.push(p);
  return out;
}

/** The session's last prompt (its `<id>.last` stamp), 0 when unknown. */
export function lastPromptOf(id: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): number {
  try {
    return Date.parse(readFileSync(path.join(sessionsDir, `${id}.last`), 'utf8').trim()) || 0;
  } catch {
    return 0;
  }
}

/** The session's pending question (`<id>.asks`, from the Stop hook). */
function asksText(id: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): string | undefined {
  return readJson<{ text?: string }>(path.join(sessionsDir, `${id}.asks`))?.text || undefined;
}

export function sessionTriage(outputDir: string, id: string, keys: string[], waiting: number, sessionsDir?: string, now = Date.now()): Triage {
  const tickets = keys.filter((k) => TICKET.test(k));
  return triage({
    keys,
    status: Object.fromEntries(tickets.map((k) => [k, exportedStatus(outputDir, k)])),
    prs: sessionPrs(outputDir, keys),
    waiting,
    lastPrompt: lastPromptOf(id, sessionsDir),
    now,
    asks: asksText(id, sessionsDir),
    finished: existsSync(path.join(sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions'), `${id}.finished`)),
  });
}
