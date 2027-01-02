import { type JqlIssue } from '../../lib/jiraClient.js';
import { SlackClient } from '../../lib/slack.js';
import { type Gh } from './prStatus.js';
/**
 * Whether this boot's restore is due: 3 minutes after the machine started (the folder tasks go first), once per
 * boot. Each watch round can be its own process, so "3 minutes after the watch started" came true on every slow
 * round: 30 restores on 2026-12-25 for one boot. The boot it ran for is kept in `<outputDir>/.restored-boot`.
 */
export declare function restoreDue(outputDir: string, now?: number, uptimeS?: number): boolean;
export type WatchOptions = {
    org?: string;
    outputDir?: string;
    jql?: string;
    mine?: boolean;
    pages?: boolean;
    every?: string;
    install?: string | boolean;
    uninstall?: boolean;
    dryRun?: boolean;
    prs?: string;
    jiraEvery?: string;
    notify?: boolean;
    quiet?: boolean;
    slack?: boolean;
    /** true: also search Slack for new messages that tag the user (--tags; off by default). */
    tags?: boolean;
    /** With tags: a tag no session takes by its key is read by a headless Claude and handled (slack:triage). */
    autoHandle?: boolean;
    /** true: toast closed Claude sessions with news, and let the prompt hook name them after a time away (--closed-sessions). */
    closedSessions?: boolean;
    /** true: end running sessions that are done, idle (30 min quiet) or only waiting on others (2 h) by /exit in their VS Code terminal (--auto-close). */
    autoClose?: boolean;
    /** true: reopen closed sessions whose news needs action (CI failed, review threads, replies, tags), with a prompt to handle it (--auto-reopen). */
    autoReopen?: boolean;
    /** true: toast what is addressed to the user (a ticket assigned to them, a mention in Jira, Confluence or GitHub) and log the mentions (--for-me). */
    forMe?: boolean;
    slackEvery?: string;
};
/** ISO time of the last finished `watch` run, plus an error count (the status line shows whether the watcher is alive). */
export declare const WATCH_AT_MARKER = ".watch.at";
/** Threads quiet for longer than this are no longer checked; exporting one again picks it back up. */
export declare const SLACK_IDLE_DAYS = 14;
type LocalIssue = {
    key: string;
    updatedAt?: string;
    commentsUpdatedAt?: string;
    commentCount?: number;
};
/** Reads `key: "value"` lines from a markdown file's frontmatter (top-level and one nested level). */
export declare function frontmatter(md: string): Record<string, string>;
/** One line per changed frontmatter field plus the `##` sections whose text changed. */
export declare function describeChange(previous: string | null, current: string): string;
/**
 * Jira does not move the issue's `updated` when a comment is edited or deleted, so compare the newest
 * comment timestamp (exports without `commentsUpdatedAt` fall back to `updatedAt`) and the comment count
 * (skipped for exports without `commentCount`) with what the export saw.
 */
export declare function commentsChangedSince(known: LocalIssue, issue: JqlIssue): boolean;
/** What running Claude Code sessions follow besides my own PRs: their ticket keys and PRs they named (`pr/<n>`). */
export type SessionFollows = {
    keys: string[];
    prs: number[]; /** PR links, `pr/<owner>/<repo>/<n>` */
    repoPrs?: string[];
};
export declare function runningSessionFollows(outputDir: string, sessionsDir?: string): SessionFollows;
/** Whether a session follows an item (`slack/<dir>`, `pr/12`, … in its .follow). */
export declare function followsItem(session: string, item: string, sessionsDir?: string): boolean;
/** Export folders (`<channel>-<ts>`) of the Slack threads running sessions follow (`slack/<dir>` in .follow). */
export declare function followedSlackThreads(sessionsDir?: string): Set<string>;
/**
 * Open PRs of others that a running session works on: a PR it named, or one whose title or branch holds
 * one of its ticket keys (reviewing Trung's PR for ZOD-1 follows its CI and reviews like my own PRs).
 * Made only while sessions follow something: one light `gh pr list` (numbers, titles, branches), then
 * the checks of the matching PRs only. Asking for the checks of every open PR at once timed out at
 * GitHub (HTTP 504) once the repo had many open PRs.
 */
export declare function followedPrs(gh: Gh, cwd: string, follow: SessionFollows, mine: Set<number>): Array<{
    number: number;
    sig: string;
}>;
/** A change line for CHANGES.md, with the page a notification should open; `error` lines are only printed. */
export type PrChange = {
    line: string;
    url?: string;
    error?: boolean;
};
/**
 * "; ZOD-1 is still In Review (last export): if this PR finishes it, offer to move it on" when a
 * merged PR's ticket has not moved past it yet, per its local export.
 */
export declare function mergedTicketHint(outputDir: string, key: string | undefined): string;
/**
 * CI and review changes on my open PRs in the repo at `repo` since the last run (state in .prs.json):
 * new check failures, CI back to green, new reviews, review threads awaiting me, comments, merged/closed.
 * Cheap enough to run every minute: one `gh pr list` (checks of all my PRs) plus a notifications poll
 * that is a free 304 when nothing happened; a PR is only read in full when its checks changed or it
 * got a notification.
 */
export declare function prChanges(repo: string, outputDir: string, dryRun: boolean | undefined, gh?: Gh, follow?: SessionFollows): PrChange[];
/** Seconds a new tag's triage waits for the toast's Dismiss before reading the thread. */
export declare const TAG_GRACE_S = 120;
/** Threads with fewer messages than this are read whole by the watcher (one page of 200), so edits show. */
export declare const SLACK_WHOLE_THREAD_MAX = 190;
/**
 * New replies, edits, deletions and reactions in exported Slack threads (slack/<channel>-<ts>/thread.md) since
 * their export: one conversations.replies call per thread. Short threads come back whole and are
 * compared with the export (lastTs, lastEditTs, messages); long ones only for messages after lastTs.
 * A thread with new replies is exported again (which marks them as new). Threads without a reply for
 * SLACK_IDLE_DAYS are skipped; Slack rate limiting stops the round and the rest waits for the next.
 */
export declare function slackChanges(outputDir: string, dryRun: boolean | undefined, client?: SlackClient, now?: number, only?: Set<string>, 
/** Check every thread of `only` now (the monitor's hot checks, which pick what is due themselves). */
checkAll?: boolean): Promise<PrChange[]>;
/** In a Slack change line: everything new is the user's own (the monitor does not push it). */
export declare const MINE_MARK = " (all by me)";
/**
 * True when a thread's news is only replies by the user (`me`), often a Claude draft the session already
 * knows: no session is woken for it (MINE_MARK), it comes with the next prompt. The user's own reaction
 * does wake it: a ✅ or ⏳ is a status the session acts on ("done", "on it"), and one went unseen until
 * the user said so.
 */
export declare function ownRepliesOnly(me: string, news: {
    freshAuthors: string[];
    reactions: number;
    edited: number;
    deleted: number;
}): boolean;
/** In a Slack change line: what follows quotes the new replies (not matched against ticket keys). */
export declare const SAID = " \u2014 new:";
/** `Trang: "…" · Linh: "…"` from the messages an export marked "(new)", newest last; '' when none. */
export declare function newMessagesQuote(md: string): string;
/** conversations.replies calls one watch or hot run makes at most. */
export declare const SLACK_CHECKS_PER_RUN = 12;
/**
 * How long a thread goes unchecked, by how long ago its last reply was: a conversation going on now
 * every run, one from today every 5 minutes, this week's every 30, older ones (up to SLACK_IDLE_DAYS) hourly.
 */
export declare function slackCheckInterval(sinceReplyMs: number): number;
export type ChangesOptions = {
    outputDir?: string;
    unseen?: boolean;
    max?: string;
    follow?: string | boolean;
    session?: string;
    keys?: string;
    pushOnly?: boolean;
    via?: string;
    log?: boolean;
};
/** Path of the seen marker for a session (validated id), or of the shared one without a session. */
export declare function seenMarkerPath(outputDir: string, session?: string): string;
/** The stamp a session has seen up to: its own marker, else the shared one (what earlier sessions saw). */
export declare function seenStamp(outputDir: string, session?: string): string;
/** Number of change lines (latest state per item) the session has not seen yet; nothing is marked. */
export declare function unseenCount(outputDir: string, session?: string): number;
/**
 * Appends one `## <stamp>` entry to CHANGES.md, stamped when it is written and later than every entry
 * before it. Readers skip entries up to a marker stamp, so a stamp older than the one above it hides
 * its entry: a 6 s watch poll stamped at its start once landed below a `jirallm slack` entry written
 * meanwhile, and the monitor, already past that one, never pushed a reply on the session's ticket.
 */
export declare function appendChanges(outputDir: string, lines: string[], now?: Date): string;
export declare function changeEntriesOf(file: string): ReturnType<typeof changeEntries>;
export declare function changeEntries(md: string): {
    stamp: string;
    lines: string[];
}[];
/**
 * Appends one CHANGES.md entry as `watch` does, for a change found outside it (`jirallm slack <url>`
 * refreshing an export), so every other session following the item still hears about it. With
 * `readBy`, that session read the change itself: it is not handed to it again.
 */
export declare function logChanges(outputDir: string, lines: string[], readBy?: string, now?: Date): string;
/**
 * Prints the logged changes, newest last, capped at `--max` lines. With `--unseen` only entries
 * after the last `--unseen` call are printed (nothing at all when there are none), so a
 * session-start hook adds context only when something moved. `--follow [seconds]` keeps going:
 * every N seconds (default 30) it prints what `watch` appended since, as `--unseen` does, so an
 * agent's background monitor (each stdout line is an event) hears about it mid-session.
 */
export declare function runChanges(opts: ChangesOptions): Promise<void>;
/** One report handed to a Claude Code session, as logged in `.changes.seen.d/<id>.log` (JSON lines). */
export type Delivery = {
    n: number;
    at: string;
    via: string;
    items: string[];
    text?: string;
};
/** Written by the plugin's Stop hook: the highest delivery number a finished Claude turn had in context. */
export type DeliveryAck = {
    n: number;
    at: string;
    reply?: string;
};
export declare const deliveryLogPath: (outputDir: string, session: string) => string;
export declare const deliveryAckPath: (outputDir: string, session: string) => string;
export declare const OTHER_ITEM = "other tickets (names only)";
export declare function readDeliveries(outputDir: string, session: string): Delivery[];
/**
 * The session's read receipt (written by the plugin's PostToolUse/Stop hooks when Claude acted after a
 * delivery), with the first line of Claude's latest reply from `<id>.reply` (Stop hook) when there is one.
 */
export declare function readAck(outputDir: string, session: string): DeliveryAck | undefined;
/**
 * Logs a report handed to a session and prefixes it with "[jirallm delivery #N · via HH:MM]", so the
 * plugin's Stop hook can tell from the transcript which deliveries a finished Claude turn had in
 * context, and the status line can show "delivered → read". Without a session: the report as is.
 */
export declare function tagDelivery(outputDir: string, session: string | undefined, via: string, report: string | null, now?: Date): string | null;
/** `changes --log`: what was handed to a session, when and how, and whether a Claude turn has read it. */
export declare function deliveryLogReport(outputDir: string, session: string | undefined, max: number): string;
/**
 * For the status line: unseen changes to the session's tickets not handed to it yet (`waiting`),
 * and unseen changes to other tickets (`others`, which only arrive as one line of names).
 */
export declare function pendingCounts(outputDir: string, session: string | undefined, keys: string[]): {
    waiting: number;
    others: number;
};
/** The change lines (without their "- " prefix) waiting for a session: about its items, not yet handed to it or read. */
export declare function waitingLines(outputDir: string, session: string, keys: string[], since?: string): string[];
/**
 * The compact change report (header, then one line per item with the latest state), or null when
 * there is nothing to show. With `unseen` only entries after the seen marker count, and the marker
 * moves past them: the session's own marker when `session` is given (so each Claude Code session
 * hears about every change, not only the first one to look), else the shared `.changes.seen`.
 */
export declare function changesReport(outputDir: string, unseen: boolean, max: number, session?: string, focus?: ChangeFocus): string | null;
/**
 * Which changes concern a session: the tickets it works on (`keys`). With `pushOnly` (the background
 * monitor) only those are printed and the session's seen marker is left alone; a separate
 * "pushed" marker remembers how far the monitor got, so the next prompt does not repeat them.
 */
export type ChangeFocus = {
    keys: string[];
    pushOnly?: boolean;
};
/** True when a change line names one of the keys (a ticket, its PR "(KEY)", a Slack thread title). */
export declare function concerns(full: string, keys: string[]): boolean;
/**
 * Re-exports what changed in Jira or Confluence since the local copy: exported tickets whose
 * `updated` moved, open tickets assigned to me (and `--jql` matches) not yet exported, and exported
 * Confluence pages with a newer version. Each change is printed and appended to CHANGES.md.
 */
export declare function runWatch(opts: WatchOptions): Promise<void>;
export {};
//# sourceMappingURL=watch.d.ts.map