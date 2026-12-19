import { type Triage } from './sessionTriage.js';
import { type Delivery } from './watch.js';
export type SessionDelivery = Delivery & {
    read: boolean;
};
export type SessionOverview = {
    id: string;
    /** Slack thread title or first prompt (saved by the plugin's prompt hook, else read from the transcript). */
    title: string;
    keys: string[];
    /** True while the plugin's background monitor for this session is running. */
    monitor: boolean;
    /** The transcript was written in the last two hours, or the monitor runs. */
    live: boolean;
    /** Claude Code runs it now (its monitor started after this boot). */
    running: boolean;
    /** Brought back after a reboot (`jirallm resume`): the plugin marked it open and the user has not ended it. */
    reopen: boolean;
    /** Marked to reopen, not running, and open when VS Code closed or the machine went down (its heartbeat stopped with the others'). */
    lastOpen: boolean;
    /** When its monitor last ran (ms), if known. */
    aliveAt?: number;
    /** Not known to run (no monitor), but its transcript was written since this boot: it may still be open in a terminal. */
    maybeRunning: boolean;
    lastActivity: string;
    /** Changes to the session's tickets that have not been handed to it yet. */
    waiting: number;
    reply?: string;
    readAt?: string;
    /** The question its last answer ended on, until the user writes in it (`<id>.asks`, from the Stop hook). */
    asks?: {
        at: string;
        text: string;
    };
    /** A long-running project the user pinned (`jirallm pin`): never auto-closed, resumed for its open to-dos. */
    project?: boolean;
    /** Not running, and its transcript ends inside a turn (endsMidTurn): cut off while it worked. */
    midTurn?: boolean;
    deliveries: SessionDelivery[];
    /** Whether it is worth having open, and why (sessionTriage). */
    triage: Triage;
    /** Items another running session follows too (markShared). */
    shared?: {
        item: string;
        with: string;
    }[];
};
/** The first prompt the user typed, from the head of a Claude Code transcript (JSONL), or ''. */
export declare function firstPrompt(transcript: string, maxBytes?: number): string;
/**
 * The title Claude Code shows for the session (VS Code terminal tab, /resume list): its custom title
 * (/rename, or the one the jirallm hook gave a Slack session), else its AI title; '' when it has none
 * yet. Claude Code appends these entries again as the transcript grows, so the end of the file has them.
 */
export declare function shownTitle(transcript: string, maxBytes?: number): string;
/**
 * Whether the transcript ends inside a turn: a prompt or Claude's work with no turn end after it (Claude
 * Code writes `turn_duration` / `stop_hook_summary` when a turn ends). That is a session a reboot or a
 * closed window cut off while it worked; a session that finished its turn waits for news, not for this.
 */
export declare function endsMidTurn(transcript: string, maxBytes?: number): boolean;
/** The question a session waits on the user for (`<id>.asks`, written by the Stop hook), if any. */
export declare function asksOf(id: string, sessionsDir: string): {
    at: string;
    text: string;
} | undefined;
/** Marks a long-running project session (`jirallm pin`): no ticket, worked on over days. */
export declare const projectFile: (id: string, sessionsDir: string) => string;
/**
 * A project folder (`jirallm pin --folder <dir>`): work that is no Jira ticket, kept out of the workspace
 * (its CLAUDE.md, memory and tickets), whose sessions are still jirallm's. The marker names the workspace
 * whose export and watch serve it; the plugin hooks run there as in the workspace, and pin each session.
 */
export declare const PROJECT_MARKER = ".jirallm-project";
/** The workspace a project folder belongs to (resolved), or undefined when `dir` is none. */
export declare function projectFolderWorkspace(dir: string): string | undefined;
/** Makes `dir` a project folder of `workspace`; returns the marker file. */
export declare function makeProjectFolder(dir: string, workspace: string): string;
/** Pins or unpins a session as a project; returns whether it is pinned now. */
export declare function pinSession(id: string, on?: boolean, sessionsDir?: string): boolean;
/**
 * A session the user works with around the clock (`jirallm pin --every-stop`): every turn the user or a
 * timer started notifies when it ends, not only one that asks (`<id>.everystop`, read by the stop hook).
 */
export declare function setEveryStop(id: string, on?: boolean, sessionsDir?: string): boolean;
/**
 * Deletes a session from the sessions view: it is hidden (`<id>.hidden`) and no longer reopened after
 * a reboot (its reopen mark goes). Its records stay: tickets, followed links, title, delivery log and
 * seen markers. A later `/resume` or `claude --resume <id>` then carries on exactly as a resume from the
 * view would (same tickets, follows and changes), and its SessionStart hook drops the hidden mark, so it
 * is listed again. A running session is refused. Returns the number of files written or removed.
 */
export declare function removeSession(id: string, outputDir: string, sessionsDir?: string): number;
/**
 * The Claude Code sessions of this workspace that are live (monitor running or transcript written in
 * the last two hours) or were handed jirallm changes in the last `days` days, newest first: what
 * each got, when and how, and whether a Claude turn has read it. For `jirallm ui`.
 */
export declare function claudeSessions(outputDir: string, days?: number, sessionsDir?: string, now?: number): SessionOverview[];
/**
 * Items (tickets, PRs, runs, threads) that two running sessions both follow: each change to them
 * reaches both, and both may act on it. Naming an item in a session's prompt moves it there; an
 * overlap that is left shows in `jirallm ui` so the user can drop it from one session.
 */
export declare function markShared(sessions: SessionOverview[]): void;
//# sourceMappingURL=sessions.d.ts.map