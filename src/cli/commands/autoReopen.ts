/**
 * `watch --auto-reopen`: reopens a closed Claude session by itself when news for it needs action, so
 * the user does not have to decide whether a "closed session with news" is worth opening (2026-12-11).
 * Worth it: CI failed, review threads waiting, changes requested, a new reply, comment or Slack tag.
 * Not worth it: merges and approvals (history; the session's ticket flow picks those up when it next runs).
 * The session starts with a prompt (WAKE_PROMPT) that has it handle the news: the prompt hook hands it
 * the changes. It still asks the user what needs them (a question reaches the phone), and `--auto-close`
 * ends it again once it is done or idle.
 * Guards: once per session per set of news, at most MAX_PER_ROUND per watch round, none while
 * MAX_RUNNING sessions already run, and one session per news line (two sessions following the same PR
 * do not both reopen for its failed CI).
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extensionAvailable, installExtension, openUri, resumeUri } from '../../lib/vscodeExtension.js';
import { isDayOff } from './dayOff.js';
import { AUTO_REOPEN_STATE, closedSessionNews, stampOf, type ClosedNews } from './closedSessions.js';
import { openJirallmWindow } from './resume.js';
import { sessionCwd } from './notify.js';
import { claudeSessions } from './sessions.js';
import { headroom, overBudget, readBudgets, workMs, type Headroom } from './usage.js';

/** News that needs the session to do something (an author push = re-review for a review session); merges and approvals are left out. */
export const ACTIONABLE = /\bCI failed\b|\bauthor pushed\b|\bawaiting\b|changes requested|CHANGES_REQUESTED|tagged you|\bnew repl(?:y|ies)\b|\bnew message about\b|\bnew comments?\b|\bnew issues?\b/i;
export const MAX_PER_ROUND = 2;
export const MAX_RUNNING = 8;
/** A session started this recently is not reopened: its first prompt is that news. */
export const JUST_STARTED_MS = 10 * 60_000;
const STATE = AUTO_REOPEN_STATE;
/** On the first run, news of the last few hours counts (what the user just saw listed); older stays quiet. */
const FIRST_RUN_LOOKBACK_MS = 12 * 3600_000;
/** A wake marker older than this is stale (the terminal never started). */
const WAKE_FRESH_MS = 3600_000;

/** The first prompt of a session jirallm reopened. No ticket keys: the prompt hook adds the changes. */
export const WAKE_PROMPT =
  'jirallm reopened this session by itself because news arrived that may need action (the changes come with this prompt). ' +
  'Handle what you can within your usual rules and ask me only what really needs me. If nothing needs doing, say so in one line.';

const wakeFile = (sessionsDir: string, id: string) => path.join(sessionsDir, `${id}.wake`);

/** The first prompt of a pinned project jirallm started for the workday. */
export const DAY_PROMPT =
  'jirallm started this pinned project for the workday. Check what came in since you last worked on it, plan today\'s work from the project\'s own plan, ' +
  'and carry on with it. Ask me only what really needs me.';

/**
 * Added to the first prompt whenever a pinned project is resumed: timers made with CronCreate or /loop live in
 * the session and are gone once it was closed (2026-12-21: the side-income session came back after VS Code
 * closed with none of its timers, and had to be told to set them up again).
 */
export const TIMERS_PROMPT =
  'This session was closed and resumed, so timers set up with CronCreate or /loop are gone. Check CronList, then set up again, once each, ' +
  'the timers HANDOFF.md or this conversation lists for this project, with their prompts and schedules as they were.';

/** The first prompt for resuming a session: the wake prompt, and for a pinned project TIMERS_PROMPT. */
export function resumePrompt(wake: string, pinned: boolean): string {
  return [pinned ? TIMERS_PROMPT : '', wake].filter(Boolean).join(' ');
}

/** Marks a session so its next `jirallm resume` starts with WAKE_PROMPT (DAY_PROMPT for a project's workday start). */
export function markWake(id: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions'), now = Date.now(), kind: 'news' | 'day' | 'nudge' = 'news'): void {
  writeFileSync(wakeFile(sessionsDir, id), `${kind === 'news' ? '' : `${kind} `}${new Date(now).toISOString()}`);
}

/** For `jirallm resume`: the first prompt of a session jirallm reopened, or '' (the marker is taken once). */
export function takeWakePrompt(id: string, sessionsDir: string, now = Date.now()): string {
  const f = wakeFile(sessionsDir, id);
  try {
    const fresh = now - statSync(f).mtimeMs < WAKE_FRESH_MS;
    const kind = readFileSync(f, 'utf8');
    unlinkSync(f);
    return fresh ? (kind.startsWith('day') ? DAY_PROMPT : kind.startsWith('nudge') ? NUDGE_PROMPT : WAKE_PROMPT) : '';
  } catch {
    return '';
  }
}

/** Whether this session was reopened by --auto-reopen (the marker is taken once). */
export function takeWake(id: string, sessionsDir: string, now = Date.now()): boolean {
  return !!takeWakePrompt(id, sessionsDir, now);
}

/** Workdays from DAY_FROM_HOUR to DAY_UNTIL_HOUR (local): a pinned project not yet worked on that day is started. */
export const DAY_FROM_HOUR = 7;
export const DAY_UNTIL_HOUR = 17;
const localDay = (t: Date) => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;

/**
 * The pinned projects to start for the workday (2026-12-16: the user had to come back to a long-running
 * project each morning and ask "what next"). One that ran today, or was started today, is left alone; so
 * is any outside workdays and work hours. Returns the ids to start (at most one per round) and the
 * updated record of days.
 */
export function projectsToStart(
  sessions: Array<{ id: string; project?: boolean; running: boolean; lastActivity: string; lastOpen?: boolean; cwd?: string }>,
  started: Record<string, string>,
  running: number,
  now: Date
): { ids: string[]; started: Record<string, string> } {
  const day = localDay(now);
  const next: Record<string, string> = {};
  const ids: string[] = [];
  const workday = now.getDay() >= 1 && now.getDay() <= 5 && now.getHours() >= DAY_FROM_HOUR && now.getHours() < DAY_UNTIL_HOUR;
  // One session per project folder: the newest with a conversation. A session that never had one cannot be
  // resumed, and one of the older sessions of a folder handed off since is not the project any more
  // (2026-12-21: the workday opened an empty side-income session of 18 Dec, not the one its timers ran in).
  const talked = (s: { lastActivity: string }) => Date.parse(s.lastActivity) > 0;
  const newest = new Map<string, { id: string; lastActivity: string }>();
  for (const s of sessions) {
    if (!s.project || !talked(s) || !s.cwd) continue;
    const key = s.cwd.replace(/\\/g, '/').toLowerCase();
    const n = newest.get(key);
    if (!n || s.lastActivity > n.lastActivity) newest.set(key, s);
  }
  const current = new Set([...newest.values()].map((s) => s.id));
  for (const s of sessions) {
    if (!s.project || !talked(s) || (s.cwd && !current.has(s.id))) continue;
    // Worked on today (open now, or active earlier today and ended since): its day has begun. One that was still
    // open when VS Code or the machine went down (its timers ran into the night) has not: it stopped unasked.
    if (s.running || (localDay(new Date(s.lastActivity)) === day && !s.lastOpen)) next[s.id] = day;
    else if (started[s.id]) next[s.id] = started[s.id]!;
    if (next[s.id] === day || !workday || ids.length || running >= MAX_RUNNING) continue;
    ids.push(s.id);
    next[s.id] = day;
  }
  return { ids, started: next };
}

/** The closed sessions to reopen now, with the news that decides it. */
export function sessionsToReopen(news: ClosedNews[], opened: Record<string, string>, running: number): { news: ClosedNews; lines: string[] }[] {
  if (running >= MAX_RUNNING) return [];
  const out: { news: ClosedNews; lines: string[] }[] = [];
  const claimed = new Set<string>();
  for (const n of news) {
    const lines = n.lines.filter((l) => ACTIONABLE.test(l) && !claimed.has(l));
    if (!lines.length || !n.cwd) continue;
    lines.forEach((l) => claimed.add(l));
    if (opened[n.id] === lines.join('\n')) continue;
    out.push({ news: n, lines });
    if (out.length >= Math.min(MAX_PER_ROUND, MAX_RUNNING - running)) break;
  }
  return out;
}

/** One watch round: reopens the sessions whose news needs action; returns log lines. */
export function autoReopenSessions(
  outputDir: string,
  opts: { sessionsDir?: string; now?: number; open?: (id: string, cwd: string, title: string) => void; overBudget?: (cwd: string) => string } = {}
): string[] {
  const now = opts.now ?? Date.now();
  const sessionsDir = opts.sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions');
  const stateFile = path.join(outputDir, STATE);
  let state: { since?: string; opened?: Record<string, string>; days?: Record<string, string>; held?: Record<string, string> } = {};
  try {
    state = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as typeof state) : {};
  } catch {
    state = {};
  }
  const since = state.since ?? stampOf(now - FIRST_RUN_LOOKBACK_MS);
  const opened = state.opened ?? {};
  const sessions = claudeSessions(outputDir, 7, sessionsDir, now);
  const running = sessions.filter((s) => s.running).length;
  // A session started minutes ago (the triage just opened it on a tag) has that news in its first prompt:
  // reopening it typed a second prompt into it (2026-12-17, #2456).
  const startedLately = (id: string) => {
    try {
      return now - statSync(path.join(sessionsDir, `${id}.start`)).mtimeMs < JUST_STARTED_MS;
    } catch {
      return false;
    }
  };
  // A pinned project over its token caps (`jirallm pin --budget-day/--budget-week`) is not started by
  // jirallm: news and its workday wait (2026-12-17: a side project used most of the limit the day job shares).
  // Logged once a day per project. Ticket sessions are never held back.
  const lines: string[] = [];
  const over = opts.overBudget ?? ((cwd: string) => overBudget(cwd, { now }));
  const held: Record<string, string> = {};
  const today = localDay(new Date(now));
  const projects = new Set(sessions.filter((s) => s.project).map((s) => s.id));
  const holds = (id: string, title: string, cwd: string) => {
    if (!projects.has(id)) return false;
    const why = over(cwd || sessionCwd(id, sessionsDir));
    if (!why) return false;
    if (state.held?.[id] !== today) lines.push(`holding project "${title}" (#${id.slice(0, 4)}): over its token budget (${why})`);
    held[id] = today;
    return true;
  };
  // A review-prep session waits for working hours: its news (an author's push, a comment) keeps until morning.
  const offHours = workMs(now, now + 60_000) === 0;
  // A day off: news only for pinned projects; the rest keeps until the next workday.
  const dayOff = isDayOff(now);
  const news = closedSessionNews(outputDir, sessionsDir, now, since).filter((n) => !(dayOff && !projects.has(n.id)) && !startedLately(n.id) && !holds(n.id, n.title, n.cwd) && !(offHours && /^Review prep:/.test(n.title)));
  // A session whose news is gone (it ran, or the news was handed over) may be reopened for new news.
  const withNews = new Set(news.map((n) => n.id));
  for (const id of Object.keys(opened)) if (!withNews.has(id)) delete opened[id];
  const due = sessionsToReopen(news, opened, running);
  const open = opts.open ?? defaultOpen();
  for (const { news: n, lines: why } of due) {
    markWake(n.id, sessionsDir, now);
    open(n.id, n.cwd, n.title);
    opened[n.id] = why.join('\n');
    lines.push(`reopening "${n.title}" (#${n.id.slice(0, 4)}): ${why.slice(0, 2).join('; ')}`);
  }
  // A pinned project starts its workday by itself (after the news above, which may already have opened it).
  const reopened = new Set(due.map((d) => d.news.id));
  const day = projectsToStart(
    sessions
      .filter((s) => !held[s.id] && !(s.project && !reopened.has(s.id) && !s.running && holds(s.id, s.title, '')))
      .map((s) => ({ ...s, running: s.running || reopened.has(s.id), cwd: s.project ? sessionCwd(s.id, sessionsDir) : undefined })),
    state.days ?? {},
    running + due.length,
    new Date(now)
  );
  for (const id of day.ids) {
    const s = sessions.find((x) => x.id === id)!;
    const cwd = sessionCwd(id, sessionsDir);
    if (!cwd) continue;
    markWake(id, sessionsDir, now, 'day');
    open(id, cwd, s.title);
    lines.push(`starting the workday of project "${s.title}" (#${id.slice(0, 4)})`);
  }
  writeFileSync(stateFile, JSON.stringify({ since, opened, days: day.started, held }, null, 2));
  return lines;
}

/** Overdrive behind this share of its needed rate: the pinned project is woken up. */
export const NUDGE_BEHIND = 0.8;
/**
 * On pace but quiet: a session that ended its turn with nothing running still averaged 2%/h over the last hour, so
 * no nudge came while it sat idle (2026-12-25 17:46). Quiet this long and under this multiple of the target, it is
 * nudged too.
 */
export const NUDGE_IDLE_MS = 10 * 60_000;
export const NUDGE_AHEAD = 2;
/** At most one nudge per project in this time. */
export const NUDGE_EVERY_MS = 15 * 60_000;
/** A session busy in the last minutes is working: no nudge. */
export const NUDGE_QUIET_MS = 5 * 60_000;

/** The prompt that wakes a pinned project while overdrive is behind pace. */
export const NUDGE_PROMPT =
  'Overdrive is on and the account is behind its pace. Run `jirallm usage --gate`, then pick the most valuable items from this project\'s own plan and backlog and start them now, ' +
  'with as many agents at once as its agents hint says, each in the background (run_in_background, or several Agent calls in one message), starting a new one whenever one finishes. Spare budget in overdrive is reason enough to work on parked or deferred items; keep the project\'s own checks. Ask me only what really needs me.';

/**
 * A pinned project under overdrive that went quiet is woken up (2026-12-24: the side-income session decided
 * "nothing is due" round after round while overdrive needed 3.6%/h and the account ran 0.9%/h; the user asked
 * jirallm to restart it). A running session gets a change notice for itself; a closed one is resumed.
 */
export function nudgeIdleProjects(
  outputDir: string,
  opts: { sessionsDir?: string; now?: number; open?: (id: string, cwd: string, title: string) => void; level?: (folder: string) => Headroom; budgets?: string; sessions?: ReturnType<typeof claudeSessions>; workSize?: (id: string) => number } = {}
): string[] {
  const now = opts.now ?? Date.now();
  const sessionsDir = opts.sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions');
  const stateFile = path.join(outputDir, '.overdrive-nudge.json');
  let state: Record<string, string>;
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, string>;
  } catch {
    state = {};
  }
  const level = opts.level ?? ((folder: string) => headroom(folder, { now }));
  const key = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const lines: string[] = [];
  let sessions = opts.sessions;
  // The project is the session that does the work: its transcript with its agents' is by far the largest. A one-off
  // task in the folder resumed later started newer and took every nudge (2026-12-26: "Bike sale listing", 9 MB, over
  // the 400 MB handoff session).
  const workSize = (id: string) => opts.workSize?.(id) ?? transcriptBytes(id, sessionCwd(id, sessionsDir) || '');
  const startedAt = (id: string) => {
    try {
      return statSync(path.join(sessionsDir, `${id}.start`)).mtimeMs;
    } catch {
      return 0;
    }
  };
  for (const cap of Object.values(readBudgets(opts.budgets).caps)) {
    if (!cap.pace || !cap.folder) continue;
    if (now - Date.parse(state[key(cap.folder)] ?? '') < NUDGE_EVERY_MS) continue;
    const h = level(cap.folder);
    // No last-hour reading (the machine was off: 2026-12-24 21:00, nothing came back after a 6-hour shutdown) counts as 0.
    const burn = h.burn ?? 0;
    if (h.level !== 'overdrive' || !h.target || burn >= h.target * NUDGE_AHEAD) continue;
    const behind = burn < h.target * NUDGE_BEHIND;
    sessions ??= claudeSessions(outputDir, 7, sessionsDir, now);
    const mine = sessions
      // A session that handed off is not the project any more: its successor is.
      .filter((s) => s.project && Date.parse(s.lastActivity) > 0 && !existsSync(path.join(sessionsDir, `${s.id}.handedoff`)) && key(sessionCwd(s.id, sessionsDir) || '') === key(cap.folder!))
      // The newest started: the handoff chain starts each successor afresh; an older side session of the folder
      // (a one-off task such as a sale listing) is not the project (2026-12-24: the nudge went to "Bike sale listing").
      .sort((a, b) => Number(b.running) - Number(a.running) || bigger(workSize(b.id), workSize(a.id)) || startedAt(b.id) - startedAt(a.id) || b.lastActivity.localeCompare(a.lastActivity))[0];
    // A running session gets the notice even while busy: busy with one agent at a time was the slow case (2026-12-24
    // night). Only a closed one waits for its quiet time, so a session ending its turn is not resumed twice.
    if (!mine || (!mine.running && now - Date.parse(mine.lastActivity) < NUDGE_QUIET_MS)) continue;
    if (!behind && now - Date.parse(mine.lastActivity) < NUDGE_IDLE_MS) continue;
    const why = `overdrive ${behind ? 'behind pace' : 'idle'} (last hour ${h.burn === undefined ? 'no reading' : `${burn.toFixed(1)}%/h`}, needs ${h.target.toFixed(1)}%/h)`;
    if (mine.running) {
      try {
        appendFileSync(path.join(outputDir, 'CHANGES.md'), `\n## ${stampOf(now)}\n\n- session/${mine.id}: ${why}, quiet ${Math.round((now - Date.parse(mine.lastActivity)) / 60_000)} min. ${NUDGE_PROMPT}\n`);
      } catch {
        continue;
      }
      lines.push(`nudging project "${mine.title}" (#${mine.id.slice(0, 4)}): ${why}`);
    } else {
      markWake(mine.id, sessionsDir, now, 'nudge');
      (opts.open ?? defaultOpen())(mine.id, sessionCwd(mine.id, sessionsDir), mine.title);
      lines.push(`resuming project "${mine.title}" (#${mine.id.slice(0, 4)}): ${why}`);
    }
    state[key(cap.folder)] = new Date(now).toISOString();
  }
  if (lines.length) writeFileSync(stateFile, JSON.stringify(state, null, 2));
  return lines;
}

/** A VS Code terminal through the extension, else a terminal window. */
function defaultOpen(): (id: string, cwd: string, title: string) => void {
  const vscode = process.platform === 'win32' && extensionAvailable() && !installExtension();
  return vscode ? (id, cwd, title) => openUri(resumeUri(id, cwd, title)) : (id, cwd, title) => openJirallmWindow(['resume', id], cwd, `claude: ${title.slice(0, 40)}`);
}

/** 1 or -1 when one is over 3 times the other, else 0 (sizes alike: the newest started decides). */
function bigger(b: number, a: number): number {
  return b > a * 3 ? 1 : a > b * 3 ? -1 : 0;
}

/** Bytes of a session's transcript and its agents' transcripts. */
export function transcriptBytes(id: string, cwd: string, root = path.join(os.homedir(), '.claude', 'projects')): number {
  if (!cwd) return 0;
  const dir = path.join(root, cwd.replace(/[^A-Za-z0-9]/g, '-'));
  let n = 0;
  try {
    n += statSync(path.join(dir, `${id}.jsonl`)).size;
  } catch {
    return 0;
  }
  try {
    const sub = path.join(dir, id, 'subagents');
    for (const f of readdirSync(sub)) n += statSync(path.join(sub, f)).size;
  } catch {
    // No agents.
  }
  return n;
}
