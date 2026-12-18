import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isRunning } from './resume.js';
import { OTHER_ITEM, pendingCounts, readAck, readDeliveries, WATCH_AT_MARKER } from './watch.js';
import { recordRateLimits } from './usage.js';
import { kickStaleWatch } from './watchTask.js';

export type StatusLineOptions = { outputDir?: string };

/** A watch run older than this means the scheduled task stopped (it normally runs every 1–15 minutes). */
const STALE_MINUTES = 20;
const SESSION_ID = /^[\w-]{1,100}$/;
const hhmm = (ms: number) => new Date(ms).toLocaleTimeString('sv-SE').slice(0, 5);

/**
 * What the session follows: the ticket keys its prompts named (`<id>.keys`) and the Slack threads
 * they linked (`<id>.follow`, "slack/<channel>-<ts>"), both kept by the plugin's prompt hook.
 */
export function sessionKeys(session: string | undefined, dir = path.join(os.tmpdir(), 'jirallm-sessions')): string[] {
  if (!session || !SESSION_ID.test(session)) return [];
  const read = (file: string) => {
    try {
      return readFileSync(path.join(dir, file), 'utf-8').split('\n').map((k) => k.trim()).filter(Boolean);
    } catch {
      return [];
    }
  };
  return [...read(`${session}.keys`), ...read(`${session}.follow`)];
}

/** Running sessions other than `self` with a question to the user pending (`<id>.asks`), oldest question first. */
export function askingSessions(self: string | undefined, dir = path.join(os.tmpdir(), 'jirallm-sessions')): string[] {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.asks'));
  } catch {
    return [];
  }
  const out: { id: string; at: string }[] = [];
  for (const f of files) {
    const id = f.slice(0, -'.asks'.length);
    if (id === self || !SESSION_ID.test(id) || !isRunning(id, dir)) continue;
    try {
      out.push({ id, at: (JSON.parse(readFileSync(path.join(dir, f), 'utf-8')) as { at?: string }).at ?? '' });
    } catch {
      // A half-written file: next time.
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).map((a) => a.id);
}

/** "📥 #3 11:30 PR #12 → ✓ read 11:31" for the last delivery to the session, or ''. */
function lastDelivery(outputDir: string, session: string): string {
  const log = readDeliveries(outputDir, session);
  const last = log[log.length - 1];
  if (!last) return '';
  const names = last.items.filter((i) => i !== OTHER_ITEM).map((i) => (i.startsWith('slack/') ? 'Slack' : i.startsWith('confluence/') ? 'Confluence' : i.replace(/^PR (#\d+) \([^)]*\)$/, 'PR $1')));
  const what = names.length ? names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : '') : 'other tickets';
  const ack = readAck(outputDir, session);
  const read = ack && ack.n >= last.n ? `✓ read ${hhmm(Date.parse(ack.at))}` : '⏳ not read yet';
  return `📥 #${last.n} ${hhmm(Date.parse(last.at))} ${what} → ${read}`;
}

/**
 * One status-line segment for Claude Code: whether the scheduled `watch` is alive (time of its last
 * run, or how long it has been idle), the last change report handed to this session and whether a
 * Claude turn has read it, changes to the session's tickets still waiting, and other tickets' changes.
 * Empty when the workspace has no export directory.
 */
export function statusLine(outputDir: string, session: string | undefined, now = Date.now(), keys = sessionKeys(session), asking: string[] = []): string {
  if (!existsSync(outputDir)) return '';
  const marker = path.join(outputDir, WATCH_AT_MARKER);
  const [iso, ...rest] = existsSync(marker) ? readFileSync(marker, 'utf-8').trim().split(' ') : [];
  const at = iso ? Date.parse(iso) : NaN;
  let watch: string;
  if (Number.isNaN(at)) watch = 'jirallm ⚠ watch not running';
  else {
    const minutes = Math.floor((now - at) / 60_000);
    const errors = rest.length ? ` ⚠ ${rest.join(' ')}` : '';
    watch =
      minutes > STALE_MINUTES
        ? `jirallm ⚠ watch idle ${minutes < 120 ? `${minutes}m` : `${Math.floor(minutes / 60)}h`}`
        : `jirallm ✓ ${hhmm(at)}${errors}`;
  }
  const parts = [watch];
  // Other sessions blocked on a question to the user come first: Claude waits there (Ctrl+P "term <tag>").
  if (asking.length) parts.unshift(`❓ ${asking.length} ask${asking.length === 1 ? 's' : ''} you: ${asking.map((id) => `#${id.slice(0, 4)}`).join(' ')}`);
  try {
    const id = session && SESSION_ID.test(session) ? session : undefined;
    const delivered = id ? lastDelivery(outputDir, id) : '';
    const { waiting, others } = pendingCounts(outputDir, id, keys);
    if (delivered) parts.push(delivered);
    if (waiting) parts.push(`⏳ ${waiting} waiting for Claude`);
    if (others) parts.push(`+${others} other`);
    if (!delivered && !waiting && !others) parts.push('Claude up to date');
  } catch {
    // A status line never fails.
  }
  return parts.join(' · ');
}

/** `jirallm status-line`: reads Claude Code's status-line JSON on stdin (session id, project dir) and prints the segment. */
export function runStatusLine(opts: StatusLineOptions): void {
  let input: { session_id?: string; workspace?: { project_dir?: string }; cwd?: string; rate_limits?: Parameters<typeof recordRateLimits>[0] } = {};
  try {
    if (!process.stdin.isTTY) input = JSON.parse(readFileSync(0, 'utf-8') || '{}');
  } catch {
    // No or bad stdin: use the current directory.
  }
  // The account's real limits, for the pace gate of pinned projects (`jirallm usage`).
  try {
    recordRateLimits(input.rate_limits);
  } catch {
    // A status line never fails on this.
  }
  const project = input.workspace?.project_dir ?? input.cwd ?? process.cwd();
  const outputDir = opts.outputDir ?? path.join(project, 'jira-export');
  // A watch stuck since a sleep is started again from here: the status line runs in every open session.
  const kicked = kickStaleWatch(outputDir);
  const line = statusLine(outputDir, input.session_id, Date.now(), sessionKeys(input.session_id), askingSessions(input.session_id)) + (kicked ? ' (restarting the watch)' : '');
  if (line) console.log(line);
}
