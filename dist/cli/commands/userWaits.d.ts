export declare const USER_WAIT_MS: number;
/** The open `| user | BLOCKS …` tasks in `<folder>/TASKS.md` dated more than USER_WAIT_MS ago: their text. */
export declare function staleUserTasks(folder: string, now?: number, file?: string): string[];
/** The gate's level line with ramp turned into normal while tasks wait on the user; other levels unchanged. */
export declare function capForUserWaits(line: string, waits: string[]): string;
//# sourceMappingURL=userWaits.d.ts.map