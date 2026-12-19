import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadSlackAuth, parseSlackFileUrl, parseSlackUrl, SlackClient, slackMessageUrl } from '../../lib/slack.js';
import { toSlackRichText, toSlackText } from '../../lib/slackFormat.js';
/** The methods a draft may use: none of them posts a message. */
const DRAFT_METHODS = new Set(['drafts.list', 'drafts.create', 'drafts.update', 'drafts.delete']);
/** Slack wants the draft's last-updated ts with 7 decimals ("1700000000.123" → "1700000000.1230000"). */
export function padDraftTs(ts) {
    const dot = ts.indexOf('.');
    return dot < 0 ? ts : `${ts.slice(0, dot)}.${ts.slice(dot + 1).padEnd(7, '0')}`;
}
/** Where the draft goes: the thread of the linked message, or the conversation itself with `topLevel`. */
export function draftDestination(link, topLevel) {
    return topLevel ? { channel_id: link.channel } : { channel_id: link.channel, thread_ts: link.threadTs ?? link.ts, broadcast: false };
}
const sameDestination = (a, b) => a?.channel_id === b.channel_id && (a.thread_ts ?? '') === (b.thread_ts ?? '');
export class SlackDrafts {
    slack;
    constructor(slack) {
        this.slack = slack;
    }
    call(method, params) {
        if (!DRAFT_METHODS.has(method))
            throw new Error(`slack:draft never calls ${method}`);
        return this.slack.call(method, params);
    }
    /** The unsent draft already waiting for this conversation or thread (Slack keeps one per place). */
    async existing(dest) {
        const { drafts = [] } = await this.call('drafts.list', { is_active: 'true', limit: '100' });
        return drafts.find((d) => !d.is_sent && !d.is_deleted && sameDestination(d.destinations?.[0], dest));
    }
    /** Creates the draft, or replaces the text of the one already there. */
    async save(dest, text) {
        const body = {
            blocks: JSON.stringify([toSlackRichText(text)]),
            destinations: JSON.stringify([dest]),
            client_msg_id: randomUUID(),
            file_ids: '[]',
        };
        const old = await this.existing(dest);
        if (old?.last_updated_ts) {
            const res = await this.call('drafts.update', { ...body, draft_id: old.id, client_last_updated_ts: padDraftTs(old.last_updated_ts) });
            return { id: res.draft?.id ?? old.id, updated: true };
        }
        // Slack's own apps mark a thread reply draft is_from_composer=false; with true, Slack desktop opened a
        // thread draft in the channel's composer (2026-12-09). A channel message draft keeps true.
        const res = await this.call('drafts.create', { ...body, is_from_composer: dest.thread_ts ? 'false' : 'true' });
        return { id: res.draft?.id ?? '?', updated: false };
    }
    async remove(dest) {
        const old = await this.existing(dest);
        if (!old?.last_updated_ts)
            return false;
        await this.call('drafts.delete', { draft_id: old.id, client_last_updated_ts: padDraftTs(old.last_updated_ts) });
        return true;
    }
}
async function resolveLink(slack, url) {
    return parseSlackFileUrl(url) ? slack.resolveLink(url) : parseSlackUrl(url);
}
/**
 * A link to a reply without ?thread_ts= names the reply, not its thread: a draft with the reply as
 * thread_ts lands in a thread of its own under that reply (2026-12-14). Reads the message
 * (conversations.replies, read-only) and returns the link with the real parent.
 */
export async function withThreadParent(slack, link) {
    if (link.threadTs)
        return link;
    const page = await slack.call('conversations.replies', { channel: link.channel, ts: link.ts, limit: '1' });
    const parent = page.messages?.[0]?.thread_ts;
    return parent && parent !== link.ts ? { ...link, threadTs: parent } : link;
}
export async function runSlackDraft(url, text, opts, client) {
    const auth = client ? undefined : await loadSlackAuth();
    if (auth && !auth.token.startsWith('xoxc-')) {
        throw new Error('Slack drafts need the browser token (xoxc- + d cookie): `jirallm slack:auth` with that token. Use `jirallm slack:copy` meanwhile.');
    }
    const slack = client ?? new SlackClient(auth);
    const link = await withThreadParent(slack, await resolveLink(slack, url));
    const dest = draftDestination(link, opts.topLevel);
    const drafts = new SlackDrafts(slack);
    const where = dest.thread_ts ? `reply in the thread ${slackMessageUrl({ ...link, ts: dest.thread_ts, threadTs: undefined })}` : `message in the conversation ${link.channel}`;
    if (opts.delete) {
        console.log((await drafts.remove(dest)) ? `✓ Deleted the draft ${where}.` : `No draft waiting as a ${where}.`);
        return;
    }
    const body = opts.file ? readFileSync(opts.file, 'utf8') : text;
    if (!body?.trim())
        throw new Error('No text: pass it as an argument or with --file <path>.');
    const { updated } = await drafts.save(dest, body);
    console.log(toSlackText(body));
    console.log(`\n✓ ${updated ? 'Updated the draft' : 'Saved a draft'} (${where}) in your Slack Drafts: nothing was sent. Read it in Slack and send it from there. Slack apps already open may only show it after a reload (Ctrl+R) or on reopening: tell the user so.`);
}
//# sourceMappingURL=slackDraft.js.map