export declare const PREP_MAX_RUNNING = 3;
/** Drafts waiting for the user's answer: no new preparation past this many, so the checks don't pile up. */
export declare const PREP_MAX_WAITING = 6;
/**
 * The model prep sessions start on: one whose own weekly allowance is spare on the /usage screen (Fable stood
 * unused while the shared week was far behind pace, 2026-12-21), else Claude Code's default.
 * JIRALLM_PREP_MODEL overrides it ('' = the default).
 */
export declare const prepModel: () => string | undefined;
export type ReviewRequest = {
    url: string;
    number: number;
    repo: string;
    title: string;
    createdAt: string;
    isDraft?: boolean;
};
/** The first prompt: the PR link only (no ticket keys, no titles), and what not to do. */
export declare function reviewPrepPrompt(url: string): string;
/** Open PRs that ask for the user's review (`gh search prs`), oldest first, drafts left out. */
export declare function listReviewRequests(): ReviewRequest[];
/** "owner/repo#123" (lowercased) for a PR link, the key the Slack asks are matched on. */
export declare const prKey: (url: string) => string;
/**
 * PRs a colleague asked for a review of in Slack the last two days (a PR link in a message): a teammate is
 * waiting on those, so they are prepared first. Linh asked in Team 3 devs for #3747, and review prep went on
 * with older PRs oldest first (2026-12-21). Never throws.
 */
export declare function slackAskedPrs(client: {
    search: (q: string, max: number) => Promise<{
        matches: {
            text?: string;
        }[];
    }>;
}, now?: number): Promise<Set<string>>;
/** What an open prep session is doing: a transcript not written yet counts as working (it is starting). */
export declare function sessionState(id: string, sessionsDir?: string): 'working' | 'waiting' | 'idle';
export type PrepDeps = {
    level: () => string;
    list?: () => ReviewRequest[];
    start?: (prompt: string, name: string, sessionId: string) => void;
    running?: (sessionId: string) => boolean;
    /** prKey()s of PRs asked for in Slack: first in line, and prepared on a normal level too (not on hold). */
    asked?: Set<string>;
    /** working: mid-turn; waiting: stopped on a question the user has not answered. */
    state?: (sessionId: string) => 'working' | 'waiting' | 'idle';
    now?: number;
};
/** One watch round: at most one new preparation session; returns log lines. Never throws. */
export declare function reviewPrepRound(outputDir: string, deps: PrepDeps): string[];
//# sourceMappingURL=reviewPrep.d.ts.map