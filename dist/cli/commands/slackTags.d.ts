import { type SlackClient, type SlackSearchMatch } from '../../lib/slack.js';
/** Running sessions per ticket key they work on (`<id>.keys`). */
export declare function runningOwners(sessionsDir: string): Map<string, Set<string>>;
/**
 * The exported thread without the channel messages posted outside it: those can be about anything
 * (a ZOD-4488 message two minutes later routed a PR merge request to the ZOD-4488 session, 2026-12-15).
 */
export declare function threadOnly(file: string): string;
/**
 * The one running session a tag belongs to: the ticket keys of the tagging message first, else those
 * of the thread itself (not the channel around it), each kept only when a running session works on it. Exactly one session must
 * own them all; two sessions, or no key (a screenshot only), and the tag stays in the inbox.
 */
export declare function ownerOf(texts: string[], owners: Map<string, Set<string>>): {
    session: string;
    key: string;
} | undefined;
export declare const TAGS_FILE = ".slack-tags.json";
/** A Slack export folder: <channel id>-<thread ts without the dot>. */
export declare const SLACK_DIR: RegExp;
export type SlackTag = {
    /** Export folder under slack/. */
    dir: string;
    url: string;
    from: string;
    where: string;
    text: string;
    /** ts of the newest message in the thread that tags the user. */
    ts: string;
    /** When a session was started on it (`slack:handle`), or it was dismissed. */
    handledAt?: string;
    dismissed?: boolean;
    /** The user dismissed the thread (`slack:dismiss`, the UI's Dismiss): a later tag in it is shown, never handled by a session. */
    muted?: boolean;
    /** Replies by others in the thread since the tag (no new tag needed): `from`/`text` are then the newest. */
    replies?: number;
    repliedAt?: string;
    /** Handed to the running session that works on this ticket (it follows the thread now). */
    routedTo?: {
        session: string;
        key: string;
    };
    /** When the triage opened a session on it: the thread is that session's from then on, never opened again. */
    openedAt?: string;
    /** What the automatic triage (`watch --auto-handle`) made of it. */
    triage?: string;
    /** When `watch` started the triage, so one tag is triaged once. */
    triagingAt?: string;
    /** Not a tag: asked of a whole channel the user is in ("you guys, try it and give feedback"); triaged strictly. */
    team?: boolean;
};
type TagsState = {
    me?: string;
    since?: string;
    tags: SlackTag[];
    memberOf?: {
        day: string;
        ids: string[];
    };
    teamMuted?: string[];
};
export declare const TEAM_SEARCHES: string[];
/** A message that addresses a whole group and asks something of it. */
export declare function looksLikeTeamAsk(text: string): boolean;
/** Candidate team asks since `since` (seconds), newest first; at most one per thread. */
export declare function teamAskMatches(client: Pick<SlackClient, 'call' | 'search'>, me: string, since: number, state: TagsState, today: string): Promise<SlackSearchMatch[]>;
export declare function readTags(outputDir: string): TagsState;
/** quiet: shown (inbox, toast) but not logged, because the thread watch logged the message for its sessions already. */
export type TagChange = {
    line: string;
    url?: string;
    error?: boolean;
    tag?: SlackTag;
    quiet?: boolean;
};
/**
 * One round: messages since the last round that tag the user, not written by them. A thread a
 * running session follows is left to it (the thread watch hands it the new reply). Others are
 * exported and put at the top of the inbox, unhandled again if they were handled before.
 */
export declare function slackTagChanges(outputDir: string, client: SlackClient, opts?: {
    dryRun?: boolean;
    sessionsDir?: string;
    now?: number;
    exportThread?: (url: string) => Promise<unknown>;
}): Promise<TagChange[]>;
/**
 * Follow-up replies in a tagged thread: people go on asking there without tagging again, and the
 * tag search alone never saw them. For each thread watch line with new replies by others ("slack/<dir>:
 * N new replies in … — new: Name: "…""), a thread in the inbox that no running session follows comes
 * back to the top, unhandled, with the newest reply as its text. Returns the tags it brought back.
 */
export declare function bumpTagsOnReplies(outputDir: string, lines: string[], opts?: {
    sessionsDir?: string;
    now?: number;
}): SlackTag[];
/** Removes a session's pending question and completes its phone reminders; false when none was pending. */
export declare function clearAsks(id: string, sessionsDir: string, completePhone?: (ids: string[]) => void): boolean;
/**
 * The user replied in a Slack thread themselves (a "(all by me)" line): a session that follows the thread
 * and waits on the user's answer got it there, so its question leaves jirallm ui and the phone To-do. The
 * user posted the text a session offered to draft, and the notice stayed (2026-12-21, #0c9b).
 */
export declare function answeredInThreads(lines: string[], opts?: {
    sessionsDir?: string;
    completePhone?: (ids: string[]) => void;
}): string[];
export declare function dismissThread(outputDir: string, dir: string, opts?: {
    sessionsDir?: string;
    now?: number;
    close?: (id: string) => void;
    completePhone?: (ids: string[]) => void;
}): {
    unfollowed: string[];
    closed: string[];
};
/** `jirallm slack:dismiss <link or folder>`. */
/**
 * Dismiss from Slack itself (2026-12-21): the user's own :no_bell: reaction on a message that tags them is the
 * same as Dismiss. Checked for tags of the last REACTION_DAYS not dismissed yet (at most REACTION_CHECKS per
 * call, the newest first), and by the triage before it reads a thread or opens a session.
 */
export declare const DISMISS_REACTION = "no_bell";
/** Whether the user reacted :no_bell: to the tag's message. */
export declare function reactedDismiss(client: Pick<SlackClient, 'call' | 'selfId'>, tag: Pick<SlackTag, 'url' | 'ts'>): Promise<boolean>;
/** Dismisses the recent tags the user reacted :no_bell: to; returns their folders. Never throws. */
export declare function reactionDismissals(outputDir: string, client: Pick<SlackClient, 'call' | 'selfId'>, now?: number, opts?: {
    sessionsDir?: string;
}): Promise<string[]>;
export declare function runSlackDismiss(target: string, opts?: {
    outputDir?: string;
}): string;
/** Tags in the inbox nobody took yet (not handed over, handled, dismissed or being triaged), from the last 2 hours. */
export declare function pendingTriage(tags: SlackTag[], now?: number): SlackTag[];
/** Changes fields of one tag in the inbox; false when it is not there. */
export declare function updateTag(outputDir: string, dir: string, fields: Partial<SlackTag>): boolean;
/** Marks a tag handled or dismissed in the inbox; false when it is not there. */
export declare function markTag(outputDir: string, dir: string, how: 'handled' | 'dismissed'): boolean;
/**
 * The first prompt of the session that handles a tag: the thread link (the prompt hook follows it) and
 * the ground rules. It is the session's first USER turn, so it holds nothing the tagger wrote: not the
 * message (a "…" closing quote plus new lines would read as the user's own instructions), only a
 * sanitised name and place, the link and the export path. Claude reads the thread from the file, as
 * data, and only summarises until the user answers: since `watch --auto-handle` this session can open
 * with nobody at the keyboard.
 */
export declare function handlePrompt(tag: {
    url: string;
    from: string;
    where: string;
    text?: string;
    team?: boolean;
}, threadFile: string): string;
/**
 * `jirallm slack:handle <folder>`: starts a new Claude session on a tagged Slack thread, in the
 * workspace (the export dir's parent), and marks the tag handled. Runs in the terminal the toast or
 * `jirallm ui` opened; Claude takes it over.
 */
export declare function runSlackHandle(dir: string, opts?: {
    outputDir?: string;
}): Promise<void>;
/**
 * Opens a terminal that runs `jirallm slack:handle <dir>` in the workspace: in VS Code through the
 * jirallm sessions extension when VS Code is there, else in a terminal window.
 */
export declare function openHandleTerminal(dir: string, outputDir: string): {
    where: 'vscode' | 'window';
    note?: string;
};
export {};
//# sourceMappingURL=slackTags.d.ts.map