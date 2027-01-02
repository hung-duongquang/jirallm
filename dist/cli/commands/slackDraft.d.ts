import { SlackClient, type SlackLink } from '../../lib/slack.js';
/**
 * `jirallm slack:draft`: puts a reply in the user's own Slack Drafts (Slack's `drafts.*` API, the one
 * Slack's clients use; it needs the browser token, xoxc- + d cookie). A draft posts nothing: the user
 * reads it in Slack, edits it if needed, and sends it there. This module calls no method that posts.
 */
export type SlackDraftOptions = {
    file?: string;
    topLevel?: boolean;
    delete?: boolean;
};
type Destination = {
    channel_id: string;
    thread_ts?: string;
    broadcast?: boolean;
};
type Draft = {
    id: string;
    destinations?: Destination[];
    last_updated_ts?: string;
    is_sent?: boolean;
    is_deleted?: boolean;
};
/** Slack wants the draft's last-updated ts with 7 decimals ("1700000000.123" → "1700000000.1230000"). */
export declare function padDraftTs(ts: string): string;
/** Where the draft goes: the thread of the linked message, or the conversation itself with `topLevel`. */
export declare function draftDestination(link: SlackLink, topLevel?: boolean): Destination;
export declare class SlackDrafts {
    private readonly slack;
    constructor(slack: Pick<SlackClient, 'call'>);
    private call;
    /** The unsent draft already waiting for this conversation or thread (Slack keeps one per place). */
    existing(dest: Destination): Promise<Draft | undefined>;
    /** Creates the draft, or replaces the text of the one already there. */
    save(dest: Destination, text: string): Promise<{
        id: string;
        updated: boolean;
    }>;
    /** The ids of the drafts still waiting unsent. */
    activeIds(): Promise<Set<string>>;
    remove(dest: Destination): Promise<boolean>;
}
/**
 * A link to a reply without ?thread_ts= names the reply, not its thread: a draft with the reply as
 * thread_ts lands in a thread of its own under that reply (2026-12-14). Reads the message
 * (conversations.replies, read-only) and returns the link with the real parent.
 */
export declare function withThreadParent(slack: Pick<SlackClient, 'call'>, link: SlackLink): Promise<SlackLink>;
export type MentionCandidate = {
    id: string;
    names: string[];
};
/** "@Name" → "<@U…>" where Name (up to four words) names exactly one candidate; the rest stays as typed. */
export declare function replaceMentions(body: string, people: MentionCandidate[]): {
    text: string;
    tagged: string[];
    unknown: string[];
};
/** The people a draft to this place may tag. Never throws: no candidates when Slack refuses. */
export declare function mentionCandidates(slack: Pick<SlackClient, 'call'>, channel: string, threadTs?: string): Promise<MentionCandidate[]>;
export declare function runSlackDraft(url: string, text: string | undefined, opts: SlackDraftOptions, client?: SlackClient): Promise<void>;
/** The drafts a session saved (`<id>.drafts`), so the watch knows when the user sent them. */
export type DraftInfo = {
    workspace: string;
    channel: string;
    text: string;
    at?: number;
};
export declare function rememberDraft(session: string | undefined, draftId: string, sessionsDir?: string, info?: DraftInfo): void;
/**
 * Drafts a session saved that left the user's Drafts (sent, or deleted): the session's pending "it is in
 * your Drafts" step is done, so its question and phone reminder go. A top-level draft in a channel no
 * session follows never came back as "(all by me)", and the To-do stayed after the user sent it
 * (2026-12-23, #b9a7). Returns the sessions cleared.
 */
/**
 * `sent`: called for each draft that left the Drafts, with what it said and where. The user may send it
 * somewhere else than drafted (a reply drafted in a thread went out as a new message), and the answers to
 * it then never reached the session (2026-12-30): the watch finds the message and has the session follow it.
 */
export declare function settleSentDrafts(drafts: Pick<SlackDrafts, 'activeIds'>, sessionsDir?: string, sent?: (session: string, info: DraftInfo) => Promise<void>): Promise<string[]>;
export {};
//# sourceMappingURL=slackDraft.d.ts.map