/**
 * `jirallm who <link|KEY>`: which Claude session has a Slack thread, PR, run or ticket, and where it
 * stands. Two sessions once took a teammate's request and both stopped to ask the user, who could not
 * tell from anything they saw whether the request was being worked on, or where. The answer names each
 * session by the title on its terminal tab, says whether it runs, its verdict and its last words.
 */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { isRunning } from './resume.js';
import os from 'node:os';
import path from 'node:path';
import { extensionAvailable, focusUri, installExtension, openUri } from '../../lib/vscodeExtension.js';
import { followList, itemsNamed, ticketList } from './follows.js';
import { sessionCwd } from './notify.js';
import { VERDICT_LABEL } from './sessionTriage.js';
import { claudeSessions, type SessionOverview } from './sessions.js';

const KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g;

export type WhoHit = { session: SessionOverview; via: string[] };

/** The sessions that follow what `target` names, or work on a ticket it names (a Slack thread: the tickets of its export too). */
export function whoHas(
  outputDir: string,
  target: string,
  sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions'),
  now = Date.now(),
  sessions: SessionOverview[] = claudeSessions(outputDir, 7, sessionsDir, now)
): WhoHit[] {
  const items = new Set(itemsNamed(target).map((i) => i.toLowerCase()));
  const keys = new Set((target.toUpperCase().match(KEY) ?? []).filter((k) => !/^P\d/.test(k)));
  const slackDir = [...items].find((i) => i.startsWith('slack/'))?.slice(6);
  if (slackDir) {
    const thread = path.join(outputDir, 'slack', slackDir, 'thread.md');
    if (existsSync(thread)) {
      const text = readFileSync(thread, 'utf8').split(/^# In the channel, outside the thread/m)[0] ?? '';
      for (const k of text.match(KEY) ?? []) keys.add(k);
    }
  }
  const hits: WhoHit[] = [];
  for (const s of sessions) {
    const via: string[] = [];
    if (followList(s.id, sessionsDir).some((f) => items.has(f.toLowerCase()) || (f.startsWith('below/') && items.has(`slack/${f.slice(6)}`)))) via.push('follows it');
    const mine = ticketList(s.id, sessionsDir).filter((k) => keys.has(k.toUpperCase()));
    if (mine.length) via.push(`works on ${mine.join(', ')}`);
    if (via.length) hits.push({ session: s, via });
  }
  // Running first, then the most recent.
  return hits.sort((a, b) => Number(b.session.running) - Number(a.session.running) || b.session.lastActivity.localeCompare(a.session.lastActivity));
}

/** What the ui shows beside a Slack tag: the session that has its thread (running first), if any. */
export type TagHandler = { id: string; title: string; running: boolean; via: string };

/** For each Slack tag folder, the session that has the thread (follows it, or works on a ticket it names). */
export function tagHandlers(
  outputDir: string,
  dirs: string[],
  sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions'),
  now = Date.now()
): Record<string, TagHandler> {
  const sessions = claudeSessions(outputDir, 7, sessionsDir, now);
  const out: Record<string, TagHandler> = {};
  for (const dir of dirs) {
    const hit = whoHas(outputDir, `slack/${dir}`, sessionsDir, now, sessions)[0];
    if (hit) out[dir] = { id: hit.session.id, title: hit.session.title, running: hit.session.running, via: hit.via.join(', ') };
  }
  return out;
}

const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The session's last answer to the user (the last assistant text at the end of its transcript), '' if none. */
export function lastWords(id: string, sessionsDir: string, maxBytes = 512 * 1024): string {
  try {
    const transcript = readFileSync(path.join(sessionsDir, `${id}.start`), 'utf8').split('\n')[2]?.trim();
    if (!transcript) return '';
    const fd = openSync(transcript, 'r');
    let text: string;
    try {
      const size = fstatSync(fd).size;
      const len = Math.min(size, maxBytes);
      const buf = Buffer.alloc(len);
      text = buf.subarray(0, readSync(fd, buf, 0, len, size - len)).toString('utf8');
    } finally {
      closeSync(fd);
    }
    let last = '';
    for (const line of text.split('\n')) {
      if (!line.includes('"assistant"')) continue;
      try {
        const e = JSON.parse(line) as { type?: string; message?: { content?: { type?: string; text?: string }[] } };
        if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
        const t = e.message.content.filter((c) => c.type === 'text' && c.text).map((c) => c.text).join(' ');
        if (t.trim()) last = t;
      } catch {
        // A cut first line.
      }
    }
    return last.replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

export function whoText(hits: WhoHit[], target: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): string {
  if (!hits.length) return `No Claude session has ${target}: nobody works on it. Start one with \`jirallm slack:handle <folder>\` or Handle in \`jirallm ui\`.`;
  return hits
    .map(({ session: s, via }) => {
      const state = s.running ? 'running' : 'closed';
      const words = lastWords(s.id, sessionsDir) || s.reply || '';
      const said = words ? `\n    last said: ${short(words, 400)}` : '';
      return `- "${s.title || s.id.slice(0, 8)}" (${state}, ${VERDICT_LABEL[s.triage.verdict]}; ${via.join(', ')}) — resume id ${s.id}${said}`;
    })
    .join('\n');
}

export function runWho(target: string, opts: { outputDir?: string }): void {
  const outputDir = path.resolve(opts.outputDir ?? 'jira-export');
  const hits = whoHas(outputDir, target);
  console.log(whoText(hits, target));
  if (hits.some((h) => h.session.running)) console.log('\nTo answer one: `jirallm focus <its title or resume id>` brings its terminal to the front in VS Code.');
}

/** `jirallm asks`: every running session waiting on a question to the user, oldest question first, with its tag to jump there. */
export function asksText(sessions: SessionOverview[]): string {
  const waiting = sessions.filter((s) => s.running && s.asks).sort((a, b) => a.asks!.at.localeCompare(b.asks!.at));
  if (!waiting.length) return 'No session is waiting for you.';
  return [
    `${waiting.length} session${waiting.length === 1 ? ' asks' : 's ask'} you (answer in its terminal: \`jirallm focus <tag>\`):`,
    ...waiting.map((s) => `- #${s.id.slice(0, 4)} "${s.title.replace(/\s+·\s+#[0-9a-f]{2,4}$/i, '')}" (${s.asks!.at.slice(11, 16)} UTC): ${s.asks!.text}`),
  ].join('\n');
}

export function runAsks(opts: { outputDir?: string }): void {
  const here = claudeSessions(path.resolve(opts.outputDir ?? 'jira-export'));
  // A side-project session the workspace lists already must not come twice (#f827, 2026-12-24).
  console.log(asksText([...here, ...otherFolderAsks(undefined, new Set(here.map((x) => x.id)))]));
}

/**
 * Running sessions in other folders (a pinned side project) with a question open: the phone reminder
 * named #61eb's question, `jirallm asks` said nobody waited (2026-12-23), as it listed this workspace only.
 */
export function otherFolderAsks(sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions'), skip = new Set<string>()): SessionOverview[] {
  const out: SessionOverview[] = [];
  let files: string[];
  try {
    files = readdirSync(sessionsDir).filter((f) => f.endsWith('.asks'));
  } catch {
    return out;
  }
  for (const f of files) {
    const id = f.slice(0, -'.asks'.length);
    if (skip.has(id) || !isRunning(id, sessionsDir)) continue;
    const cwd = sessionCwd(id, sessionsDir);
    if (cwd && existsSync(path.join(cwd, 'jira-export'))) continue; // a workspace session: claudeSessions has it
    try {
      const asks = JSON.parse(readFileSync(path.join(sessionsDir, f), 'utf8')) as { at: string; text: string };
      let title = '';
      try {
        title = readFileSync(path.join(sessionsDir, `${id}.title`), 'utf8').trim();
      } catch {
        // Untitled.
      }
      out.push({ id, title, running: true, asks } as unknown as SessionOverview);
    } catch {
      // Unreadable.
    }
  }
  return out;
}

/**
 * The sessions `query` names: a session id (or its first characters), words of its tab title, or a
 * link / key it has (as `who`). Running sessions only, unless none runs.
 */
export function sessionsNamed(outputDir: string, query: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): SessionOverview[] {
  const all = claudeSessions(outputDir, 7, sessionsDir);
  const q = query.trim().toLowerCase().replace(/^#/, '');
  // "#2c22" / "2c22": the tag at the end of every session title (its id's first characters).
  let found = /^[0-9a-f-]{4,}$/.test(q) ? all.filter((s) => s.id.startsWith(q)) : [];
  if (!found.length) found = all.filter((s) => s.title.toLowerCase().includes(q));
  if (!found.length) found = whoHas(outputDir, query, sessionsDir).map((h) => h.session);
  const running = found.filter((s) => s.running);
  return running.length ? running : found;
}

/** `jirallm focus <query>`: brings the session's VS Code terminal to the front (the extension finds it by its Claude process). */
export function runFocus(query: string, opts: { outputDir?: string }): void {
  const outputDir = path.resolve(opts.outputDir ?? 'jira-export');
  const found = sessionsNamed(outputDir, query);
  if (!found.length) throw new Error(`No Claude session matches "${query}". \`jirallm resume\` lists them.`);
  if (found.length > 1) {
    console.log(`${found.length} sessions match "${query}"; say which (title words or resume id):`);
    for (const s of found) console.log(`- "${s.title}" (${s.running ? 'running' : 'closed'}) — ${s.id}`);
    return;
  }
  const s = found[0]!;
  if (!extensionAvailable()) throw new Error('The jirallm VS Code extension is not in this install.');
  const err = installExtension();
  if (err) throw new Error(err);
  openUri(focusUri(s.id, sessionCwd(s.id)));
  console.log(`Brought "${s.title}" to the front in VS Code${s.running ? '' : ' (it was closed: resuming it in a new terminal)'}.`);
}
