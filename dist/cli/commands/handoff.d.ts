/** Context size (tokens) from which a pinned project hands off at the end of a turn. */
export declare const HANDOFF_TOKENS = 150000;
/** The new session's first prompt. No ticket keys, no thread text: only where to read on. */
export declare function handoffPrompt(oldId: string): string;
/** The session's tab title without its #tag (the new session gets its own). */
export declare function baseTitle(title: string): string;
/** Moves the project marks from the old session to the new one; the old one is marked done. */
export declare function moveProjectMarks(oldId: string, newId: string, sessionsDir: string, now?: Date): string[];
export type HandoffOptions = {
    cwd: string;
    sessionsDir?: string;
    closeAfterMs?: number;
    open?: (uri: string) => void;
    newId?: string;
};
/** Starts the new session and closes the old one; returns what it did. */
export declare function runHandoff(oldId: string, opts: HandoffOptions): Promise<string>;
//# sourceMappingURL=handoff.d.ts.map