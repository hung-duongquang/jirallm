import { type ClosedNews } from './closedSessions.js';
/** News that needs the session to do something (an author push = re-review for a review session); merges and approvals are left out. */
export declare const ACTIONABLE: RegExp;
export declare const MAX_PER_ROUND = 2;
export declare const MAX_RUNNING = 8;
/** The first prompt of a session jirallm reopened. No ticket keys: the prompt hook adds the changes. */
export declare const WAKE_PROMPT: string;
/** For `jirallm resume`: whether this session was reopened by --auto-reopen (the marker is taken once). */
export declare function takeWake(id: string, sessionsDir: string, now?: number): boolean;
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
}): string[];
//# sourceMappingURL=autoReopen.d.ts.map