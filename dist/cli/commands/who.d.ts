import { type SessionOverview } from './sessions.js';
export type WhoHit = {
    session: SessionOverview;
    via: string[];
};
/** The sessions that follow what `target` names, or work on a ticket it names (a Slack thread: the tickets of its export too). */
export declare function whoHas(outputDir: string, target: string, sessionsDir?: string, now?: number, sessions?: SessionOverview[]): WhoHit[];
/** What the ui shows beside a Slack tag: the session that has its thread (running first), if any. */
export type TagHandler = {
    id: string;
    title: string;
    running: boolean;
    via: string;
};
/** For each Slack tag folder, the session that has the thread (follows it, or works on a ticket it names). */
export declare function tagHandlers(outputDir: string, dirs: string[], sessionsDir?: string, now?: number): Record<string, TagHandler>;
/** The session's last answer to the user (the last assistant text at the end of its transcript), '' if none. */
export declare function lastWords(id: string, sessionsDir: string, maxBytes?: number): string;
export declare function whoText(hits: WhoHit[], target: string, sessionsDir?: string): string;
export declare function runWho(target: string, opts: {
    outputDir?: string;
}): void;
/** `jirallm asks`: every running session waiting on a question to the user, oldest question first, with its tag to jump there. */
export declare function asksText(sessions: SessionOverview[]): string;
export declare function runAsks(opts: {
    outputDir?: string;
}): void;
/**
 * Running sessions in other folders (a pinned side project) with a question open: the phone reminder
 * named #61eb's question, `jirallm asks` said nobody waited (2026-12-23), as it listed this workspace only.
 */
export declare function otherFolderAsks(sessionsDir?: string, skip?: Set<string>): SessionOverview[];
/**
 * The sessions `query` names: a session id (or its first characters), words of its tab title, or a
 * link / key it has (as `who`). Running sessions only, unless none runs.
 */
export declare function sessionsNamed(outputDir: string, query: string, sessionsDir?: string): SessionOverview[];
/** `jirallm focus <query>`: brings the session's VS Code terminal to the front (the extension finds it by its Claude process). */
export declare function runFocus(query: string, opts: {
    outputDir?: string;
}): void;
//# sourceMappingURL=who.d.ts.map