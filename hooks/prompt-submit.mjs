// UserPromptSubmit hook of the jirallm Claude Code plugin. Its jobs never block the prompt, except in a
// session handed off to another (5. below):
// 1. When the background `jirallm watch` logged something this session has not been given yet, the
//    unseen changes are added to the prompt's context, and the user sees a one-line "📥 jirallm: …"
//    message saying so. Each session keeps its own seen marker, so every open session gets every
//    change. Usually only two stat calls (no CLI start).
// 2. When the FIRST prompt of a session holds a Slack link, the session is named after the thread
//    ("ZOD-1234 first line of the thread · #channel") instead of the generic title Claude would
//    derive from a pasted thread, so sessions can be told apart in /resume. Costs one Slack fetch,
//    once per session.
// 3. The first time a prompt names a ticket key that has a local folder in jira-export, its state
//    card (`jirallm state --notes`: Jira status, my PRs, worktree, own files, notes) is added, once
//    per key per session, so ticket facts live with the ticket instead of in a memory index.
// 4. When the user's previous prompt was 2 hours or a calendar day ago (end of day, a reboot), Claude is
//    told how long they were away and gets fresh state cards of the session's tickets.
// 5. A session handed off to a new one (`jirallm handoff`) that is still open, waiting for its background
//    work to end before jirallm closes it: what the user types there is refused, with the new session's
//    name. The user could talk to it and it would act on a project another session now runs (2026-12-28).
// A bare greeting ("Hi", "chào") gets none of this: Claude answers it at once instead of acting on
// ticket changes nobody asked about. The changes stay unseen and the away note waits for the next prompt.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changesMessage, isGreeting, jirallm, jirallmDetached, outputDir, refreshResumeTasks, unseenChanges } from './changes.mjs';
import { droppedOf, ownedElsewhere, shownTitle, takeOver } from './ownership.mjs';

const sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions');
const SLACK_URL = /https:\/\/[\w-]+\.slack\.com\/(?:archives|files)\/[^\s<>)"'\]]+/;
const ISSUE_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/;
const MAX_TITLE = 80;
const MAX_STATE_KEYS = 3;
/** "<Slack link> and below" (also "& below", "và bên dưới"): follow the channel after the message too. */
const BELOW = /(?:\band|\+|&)\s*below\b|\bbelow (?:it|that)\b|\b(?:và|va)\s+(?:bên|ben)\s+(?:dưới|duoi)\b/i;

/** Follow items (`run/<owner>/<repo>/<id>`) of GitHub Actions run links, as runWatch.ts names them. */
const runItems = (text) => [
  ...new Set([...text.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/(\d+)/g)].map((m) => `run/${m[1]}/${m[2]}/${m[3]}`)),
];

/** Follow items (`pr/<owner>/<repo>/<n>`) of PR links, as repoPrWatch.ts names them. */
const prItems = (text) => [
  ...new Set([...text.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g)].map((m) => `pr/${m[1]}/${m[2]}/${m[3]}`)),
];

const PR_REF =/\/pull\/(\d+)\b|\b(?:PR|pull request)\s*#?(\d+)\b|(?:^|\s)#(\d{3,})\b/gi;

/**
 * Ticket keys of the PRs the prompt names (a PR link, "PR #3151", "#3151"), from the PR list
 * `jirallm watch --prs` keeps in .prs.json, so a session started from a PR link follows its ticket.
 */
function prTicketKeys(prompt) {
  const numbers = [...prompt.matchAll(PR_REF)].map((m) => m[1] ?? m[2] ?? m[3]);
  if (!numbers.length) return [];
  try {
    const prs = JSON.parse(readFileSync(path.join(outputDir, '.prs.json'), 'utf8')).prs ?? {};
    return numbers.map((n) => prs[n]?.key).filter((k) => typeof k === 'string' && ISSUE_KEY.test(k));
  } catch {
    return [];
  }
}

/** Lower-case project prefixes that have exported ticket folders ("zod" for jira-export/zod-1234). */
function exportedProjects() {
  try {
    return new Set(readdirSync(outputDir).map((f) => /^([a-z][a-z0-9]*)-\d+$/.exec(f)?.[1]).filter(Boolean));
  } catch {
    return new Set();
  }
}

/**
 * Records the keys in the prompt (or of the PRs it names) as this session's tickets, and returns those
 * not recorded before that have a local ticket folder (their state card is shown). A key is followed
 * even before its folder exists: `/jirallm:implement ZOD-1` names a ticket the command exports only
 * after this hook ran, and a session that followed nothing missed every change to it (CI, reviews).
 * Without a folder a key counts only for a project with exported tickets, so "UTF-8" or "SHA-256"
 * in a prompt is not taken for a ticket.
 */
function newTicketKeys(prompt, sessionId, direct = false) {
  if (!sessionId || !/^[\w-]+$/.test(sessionId)) return [];
  const projects = exportedProjects();
  const hasFolder = (k) => existsSync(path.join(outputDir, k.toLowerCase()));
  // Typed in lower case too ("tester say to merge zod-4310"): that session once followed none of its
  // ticket's changes (CI, review, the message the user posted about it).
  const typed = (prompt.match(new RegExp(ISSUE_KEY.source, 'gi')) ?? []).map((k) => k.toUpperCase());
  const keys = [...new Set([...typed, ...prTicketKeys(prompt)])].filter(
    (k) => hasFolder(k) || projects.has(k.split('-')[0].toLowerCase())
  );
  if (!keys.length) return [];
  // Tickets the user names here move here from other running sessions (ownership.mjs).
  if (direct) {
    try {
      takeOver(sessionsDir, outputDir, sessionId, { keys });
    } catch {
      // Ownership is a bonus.
    }
  }
  mkdirSync(sessionsDir, { recursive: true });
  const marker = path.join(sessionsDir, `${sessionId}.keys`);
  const seen = existsSync(marker) ? readFileSync(marker, 'utf8').split('\n').filter(Boolean) : [];
  const fresh = keys.filter((k) => !seen.includes(k)).slice(0, MAX_STATE_KEYS);
  if (fresh.length) writeFileSync(marker, [...seen, ...fresh].join('\n'));
  return fresh.filter(hasFolder);
}

/** True only for the first prompt of this session (a marker file per session id; old ones are cleared). */
function isFirstPrompt(sessionId) {
  if (!sessionId || !/^[\w-]+$/.test(sessionId)) return false;
  mkdirSync(sessionsDir, { recursive: true });
  const marker = path.join(sessionsDir, sessionId);
  if (existsSync(marker)) return false;
  writeFileSync(marker, '');
  const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
  for (const f of readdirSync(sessionsDir)) {
    try {
      if (statSync(path.join(sessionsDir, f)).mtimeMs < cutoff) unlinkSync(path.join(sessionsDir, f));
    } catch {
      // Another session may be clearing too.
    }
  }
  return true;
}

function slackSessionTitle(prompt) {
  const url = prompt.match(SLACK_URL)?.[0];
  if (!url) return '';
  const key = prompt.replace(new RegExp(SLACK_URL, 'g'), ' ').match(ISSUE_KEY)?.[0];
  let title = jirallm(['slack', url, '--title'], 15000).split('\n')[0];
  if (!title) return '';
  if (key && !title.includes(key)) title = `${key} ${title}`;
  return title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title;
}

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  // No or bad stdin: still report changes.
}

const SLACK_MESSAGE = /https:\/\/[\w-]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{16})[^\s<>)"'\]]*/gi;
const SLACK_FILE = /https:\/\/[\w-]+\.slack\.com\/files\/[A-Z0-9]+\/F[A-Z0-9]+[^\s<>)"'\]]*/gi;
/**
 * The prompt hands its links to another session ("leave to another claude session", "for a new session")
 * or is about one it names by id ("I had to notify `469bd1fc-…` <thread link>"): following them here
 * took that thread from the session that worked on it, which then stopped hearing its replies. Also a
 * question about who has it ("<link> has update but I don't know which claude session working on it"):
 * that took the thread from the session working on it, the one the user was looking for. Also talk about
 * reaching a session ("still cannot focus on vscode. I found ZOD-4455 manually", a "#2c22" tag): that
 * moved ZOD-4455 away from the session the user had just found (2026-12-10). Also talk about a session
 * asking ("ZOD-4455 just asked me but I don't see it in the ui"): same day, same takeover. Also talk about a
 * session the user started or that stopped ("I created a claude session to handle <link> … check if the behavior
 * is correct", "the session stopped at …"): the jirallm session took the thread and the new one gave up (2026-12-24).
 */
const ELSEWHERE =
  /\b(?:another|other|a new|new|separate|different)\s+(?:claude\s+)?(?:session|chat|conversation)\b|\bsession\s+(?:khác|khac|nào|nao)\b|\b(?:which|what)\s+(?:claude\s+)?(?:session|chat|claude)\b|\bwho(?:'s|\s+is)\s+(?:working|handling)\b|\b(?:terminal|navigate|focus(?:ed)?|manually)\b|\b(?:asked|asks|asking)\s+me\b|\b(?:in|on)\s+the\s+(?:jirallm\s+)?ui\b|\bstatus\s*line\b|\b(?:a|the|my|that|its)\s+claude\s+sessions?\b|\b(?:\d+|two|both|several|many)\s+(?:threads|sessions|tabs)\s+(?:handling|working on|doing|on|for|follow(?:ing)?)\b|\b(?:created|started|opened|made)\s+(?:a\s+|the\s+)?(?:claude\s+)?session\b|\bthe\s+session\s+(?:stopped|stops|said|says|has|is|was)\b|(?:^|\s)#[0-9a-f]{4}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;

/** The first prompt of a session jirallm started on a Slack tag (slackTags.ts handlePrompt). */
const JIRALLM_HANDLE = /^[^\n]* tagged me in [^\n]*: https:\/\/[^\n]*\nThe thread is exported at [^\n]*\/thread\.md\. Read it/;

/** A Confluence page link: …/wiki/spaces/<S>/pages/<id>/… or …/wiki/pages/viewpage.action?pageId=<id>. */
const CONFLUENCE_PAGE = /https:\/\/[\w.-]+\/wiki\/(?:spaces\/[^/\s]+\/pages\/(\d+)|pages\/viewpage\.action\?(?:[^\s#]*&)?pageId=(\d+))[^\s<>)"'\]]*/gi;

/**
 * Slack threads and Confluence pages linked in the prompt become things this session follows
 * (`<id>.follow`), so the monitor pushes their changes like changes to its tickets. `watch` only polls
 * exported threads and pages, so one with no export yet is exported in the background (the prompt does
 * not wait for it). A thread is named by its export folder: channel + thread start (thread_ts of a
 * reply link, else its own ts); a page by "confluence/<page id>" (its folder is "<id>-<slug>", which
 * the change line names, so the id prefix matches it).
 */
function followLinks(prompt, sessionId) {
  if (!sessionId || !/^[\w-]+$/.test(sessionId)) return;
  // "<link> I will leave to another claude session": the link is not this session's work. Not in the first
  // prompt jirallm writes for a tag (slack:handle): its hand-over rule ("tell me which session has it")
  // read as such talk, and the session on a group-DM tag never followed its thread (2026-12-17, #122e).
  if (!JIRALLM_HANDLE.test(prompt) && ELSEWHERE.test(prompt)) return;
  const file = path.join(sessionsDir, `${sessionId}.follow`);
  const followed = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  const added = [];
  const links = [];
  // A file link (an image pasted in Slack) names no thread: ask Slack which message shares the file.
  for (const m of prompt.matchAll(SLACK_FILE)) {
    try {
      const resolved = jirallm(['slack', m[0], '--link'], 10000).trim().split('\n')[0];
      if (/^https:\/\/[\w-]+\.slack\.com\/archives\//.test(resolved)) prompt += `\n${resolved}`;
    } catch {
      // Not resolvable (no access, no token): nothing to follow.
    }
  }
  for (const m of prompt.matchAll(SLACK_MESSAGE)) {
    const threadTs = /[?&]thread_ts=(\d+)\.(\d+)/.exec(m[0]);
    const item = `slack/${m[1].toLowerCase()}-${threadTs ? threadTs[1] + threadTs[2] : m[2]}`;
    links.push({ item, url: m[0], command: 'slack', exported: () => existsSync(path.join(outputDir, item)) });
    // "<link> and below": the channel after the message too, until the conversation goes quiet (watch).
    const below = `below/${item.slice('slack/'.length)}`;
    if (BELOW.test(prompt) && !followed.includes(below) && !added.includes(below)) added.push(below);
  }
  for (const m of prompt.matchAll(CONFLUENCE_PAGE)) {
    const id = m[1] ?? m[2];
    const dir = path.join(outputDir, 'confluence');
    const exported = () => existsSync(dir) && readdirSync(dir).some((d) => d.startsWith(`${id}-`));
    links.push({ item: `confluence/${id}`, url: m[0], command: 'page', exported });
  }
  // A PR named outright (a PR link, "PR #12", "pull request 12"; not a bare "#12"): `watch --prs`
  // follows its CI and reviews for this session also when it is someone else's PR (a review). A link
  // keeps its repo (`pr/<owner>/<repo>/<n>`): a PR in another repo is read there, not as #n of ours.
  const direct = links.map((l) => l.item);
  for (const m of prompt.matchAll(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)\b|\b(?:PR|pull request)\s*#?(\d+)\b/gi)) {
    const item = m[3] ? `pr/${m[1]}/${m[2]}/${m[3]}` : `pr/${m[4]}`;
    direct.push(item);
    if (!followed.includes(item) && !added.includes(item)) added.push(item);
  }
  // A GitHub Actions run (a deploy waiting for approval): `watch` reports its approvals and result.
  for (const item of runItems(prompt)) {
    direct.push(item);
    if (!followed.includes(item) && !added.includes(item)) added.push(item);
  }
  const threadKeys = [];
  const indirect = [];
  for (const { item, url, command, exported } of links) {
    if (followed.includes(item) || added.includes(item)) continue;
    added.push(item);
    if (command !== 'slack') {
      if (!exported()) jirallmDetached([command, url, '--output-dir', outputDir]);
    } else if (!exported()) {
      // The export also makes this session follow the PRs and tickets the thread names (--session).
      jirallmDetached([command, url, '--output-dir', outputDir, '--session', sessionId]);
    } else {
      // Already exported (watch found it): the same from the local copy, without fetching it again.
      const refs = threadRefs(path.join(outputDir, item, 'thread.md'));
      const dropped = droppedOf(sessionsDir, sessionId);
      for (const pr of refs.prs) if (!followed.includes(pr) && !added.includes(pr) && !indirect.includes(pr) && !dropped.has(pr.toLowerCase())) indirect.push(pr);
      threadKeys.push(...refs.keys);
    }
  }
  // What the user named moves here; what a thread only links to stays with a session that has it.
  try {
    takeOver(sessionsDir, outputDir, sessionId, { items: direct });
  } catch {
    // Ownership is a bonus.
  }
  const elsewhere = ownedElsewhere(sessionsDir, sessionId, [...indirect, ...threadKeys]);
  added.push(...indirect.filter((i) => !elsewhere.has(i)));
  const ownKeys = threadKeys.filter((k) => !elsewhere.has(k));
  if (ownKeys.length) {
    try {
      newTicketKeys(ownKeys.join(' '), sessionId);
    } catch {
      // Keys are a bonus.
    }
  }
  if (!added.length) return;
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(file, [...followed, ...added].join('\n'));
}

/**
 * PR links and ticket keys in an exported thread's own messages (thread.md up to the section of
 * channel messages outside the thread, which can be unrelated). A thread like "resolve the comments in
 * this PR" names its PR only there, not in the prompt that links the thread.
 */
function threadRefs(threadFile) {
  try {
    const text = readFileSync(threadFile, 'utf8').split(/^# In the channel, outside the thread/m)[0].replace(/^---[\s\S]*?\n---\n/, '');
    const prs = [...prItems(text), ...runItems(text)];
    const keys = [...new Set(text.match(new RegExp(ISSUE_KEY, 'g')) ?? [])];
    return { prs, keys };
  } catch {
    return { prs: [], keys: [] };
  }
}

/** Names the session in `jirallm ui` (Claude sessions): its Slack thread title, else its first prompt. */
function saveUiTitle(sessionId, text) {
  const line = text.replace(/\s+/g, ' ').trim();
  // A handoff's first prompt is not a name: jirallm already titled the session after the one it replaces
  // (2026-12-22, the side-income successor's notices read "You take over this project from …").
  if (/^You take over this project from the earlier session #/.test(line) && existsSync(path.join(sessionsDir, `${sessionId}.title`))) return;
  if (line) writeFileSync(path.join(sessionsDir, `${sessionId}.title`), line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line);
}

const AWAY_MS = 2 * 60 * 60 * 1000;

const when = (d) =>
  d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** Local "YYYY-MM-DD HH:MM", as `jirallm catchup --since` takes it. */
const localStamp = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

function span(ms) {
  const h = Math.floor(ms / 3600000);
  return h >= 24 ? `${Math.floor(h / 24)} day(s) ${h % 24} h` : `${h} h ${Math.floor((ms % 3600000) / 60000)} min`;
}

/**
 * Claude sees no clock: a session resumed the next morning, or after a reboot, carries on as if the user
 * never left. When the user's previous prompt (else the transcript's last write) is 2 hours or a calendar
 * day ago, this says how long they were away, and the session's tickets get a fresh state card.
 */
function awayNote(sessionId, transcript, now = new Date()) {
  mkdirSync(sessionsDir, { recursive: true });
  const file = path.join(sessionsDir, `${sessionId}.last`);
  let last;
  try {
    last = new Date(readFileSync(file, 'utf8').trim());
  } catch {
    try {
      if (transcript) last = statSync(transcript).mtime;
    } catch {
      // A new session.
    }
  }
  writeFileSync(file, now.toISOString());
  if (!last || Number.isNaN(last.getTime())) return '';
  const gap = now.getTime() - last.getTime();
  if (gap < AWAY_MS && last.toDateString() === now.toDateString()) return '';
  return (
    `The user is back after ${span(gap)} away (previous prompt ${when(last)}, now ${when(now)}). ` +
    'Treat what this conversation knew about PRs, CI, reviews, tickets and Slack as possibly outdated: ' +
    'the changes and ticket states below are current. Where the user picks up earlier work, check its state before acting on it.' +
    (gap >= 20 * 3600 * 1000
      ? ` When they want to get back on track (what happened, what needs them), \`jirallm catchup --since "${localStamp(last)}"\` writes one brief (mail, Slack, reviews, tickets, PRs, worktrees); offer it, don't run it unasked.`
      : '')
  );
}

/** The session's followed tickets (at most 5), for fresh state cards after a time away. */
function sessionKeys(sessionId) {
  try {
    return readFileSync(path.join(sessionsDir, `${sessionId}.keys`), 'utf8').split('\n').filter(Boolean).slice(0, 5);
  } catch {
    return [];
  }
}

// A background task's notification (a monitor event, a finished command) comes in as a prompt too. What it
// names is not what the user works on: a monitor of another session once named that session's tickets, and
// this one followed them from then on. Only the user's own words add tickets, links and a title.
// The same for a message from another Claude session (`<cross-session-message …>`): its links are
// that session's words, and following them would also take them from their owner (ownership.mjs).
const userPrompt =
  typeof input.prompt === 'string' && !/^\s*<(?:task-notification|cross-session-message|agent-message)\b/.test(input.prompt) ? input.prompt : undefined;

// Handed off: the project goes on in the new session, this one only finishes its background work.
if (userPrompt && /^[\w-]{1,100}$/.test(input.session_id ?? '')) {
  let next = '';
  try {
    next = readFileSync(path.join(sessionsDir, `${input.session_id}.handedoff`), 'utf8').trim();
  } catch {
    // Not handed off.
  }
  if (next) {
    let name = '';
    try {
      name = /^[\w-]{1,100}$/.test(next) ? readFileSync(path.join(sessionsDir, `${next}.title`), 'utf8').trim() : '';
    } catch {
      // No title saved.
    }
    const to = name ? `"${name}"` : `#${next.slice(0, 4)}`;
    process.stdout.write(JSON.stringify({
      decision: 'block',
      reason: `jirallm: this session was handed off to ${to}: continue there. It stays open only until its background work ends, then jirallm closes it (Esc stops that work now).`,
    }));
    process.exit(0);
  }
}

// A greeting gets no context; only the session title and UI name below.
const greeting = typeof userPrompt === 'string' && isGreeting(userPrompt);

let title = '';
try {
  const first = typeof userPrompt === 'string' && isFirstPrompt(input.session_id);
  // The Slack lookup can fail (slow start, Slack busy): the session is then named "Slack thread" for now
  // and the next prompts try again (<id>.retitle holds the first prompt) until it has its real title.
  const retitle = /^[\w-]+$/.test(input.session_id ?? '') && path.join(sessionsDir, `${input.session_id}.retitle`);
  if (first && SLACK_URL.test(userPrompt)) {
    title = slackSessionTitle(userPrompt);
    if (!title && retitle) {
      writeFileSync(retitle, userPrompt.slice(0, 4000));
      title = userPrompt.replace(new RegExp(SLACK_URL, 'g'), ' ').match(ISSUE_KEY)?.[0] ?? 'Slack thread';
    }
  } else if (!first && typeof userPrompt === 'string' && retitle && existsSync(retitle)) {
    title = slackSessionTitle(readFileSync(retitle, 'utf8'));
    if (title) saveUiTitle(input.session_id, title);
    // A link that keeps failing (deleted message, no access) is not worth a slow prompt for long.
    if (title || Date.now() - statSync(retitle).mtimeMs > 3600_000) unlinkSync(retitle);
  }
  if (first) saveUiTitle(input.session_id, title || userPrompt);
  // Now the session has a transcript and a title: its VS Code resume task can be written.
  if (first) refreshResumeTasks();
} catch {
  // A title is a bonus too.
}

try {
  if (userPrompt) followLinks(userPrompt, input.session_id);
} catch {
  // Following is a bonus too.
}

// The user wrote in this session: a question it was waiting on (stop.mjs `.asks`) is answered.
// Its phone reminder (`phone`: items in Slack's To-do (Later) list, `jirallm notify --phone`) goes with it.
try {
  if (userPrompt && /^[\w-]{1,100}$/.test(input.session_id ?? '')) {
    const file = path.join(sessionsDir, `${input.session_id}.asks`);
    let phone = [];
    try {
      phone = JSON.parse(readFileSync(file, 'utf8')).phone ?? [];
    } catch {
      // Unreadable: just remove it.
    }
    unlinkSync(file);
    if (Array.isArray(phone) && phone.length) jirallmDetached(['asks', '--done', ...phone.filter((p) => /^\w{1,40}$/.test(p))]);
  }
} catch {
  // None pending.
}

let away = '';
try {
  if (userPrompt && !greeting) away = awayNote(input.session_id, input.transcript_path);
} catch {
  // The note is a bonus too.
}

let cards = '';
let cardKeys = [];
try {
  if (userPrompt) {
    const added = ELSEWHERE.test(userPrompt) ? [] : newTicketKeys(userPrompt, input.session_id, true);
    cardKeys = away ? [...new Set([...sessionKeys(input.session_id), ...added])] : added;
    if (cardKeys.length) cards = jirallm(['state', ...cardKeys, '--notes', '--output-dir', outputDir], 10000);
  }
} catch {
  // The card is a bonus too.
}

// After a time away: other sessions that are closed but got a review, failed CI, a merge or a comment
// (only while `watch --closed-sessions` runs; the command prints nothing otherwise).
let closed = '';
try {
  if (away) closed = jirallm(['sessions:news', '--exclude', input.session_id, '--output-dir', outputDir], 10000);
} catch {
  // The summary is a bonus too.
}
const closedCount = closed ? closed.split('\n').filter((l) => l.startsWith('- ')).length : 0;

const changes = greeting ? '' : unseenChanges(input.session_id, true);
const context = [away, closed, cards && `jirallm ticket state (local):\n\n${cards}`, changes].filter(Boolean).join('\n\n');
const message = [
  away && '🌅 jirallm: welcome back, Claude was told how long you were away',
  closedCount && `📬 jirallm: ${closedCount} closed session${closedCount === 1 ? ' has' : 's have'} news`,
  changes && changesMessage(changes),
  cards && `🗂 jirallm: state of ${cardKeys.join(', ')} added`,
]
  .filter(Boolean)
  .join(' · ');
// The session's short tag ("#2c22", the first 4 characters of its id) at the end of its title, so the
// user can tell terminals apart and jump to one (`jirallm focus 2c22`, VS Code's terminal switcher).
// Not on the first prompt: Claude Code's own AI title comes after the first answer and is the better name.
try {
  const id = input.session_id ?? '';
  if (/^[\w-]{2,}$/.test(id)) {
    const tag = `#${id.slice(0, 4)}`;
    // Only once Claude Code has a title (a Slack session's, or its AI title after the first answer).
    const shown = title || shownTitle(sessionsDir, id);
    if (shown && !shown.endsWith(tag)) {
      const base = shown.replace(/\s+·\s+#[0-9a-f]{4}$/i, '');
      title = `${base.length > 70 ? `${base.slice(0, 69)}…` : base} · ${tag}`;
    }
  }
} catch {
  // A title is a bonus too.
}

if (title || context) {
  process.stdout.write(
    JSON.stringify({
      ...(message && { systemMessage: message }),
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        ...(title && { sessionTitle: title }),
        ...(context && { additionalContext: context }),
      },
    })
  );
}
