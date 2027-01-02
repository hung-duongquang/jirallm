/**
 * Bringing Claude Code sessions back after a reboot. The plugin's SessionStart hook leaves
 * `<id>.open` (holding the session's project dir) in the sessions dir, and its SessionEnd hook
 * removes it when the user ends the session (/exit, /clear, logout). A reboot or a closed window
 * ends no session that way, so what is left are the sessions that were still open. `jirallm resume
 * --vscode <workspace>` turns them into VS Code tasks (one terminal each, run when the folder opens),
 * and each task runs `jirallm resume <id>`, which starts `claude --resume <id>` unless that session is
 * still running.
 */
export declare const defaultSessionsDir: () => string;
/** Marks the tasks jirallm owns in tasks.json; every other task there is left alone. */
export declare const TASK_DETAIL = "jirallm resume";
export declare const COMPOUND_LABEL = "Resume Claude sessions";
/** Heartbeats that stopped within this of the last one stopped together (VS Code closed, a shutdown). */
export declare const LAST_OPEN_WINDOW_MS: number;
/** `aliveAt`: the session's monitor last ran (`<id>.alive`, written every minute), 0 when unknown. */
export type OpenSession = {
    id: string;
    cwd: string;
    title: string;
    lastActivity: number;
    aliveAt?: number;
};
/**
 * Whether a transcript began as a headless run (`claude -p`: entrypoint sdk-*). Such a run has no terminal to
 * come back to: one marked open before 0.126.9 was put in VS Code's reopen tasks and came back as a pinned
 * side project session after a VS Code restart (2026-12-28).
 */
export declare function bornHeadless(transcript: string, maxBytes?: number): boolean;
/**
 * The sessions left open: an `.open` marker and a transcript written in the last `maxDays` days,
 * oldest first (the order they get their terminals). A marker without a transcript is the
 * throwaway session `claude --resume` starts before switching ids; those are dropped after a day.
 */
export declare function openSessions(sessionsDir?: string, maxDays?: number, now?: number): OpenSession[];
/**
 * The sessions that were open when VS Code closed or the machine went down: of those marked open and
 * not running, the ones whose monitor heartbeat stopped within LAST_OPEN_WINDOW_MS of the newest one.
 * A session closed earlier by just closing its terminal (no /exit, so still marked open) stopped
 * beating earlier and is left out. Undefined when no such session has a heartbeat (plugin before
 * 0.60): then every session marked open counts, as before.
 */
export declare function lastOpenIds(sessions: OpenSession[], running: (id: string) => boolean): Set<string> | undefined;
/**
 * When the session's monitor last ran, 0 when unknown. A power cut leaves the file it was writing full of null
 * bytes (2026-12-28: six sessions counted as never open after a freeze): then the file's own time counts.
 */
export declare function aliveAtOf(id: string, sessionsDir?: string): number;
/** A pinned project left open this long ago still comes back. */
export declare const PROJECT_LEFT_OPEN_MS: number;
/**
 * Whether a pinned project never ended (/exit drops the open mark; a handed-off one goes on elsewhere), whichever
 * shutdown stopped it. lastOpenIds knows only the last one: with three restarts in 40 minutes (2026-12-28) the
 * bike sale project came back from the first, stopped at the second, and was "closed earlier" from the third on,
 * so neither the restore after a start nor Get back to work the next morning opened it and its timers stayed dead.
 */
export declare function projectLeftOpen(id: string, sessionsDir?: string, now?: number): boolean;
/** Drops a session from the ones brought back. */
export declare function forget(id: string, sessionsDir?: string): boolean;
/**
 * True while the session runs: its plugin monitor is alive and was started after this boot (a pid
 * from before a reboot may belong to another process now).
 */
export declare function isRunning(id: string, sessionsDir?: string, bootMs?: number): boolean;
type Task = Record<string, unknown> & {
    label?: string;
    detail?: string;
};
/** The tasks: one terminal per session, named after it, and a compound one that starts them all when the folder opens. */
export declare function resumeTasks(sessions: OpenSession[], cli: {
    node: string;
    entry: string;
}): Task[];
/** JSON with comments and trailing commas (VS Code's tasks.json), or undefined when it does not parse. */
export declare function parseJsonc(text: string): unknown;
export type TasksResult = {
    file: string;
    changed: boolean;
    count: number;
    error?: string;
};
/**
 * Writes the resume tasks into `<workspace>/.vscode/tasks.json`, replacing the ones jirallm wrote
 * before and keeping every other task. Comments in the file are lost when it is rewritten, so it is
 * only rewritten when the tasks changed. With no open sessions no file is created.
 */
export declare function writeVsCodeTasks(workspace: string, sessions: OpenSession[], cli: {
    node: string;
    entry: string;
}): TasksResult;
/**
 * This CLI as a task or terminal should start it: node and the real path of its entry script (not
 * the .cmd shim), found from this module so it is right whether the CLI or `jirallm ui` asks.
 */
export declare function cliCommand(): {
    node: string;
    entry: string;
};
/** Marks a session open again (it is brought back after a reboot), in the folder its start handshake names. */
export declare function markOpen(id: string, sessionsDir?: string): boolean;
export declare const isMarkedOpen: (id: string, sessionsDir?: string) => boolean;
/** Rewrites `<workspace>/.vscode/tasks.json` from the sessions left open now. */
export declare function refreshVsCodeTasks(workspace: string, sessionsDir?: string): TasksResult;
/** The program and arguments that open a new terminal window running `jirallm resume <id>` in `cwd`. */
export declare function terminalCommand(id: string, cwd: string, title: string, platform?: NodeJS.Platform, hasWt?: boolean): {
    cmd: string;
    args: string[];
};
/**
 * A new terminal window running `jirallm <args>` in `cwd`. The arguments must be plain words (a session
 * id, an export folder name): on Windows they pass through cmd.exe unquoted.
 */
export declare function jirallmTerminal(cliArgs: string[], cwd: string, title: string, platform?: NodeJS.Platform, hasWt?: boolean): {
    cmd: string;
    args: string[];
};
/** Opens a terminal window that resumes the session (Windows Terminal when installed). */
/**
 * Brings the session back in a terminal: in VS Code (through the jirallm sessions extension, installed
 * on first use) when VS Code is there, else in a terminal window of its own. `note` says why VS Code was not used.
 */
export declare function openInTerminal(id: string, title: string, sessionsDir?: string): {
    where: 'vscode' | 'window';
    note?: string;
};
/** Opens a terminal window (Windows Terminal when installed) running `jirallm <args>` in `cwd`. */
export declare function openJirallmWindow(cliArgs: string[], cwd: string, title: string): void;
export type ResumeOptions = {
    vscode?: string;
    forget?: boolean;
    last?: boolean;
    ifLast?: boolean;
    all?: boolean;
    outputDir?: string;
    sessionsDir?: string;
    /** 'on' / 'off': whether resumed sessions that need you or are in progress start with Remote Control. */
    remoteControl?: string;
    /** Where that setting lives (tests). */
    remoteControlFile?: string;
};
/** Marker file: present = resumed active sessions start with `--remote-control`. */
export declare const remoteControlFile: () => string;
/** The Remote Control name of a session: its title, without characters a shell would read. */
export declare function remoteControlName(title: string): string;
/**
 * The arguments that resume a session, for spawning claude itself. Through a shell (cmd.exe /c) a resumed
 * session's title never reached its VS Code tab, which read "pwsh"; new sessions, started without one, show
 * theirs (2026-12-28).
 */
export declare function claudeResumeArgs(id: string, remoteName?: string, prompt?: string): string[];
/** The command line that resumes a session, with Remote Control when asked for. */
export declare function claudeResumeCommand(id: string, remoteName?: string): string;
export declare function runResume(id: string | undefined, opts: ResumeOptions): Promise<void>;
export {};
//# sourceMappingURL=resume.d.ts.map