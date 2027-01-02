/** Registry keys Windows sets while an installed update waits for a restart. */
export declare const RESTART_KEYS: string[];
export declare function windowsRestartPending(exists?: (key: string) => boolean): boolean;
export declare const RESTART_REMIND_EVERY_MS: number;
/**
 * The reminder text when Windows waits to restart for an update and the user was not told in the last 6 hours.
 * Windows Update restarted the machine at 00:26 on 2026-12-25 (an Intel driver) and the side project's night was
 * lost until 08:32; told in time, the user postpones it (user: "can claude tell me that so I help delay?").
 */
export declare function restartReminder(outputDir: string, now?: number, pending?: typeof windowsRestartPending): string | undefined;
//# sourceMappingURL=restartWatch.d.ts.map