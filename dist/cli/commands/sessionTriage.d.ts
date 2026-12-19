export type Verdict = 'act' | 'working' | 'waiting' | 'done' | 'idle';
export type Triage = {
    verdict: Verdict;
    why: string;
};
/** Verdicts whose sessions are worth (re)opening; the others can stay closed. */
export declare const KEEP: ReadonlySet<Verdict>;
export declare const VERDICT_LABEL: Record<Verdict, string>;
export type PrSignal = {
    number: number;
    key?: string;
    reviewing?: boolean;
    failed?: string[];
    awaiting?: number;
    reviews?: Record<string, string>;
    state?: string;
};
export type TriageInput = {
    keys: string[];
    /** Status per ticket key, from its export ('' when not exported). */
    status: Record<string, string>;
    /** PRs of the session's tickets (or that it follows), as `watch` last saw them. */
    prs: PrSignal[];
    /** Changes to its tickets not handed to it yet. */
    waiting: number;
    /** Its last prompt (ms), 0 when unknown. */
    lastPrompt: number;
    now: number;
    /** The question its last answer ended on, while the user has not written in it since. */
    asks?: string;
    /** Its last answer said it is finished ("You can close this session", `<id>.finished` from the Stop hook). */
    finished?: boolean;
};
/** For the closed-sessions news: every ticket of the session done and no PR of them open, as the export and `watch` last saw. */
export declare function sessionDone(outputDir: string, keys: string[]): boolean;
/** The verdict for one session, most pressing first: something to act on, then done, idle, waiting, working. */
export declare function triage(t: TriageInput): Triage;
/** The status of a ticket in its local export, '' when not exported. */
export declare function exportedStatus(outputDir: string, key: string): string;
/** The PRs `watch` last saw (its own repo, other repos), for the session's tickets and followed PRs. */
export declare function sessionPrs(outputDir: string, keys: string[]): PrSignal[];
/** The session's last prompt (its `<id>.last` stamp), 0 when unknown. */
export declare function lastPromptOf(id: string, sessionsDir?: string): number;
export declare function sessionTriage(outputDir: string, id: string, keys: string[], waiting: number, sessionsDir?: string, now?: number): Triage;
//# sourceMappingURL=sessionTriage.d.ts.map