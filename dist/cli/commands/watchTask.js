import { execFileSync } from 'node:child_process';
/** The Windows scheduled task that runs `jirallm watch`. */
export const TASK_NAME = 'jirallm watch';
/** PowerShell that lets the watch task start and keep running on battery (schtasks /Create cannot set it). */
export const RUN_ON_BATTERY_PS = `$t = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction Stop; if ($t.Settings.DisallowStartIfOnBatteries -or $t.Settings.StopIfGoingOnBatteries) { $t.Settings.DisallowStartIfOnBatteries = $false; $t.Settings.StopIfGoingOnBatteries = $false; Set-ScheduledTask -InputObject $t | Out-Null; 'changed' }`;
/**
 * A task made by schtasks does not start on battery, so on a laptop off its charger no change was
 * logged and every session missed its PR comments, CI results and Slack replies until plugged in.
 * Run on install and on upgrade (older installs); quiet when there is no task. Whether it changed.
 */
export function runOnBattery() {
    if (process.platform !== 'win32')
        return false;
    try {
        return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', RUN_ON_BATTERY_PS], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).includes('changed');
    }
    catch {
        return false; // No watch task installed.
    }
}
//# sourceMappingURL=watchTask.js.map