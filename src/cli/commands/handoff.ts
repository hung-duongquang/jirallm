/**
 * `jirallm handoff <session>`: a pinned project session hands its work to a fresh session. A session
 * worked on around the clock re-reads its whole conversation on every step: the side-income session
 * read ~235k tokens per call over 4,000 calls, 977M tokens in two days, and 20 compactions (2026-12-17).
 * The stop hook asks such a session, once its context passes HANDOFF_TOKENS at the end of a turn, to
 * bring HANDOFF.md in its folder up to date; when it has, the hook runs this. The new session starts in
 * the same folder under a known id, with the project's pin, every-stop notice and follows moved over,
 * and reads HANDOFF.md first; the old one is unpinned, marked done and closed.
 */
import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findTranscript, runningBackgroundTasks } from '../../lib/backgroundTasks.js';
import { closeUri, extensionAvailable, installExtension, openUri } from '../../lib/vscodeExtension.js';
import { newSessionUri, savePrompt, newPromptsDir } from './newSession.js';
import { openJirallmWindow } from './resume.js';
import { shownTitle } from './sessions.js';

/** Context size (tokens) from which a pinned project hands off at the end of a turn. */
export const HANDOFF_TOKENS = 110_000;
/** The marks that make a session the project: they move to the new session. */
const CARRIED = ['project', 'everystop', 'follow', 'note'] as const;
/** A handoff note's file name: HANDOFF.md, or a project's own (HANDOFF-bike.md) when two share a folder. */
export const NOTE_NAME = /^HANDOFF[\w.-]*\.md$/;

const SESSION_ID = /^[0-9a-f-]{8,}$/i;

/** The new session's first prompt. No ticket keys, no thread text: only where to read on. */
export function handoffPrompt(oldId: string, note = 'HANDOFF.md', cold = false): string {
  return [
    `You take over this project from the earlier session #${oldId.slice(0, 4)}, whose conversation had grown too long to carry on cheaply.`,
    ...(cold ? [`It was closed when jirallm moved it here, so it could not bring ${note} up to date first: where the note looks behind, check the files, logs and sites it names before you act on it.`] : []),
    `Read ${note} in this folder first: the goal, the user's rules and decisions, the state and the next steps are there. Then carry on with its next step, under the same rules.`,
    ...(note === 'HANDOFF.md' ? [] : ['Other HANDOFF*.md files in this folder belong to other projects with sessions of their own: do not read them, take on their work or set up their timers.']),
    `Set up again the timers ${note} lists (CronCreate, /loop): the earlier session deleted its own.`,
    `Keep ${note} current as you go: a later session takes over from it the same way.`,
  ].join('\n');
}

/** The session's tab title without its #tag (the new session gets its own). */
export function baseTitle(title: string): string {
  return title.replace(/\s+·\s+#[0-9a-f]{2,4}$/i, '').trim();
}

/** Moves the project marks from the old session to the new one; the old one is marked done. */
export function moveProjectMarks(oldId: string, newId: string, sessionsDir: string, now = new Date()): string[] {
  mkdirSync(sessionsDir, { recursive: true });
  const moved: string[] = [];
  for (const ext of CARRIED) {
    const from = path.join(sessionsDir, `${oldId}.${ext}`);
    if (!existsSync(from)) continue;
    copyFileSync(from, path.join(sessionsDir, `${newId}.${ext}`));
    rmSync(from, { force: true });
    moved.push(ext);
  }
  // Not reopened after a reboot, and "done" to triage: auto-close may close it if the /exit below fails.
  rmSync(path.join(sessionsDir, `${oldId}.open`), { force: true });
  writeFileSync(path.join(sessionsDir, `${oldId}.finished`), now.toISOString());
  writeFileSync(path.join(sessionsDir, `${oldId}.handedoff`), newId);
  rmSync(path.join(sessionsDir, `${oldId}.handoffdue`), { force: true });
  return moved;
}

/** The stop hook's own `jirallm handoff` gets this long before the watch takes over. */
export const HANDOFF_RETRY_AFTER_MS = 2 * 60_000;
/** An older request is dropped: the project moved on some other way. */
const HANDOFF_STALE_MS = 24 * 3600_000;

/**
 * Handoffs the stop hook asked for (`<id>.handoffdue`) that never happened, run again; returns log lines. The old
 * session deleted its timers by then, so without its successor the project does nothing (2026-12-29).
 */
export async function retryHandoffs(opts: { sessionsDir?: string; now?: number; run?: typeof runHandoff } = {}): Promise<string[]> {
  const sessionsDir = opts.sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions');
  const now = opts.now ?? Date.now();
  const lines: string[] = [];
  for (const f of existsSync(sessionsDir) ? readdirSync(sessionsDir).filter((n) => n.endsWith('.handoffdue')) : []) {
    const id = f.slice(0, -'.handoffdue'.length);
    const file = path.join(sessionsDir, f);
    try {
      const due = JSON.parse(readFileSync(file, 'utf8')) as { at: string; cwd: string; note?: string };
      const age = now - Date.parse(due.at);
      if (age < HANDOFF_RETRY_AFTER_MS) continue;
      // Handed off already, no longer the project, or long ago: nothing to retry.
      if (!(age < HANDOFF_STALE_MS) || existsSync(path.join(sessionsDir, `${id}.handedoff`)) || !existsSync(path.join(sessionsDir, `${id}.project`))) {
        rmSync(file, { force: true });
        continue;
      }
      lines.push(`retried: ${await (opts.run ?? runHandoff)(id, { cwd: due.cwd, note: due.note, sessionsDir })}`);
    } catch (err) {
      lines.push(`#${id.slice(0, 4)} failed, next round again (${String(err instanceof Error ? err.message : err).split('\n')[0]})`);
    }
  }
  return lines;
}

/** The context of a transcript's last model call (what resuming it re-reads first), 0 when unknown. */
export function transcriptContextTokens(file: string, maxBytes = 512 * 1024): number {
  let text: string;
  try {
    const fd = openSync(file, 'r');
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      text = buf.subarray(0, readSync(fd, buf, 0, len, size - len)).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return 0;
  }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"usage"')) continue;
    try {
      const e = JSON.parse(lines[i]!) as { type?: string; message?: { usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } } };
      const u = e.type === 'assistant' ? e.message?.usage : undefined;
      if (u) return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    } catch {
      // A cut first line.
    }
  }
  return 0;
}

/**
 * A closed pinned project too long to resume: the note to hand it off from, else undefined. The bike sale
 * was resumed at 09:08 with ~200k tokens of context (all re-read once, the cache long gone), only to hand
 * off two minutes later (2026-12-22); now the new session starts from its note at once.
 */
export function coldHandoffNote(id: string, cwd: string, transcript: string, sessionsDir: string): string | undefined {
  const limit = Number(process.env.JIRALLM_HANDOFF_TOKENS ?? HANDOFF_TOKENS);
  if (!(limit > 0) || !existsSync(path.join(sessionsDir, `${id}.project`)) || !existsSync(path.join(cwd, '.jirallm-project'))) return undefined;
  let note = 'HANDOFF.md';
  try {
    const saved = readFileSync(path.join(sessionsDir, `${id}.note`), 'utf8').trim();
    if (NOTE_NAME.test(saved)) note = saved;
  } catch {
    // HANDOFF.md
  }
  if (!existsSync(path.join(cwd, note))) return undefined;
  return transcriptContextTokens(transcript) >= limit ? note : undefined;
}

/** The transcript of a session, for its title. */
const transcriptOf = (id: string) => findTranscript(id);

export type HandoffOptions = { cwd: string; note?: string; /** The old session is not running: no note update was asked, nothing to close. */ cold?: boolean; sessionsDir?: string; closeAfterMs?: number; open?: (uri: string) => void; newId?: string; /** The old session's background tasks still running (runningBackgroundTasks). */ background?: (id: string) => string[] };

/** Starts the new session and closes the old one; returns what it did. */
/** `jirallm handoff:keep`: no handoff ask for this session for `hours` (hooks/stop.mjs keptUntil). */
export function keepSession(session: string | undefined, hours: number, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions'), now = Date.now()): string {
  if (!session || !SESSION_ID.test(session)) throw new Error('No session: pass --session <id> (inside Claude Code, $CLAUDE_CODE_SESSION_ID names it).');
  // At most 4 h (2027-01-02 audit: kept again and again, the side project ran all day at 150k-367k tokens).
  const h = Number.isFinite(hours) && hours > 0 ? Math.min(hours, 4) : 1;
  const until = new Date(now + h * 3600_000);
  writeFileSync(path.join(sessionsDir, `${session}.keep`), until.toISOString());
  rmSync(path.join(sessionsDir, `${session}.handoff`), { force: true });
  return `Staying in this session until ${until.toLocaleString()}: Claude Code compacts the conversation when it fills up; the handoff question comes back after that, or once the conversation passes ~180k tokens.`;
}

export async function runHandoff(oldId: string, opts: HandoffOptions): Promise<string> {
  if (!SESSION_ID.test(oldId)) throw new Error(`Not a session id: ${oldId}`);
  const cwd = path.resolve(opts.cwd);
  const note = opts.note ?? 'HANDOFF.md';
  if (!NOTE_NAME.test(note)) throw new Error(`Not a handoff note name: ${note}`);
  if (!existsSync(path.join(cwd, note))) throw new Error(`No ${note} in ${cwd}: nothing for a new session to read`);
  const sessionsDir = opts.sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions');
  if (existsSync(path.join(sessionsDir, `${oldId}.handedoff`))) return `#${oldId.slice(0, 4)} was handed off already`;
  const newId = opts.newId ?? randomUUID();
  const transcript = transcriptOf(oldId);
  const base = baseTitle((transcript ? shownTitle(transcript) : '') || 'Project');
  const name = `${base} · #${newId.slice(0, 4)}`;
  const moved = moveProjectMarks(oldId, newId, sessionsDir);
  writeFileSync(path.join(sessionsDir, `${newId}.title`), name);
  const token = savePrompt(handoffPrompt(oldId, note, opts.cold), newPromptsDir(sessionsDir), { sessionId: newId, name });
  const open = opts.open ?? openUri;
  if (opts.open || (extensionAvailable() && !installExtension())) open(newSessionUri(token, cwd));
  else openJirallmWindow(['new', '--start', token], cwd, 'claude');
  if (opts.cold) return `#${oldId.slice(0, 4)} (closed, too long to resume) handed off to #${newId.slice(0, 4)} "${name}" (moved: ${moved.join(', ') || 'nothing'})`;
  // The old session is still ending its turn: /exit once it is idle.
  await new Promise((r) => setTimeout(r, opts.closeAfterMs ?? 20_000));
  const done = `#${oldId.slice(0, 4)} handed off to #${newId.slice(0, 4)} "${name}" (moved: ${moved.join(', ') || 'nothing'})`;
  // /exit with background work running stops on Claude Code's "Background work is running" menu. Leave
  // it: the old session is marked done, so auto-close ends it once its work is finished.
  const busy = (opts.background ?? ((id) => runningBackgroundTasks(id)))(oldId);
  if (busy.length) return `${done}; #${oldId.slice(0, 4)} stays open until its ${busy.length} background task(s) finish`;
  if (opts.open || extensionAvailable()) open(closeUri(oldId, { handoff: true }));
  return done;
}
