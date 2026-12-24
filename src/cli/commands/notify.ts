// `jirallm notify`: a toast on this computer for something a teammate asked the user, so the laptop
// shows it like a Slack mention. Claude's own PushNotification reaches the phone (Remote Control);
// the agent guide has a session send both, once when it picks the request up and once when it is done.
// With --session, the toast's "Go to session" brings that session's VS Code terminal to the front.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extensionAvailable, focusUri, installExtension } from '../../lib/vscodeExtension.js';
import { toast } from './prStatus.js';
import { hasSlackToken, loadSlackAuth, SlackClient } from '../../lib/slack.js';

/** Where the phone alert sends the user: the Claude app lists the Remote Control sessions there. */
export const CLAUDE_SESSIONS_URL = 'https://claude.ai/code';
/** The last line of every phone reminder: how the To-do sweep knows jirallm's own items. */
export const PHONE_LINE = `Answer in the Claude app: ${CLAUDE_SESSIONS_URL}`;

/** The Slackbot reminder text for --phone: the notice and where to answer. */
export function phoneText(text: string, url?: string): string {
  return `${text.replace(/\s+/g, ' ').trim()}\n${url ? `${url}\n` : ''}${PHONE_LINE}`;
}

export type PhoneClient = Pick<SlackClient, 'remindSelf' | 'completeLater'>;

async function phoneClient(): Promise<PhoneClient | undefined> {
  return (await hasSlackToken()) ? new SlackClient(await loadSlackAuth()) : undefined;
}

const SESSIONS_DIR = path.join(os.tmpdir(), 'jirallm-sessions');

/** The session's pending question file (`<id>.asks`, stop.mjs), parsed; undefined when none. */
function readAsks(file: string): { at?: string; text?: string; phone?: string[] } | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as { at?: string; text?: string; phone?: string[] };
  } catch {
    return undefined;
  }
}

/**
 * --phone: the notice as a Slackbot reminder to yourself, so the phone's Slack app shows it wherever
 * the user is. Its item in Slack's To-do ("Later") list then behaves like the jirallm ui's question banner:
 * with a session whose question (`<id>.asks`) is still open, the item ids go into that file and stay
 * until the user answers in the session (the prompt hook completes them, `jirallm asks --done`);
 * otherwise (no session, or already answered) they are completed right away.
 * Skipped, with a line, when Slack is not set up or refuses.
 */
export async function remindPhone(
  text: string,
  opts: { url?: string; session?: string; sessionsDir?: string; client?: PhoneClient } = {}
): Promise<string> {
  try {
    const client = opts.client ?? (await phoneClient());
    if (!client) return 'Phone: Slack not set up (`jirallm slack:auth`), skipped.';
    const file =
      opts.session && /^[\w-]{1,100}$/.test(opts.session)
        ? path.join(opts.sessionsDir ?? SESSIONS_DIR, `${opts.session}.asks`)
        : '';
    const asked = file ? readAsks(file)?.at : undefined;
    const items = await client.remindSelf(phoneText(text, opts.url));
    const now = file ? readAsks(file) : undefined;
    if (asked && now?.at === asked) {
      try {
        // r+: never brings back a file the prompt hook removed meanwhile (the content only grows).
        writeFileSync(file, JSON.stringify({ ...now, phone: [...(now.phone ?? []), ...items] }), { flag: 'r+' });
        return 'Phone: sent as a Slackbot reminder; it stays in your Slack To-do (Later) until you answer the session.';
      } catch {
        // Answered meanwhile: complete it below.
      }
    }
    for (const id of items) await client.completeLater(id);
    return 'Phone: sent as a Slackbot reminder (marked complete once it fired).';
  } catch (err) {
    return `Phone: not sent (${err instanceof Error ? err.message : String(err)}).`;
  }
}

/**
 * The safety net for phone reminders: jirallm's items in Slack's To-do list (they end with the Claude app
 * line) that no open question holds any more are completed. The prompt hook's `asks --done` runs detached
 * and can fail unseen: #4e37's question was answered at 09:20 and its To-do stayed (2026-12-22). Items a
 * few minutes old are left alone: their ids reach the question's file only after the reminder fires.
 */
export async function sweepPhone(
  client: { openLaterReminders(): Promise<{ id: string; created: number; text: string }[]>; completeLater(id: string): Promise<void> },
  sessionsDir = SESSIONS_DIR,
  now = Date.now()
): Promise<string[]> {
  const held = new Set<string>();
  try {
    for (const f of readdirSync(sessionsDir)) {
      if (!f.endsWith('.asks')) continue;
      // A handed-off session's question is settled: its successor asks again if it still matters. #b24c and
      // #969d kept two side-income questions each in the To-do list a day after their handoff (2026-12-24).
      const id = f.slice(0, -'.asks'.length);
      if (existsSync(path.join(sessionsDir, `${id}.handedoff`))) {
        rmSync(path.join(sessionsDir, f), { force: true });
        continue;
      }
      for (const p of readAsks(path.join(sessionsDir, f))?.phone ?? []) held.add(p);
    }
  } catch {
    return [];
  }
  const done: string[] = [];
  for (const item of await client.openLaterReminders()) {
    if (!item.text.includes(PHONE_LINE) || held.has(item.id) || now / 1000 - item.created < 180) continue;
    await client.completeLater(item.id).catch(() => {});
    done.push(item.id);
  }
  return done;
}

/** `jirallm asks --done <item ids>`: the hooks' way to complete phone reminders of answered questions. */
export async function completePhone(itemIds: string[], client?: PhoneClient): Promise<void> {
  const c = client ?? (await phoneClient());
  if (!c) return;
  for (const id of itemIds) {
    if (/^\w{1,40}$/.test(id)) await c.completeLater(id).catch(() => {});
  }
}

export type NotifyOptions = { url?: string; session?: string; show?: typeof toast };

/** "ZOD-4455 · Linh: pull main + deploy feature3 → on it" → title "ZOD-4455 · Linh", body the rest. */
export function splitNotice(text: string): { title: string; body: string } {
  const t = text.replace(/\s+/g, ' ').trim();
  const colon = t.indexOf(': ');
  if (colon > 0 && colon <= 60) return { title: t.slice(0, colon), body: t.slice(colon + 2) };
  return { title: 'jirallm', body: t };
}

/** The folder a session runs in (its `.open` marker, else its handshake), '' when unknown. */
export function sessionCwd(id: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): string {
  for (const [file, line] of [[`${id}.open`, 0], [`${id}.start`, 0]] as const) {
    try {
      const dir = readFileSync(path.join(sessionsDir, file), 'utf8').split('\n')[line]?.trim() ?? '';
      if (dir && existsSync(dir)) return dir;
    } catch {
      // Next.
    }
  }
  return '';
}

export function runNotify(words: string[], opts: NotifyOptions = {}): void {
  const text = words.join(' ').trim();
  if (!text) throw new Error('Nothing to notify: give the message, e.g. jirallm notify "ZOD-4455 · Linh: deploy feature3 → on it"');
  const { title, body } = splitNotice(text);
  const show = opts.show ?? toast;
  const buttons = opts.url ? [{ label: 'Open', url: opts.url }] : [];
  if (opts.session && /^[\w-]{1,100}$/.test(opts.session) && (opts.show || (extensionAvailable() && !installExtension()))) {
    buttons.unshift({ label: 'Go to session', url: focusUri(opts.session, sessionCwd(opts.session)) });
  }
  show(title, [body], opts.url, buttons);
  console.log(process.platform === 'win32' || opts.show ? `Notified: ${title}: ${body}` : 'No toast on this platform (Windows only); nothing shown.');
}
