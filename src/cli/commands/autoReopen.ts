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
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extensionAvailable, installExtension, openUri, resumeUri } from '../../lib/vscodeExtension.js';
import { AUTO_REOPEN_STATE, closedSessionNews, stampOf, type ClosedNews } from './closedSessions.js';
import { openJirallmWindow } from './resume.js';
import { claudeSessions } from './sessions.js';

/** News that needs the session to do something (an author push = re-review for a review session); merges and approvals are left out. */
export const ACTIONABLE = /\bCI failed\b|\bauthor pushed\b|\bawaiting\b|changes requested|CHANGES_REQUESTED|tagged you|\bnew repl(?:y|ies)\b|\bnew message about\b|\bnew comments?\b/i;
export const MAX_PER_ROUND = 2;
export const MAX_RUNNING = 8;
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

/** Marks a session so its next `jirallm resume` starts with WAKE_PROMPT. */
export function markWake(id: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions'), now = Date.now()): void {
  writeFileSync(wakeFile(sessionsDir, id), new Date(now).toISOString());
}

/** For `jirallm resume`: whether this session was reopened by --auto-reopen (the marker is taken once). */
export function takeWake(id: string, sessionsDir: string, now = Date.now()): boolean {
  const f = wakeFile(sessionsDir, id);
  try {
    const fresh = now - statSync(f).mtimeMs < WAKE_FRESH_MS;
    unlinkSync(f);
    return fresh;
  } catch {
    return false;
  }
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
export function autoReopenSessions(outputDir: string, opts: { sessionsDir?: string; now?: number; open?: (id: string, cwd: string, title: string) => void } = {}): string[] {
  const now = opts.now ?? Date.now();
  const sessionsDir = opts.sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions');
  const stateFile = path.join(outputDir, STATE);
  let state: { since?: string; opened?: Record<string, string> } = {};
  try {
    state = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as typeof state) : {};
  } catch {
    state = {};
  }
  const since = state.since ?? stampOf(now - FIRST_RUN_LOOKBACK_MS);
  const opened = state.opened ?? {};
  const running = claudeSessions(outputDir, 7, sessionsDir, now).filter((s) => s.running).length;
  const news = closedSessionNews(outputDir, sessionsDir, now, since);
  // A session whose news is gone (it ran, or the news was handed over) may be reopened for new news.
  const withNews = new Set(news.map((n) => n.id));
  for (const id of Object.keys(opened)) if (!withNews.has(id)) delete opened[id];
  const due = sessionsToReopen(news, opened, running);
  const open = opts.open ?? defaultOpen();
  const lines: string[] = [];
  for (const { news: n, lines: why } of due) {
    markWake(n.id, sessionsDir, now);
    open(n.id, n.cwd, n.title);
    opened[n.id] = why.join('\n');
    lines.push(`reopening "${n.title}" (#${n.id.slice(0, 4)}): ${why.slice(0, 2).join('; ')}`);
  }
  writeFileSync(stateFile, JSON.stringify({ since, opened }, null, 2));
  return lines;
}

/** A VS Code terminal through the extension, else a terminal window. */
function defaultOpen(): (id: string, cwd: string, title: string) => void {
  const vscode = process.platform === 'win32' && extensionAvailable() && !installExtension();
  return vscode ? (id, cwd, title) => openUri(resumeUri(id, cwd, title)) : (id, cwd, title) => openJirallmWindow(['resume', id], cwd, `claude: ${title.slice(0, 40)}`);
}
