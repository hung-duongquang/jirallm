import { type SessionOverview } from './sessions.js';
export declare const DONE_AFTER_MS: number;
export declare const WAITING_AFTER_MS: number;
/** A handed-off session, its project gone to the new one, closes once quiet this long (and its background work ended). */
export declare const HANDED_OFF_AFTER_MS: number;
/** The sessions to close now, with why. */
export declare function sessionsToClose(sessions: SessionOverview[], now: number, opts?: {
    doneAfterMs?: number;
    waitingAfterMs?: number;
    handedOff?: (id: string) => boolean;
}): {
    session: SessionOverview;
    why: string;
}[];
/** One watch round: asks VS Code to end the sessions to close; returns log lines. */
export declare function autoCloseSessions(outputDir: string, opts?: {
    sessionsDir?: string;
    now?: number;
    open?: (uri: string) => void;
    background?: (id: string) => string[];
}): string[];
//# sourceMappingURL=autoClose.d.ts.map