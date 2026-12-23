import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearAsks } from './slackTags.js';
import { loadSlackAuth, parseSlackFileUrl, parseSlackUrl, SlackClient, slackMessageUrl, type SlackLink } from '../../lib/slack.js';
import { toSlackRichText, toSlackText } from '../../lib/slackFormat.js';

/**
 * `jirallm slack:draft`: puts a reply in the user's own Slack Drafts (Slack's `drafts.*` API, the one
 * Slack's clients use; it needs the browser token, xoxc- + d cookie). A draft posts nothing: the user
 * reads it in Slack, edits it if needed, and sends it there. This module calls no method that posts.
 */
export type SlackDraftOptions = { file?: string; topLevel?: boolean; delete?: boolean };

type Destination = { channel_id: string; thread_ts?: string; broadcast?: boolean };
type Draft = { id: string; destinations?: Destination[]; last_updated_ts?: string; is_sent?: boolean; is_deleted?: boolean };

/** The methods a draft may use: none of them posts a message. */
const DRAFT_METHODS = new Set(['drafts.list', 'drafts.create', 'drafts.update', 'drafts.delete']);

/** Slack wants the draft's last-updated ts with 7 decimals ("1700000000.123" → "1700000000.1230000"). */
export function padDraftTs(ts: string): string {
  const dot = ts.indexOf('.');
  return dot < 0 ? ts : `${ts.slice(0, dot)}.${ts.slice(dot + 1).padEnd(7, '0')}`;
}

/** Where the draft goes: the thread of the linked message, or the conversation itself with `topLevel`. */
export function draftDestination(link: SlackLink, topLevel?: boolean): Destination {
  return topLevel ? { channel_id: link.channel } : { channel_id: link.channel, thread_ts: link.threadTs ?? link.ts, broadcast: false };
}

const sameDestination = (a: Destination | undefined, b: Destination) => a?.channel_id === b.channel_id && (a.thread_ts ?? '') === (b.thread_ts ?? '');

export class SlackDrafts {
  constructor(private readonly slack: Pick<SlackClient, 'call'>) {}

  private call<T>(method: string, params: Record<string, string>) {
    if (!DRAFT_METHODS.has(method)) throw new Error(`slack:draft never calls ${method}`);
    return this.slack.call<T>(method, params);
  }

  /** The unsent draft already waiting for this conversation or thread (Slack keeps one per place). */
  async existing(dest: Destination): Promise<Draft | undefined> {
    const { drafts = [] } = await this.call<{ drafts?: Draft[] }>('drafts.list', { is_active: 'true', limit: '100' });
    return drafts.find((d) => !d.is_sent && !d.is_deleted && sameDestination(d.destinations?.[0], dest));
  }

  /** Creates the draft, or replaces the text of the one already there. */
  async save(dest: Destination, text: string): Promise<{ id: string; updated: boolean }> {
    const body = {
      blocks: JSON.stringify([toSlackRichText(text)]),
      destinations: JSON.stringify([dest]),
      client_msg_id: randomUUID(),
      file_ids: '[]',
    };
    const old = await this.existing(dest);
    if (old?.last_updated_ts) {
      const res = await this.call<{ draft?: Draft }>('drafts.update', { ...body, draft_id: old.id, client_last_updated_ts: padDraftTs(old.last_updated_ts) });
      return { id: res.draft?.id ?? old.id, updated: true };
    }
    // Slack's own apps mark a thread reply draft is_from_composer=false; with true, Slack desktop opened a
    // thread draft in the channel's composer (2026-12-09). A channel message draft keeps true.
    const res = await this.call<{ draft?: Draft }>('drafts.create', { ...body, is_from_composer: dest.thread_ts ? 'false' : 'true' });
    return { id: res.draft?.id ?? '?', updated: false };
  }

  /** The ids of the drafts still waiting unsent. */
  async activeIds(): Promise<Set<string>> {
    const { drafts = [] } = await this.call<{ drafts?: Draft[] }>('drafts.list', { is_active: 'true', limit: '100' });
    return new Set(drafts.filter((d) => !d.is_sent && !d.is_deleted).map((d) => d.id));
  }

  async remove(dest: Destination): Promise<boolean> {
    const old = await this.existing(dest);
    if (!old?.last_updated_ts) return false;
    await this.call('drafts.delete', { draft_id: old.id, client_last_updated_ts: padDraftTs(old.last_updated_ts) });
    return true;
  }
}

async function resolveLink(slack: SlackClient, url: string): Promise<SlackLink> {
  return parseSlackFileUrl(url) ? slack.resolveLink(url) : parseSlackUrl(url);
}

/**
 * A link to a reply without ?thread_ts= names the reply, not its thread: a draft with the reply as
 * thread_ts lands in a thread of its own under that reply (2026-12-14). Reads the message
 * (conversations.replies, read-only) and returns the link with the real parent.
 */
export async function withThreadParent(slack: Pick<SlackClient, 'call'>, link: SlackLink): Promise<SlackLink> {
  if (link.threadTs) return link;
  const page = await slack.call<{ messages?: Array<{ ts?: string; thread_ts?: string }> }>('conversations.replies', { channel: link.channel, ts: link.ts, limit: '1' });
  const parent = page.messages?.[0]?.thread_ts;
  return parent && parent !== link.ts ? { ...link, threadTs: parent } : link;
}

export async function runSlackDraft(url: string, text: string | undefined, opts: SlackDraftOptions, client?: SlackClient): Promise<void> {
  const auth = client ? undefined : await loadSlackAuth();
  if (auth && !auth.token.startsWith('xoxc-')) {
    throw new Error('Slack drafts need the browser token (xoxc- + d cookie): `jirallm slack:auth` with that token. Use `jirallm slack:copy` meanwhile.');
  }
  const slack = client ?? new SlackClient(auth!);
  const link = await withThreadParent(slack, await resolveLink(slack, url));
  const dest = draftDestination(link, opts.topLevel);
  const drafts = new SlackDrafts(slack);
  const where = dest.thread_ts ? `reply in the thread ${slackMessageUrl({ ...link, ts: dest.thread_ts, threadTs: undefined })}` : `message in the conversation ${link.channel}`;
  if (opts.delete) {
    console.log((await drafts.remove(dest)) ? `✓ Deleted the draft ${where}.` : `No draft waiting as a ${where}.`);
    return;
  }
  const body = opts.file ? readFileSync(opts.file, 'utf8') : text;
  if (!body?.trim()) throw new Error('No text: pass it as an argument or with --file <path>.');
  const { id, updated } = await drafts.save(dest, body);
  rememberDraft(process.env.CLAUDE_CODE_SESSION_ID, id);
  console.log(toSlackText(body));
  console.log(`\n✓ ${updated ? 'Updated the draft' : 'Saved a draft'} (${where}) in your Slack Drafts: nothing was sent. Read it in Slack and send it from there. Slack apps already open may only show it after a reload (Ctrl+R) or on reopening: tell the user so.`);
}

const SESSIONS_DIR = path.join(os.tmpdir(), 'jirallm-sessions');
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The drafts a session saved (`<id>.drafts`), so the watch knows when the user sent them. */
export function rememberDraft(session: string | undefined, draftId: string, sessionsDir = SESSIONS_DIR): void {
  if (!session || !SESSION_ID.test(session) || !/^\w{1,40}$/.test(draftId)) return;
  const file = path.join(sessionsDir, `${session}.drafts`);
  let ids: string[] = [];
  try {
    ids = JSON.parse(readFileSync(file, 'utf8')) as string[];
  } catch {
    // First one.
  }
  try {
    writeFileSync(file, JSON.stringify([...new Set([...ids, draftId])]));
  } catch {
    // Best effort.
  }
}

/**
 * Drafts a session saved that left the user's Drafts (sent, or deleted): the session's pending "it is in
 * your Drafts" step is done, so its question and phone reminder go. A top-level draft in a channel no
 * session follows never came back as "(all by me)", and the To-do stayed after the user sent it
 * (2026-12-23, #b9a7). Returns the sessions cleared.
 */
export async function settleSentDrafts(drafts: Pick<SlackDrafts, 'activeIds'>, sessionsDir = SESSIONS_DIR): Promise<string[]> {
  let files: string[];
  try {
    files = readdirSync(sessionsDir).filter((f) => f.endsWith('.drafts'));
  } catch {
    return [];
  }
  if (!files.length) return [];
  const active = await drafts.activeIds();
  const cleared: string[] = [];
  for (const f of files) {
    const session = f.slice(0, -'.drafts'.length);
    const file = path.join(sessionsDir, f);
    let ids: string[] = [];
    try {
      ids = JSON.parse(readFileSync(file, 'utf8')) as string[];
    } catch {
      // Unreadable: drop it.
    }
    const left = ids.filter((id) => active.has(id));
    if (left.length === ids.length && ids.length) continue;
    if (left.length) writeFileSync(file, JSON.stringify(left));
    else rmSync(file, { force: true });
    let asks = '';
    try {
      asks = (JSON.parse(readFileSync(path.join(sessionsDir, `${session}.asks`), 'utf8')) as { text?: string }).text ?? '';
    } catch {
      // Nothing pending.
    }
    if (!left.length && /\bdrafts?\b/i.test(asks) && existsSync(path.join(sessionsDir, `${session}.asks`)) && clearAsks(session, sessionsDir)) cleared.push(session);
  }
  return cleared;
}
