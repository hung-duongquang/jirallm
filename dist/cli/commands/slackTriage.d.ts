import { toast } from './prStatus.js';
import { openHandleTerminal } from './slackTags.js';
export type Verdict = {
    kind: 'chat' | 'ticket' | 'request';
    key?: string;
    summary: string;
};
export declare function triagePrompt(threadFile: string, images: string[]): string;
export declare function parseVerdict(out: string): Verdict | undefined;
export type Outcome = 'chat' | 'routed' | 'opened';
/**
 * The running session for a ticket Claude named: the only one working on it; with several, the one that
 * already follows this thread, else the one the user prompted last (`<id>.last`). Never a new session
 * when one already works on the ticket.
 */
export declare function pickOwner(key: string, dir: string, sessionsDir: string): {
    session: string;
    key: string;
} | undefined;
/** Acts on a verdict for the tag in `dir`; returns what it did. */
export declare function applyVerdict(outputDir: string, dir: string, verdict: Verdict, deps?: {
    sessionsDir?: string;
    open?: typeof openHandleTerminal;
    show?: typeof toast;
    now?: number;
}): Outcome;
/** Runs the headless triage and acts on it. A failed or unclear answer opens a session (never dropped). */
export declare function runSlackTriage(dir: string, opts?: {
    outputDir?: string;
}): Promise<Outcome>;
//# sourceMappingURL=slackTriage.d.ts.map