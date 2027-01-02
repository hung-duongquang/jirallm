export declare const NEW_TOKEN: RegExp;
export declare const newPromptsDir: (sessionsDir?: string) => string;
/** Link that opens a VS Code terminal running `jirallm new --start <token>`. */
export declare function newSessionUri(token: string, cwd: string): string;
/** How the new session starts besides its prompt: a set session id and name (a project handoff, handoff.ts). */
export type StartArgs = {
    sessionId?: string;
    name?: string;
    model?: string;
};
/** Saves the prompt (and start args) under a fresh token; returns the token. */
export declare function savePrompt(prompt: string, dir?: string, args?: StartArgs): string;
/** The saved start args for a token, removed once read: only a valid session id and a plain name pass. */
export declare function takeArgs(token: string, dir?: string): StartArgs;
/** claude's arguments for a start: --session-id, --name, --model, then the prompt. */
export declare function claudeArgs(prompt: string, args: StartArgs): string[];
/** The saved prompt for a token, removed once read ('' when there is none). */
export declare function takePrompt(token: string, dir?: string): string;
export type NewOptions = {
    outputDir?: string;
    start?: string;
    folder?: string;
};
/** `jirallm new [prompt]`: opens the terminal (VS Code, else a terminal window). */
export declare function runNew(words: string[], opts?: NewOptions): string;
/** `jirallm new --start <token>` (in the new terminal): claude with the saved prompt, in the workspace. */
export declare function runNewStart(token: string, opts?: NewOptions): Promise<void>;
//# sourceMappingURL=newSession.d.ts.map