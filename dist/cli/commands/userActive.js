import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { findTranscript } from '../../lib/backgroundTasks.js';
/** How long the user's own prompts keep a project's timers quiet. */
export const USER_ACTIVE_MS = 20 * 60_000;
const NOT_THE_USER = /^\s*(?:<task-notification>|<cross-session-message|<system-reminder>|\[jirallm delivery|\[SYSTEM NOTIFICATION|Another Claude session sent a message|Stop hook feedback|This session is being continued|<command-)/;
/**
 * When the user last typed a prompt in the session (ms, 0 when unknown), from the transcript's tail: timer
 * prompts (CronCreate, /loop) are meta entries, task and delivery notices are not the user either. A timer's
 * round that started while the user was working with the session pushed its question down and took it onto
 * other work (2027-01-02, side-income: a TikTok question answered only 25 minutes and two rounds later).
 */
export function lastUserPrompt(transcript, tailBytes = 2_000_000) {
    let text;
    try {
        const fd = openSync(transcript, 'r');
        try {
            const size = fstatSync(fd).size;
            const start = Math.max(0, size - tailBytes);
            const buf = Buffer.alloc(size - start);
            readSync(fd, buf, 0, buf.length, start);
            text = buf.toString('utf8');
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
        return 0;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"type":"user"'))
            continue;
        try {
            const e = JSON.parse(lines[i]);
            if (e.type !== 'user' || e.isMeta || e.isCompactSummary)
                continue;
            const c = e.message?.content;
            const said = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b.type === 'text').map((b) => b.text ?? '').join(' ') : '';
            if (!said.trim() || NOT_THE_USER.test(said))
                continue;
            return Date.parse(e.timestamp ?? '') || 0;
        }
        catch {
            // A cut line.
        }
    }
    return 0;
}
/** The gate's hold line while the user works with this session, '' otherwise. */
export function userActiveLine(session, now = Date.now(), transcript = session ? findTranscript(session) : '') {
    if (!session || !transcript)
        return '';
    const at = lastUserPrompt(transcript);
    if (!at || now - at >= USER_ACTIVE_MS)
        return '';
    return `LEVEL: hold (the user is working with this session: their last prompt was ${Math.max(0, Math.round((now - at) / 60_000))} min ago; a timer's round waits ${Math.round(USER_ACTIVE_MS / 60_000)} min after it, so it does not bury their answer or question)`;
}
//# sourceMappingURL=userActive.js.map