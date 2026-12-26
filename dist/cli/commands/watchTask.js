import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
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
/** Written when kickStaleWatch started the task, so it asks at most once per stale period. */
export const KICK_MARKER = '.watch.kicked';
/** A watch that has not finished a round for this long is not running: Task Scheduler is stuck. */
export const WATCH_STALE_MS = 10 * 60_000;
/** When the scheduled watch last finished a round (`.watch.at`), NaN when it never did. */
export function lastWatchRun(outputDir) {
    try {
        return Date.parse(readFileSync(path.join(outputDir, '.watch.at'), 'utf8').trim().split(' ')[0] ?? '');
    }
    catch {
        return NaN;
    }
}
/**
 * Starts the watch task on demand when it has not finished a round for WATCH_STALE_MS. After a sleep
 * Task Scheduler refused every run of it for 16 hours (0x800710E0, no run of it alive), so a morning's
 * Get back to work saw only the day before's news; `schtasks /Run` got it going again (2026-12-16).
 * At most once per WATCH_STALE_MS; nothing when the watch was never set up. Whether it asked.
 */
export function kickStaleWatch(outputDir, now = Date.now()) {
    if (process.platform !== 'win32')
        return false;
    const at = lastWatchRun(outputDir);
    if (Number.isNaN(at) || now - at < WATCH_STALE_MS)
        return false;
    const marker = path.join(outputDir, KICK_MARKER);
    try {
        if (now - statSync(marker).mtimeMs < WATCH_STALE_MS)
            return false;
    }
    catch {
        // Never kicked.
    }
    try {
        writeFileSync(marker, new Date(now).toISOString());
        spawn('schtasks', ['/Run', '/TN', TASK_NAME], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        return true;
    }
    catch {
        return false;
    }
}
//# sourceMappingURL=watchTask.js.map