/**
 * `watch --auto-close`: ends the Claude sessions not worth having open, so the user's terminals are
 * the ones that need them. Too many open sessions hid the one asking the user something (2026-12-10).
 * Closed: running sessions that are done or idle (quiet for DONE_AFTER) or only waiting on others
 * (quiet for WAITING_AFTER: a teammate may still answer in the thread). Never one in progress, one that
 * needs the user, or one asking a question. Closing loses nothing: its tickets, follows and deliveries
 * stay, news for it brings it back (a toast with Resume, a line at the next prompt).
 * The VS Code extension types /exit in the session's terminal, unless it is the one in front of the user.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runningBackgroundTasks } from '../../lib/backgroundTasks.js';
import { closeUri, extensionAvailable, installExtension, openUri } from '../../lib/vscodeExtension.js';
import { claudeSessions, type SessionOverview } from './sessions.js';

const MIN = 60_000;
export const DONE_AFTER_MS = 30 * MIN;
export const WAITING_AFTER_MS = 120 * MIN;
/** A handed-off session, its project gone to the new one, closes once quiet this long (and its background work ended). */
export const HANDED_OFF_AFTER_MS = 5 * MIN;
/** One /exit attempt per session per this long (it may have been the terminal in front, or busy). */
const RETRY_MS = 15 * MIN;
const STATE = '.watch.auto-close.json';

/** The sessions to close now, with why. */
export function sessionsToClose(sessions: SessionOverview[], now: number, opts: { doneAfterMs?: number; waitingAfterMs?: number; handedOff?: (id: string) => boolean } = {}): { session: SessionOverview; why: string }[] {
  const out: { session: SessionOverview; why: string }[] = [];
  for (const s of sessions) {
    // Handed off: the new session runs its project, so a pin or a question here no longer keeps it open.
    if (s.running && opts.handedOff?.(s.id)) {
      const quiet = now - Date.parse(s.lastActivity);
      // Quiet: its transcript (written all through a turn) shows no work; triage's 'working' is only a recent prompt.
      if (quiet >= HANDED_OFF_AFTER_MS) out.push({ session: s, why: `handed off, quiet ${Math.round(quiet / MIN)} min` });
      continue;
    }
    if (!s.running || s.asks || s.project) continue; // A pinned project stays open while it rests.
    const quiet = now - Date.parse(s.lastActivity);
    const v = s.triage.verdict;
    const after = v === 'done' || v === 'idle' ? (opts.doneAfterMs ?? DONE_AFTER_MS) : v === 'waiting' ? (opts.waitingAfterMs ?? WAITING_AFTER_MS) : Infinity;
    if (quiet >= after) out.push({ session: s, why: `${v}, quiet ${Math.round(quiet / MIN)} min` });
  }
  return out;
}

/** One watch round: asks VS Code to end the sessions to close; returns log lines. */
export function autoCloseSessions(outputDir: string, opts: { sessionsDir?: string; now?: number; open?: (uri: string) => void; background?: (id: string) => string[] } = {}): string[] {
  const now = opts.now ?? Date.now();
  const sessionsDir = opts.sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions');
  const stateFile = path.join(outputDir, STATE);
  let tried: Record<string, number> = {};
  try {
    tried = existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, number>) : {};
  } catch {
    tried = {};
  }
  const background = opts.background ?? ((id: string) => runningBackgroundTasks(id));
  // Background work still running: /exit would stop on Claude Code's "Background work is running" menu.
  const handedOff = (id: string) => existsSync(path.join(sessionsDir, `${id}.handedoff`));
  const due = sessionsToClose(claudeSessions(outputDir, 7, sessionsDir, now), now, { handedOff }).filter((c) => !(now - (tried[c.session.id] ?? 0) < RETRY_MS) && !background(c.session.id).length);
  if (!due.length) return [];
  if (!opts.open && (!extensionAvailable() || installExtension())) return [];
  const lines: string[] = [];
  for (const { session: s, why } of due) {
    (opts.open ?? openUri)(closeUri(s.id));
    tried[s.id] = now;
    lines.push(`closing "${s.title || s.id.slice(0, 8)}" (#${s.id.slice(0, 4)}; ${why})`);
  }
  for (const [id, at] of Object.entries(tried)) if (now - at > 24 * 60 * MIN) delete tried[id];
  writeFileSync(stateFile, JSON.stringify(tried));
  return lines;
}
