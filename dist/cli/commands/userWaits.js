/**
 * Work that waits on the user (2027-01-02 audit): a side project ramped round after round while the questions
 * only the user could answer (a key, an account, one sentence for an application) sat for days, so finished
 * work piled up behind them and was put on hold. A project lists such waits in its TASKS.md as open lines
 * `- [ ] YYYY-MM-DD | user | what`. Only a line whose text starts with `BLOCKS` (the question stops the work in
 * progress, e.g. `BLOCKS film 45: which voice?`) holds the gate: once one is over USER_WAIT_MS past its date,
 * ramp becomes normal. Other user tasks wait without slowing anything (user, 2027-01-02: "only questions that
 * block the current work hold the gate at normal").
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
export const USER_WAIT_MS = 48 * 3600_000;
const LINE = /^\s*- \[ \] (\d{4}-\d{2}-\d{2}) \| user \| (BLOCKS\b.*)$/;
/** The open `| user | BLOCKS …` tasks in `<folder>/TASKS.md` dated more than USER_WAIT_MS ago: their text. */
export function staleUserTasks(folder, now = Date.now(), file = path.join(folder, 'TASKS.md')) {
    let text;
    try {
        text = readFileSync(file, 'utf8');
    }
    catch {
        return [];
    }
    const out = [];
    for (const line of text.split(/\r?\n/)) {
        const m = LINE.exec(line);
        if (!m)
            continue;
        const due = Date.parse(`${m[1]}T00:00:00`);
        if (!Number.isNaN(due) && now - due > USER_WAIT_MS)
            out.push(m[2].trim());
    }
    return out;
}
/** The gate's level line with ramp turned into normal while tasks wait on the user; other levels unchanged. */
export function capForUserWaits(line, waits) {
    if (!waits.length || !/^LEVEL: ramp\b/.test(line))
        return line;
    const first = waits[0].length > 80 ? `${waits[0].slice(0, 77)}...` : waits[0];
    return `LEVEL: normal (${waits.length} question(s) that block the current work wait on the user for over 2 days (TASKS.md), e.g. "${first}": more work would pile up behind them, so one item a round until they are answered; was ${line.replace(/^LEVEL: /, '')})`;
}
//# sourceMappingURL=userWaits.js.map