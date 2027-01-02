/** The Windows scheduled task that runs `jirallm watch`. */
export declare const TASK_NAME = "jirallm watch";
/** PowerShell that lets the watch task start and keep running on battery (schtasks /Create cannot set it). */
export declare const RUN_ON_BATTERY_PS = "$t = Get-ScheduledTask -TaskName 'jirallm watch' -ErrorAction Stop; if ($t.Settings.DisallowStartIfOnBatteries -or $t.Settings.StopIfGoingOnBatteries) { $t.Settings.DisallowStartIfOnBatteries = $false; $t.Settings.StopIfGoingOnBatteries = $false; Set-ScheduledTask -InputObject $t | Out-Null; 'changed' }";
/**
 * A task made by schtasks does not start on battery, so on a laptop off its charger no change was
 * logged and every session missed its PR comments, CI results and Slack replies until plugged in.
 * Run on install and on upgrade (older installs); quiet when there is no task. Whether it changed.
 */
export declare function runOnBattery(): boolean;
/** Written when kickStaleWatch started the task, so it asks at most once per stale period. */
export declare const KICK_MARKER = ".watch.kicked";
/** A watch that has not finished a round for this long is not running: Task Scheduler is stuck. */
export declare const WATCH_STALE_MS: number;
/** When the scheduled watch last finished a round (`.watch.at`), NaN when it never did. */
export declare function lastWatchRun(outputDir: string): number;
/**
 * Starts the watch task on demand when it has not finished a round for WATCH_STALE_MS. After a sleep
 * Task Scheduler refused every run of it for 16 hours (0x800710E0, no run of it alive), so a morning's
 * Get back to work saw only the day before's news; `schtasks /Run` got it going again (2026-12-16).
 * At most once per WATCH_STALE_MS; nothing when the watch was never set up. Whether it asked.
 */
export declare function kickStaleWatch(outputDir: string, now?: number): boolean;
//# sourceMappingURL=watchTask.d.ts.map