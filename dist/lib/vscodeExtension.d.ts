export declare const EXTENSION_ID = "jirallm.jirallm-sessions";
export declare function extensionVersion(dir?: string): string;
/** A zip archive (deflated entries) of name → content. */
export declare function zip(entries: Array<[string, Buffer]>): Buffer;
/** The extension as a .vsix: the files under extension/, plus the manifest VS Code reads. */
export declare function buildVsix(dir?: string): Buffer;
/** Whether this version of the extension is installed (VS Code unpacks it to <id>-<version>[-platform]). */
export declare function extensionInstalled(version?: string): boolean;
/** The `code` command line, if VS Code is installed. */
export declare function hasCodeCli(): boolean;
/** Installs (or updates) the extension; returns an error message, or '' when it is installed. */
export declare function installExtension(): string;
export declare function resumeUri(id: string, cwd: string, title: string): string;
/** Link that brings a running session's VS Code terminal to the front (resumes it when it runs nowhere in that window). */
export declare function focusUri(id: string, cwd: string): string;
/**
 * Link that types /exit in a session's terminal. `handoff`: its project moved to a new session, so it closes
 * even when it is the terminal in front of the user (the bike sale's old session stayed open next to the new
 * one, 2026-12-22); other closes skip that terminal.
 */
export declare function closeUri(id: string, opts?: {
    handoff?: boolean;
}): string;
/** Link that starts a new Claude session in VS Code for a Slack thread that tags the user (`jirallm slack:handle <dir>`). */
export declare function handleUri(dir: string, cwd: string): string;
/** Link that dismisses a tagged Slack thread (`jirallm slack:dismiss <dir>`) in the background, before any session takes it on. */
export declare function dismissUri(dir: string, cwd: string): string;
/** Link that opens a terminal running `jirallm ticket:handle <key>` (a new session on a ticket just assigned to the user). */
export declare function ticketHandleUri(key: string, cwd: string): string;
/** Hands the link to VS Code, with no shell in between to parse the "&". */
export declare function openUri(uri: string): void;
/** Whether `vscode/` ships with this install (it does from the release package). */
export declare const extensionAvailable: () => boolean;
//# sourceMappingURL=vscodeExtension.d.ts.map