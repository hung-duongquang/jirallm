// One owner per followed item. A ticket, PR, Actions run or Slack thread the user names in a session's
// prompt moves to that session: other running sessions stop following it and are told so (a change line
// "session/<their id>: …", which their monitor and next prompt deliver). What a session only picks up
// indirectly (the PRs and tickets a Slack thread it reads links to) is not taken from a running session
// that already follows it. Without this, two sessions worked on the same failed test: the user had moved
// the ticket to a new session, and the old one followed it again through a thread that linked its run.
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SESSION_ID = /^[\w-]{1,100}$/;

const read = (file) => {
  try {
    return readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
};

/** Session ids whose monitor runs (started after boot, pid alive), other than `self`. */
export function otherRunningSessions(sessionsDir, self) {
  const boot = Date.now() - os.uptime() * 1000;
  const ids = [];
  let files = [];
  try {
    files = readdirSync(sessionsDir).filter((f) => f.endsWith('.monitor'));
  } catch {
    return ids;
  }
  for (const f of files) {
    const id = f.slice(0, -'.monitor'.length);
    if (id === self || !SESSION_ID.test(id)) continue;
    try {
      const file = path.join(sessionsDir, f);
      const pid = Number(readFileSync(file, 'utf8').trim());
      if (!(pid > 0) || statSync(file).mtimeMs < boot) continue;
      process.kill(pid, 0);
      ids.push(id);
    } catch {
      // Not running.
    }
  }
  return ids;
}

const norm = (s) => s.toLowerCase();

/** Items (follow items or ticket keys) another running session already has. */
export function ownedElsewhere(sessionsDir, self, items) {
  const owned = new Set();
  for (const id of otherRunningSessions(sessionsDir, self)) {
    for (const l of [...read(path.join(sessionsDir, `${id}.follow`)), ...read(path.join(sessionsDir, `${id}.keys`))]) owned.add(norm(l));
  }
  return new Set(items.filter((i) => owned.has(norm(i))));
}

/**
 * The title Claude Code shows for a session (its VS Code terminal tab): the last custom title, else the
 * last AI title, at the end of its transcript (path on line 3 of `<id>.start`); '' when none yet.
 */
export function shownTitle(sessionsDir, id) {
  try {
    const transcript = read(path.join(sessionsDir, `${id}.start`))[2];
    if (!transcript) return '';
    const fd = openSync(transcript, 'r');
    let text;
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, 512 * 1024);
      const buf = Buffer.alloc(len);
      text = buf.subarray(0, readSync(fd, buf, 0, len, size - len)).toString('utf8');
    } finally {
      closeSync(fd);
    }
    let custom = '';
    let ai = '';
    for (const line of text.split('\n')) {
      if (!line.includes('-title"')) continue;
      try {
        const e = JSON.parse(line);
        if (e.type === 'custom-title' && e.customTitle) custom = e.customTitle;
        else if (e.type === 'ai-title' && e.aiTitle) ai = e.aiTitle;
      } catch {
        // A cut first line.
      }
    }
    return (custom || ai).replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

const pad = (n) => String(n).padStart(2, '0');
const stamp = (d = new Date()) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** "ZOD-1", "PR #12", "playwright#55", "run 44", "a Slack thread" for the hand-over line. */
const label = (item) =>
  /^slack\//i.test(item)
    ? 'a Slack thread'
    : /^confluence\//i.test(item)
      ? 'a Confluence page'
      : item.replace(/^pr\/(\d+)$/i, 'PR #$1').replace(/^pr\/[\w.-]+\/([\w.-]+)\/(\d+)$/i, '$1#$2').replace(/^run\/[\w.-]+\/[\w.-]+\/(\d+)$/i, 'run $1');

/**
 * Items a session gave up (handed to another session, or unfollowed): a followed Slack thread that links
 * to one does not make the session follow it again. #3747 went to its review-prep session and kept
 * reaching the jirallm session through Linh's thread, which that session followed (2026-12-21).
 */
export function markDropped(sessionsDir, id, items) {
  try {
    const file = path.join(sessionsDir, `${id}.dropped`);
    const had = existsSync(file) ? read(file) : [];
    const next = [...new Set([...had, ...items.map(norm)])];
    if (next.length !== had.length) writeFileSync(file, next.join('\n'));
  } catch {
    // Only a bonus.
  }
}

/** The items a session gave up (lowercased). */
export function droppedOf(sessionsDir, id) {
  try {
    return new Set(read(path.join(sessionsDir, `${id}.dropped`)).map(norm));
  } catch {
    return new Set();
  }
}

/**
 * Moves `items` (follow items) and `keys` (tickets) the user named in `self`'s prompt away from the other
 * running sessions. Each session that lost something gets one change line. Returns the ids it took from.
 */
export function takeOver(sessionsDir, outputDir, self, { items = [], keys = [] }) {
  const wanted = new Set([...items, ...keys].map(norm));
  // "slack/<dir>" takes the "and below" that came with it too.
  for (const i of items) if (/^slack\//i.test(i)) wanted.add(norm(`below/${i.slice(6)}`));
  if (!wanted.size) return [];
  const myTitle = shownTitle(sessionsDir, self) || (read(path.join(sessionsDir, `${self}.title`))[0] ?? 'another session');
  const lines = [];
  const from = [];
  for (const id of otherRunningSessions(sessionsDir, self)) {
    const taken = [];
    for (const ext of ['follow', 'keys']) {
      const file = path.join(sessionsDir, `${id}.${ext}`);
      if (!existsSync(file)) continue;
      const had = read(file);
      const keep = had.filter((l) => !wanted.has(norm(l)));
      if (keep.length === had.length) continue;
      taken.push(...had.filter((l) => wanted.has(norm(l)) && !/^below\//i.test(l)));
      writeFileSync(file, keep.join('\n'));
    }
    if (!taken.length) continue;
    // Not picked up again through a Slack thread that links to it (repoPrWatch.followThreadLinks).
    markDropped(sessionsDir, id, taken);
    from.push(id);
    const what = [...new Set(taken.map(label))].join(', ');
    lines.push(
      `- session/${id}: ${what} handed to the session "${myTitle}" (its terminal tab), where the user named it; this session no longer follows it — leave that work to the other session (call it by that title, not by an id)`
    );
  }
  if (lines.length) {
    try {
      appendFileSync(path.join(outputDir, 'CHANGES.md'), `\n## ${stamp()}\n\n${lines.join('\n')}\n`);
    } catch {
      // The hand-over still happened; only the notice is lost.
    }
  }
  return from;
}
