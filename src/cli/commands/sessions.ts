import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aliveAtOf, isMarkedOpen, isRunning, lastOpenIds, projectLeftOpen } from './resume.js';
import { sessionTriage, type Triage } from './sessionTriage.js';
import { sessionKeys } from './statusLine.js';
import { deliveryAckPath, deliveryLogPath, pendingCounts, readAck, readDeliveries, type Delivery } from './watch.js';

export type SessionDelivery = Delivery & { read: boolean };
export type SessionOverview = {
  id: string;
  /** Slack thread title or first prompt (saved by the plugin's prompt hook, else read from the transcript). */
  title: string;
  keys: string[];
  /** True while the plugin's background monitor for this session is running. */
  monitor: boolean;
  /** The transcript was written in the last two hours, or the monitor runs. */
  live: boolean;
  /** Claude Code runs it now (its monitor started after this boot). */
  running: boolean;
  /** Brought back after a reboot (`jirallm resume`): the plugin marked it open and the user has not ended it. */
  reopen: boolean;
  /** Marked to reopen, not running, and open when VS Code closed or the machine went down (its heartbeat stopped with the others'). */
  lastOpen: boolean;
  /** When its monitor last ran (ms), if known. */
  aliveAt?: number;
  /** Not known to run (no monitor), but its transcript was written since this boot: it may still be open in a terminal. */
  maybeRunning: boolean;
  lastActivity: string;
  /** Changes to the session's tickets that have not been handed to it yet. */
  waiting: number;
  reply?: string;
  readAt?: string;
  /** The question its last answer ended on, until the user writes in it (`<id>.asks`, from the Stop hook). */
  asks?: { at: string; text: string };
  /** A long-running project the user pinned (`jirallm pin`): never auto-closed, resumed for its open to-dos. */
  project?: boolean;
  /** Not running, and its transcript ends inside a turn (endsMidTurn): cut off while it worked. */
  midTurn?: boolean;
  deliveries: SessionDelivery[];
  /** Whether it is worth having open, and why (sessionTriage). */
  triage: Triage;
  /** Items another running session follows too (markShared). */
  shared?: { item: string; with: string }[];
};

const SESSION_DIR = '.changes.seen.d';
const LIVE_MS = 2 * 3600 * 1000;
const MAX_TITLE = 80;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const read = (file: string) => {
  try {
    return readFileSync(file, 'utf-8').trim();
  } catch {
    return '';
  }
};
const mtime = (file: string) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

/** The first prompt the user typed, from the head of a Claude Code transcript (JSONL), or ''. */
export function firstPrompt(transcript: string, maxBytes = 256 * 1024): string {
  let text: string;
  try {
    const fd = openSync(transcript, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      text = buf.subarray(0, readSync(fd, buf, 0, maxBytes, 0)).toString('utf-8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
  for (const line of text.split('\n')) {
    try {
      const e = JSON.parse(line) as { type?: string; isMeta?: boolean; message?: { content?: unknown } };
      if (e.type !== 'user' || e.isMeta) continue;
      const c = e.message?.content;
      const prompt = typeof c === 'string' ? c : Array.isArray(c) ? c.find((p: { type?: string; text?: string }) => p.type === 'text')?.text : undefined;
      if (!prompt) continue;
      const command = prompt.match(/<command-name>([^<]*)<\/command-name>/)?.[1];
      // A slash command names the session ("/jirallm:implement ZOD-1"); other tags (notifications, caveats) are skipped.
      if (!command && prompt.startsWith('<')) continue;
      const one = (command ? `${command} ${prompt.match(/<command-args>([^<]*)<\/command-args>/)?.[1] ?? ''}` : prompt).replace(/\s+/g, ' ').trim();
      return one.length > MAX_TITLE ? `${one.slice(0, MAX_TITLE - 1)}…` : one;
    } catch {
      // A cut last line.
    }
  }
  return '';
}

/**
 * The title Claude Code shows for the session (VS Code terminal tab, /resume list): its custom title
 * (/rename, or the one the jirallm hook gave a Slack session), else its AI title; '' when it has none
 * yet. Claude Code appends these entries again as the transcript grows, so the end of the file has them.
 */
/** A transcript-derived value, kept while the file's size and modification time stay the same (`jirallm ui` polls). */
const fileMemo = new Map<string, { size: number; mtime: number; value: string }>();
function byFile(file: string, what: string, fn: (file: string) => string): string {
  let st;
  try {
    st = statSync(file);
  } catch {
    return fn(file);
  }
  const key = `${what}\t${file}`;
  const hit = fileMemo.get(key);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.value;
  const value = fn(file);
  fileMemo.set(key, { size: st.size, mtime: st.mtimeMs, value });
  return value;
}

export function shownTitle(transcript: string, maxBytes = 512 * 1024): string {
  let text: string;
  try {
    const fd = openSync(transcript, 'r');
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      text = buf.subarray(0, readSync(fd, buf, 0, len, size - len)).toString('utf-8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
  let custom = '';
  let ai = '';
  for (const line of text.split('\n')) {
    if (!line.includes('-title"')) continue;
    try {
      const e = JSON.parse(line) as { type?: string; customTitle?: string; aiTitle?: string };
      if (e.type === 'custom-title' && e.customTitle) custom = e.customTitle;
      else if (e.type === 'ai-title' && e.aiTitle) ai = e.aiTitle;
    } catch {
      // A cut first line.
    }
  }
  const one = (custom || ai).replace(/\s+/g, ' ').trim();
  return one.length > MAX_TITLE ? `${one.slice(0, MAX_TITLE - 1)}…` : one;
}

/**
 * Whether the transcript ends inside a turn: a prompt or Claude's work with no turn end after it (Claude
 * Code writes `turn_duration` / `stop_hook_summary` when a turn ends). That is a session a reboot or a
 * closed window cut off while it worked; a session that finished its turn waits for news, not for this.
 */
export function endsMidTurn(transcript: string, maxBytes = 256 * 1024): boolean {
  let text: string;
  try {
    const fd = openSync(transcript, 'r');
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      text = buf.subarray(0, readSync(fd, buf, 0, len, size - len)).toString('utf-8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!/"type":"(?:user|assistant|system)"/.test(line)) continue;
    let e: { type?: string; subtype?: string; isMeta?: boolean; message?: { content?: unknown } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue; // A cut first line.
    }
    if (e.type === 'system') {
      if (e.subtype === 'turn_duration' || e.subtype === 'stop_hook_summary') return false;
      continue; // Away summaries, notices: written between turns.
    }
    if (e.isMeta) continue;
    const c = e.message?.content;
    const textOf = typeof c === 'string' ? c : Array.isArray(c) ? ((c as { type?: string; text?: string }[]).find((p) => p.type === 'text')?.text ?? '') : '';
    // A local command (/exit, /rename) or an interrupt by the user (Esc) is not Claude at work.
    if (e.type === 'user' && /^\s*(?:<command-name>|<local-command|\[Request interrupted by user)/.test(textOf)) return false;
    return true;
  }
  return false;
}

/** The question a session waits on the user for (`<id>.asks`, written by the Stop hook), if any. */
export function asksOf(id: string, sessionsDir: string): { at: string; text: string } | undefined {
  try {
    const a = JSON.parse(readFileSync(path.join(sessionsDir, `${id}.asks`), 'utf8')) as { at?: string; text?: string };
    return a.at && a.text ? { at: a.at, text: a.text } : undefined;
  } catch {
    return undefined;
  }
}

/** Marks a long-running project session (`jirallm pin`): no ticket, worked on over days. */
export const projectFile = (id: string, sessionsDir: string) => path.join(sessionsDir, `${id}.project`);

/**
 * A project folder (`jirallm pin --folder <dir>`): work that is no Jira ticket, kept out of the workspace
 * (its CLAUDE.md, memory and tickets), whose sessions are still jirallm's. The marker names the workspace
 * whose export and watch serve it; the plugin hooks run there as in the workspace, and pin each session.
 */
export const PROJECT_MARKER = '.jirallm-project';

/** The workspace a project folder belongs to (resolved), or undefined when `dir` is none. */
export function projectFolderWorkspace(dir: string): string | undefined {
  try {
    const workspace = (JSON.parse(readFileSync(path.join(dir, PROJECT_MARKER), 'utf8')) as { workspace?: unknown }).workspace;
    return typeof workspace === 'string' && workspace ? path.resolve(workspace) : undefined;
  } catch {
    return undefined;
  }
}

/** Makes `dir` a project folder of `workspace`; returns the marker file. */
export function makeProjectFolder(dir: string, workspace: string): string {
  const root = path.resolve(workspace);
  if (!existsSync(path.join(root, 'jira-export'))) throw new Error(`${root} is no jirallm workspace (no jira-export folder): run this from the workspace or pass --workspace`);
  const target = path.resolve(dir);
  if (target === root) throw new Error('The workspace itself is no project folder');
  mkdirSync(target, { recursive: true });
  const file = path.join(target, PROJECT_MARKER);
  writeFileSync(file, `${JSON.stringify({ workspace: root }, null, 2)}\n`);
  return file;
}

/** Pins or unpins a session as a project; returns whether it is pinned now. */
export function pinSession(id: string, on = true, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): boolean {
  if (!/^[0-9a-f-]{8,}$/i.test(id)) throw new Error(`Not a session id: ${id}`);
  mkdirSync(sessionsDir, { recursive: true });
  if (on) writeFileSync(projectFile(id, sessionsDir), new Date().toISOString());
  else rmSync(projectFile(id, sessionsDir), { force: true });
  return on;
}

/**
 * A personal session (`jirallm personal`): not day-job work, so the day job's expected token use leaves it out
 * (usage.ts). A pinned project counts as personal unless marked work (`--off` writes `<id>.work`).
 */
export function markPersonal(id: string, on = true, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): boolean {
  if (!/^[0-9a-f-]{8,}$/i.test(id)) throw new Error(`Not a session id: ${id}`);
  mkdirSync(sessionsDir, { recursive: true });
  const personal = path.join(sessionsDir, `${id}.personal`);
  const work = path.join(sessionsDir, `${id}.work`);
  if (on) {
    writeFileSync(personal, new Date().toISOString());
    rmSync(work, { force: true });
  } else {
    rmSync(personal, { force: true });
    writeFileSync(work, new Date().toISOString());
  }
  return on;
}

/**
 * A session the user works with around the clock (`jirallm pin --every-stop`): every turn the user or a
 * timer started notifies when it ends, not only one that asks (`<id>.everystop`, read by the stop hook).
 */
export function setEveryStop(id: string, on = true, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): boolean {
  if (!/^[0-9a-f-]{8,}$/i.test(id)) throw new Error(`Not a session id: ${id}`);
  mkdirSync(sessionsDir, { recursive: true });
  const file = path.join(sessionsDir, `${id}.everystop`);
  if (on) writeFileSync(file, new Date().toISOString());
  else rmSync(file, { force: true });
  return on;
}

/** Marks a session deleted from the sessions view; its SessionStart hook removes it on a resume. */
const hiddenFile = (id: string, sessionsDir: string) => path.join(sessionsDir, `${id}.hidden`);

/**
 * Deletes a session from the sessions view: it is hidden (`<id>.hidden`) and no longer reopened after
 * a reboot (its reopen mark goes). Its records stay: tickets, followed links, title, delivery log and
 * seen markers. A later `/resume` or `claude --resume <id>` then carries on exactly as a resume from the
 * view would (same tickets, follows and changes), and its SessionStart hook drops the hidden mark, so it
 * is listed again. A running session is refused. Returns the number of files written or removed.
 */
export function removeSession(id: string, outputDir: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): number {
  if (!/^[0-9a-f-]{8,}$/i.test(id)) throw new Error(`Not a session id: ${id}`);
  if (isRunning(id, sessionsDir)) throw new Error('This session is running: end it (/exit) before deleting it');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(hiddenFile(id, sessionsDir), new Date().toISOString());
  const open = path.join(sessionsDir, `${id}.open`);
  if (!existsSync(open)) return 1;
  rmSync(open, { force: true });
  return 2;
}

/**
 * The Claude Code sessions of this workspace that are live (monitor running or transcript written in
 * the last two hours) or were handed jirallm changes in the last `days` days, newest first: what
 * each got, when and how, and whether a Claude turn has read it. For `jirallm ui`.
 */
export function claudeSessions(outputDir: string, days = 7, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions'), now = Date.now()): SessionOverview[] {
  const dir = path.join(outputDir, SESSION_DIR);
  const project = path.resolve(path.dirname(outputDir));
  const cutoff = now - days * 24 * 3600 * 1000;
  const ids = new Set<string>();
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.endsWith('.log')) ids.add(f.slice(0, -'.log'.length));
  const transcripts = new Map<string, string>();
  if (existsSync(sessionsDir)) {
    for (const f of readdirSync(sessionsDir)) {
      if (!f.endsWith('.start')) continue;
      const id = f.slice(0, -'.start'.length);
      const [dirLine = '', , transcript = ''] = read(path.join(sessionsDir, f)).split('\n').map((l) => l.trim());
      // Also the sessions of this workspace's project folders (`jirallm pin --folder`).
      if (path.resolve(dirLine) !== project && (!dirLine || projectFolderWorkspace(dirLine) !== project)) continue;
      // Handshakes from before 0.32 hold no transcript path: use Claude Code's default location.
      transcripts.set(id, transcript || path.join(os.homedir(), '.claude', 'projects', path.resolve(dirLine).replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`));
      ids.add(id);
    }
  }
  const out: SessionOverview[] = [];
  for (const id of ids) {
    if (existsSync(hiddenFile(id, sessionsDir))) continue; // Deleted from the view until it is resumed.
    const transcript = transcripts.get(id) ?? '';
    const pid = Number(read(path.join(sessionsDir, `${id}.monitor`)));
    const monitor = pid > 0 && alive(pid);
    const wrote = transcript ? mtime(transcript) : 0;
    const log = readDeliveries(outputDir, id);
    const last = Math.max(mtime(deliveryLogPath(outputDir, id)), mtime(deliveryAckPath(outputDir, id)), wrote);
    // A session without a transcript (the throwaway one `claude --resume` starts first) is never shown.
    const live = (monitor || now - wrote < LIVE_MS) && (wrote > 0 || log.length > 0);
    const reopen = wrote > 0 && isMarkedOpen(id, sessionsDir);
    const running = isRunning(id, sessionsDir);
    const aliveAt = aliveAtOf(id, sessionsDir);
    const pinned = existsSync(projectFile(id, sessionsDir));
    // A pinned project stays listed however long it rests.
    if (!live && !reopen && !pinned && (!log.length || last < cutoff)) continue;
    const keys = sessionKeys(id, sessionsDir);
    const ack = readAck(outputDir, id);
    const waiting = pendingCounts(outputDir, id, keys).waiting;
    out.push({
      id,
      // The name the user sees on the terminal tab first, so a session is named alike everywhere.
      title: (transcript ? byFile(transcript, 'title', shownTitle) : '') || read(path.join(sessionsDir, `${id}.title`)) || (transcript ? byFile(transcript, 'prompt', firstPrompt) : ''),
      keys,
      monitor,
      live,
      running,
      reopen,
      lastOpen: false,
      ...(aliveAt && { aliveAt }),
      maybeRunning:!running && wrote >= now - os.uptime() * 1000,
      lastActivity: new Date(last).toISOString(),
      waiting,
      triage: sessionTriage(outputDir, id, keys, waiting, sessionsDir, now),
      ...(ack?.reply && { reply: ack.reply }),
      ...(ack && { readAt: ack.at }),
      ...(asksOf(id, sessionsDir) && { asks: asksOf(id, sessionsDir) }),
      ...(pinned && { project: true }),
      ...(!running && transcript && byFile(transcript, 'midTurn', (f) => (endsMidTurn(f) ? '1' : '')) && { midTurn: true }),
      deliveries: log
        .slice(-30)
        .reverse()
        .map((d) => ({ ...d, read: !!ack && ack.n >= d.n })),
    });
  }
  markShared(out);
  // Marked to reopen, not running, and open at the last shutdown (its heartbeat stopped with the others').
  const marked = out.filter((s) => s.reopen);
  const last = lastOpenIds(
    marked.map((s) => ({ id: s.id, cwd: '', title: '', lastActivity: 0, aliveAt: s.aliveAt })),
    (id) => !!out.find((s) => s.id === id)?.running
  );
  for (const s of marked) s.lastOpen = !s.running && (last ? last.has(s.id) || projectLeftOpen(s.id, sessionsDir, now) : true);
  return out.sort((a, b) => Number(b.live) - Number(a.live) || b.lastActivity.localeCompare(a.lastActivity));
}

/**
 * Items (tickets, PRs, runs, threads) that two running sessions both follow: each change to them
 * reaches both, and both may act on it. Naming an item in a session's prompt moves it there; an
 * overlap that is left shows in `jirallm ui` so the user can drop it from one session.
 */
export function markShared(sessions: SessionOverview[]): void {
  const running = sessions.filter((s) => s.running);
  for (const s of running) {
    const shared: { item: string; with: string }[] = [];
    for (const k of s.keys) {
      if (/^below\//i.test(k)) continue;
      const other = running.find((o) => o.id !== s.id && o.keys.some((ok) => ok.toLowerCase() === k.toLowerCase()));
      if (other) shared.push({ item: k, with: other.title || other.id.slice(0, 8) });
    }
    if (shared.length) s.shared = shared;
  }
}
