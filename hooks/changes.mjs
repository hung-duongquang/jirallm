// Shared by the jirallm plugin hooks: run the CLI, read this session's unseen changes, and turn
// them into a one-line message the user sees in Claude Code (so they know Claude got them).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const projectDir = process.env.CLAUDE_PROJECT_DIR || process.cwd();

/** The workspace a project folder (`jirallm pin --folder`, marker .jirallm-project) belongs to, or ''. */
export function projectWorkspace(dir) {
  try {
    const workspace = JSON.parse(readFileSync(path.join(dir, '.jirallm-project'), 'utf8')).workspace;
    return typeof workspace === 'string' && workspace ? path.resolve(workspace) : '';
  } catch {
    return '';
  }
}

/**
 * Set when this session runs in a project folder: work that is no Jira ticket, kept out of the workspace.
 * Its export and watch are the workspace's; it hears only what it follows (no other tickets' names).
 */
export const projectFolder = existsSync(path.join(projectDir, 'jira-export')) ? '' : projectWorkspace(projectDir);
export const outputDir = path.join(projectFolder || projectDir, 'jira-export');
const changesFile = path.join(outputDir, 'CHANGES.md');
const SESSION_ID = /^[\w-]{1,100}$/;

// On Windows the global command is a .cmd/.ps1 shim, which needs a shell; pass one quoted string there.
export function jirallm(args, timeout) {
  const r =
    process.platform === 'win32'
      ? spawnSync(['jirallm', ...args].map((a) => (/[\s"&|<>^]/.test(a) ? `"${a}"` : a)).join(' '), { encoding: 'utf8', shell: true, timeout, windowsHide: true })
      : spawnSync('jirallm', args, { encoding: 'utf8', timeout });
  return r.status === 0 ? r.stdout.trim() : '';
}

/** Starts the CLI in the background, outliving the hook; nothing waits for it or sees its output. */
export function jirallmDetached(args) {
  const opts = { detached: true, stdio: 'ignore', windowsHide: true };
  const child =
    process.platform === 'win32'
      ? spawn(['jirallm', ...args].map((a) => (/[\s"&|<>^]/.test(a) ? `"${a}"` : a)).join(' '), { ...opts, shell: true })
      : spawn('jirallm', args, opts);
  child.on('error', () => {});
  child.unref();
}

const sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions');

/**
 * Keeps the workspace's VS Code tasks that reopen the sessions left open (`jirallm resume --vscode`)
 * current. In the background: the hook does not wait for it.
 */
export function refreshResumeTasks() {
  // VS Code tasks only serve sessions of the CLI; Claude Desktop lists its own sessions.
  const app = process.env.CLAUDE_CODE_ENTRYPOINT;
  if (app && app !== 'cli') return;
  if (existsSync(outputDir)) jirallmDetached(['resume', '--vscode', path.dirname(outputDir)]);
}

/** Marks the session open (it is brought back after a reboot) with its project dir, or unmarks it. */
export function markOpen(sessionId, open) {
  if (!sessionId || !SESSION_ID.test(sessionId)) return;
  const file = path.join(sessionsDir, `${sessionId}.open`);
  try {
    if (open) {
      mkdirSync(sessionsDir, { recursive: true });
      writeFileSync(file, process.env.CLAUDE_PROJECT_DIR || process.cwd());
    } else if (existsSync(file)) {
      unlinkSync(file);
    }
  } catch {
    // Without the marker the session is just not brought back.
  }
}

/** The session's seen marker, else the shared one (a session from before per-session markers). */
function markerOf(sessionId) {
  const own = sessionId && SESSION_ID.test(sessionId) ? path.join(outputDir, '.changes.seen.d', sessionId) : '';
  if (own && existsSync(own)) return own;
  return path.join(outputDir, '.changes.seen');
}

const lines = (file) => {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean) : [];
  } catch {
    return [];
  }
};

/**
 * What this session follows, for change delivery: the ticket keys its prompts named (`<id>.keys`)
 * and the Slack threads they linked (`<id>.follow`, as "slack/<channel>-<ts>", the export folder
 * name that `watch` logs new replies under). Both written by the prompt hook.
 */
export function sessionKeys(sessionId) {
  if (!sessionId || !SESSION_ID.test(sessionId)) return [];
  const dir = path.join(os.tmpdir(), 'jirallm-sessions');
  // "session/<id>": notices to this session itself (work handed to another session, ownership.mjs).
  return [...lines(path.join(dir, `${sessionId}.keys`)), ...lines(path.join(dir, `${sessionId}.follow`)), `session/${sessionId}`];
}

/** Mirror HOT_MINUTES, WARM_MINUTES and WARM_POLL_SECONDS of src/cli/commands/slackHot.ts. */
const HOT_MS = 30 * 60_000;
const WARM_MS = 180 * 60_000;
const WARM_POLL_MS = 30_000;

/**
 * True when a Slack thread the session follows (or the channel below one) had activity in the last
 * 30 minutes: a conversation going on now, which the monitor then checks every few seconds itself
 * (`jirallm slack:hot`) instead of waiting for the scheduled watch. Only reads files.
 */
export function hasHotThread(sessionId, now = Date.now()) {
  if (!sessionId || !SESSION_ID.test(sessionId)) return false;
  const follows = lines(path.join(os.tmpdir(), 'jirallm-sessions', `${sessionId}.follow`));
  let below;
  let checked;
  for (const item of follows) {
    const [, kind, dir] = /^(slack|below)\/([\w-]+)$/i.exec(item) ?? [];
    if (!kind) continue;
    try {
      if (kind.toLowerCase() === 'below') {
        below ??= JSON.parse(readFileSync(path.join(outputDir, '.slack-below.json'), 'utf8'));
        const s = below[dir.toLowerCase()];
        if (s && !s.closed && now - Number(s.newest) * 1000 < HOT_MS) return true;
        continue;
      }
      const md = readFileSync(path.join(outputDir, 'slack', dir.toLowerCase(), 'thread.md'), 'utf8');
      const at = /^\s*lastReplyAt:\s*"([^"]+)"/m.exec(md)?.[1];
      if (at && now - Date.parse(at) < HOT_MS) return true;
      // Active in the last 3 hours: every 30 s (any session's check counts), so `slack:hot` starts only then.
      if (at && now - Date.parse(at) < WARM_MS) {
        checked ??= (() => {
          try {
            return JSON.parse(readFileSync(path.join(outputDir, '.slack-checked.json'), 'utf8'));
          } catch {
            return {};
          }
        })();
        if (now - (checked[dir.toLowerCase()] ?? 0) >= WARM_POLL_MS) return true;
      }
    } catch {
      // Not exported yet, or no below state yet.
    }
  }
  return false;
}

const GREETING =
  /^(?:hi|hello|hey|hoi|hallo|yo|morning|good (?:morning|afternoon|evening)|goedemorgen|goedemiddag|(?:xin )?ch[aà]o|hi there|hello there)(?: (?:claude|again|all|everyone|team|b[aạ]n))?$/i;

/**
 * True for a bare greeting ("Hi", "Hello Claude", "chào"): the prompt hook then adds no ticket changes or
 * away note, so Claude answers at once instead of acting on context nobody asked about.
 */
export function isGreeting(prompt) {
  const text = String(prompt).trim().replace(/[\s!.,:)(👋🙂😊]+$/u, '').replace(/\s+/g, ' ');
  return text.length <= 30 && GREETING.test(text);
}

const newerThan = (file, marker) => !existsSync(marker) || statSync(file).mtimeMs > statSync(marker).mtimeMs;

/**
 * This session's unseen changes as printed by `jirallm changes --unseen --session <id> --keys …`
 * (which marks them seen for this session only), or ''. Changes to the session's tickets come in
 * full; others as one line of names, so a session is not drawn into unrelated work. With `quick`,
 * the CLI is only started when CHANGES.md changed after the session's marker: usually two stat
 * calls per prompt.
 */
export function unseenChanges(sessionId, quick, keys = sessionKeys(sessionId), via = 'prompt') {
  try {
    if (!existsSync(changesFile)) return '';
    if (quick && !newerThan(changesFile, markerOf(sessionId))) return '';
    const args = ['changes', '--unseen', '--output-dir', outputDir];
    if (sessionId && SESSION_ID.test(sessionId)) args.push('--session', sessionId, `--keys=${keys.join(',')}`, '--via', via);
    return jirallm(args, 10000);
  } catch {
    return ''; // Context is a bonus; never fail the prompt.
  }
}

/**
 * For the background monitor: unseen changes to the session's own tickets only, remembered as
 * pushed so the next prompt does not repeat them. '' without keys (a session not on a ticket yet
 * is never interrupted) or when CHANGES.md did not move since the last push.
 */
export function pushChanges(sessionId) {
  try {
    const keys = sessionKeys(sessionId);
    if (!keys.length || !existsSync(changesFile)) return '';
    const own = path.join(outputDir, '.changes.seen.d', sessionId);
    if (!newerThan(changesFile, `${own}.pushed`) || !newerThan(changesFile, markerOf(sessionId))) return '';
    return jirallm(['changes', '--output-dir', outputDir, '--session', sessionId, `--keys=${keys.join(',')}`, '--push-only', '--via', 'monitor'], 10000);
  } catch {
    return '';
  }
}

/** "📥 jirallm #4: 3 changes added to Claude's context — ZOD-4083, PR #3017, Slack thread" from a change report. */
export function changesMessage(report) {
  const n = report.match(/^\[jirallm delivery (#\d+)/)?.[1];
  const items = [];
  for (const line of report.split('\n')) {
    if (!line.startsWith('- ') || line.startsWith('- …')) continue;
    let item = line.slice(2).split(':')[0].trim();
    if (item.startsWith('slack/')) item = 'Slack thread';
    else if (item.startsWith('confluence/')) item = 'Confluence page';
    else item = item.replace(/^PR (#\d+) \(([^)]+)\)$/, '$1 $2');
    items.push(item);
  }
  if (items.length === 0) return '';
  const names = [...new Set(items)];
  const shown = names.slice(0, 5).join(', ') + (names.length > 5 ? `, +${names.length - 5} more` : '');
  return `📥 jirallm${n ? ` ${n}` : ''}: ${items.length} change${items.length === 1 ? '' : 's'} added to Claude's context — ${shown}`;
}
