/** Context size (tokens) from which a pinned project hands off at the end of a turn. */
export declare const HANDOFF_TOKENS = 110000;
/** A handoff note's file name: HANDOFF.md, or a project's own (HANDOFF-bike.md) when two share a folder. */
export declare const NOTE_NAME: RegExp;
/** The new session's first prompt. No ticket keys, no thread text: only where to read on. */
export declare function handoffPrompt(oldId: string, note?: string, cold?: boolean): string;
/** The session's tab title without its #tag (the new session gets its own). */
export declare function baseTitle(title: string): string;
/** Moves the project marks from the old session to the new one; the old one is marked done. */
export declare function moveProjectMarks(oldId: string, newId: string, sessionsDir: string, now?: Date): string[];
/** The stop hook's own `jirallm handoff` gets this long before the watch takes over. */
export declare const HANDOFF_RETRY_AFTER_MS: number;
/**
 * Handoffs the stop hook asked for (`<id>.handoffdue`) that never happened, run again; returns log lines. The old
 * session deleted its timers by then, so without its successor the project does nothing (2026-12-29).
 */
export declare function retryHandoffs(opts?: {
    sessionsDir?: string;
    now?: number;
    run?: typeof runHandoff;
}): Promise<string[]>;
/** The context of a transcript's last model call (what resuming it re-reads first), 0 when unknown. */
export declare function transcriptContextTokens(file: string, maxBytes?: number): number;
/**
 * A closed pinned project too long to resume: the note to hand it off from, else undefined. The bike sale
 * was resumed at 09:08 with ~200k tokens of context (all re-read once, the cache long gone), only to hand
 * off two minutes later (2026-12-22); now the new session starts from its note at once.
 */
export declare function coldHandoffNote(id: string, cwd: string, transcript: string, sessionsDir: string): string | undefined;
export type HandoffOptions = {
    cwd: string;
    note?: string; /** The old session is not running: no note update was asked, nothing to close. */
    cold?: boolean;
    sessionsDir?: string;
    closeAfterMs?: number;
    open?: (uri: string) => void;
    newId?: string; /** The old session's background tasks still running (runningBackgroundTasks). */
    background?: (id: string) => string[];
};
/** Starts the new session and closes the old one; returns what it did. */
/** `jirallm handoff:keep`: no handoff ask for this session for `hours` (hooks/stop.mjs keptUntil). */
export declare function keepSession(session: string | undefined, hours: number, sessionsDir?: string, now?: number): string;
export declare function runHandoff(oldId: string, opts: HandoffOptions): Promise<string>;
//# sourceMappingURL=handoff.d.ts.map