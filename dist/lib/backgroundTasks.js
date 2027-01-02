/**
 * Background work a Claude Code session still runs: shells and agents started in the background. /exit
 * in such a session does not end it: Claude Code asks "Background work is running" (stop the tasks, move
 * to background, stay) and the terminal waits on that menu. Two handed-off side project sessions sat on
 * it, one with an agent still building a video (2026-12-28). jirallm closes a session only once its
 * background work is done.
 *
 * Claude Code keeps each task's output in <tmp>/claude/<project hash>/<session>/tasks/<task>.output and
 * tells the session when one ends with a <task-notification> holding its <task-id> and <status>. A task is
 * running when the transcript names its id (the tool result that started it), has no such notice for it,
 * and its output file is recent. The plugin's own monitor also has a task file, but the transcript does
 * not name it until it stops, and Claude Code's menu does not count it.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
/** A task file untouched this long is left over from before a crash, not running work. */
export const STALE_TASK_MS = 6 * 3600 * 1000;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A session's transcript under ~/.claude/projects, or ''. */
export function findTranscript(id, home = os.homedir()) {
    const root = path.join(home, '.claude', 'projects');
    try {
        for (const dir of readdirSync(root)) {
            const file = path.join(root, dir, `${id}.jsonl`);
            if (existsSync(file))
                return file;
        }
    }
    catch {
        // No projects folder.
    }
    return '';
}
/** The ids of the session's background tasks that still run (none when unknown). */
export function runningBackgroundTasks(sessionId, transcript = findTranscript(sessionId), opts = {}) {
    const root = path.join(opts.tmpDir ?? os.tmpdir(), 'claude');
    const now = opts.now ?? Date.now();
    const files = [];
    try {
        for (const hash of readdirSync(root)) {
            const dir = path.join(root, hash, sessionId, 'tasks');
            if (!existsSync(dir))
                continue;
            for (const f of readdirSync(dir)) {
                if (!f.endsWith('.output'))
                    continue;
                try {
                    files.push({ id: f.slice(0, -'.output'.length), at: statSync(path.join(dir, f)).mtimeMs });
                }
                catch {
                    /* gone meanwhile */
                }
            }
        }
    }
    catch {
        return [];
    }
    const recent = files.filter((t) => now - t.at < STALE_TASK_MS && /^[A-Za-z0-9_-]+$/.test(t.id));
    if (!recent.length)
        return [];
    let text;
    try {
        text = readFileSync(transcript, 'utf8');
    }
    catch {
        return [];
    }
    return recent
        .filter(({ id }) => text.includes(id) && !new RegExp(`<task-id>${esc(id)}</task-id>[\\s\\S]{0,800}?<status>`).test(text))
        .map((t) => t.id);
}
//# sourceMappingURL=backgroundTasks.js.map