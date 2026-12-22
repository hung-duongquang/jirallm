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
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeUri, extensionAvailable, installExtension, openUri } from '../../lib/vscodeExtension.js';
import { newSessionUri, savePrompt, newPromptsDir } from './newSession.js';
import { openJirallmWindow } from './resume.js';
import { shownTitle } from './sessions.js';

/** Context size (tokens) from which a pinned project hands off at the end of a turn. */
export const HANDOFF_TOKENS = 150_000;
/** The marks that make a session the project: they move to the new session. */
const CARRIED = ['project', 'everystop', 'follow', 'note'] as const;
/** A handoff note's file name: HANDOFF.md, or a project's own (HANDOFF-bike.md) when two share a folder. */
export const NOTE_NAME = /^HANDOFF[\w.-]*\.md$/;

const SESSION_ID = /^[0-9a-f-]{8,}$/i;

/** The new session's first prompt. No ticket keys, no thread text: only where to read on. */
export function handoffPrompt(oldId: string, note = 'HANDOFF.md'): string {
  return [
    `You take over this project from the earlier session #${oldId.slice(0, 4)}, whose conversation had grown too long to carry on cheaply.`,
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
  return moved;
}

/** The transcript of a session, for its title. */
function transcriptOf(id: string): string {
  const root = path.join(os.homedir(), '.claude', 'projects');
  try {
    for (const dir of readdirSync(root)) {
      const file = path.join(root, dir, `${id}.jsonl`);
      if (existsSync(file)) return file;
    }
  } catch {
    // No projects folder.
  }
  return '';
}

export type HandoffOptions = { cwd: string; note?: string; sessionsDir?: string; closeAfterMs?: number; open?: (uri: string) => void; newId?: string };

/** Starts the new session and closes the old one; returns what it did. */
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
  const token = savePrompt(handoffPrompt(oldId, note), newPromptsDir(sessionsDir), { sessionId: newId, name });
  const open = opts.open ?? openUri;
  if (opts.open || (extensionAvailable() && !installExtension())) open(newSessionUri(token, cwd));
  else openJirallmWindow(['new', '--start', token], cwd, 'claude');
  // The old session is still ending its turn: /exit once it is idle.
  await new Promise((r) => setTimeout(r, opts.closeAfterMs ?? 20_000));
  if (opts.open || extensionAvailable()) open(closeUri(oldId, { handoff: true }));
  return `#${oldId.slice(0, 4)} handed off to #${newId.slice(0, 4)} "${name}" (moved: ${moved.join(', ') || 'nothing'})`;
}
