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
//# sourceMappingURL=watchTask.d.ts.map