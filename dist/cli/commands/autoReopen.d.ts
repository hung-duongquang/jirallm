import { type ClosedNews } from './closedSessions.js';
import { claudeSessions } from './sessions.js';
import { type Headroom } from './usage.js';
/** News that needs the session to do something (an author push = re-review for a review session); merges and approvals are left out. */
export declare const ACTIONABLE: RegExp;
export declare const MAX_PER_ROUND = 2;
export declare const MAX_RUNNING = 8;
/** A session started this recently is not reopened: its first prompt is that news. */
export declare const JUST_STARTED_MS: number;
/** The first prompt of a session jirallm reopened. No ticket keys: the prompt hook adds the changes. */
export declare const WAKE_PROMPT: string;
/** The first prompt of a pinned project jirallm started for the workday. */
export declare const DAY_PROMPT: string;
/**
 * Added to the first prompt whenever a pinned project is resumed: timers made with CronCreate or /loop live in
 * the session and are gone once it was closed (2026-12-21: the side-income session came back after VS Code
 * closed with none of its timers, and had to be told to set them up again).
 */
export declare const TIMERS_PROMPT: string;
/** The first prompt for resuming a session: the wake prompt, and for a pinned project TIMERS_PROMPT. */
export declare function resumePrompt(wake: string, pinned: boolean): string;
/** Marks a session so its next `jirallm resume` starts with WAKE_PROMPT (DAY_PROMPT for a project's workday start). */
export declare function markWake(id: string, sessionsDir?: string, now?: number, kind?: 'news' | 'day' | 'nudge'): void;
/** For `jirallm resume`: the first prompt of a session jirallm reopened, or '' (the marker is taken once). */
export declare function takeWakePrompt(id: string, sessionsDir: string, now?: number): string;
/** Whether this session was reopened by --auto-reopen (the marker is taken once). */
export declare function takeWake(id: string, sessionsDir: string, now?: number): boolean;
/** Workdays from DAY_FROM_HOUR to DAY_UNTIL_HOUR (local): a pinned project not yet worked on that day is started. */
export declare const DAY_FROM_HOUR = 7;
export declare const DAY_UNTIL_HOUR = 17;
/**
 * The pinned projects to start for the workday (2026-12-16: the user had to come back to a long-running
 * project each morning and ask "what next"). One that ran today, or was started today, is left alone; so
 * is any outside workdays and work hours. Returns the ids to start (at most one per round) and the
 * updated record of days.
 */
export declare function projectsToStart(sessions: Array<{
    id: string;
    project?: boolean;
    running: boolean;
    lastActivity: string;
    lastOpen?: boolean;
    cwd?: string;
}>, started: Record<string, string>, running: number, now: Date): {
    ids: string[];
    started: Record<string, string>;
};
/** The closed sessions to reopen now, with the news that decides it. */
export declare function sessionsToReopen(news: ClosedNews[], opened: Record<string, string>, running: number): {
    news: ClosedNews;
    lines: string[];
}[];
/** One watch round: reopens the sessions whose news needs action; returns log lines. */
export declare function autoReopenSessions(outputDir: string, opts?: {
    sessionsDir?: string;
    now?: number;
    open?: (id: string, cwd: string, title: string) => void;
    overBudget?: (cwd: string) => string;
}): string[];
/** Overdrive behind this share of its needed rate: the pinned project is woken up. */
export declare const NUDGE_BEHIND = 0.8;
/**
 * On pace but quiet: a session that ended its turn with nothing running still averaged 2%/h over the last hour, so
 * no nudge came while it sat idle (2026-12-25 17:46). Quiet this long and under this multiple of the target, it is
 * nudged too.
 */
export declare const NUDGE_IDLE_MS: number;
export declare const NUDGE_AHEAD = 2;
/** At most one nudge per project in this time. */
export declare const NUDGE_EVERY_MS: number;
/** A session busy in the last minutes is working: no nudge. */
export declare const NUDGE_QUIET_MS: number;
/** The prompt that wakes a pinned project while overdrive is behind pace. */
export declare const NUDGE_PROMPT: string;
/**
 * A pinned project under overdrive that went quiet is woken up (2026-12-24: the side-income session decided
 * "nothing is due" round after round while overdrive needed 3.6%/h and the account ran 0.9%/h; the user asked
 * jirallm to restart it). A running session gets a change notice for itself; a closed one is resumed.
 */
export declare function nudgeIdleProjects(outputDir: string, opts?: {
    sessionsDir?: string;
    now?: number;
    open?: (id: string, cwd: string, title: string) => void;
    level?: (folder: string) => Headroom;
    budgets?: string;
    sessions?: ReturnType<typeof claudeSessions>;
    workSize?: (id: string) => number;
}): string[];
/** Bytes of a session's transcript and its agents' transcripts. */
export declare function transcriptBytes(id: string, cwd: string, root?: string): number;
//# sourceMappingURL=autoReopen.d.ts.map