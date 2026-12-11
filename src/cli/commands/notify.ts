// `jirallm notify`: a toast on this computer for something a teammate asked the user, so the laptop
// shows it like a Slack mention. Claude's own PushNotification reaches the phone (Remote Control);
// the agent guide has a session send both, once when it picks the request up and once when it is done.
// With --session, the toast's "Go to session" brings that session's VS Code terminal to the front.
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extensionAvailable, focusUri, installExtension } from '../../lib/vscodeExtension.js';
import { toast } from './prStatus.js';
import { hasSlackToken, loadSlackAuth, SlackClient } from '../../lib/slack.js';

/** Where the phone alert sends the user: the Claude app lists the Remote Control sessions there. */
export const CLAUDE_SESSIONS_URL = 'https://claude.ai/code';

/** The Slackbot reminder text for --phone: the notice and where to answer. */
export function phoneText(text: string, url?: string): string {
  return `${text.replace(/\s+/g, ' ').trim()}\n${url ? `${url}\n` : ''}Answer in the Claude app: ${CLAUDE_SESSIONS_URL}`;
}

/**
 * --phone: the notice as a Slackbot reminder to yourself, so the phone's Slack app shows it wherever
 * the user is. Skipped, with a line, when Slack is not set up or refuses.
 */
export async function remindPhone(
  text: string,
  url?: string,
  remind?: (text: string) => Promise<void>
): Promise<string> {
  try {
    if (!remind) {
      if (!(await hasSlackToken())) return 'Phone: Slack not set up (`jirallm slack:auth`), skipped.';
      const client = new SlackClient(await loadSlackAuth());
      remind = (t) => client.remindSelf(t);
    }
    await remind(phoneText(text, url));
    return 'Phone: sent as a Slackbot reminder (marked complete once it fired).';
  } catch (err) {
    return `Phone: not sent (${err instanceof Error ? err.message : String(err)}).`;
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
