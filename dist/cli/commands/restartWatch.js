import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
/** Registry keys Windows sets while an installed update waits for a restart. */
export const RESTART_KEYS = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired',
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending',
];
export function windowsRestartPending(exists = regKeyExists) {
    if (process.platform !== 'win32' && exists === regKeyExists)
        return false;
    return RESTART_KEYS.some((k) => exists(k));
}
function regKeyExists(key) {
    try {
        execFileSync('reg', ['query', key], { stdio: 'ignore', windowsHide: true, timeout: 10_000 });
        return true;
    }
    catch {
        return false;
    }
}
export const RESTART_REMIND_EVERY_MS = 6 * 3600_000;
/**
 * The reminder text when Windows waits to restart for an update and the user was not told in the last 6 hours.
 * Windows Update restarted the machine at 00:26 on 2026-12-25 (an Intel driver) and the side project's night was
 * lost until 08:32; told in time, the user postpones it (user: "can claude tell me that so I help delay?").
 */
export function restartReminder(outputDir, now = Date.now(), pending = windowsRestartPending) {
    if (!pending())
        return undefined;
    const file = path.join(outputDir, '.restart-reminded');
    try {
        if (now - Date.parse(readFileSync(file, 'utf8').trim()) < RESTART_REMIND_EVERY_MS)
            return undefined;
    }
    catch {
        // Never reminded.
    }
    try {
        writeFileSync(file, new Date(now).toISOString());
    }
    catch {
        return undefined;
    }
    return 'Windows: an update waits to restart the laptop, which stops the overnight work. Postpone it: Settings > Windows Update > Pause updates (1 week), or restart now while you are there.';
}
//# sourceMappingURL=restartWatch.js.map