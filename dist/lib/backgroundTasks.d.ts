/** A task file untouched this long is left over from before a crash, not running work. */
export declare const STALE_TASK_MS: number;
/** A session's transcript under ~/.claude/projects, or ''. */
export declare function findTranscript(id: string, home?: string): string;
/** The ids of the session's background tasks that still run (none when unknown). */
export declare function runningBackgroundTasks(sessionId: string, transcript?: string, opts?: {
    tmpDir?: string;
    now?: number;
}): string[];
//# sourceMappingURL=backgroundTasks.d.ts.map