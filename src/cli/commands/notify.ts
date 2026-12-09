// `jirallm notify`: a toast on this computer for something a teammate asked the user, so the laptop
// shows it like a Slack mention. Claude's own PushNotification reaches the phone (Remote Control);
// the agent guide has a session send both, once when it picks the request up and once when it is done.
import { toast } from './prStatus.js';

export type NotifyOptions = { url?: string; show?: typeof toast };

/** "ZOD-4455 · Linh: pull main + deploy feature3 → on it" → title "ZOD-4455 · Linh", body the rest. */
export function splitNotice(text: string): { title: string; body: string } {
  const t = text.replace(/\s+/g, ' ').trim();
  const colon = t.indexOf(': ');
  if (colon > 0 && colon <= 60) return { title: t.slice(0, colon), body: t.slice(colon + 2) };
  return { title: 'jirallm', body: t };
}

export function runNotify(words: string[], opts: NotifyOptions = {}): void {
  const text = words.join(' ').trim();
  if (!text) throw new Error('Nothing to notify: give the message, e.g. jirallm notify "ZOD-4455 · Linh: deploy feature3 → on it"');
  const { title, body } = splitNotice(text);
  const show = opts.show ?? toast;
  show(title, [body], opts.url, opts.url ? [{ label: 'Open', url: opts.url }] : []);
  console.log(process.platform === 'win32' || opts.show ? `Notified: ${title}: ${body}` : 'No toast on this platform (Windows only); nothing shown.');
}
