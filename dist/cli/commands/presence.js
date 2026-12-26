import { appendFileSync, mkdirSync, openSync, readFileSync, readSync, closeSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
/**
 * When the laptop is on (user, 2026-12-26): day work in working hours, the laptop left on round the clock for the
 * side project, except while travelling between office and home, and Windows Update restarts. Each watch round
 * leaves a mark; an hour without one was off. The overdrive plan counts the hours the laptop is expected to be on
 * instead of a flat share of the time left.
 */
export const presenceFile = () => path.join(os.homedir(), '.config', 'jirallm', 'presence.jsonl');
export const PRESENCE_EVERY_MS = 4 * 60_000;
export const PRESENCE_DAYS = 28;
/** Hours of the week seen fewer times than this fall back to "on" (the laptop stays on 24/7 by default). */
export const PRESENCE_MIN_SEEN = 2;
const HOUR = 3600_000;
function lastMark(file) {
    try {
        const size = statSync(file).size;
        const fd = openSync(file, 'r');
        try {
            const len = Math.min(size, 200);
            const buf = Buffer.alloc(len);
            readSync(fd, buf, 0, len, size - len);
            const line = buf.toString('utf8').trim().split('\n').at(-1) ?? '';
            return Date.parse(JSON.parse(line).at ?? '');
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
        return NaN;
    }
}
/** A mark for this watch round, at most one per 4 minutes. */
export function recordPresence(now = Date.now(), file = presenceFile()) {
    if (now - lastMark(file) < PRESENCE_EVERY_MS)
        return false;
    try {
        mkdirSync(path.dirname(file), { recursive: true });
        appendFileSync(file, JSON.stringify({ at: new Date(now).toISOString() }) + '\n');
        return true;
    }
    catch {
        return false;
    }
}
export function readPresence(file = presenceFile(), since = 0) {
    try {
        return readFileSync(file, 'utf8')
            .split('\n')
            .map((l) => {
            try {
                return Date.parse(JSON.parse(l).at ?? '');
            }
            catch {
                return NaN;
            }
        })
            .filter((t) => t >= since)
            .sort((a, b) => a - b);
    }
    catch {
        return [];
    }
}
/** Hour of the week in local time: 0 = Monday 00:00. */
export function hourOfWeek(t) {
    const d = new Date(t);
    return ((d.getDay() + 6) % 7) * 24 + d.getHours();
}
/** For each hour of the week: the hours (since the log started, within 28 days) the laptop was seen on, of those seen. */
export function presenceProfile(marks, now = Date.now(), days = PRESENCE_DAYS) {
    const on = new Array(168).fill(0);
    const seen = new Array(168).fill(0);
    marks = marks.filter((t) => t <= now);
    if (!marks.length)
        return { on, seen, days: 0 };
    const start = Math.max(marks[0], now - days * 24 * HOUR);
    const hours = new Set(marks.filter((t) => t >= start).map((t) => Math.floor(t / HOUR)));
    // Whole hours only: the current, unfinished hour says nothing yet.
    for (let h = Math.ceil(start / HOUR); h < Math.floor(now / HOUR); h++) {
        const b = hourOfWeek(h * HOUR);
        seen[b]++;
        if (hours.has(h))
            on[b]++;
    }
    return { on, seen, days: (now - start) / (24 * HOUR) };
}
export function onChance(p, bin) {
    return p.seen[bin] >= PRESENCE_MIN_SEEN ? p.on[bin] / p.seen[bin] : 1;
}
/** The hours between two times the laptop is expected to be on. */
export function expectedOnHours(from, to, p) {
    let total = 0;
    for (let t = from; t < to;) {
        const next = Math.min(to, (Math.floor(t / HOUR) + 1) * HOUR);
        total += ((next - t) / HOUR) * onChance(p, hourOfWeek(t));
        t = next;
    }
    return total;
}
/** One row per weekday: █ on ≥90% of the time, ▓ ≥60%, ▒ ≥30%, ░ sometimes, · never, blank not seen enough. */
export function patternLines(p, burnByHour) {
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const cell = (b) => {
        if (p.seen[b] < PRESENCE_MIN_SEEN)
            return ' ';
        const r = p.on[b] / p.seen[b];
        return r >= 0.9 ? '█' : r >= 0.6 ? '▓' : r >= 0.3 ? '▒' : r > 0 ? '░' : '·';
    };
    const lines = [`Laptop on, by hour (${p.days.toFixed(1)} days of marks; blank = not seen ${PRESENCE_MIN_SEEN}+ times, counted as on):`, '     0     6     12    18    23'];
    for (let d = 0; d < 7; d++)
        lines.push(`${days[d]}  ${Array.from({ length: 24 }, (_, h) => cell(d * 24 + h)).join('')}`);
    if (burnByHour) {
        lines.push('', 'Week used per hour of the day (average %/h over the samples):');
        for (let h = 0; h < 24; h += 6)
            lines.push(burnByHour.slice(h, h + 6).map((v, i) => `${String(h + i).padStart(2, '0')}h ${v.toFixed(2)}`).join('  '));
    }
    return lines;
}
//# sourceMappingURL=presence.js.map