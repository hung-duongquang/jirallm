/**
 * "Get back to work": the few closed sessions worth opening now, ranked, so the user does not have to pick.
 * With auto-close on, "Resume last open" is often empty after a weekend (everything was closed before the
 * shutdown), while every session with any unseen change looks like it "needs you" (2026-12-14).
 * Ranked by what needs doing: a question waiting for the user, then a PR of its tickets with failed CI,
 * review threads waiting or changes requested, then unseen news that needs action (not merges or
 * approvals), then work that was in progress. Two sessions on the same PR or news: only the higher one.
 * At most SMART_MAX; the rest is left for auto-reopen and the sessions' own Resume.
 */
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACTIONABLE } from './autoReopen.js';
import { stampOf } from './closedSessions.js';
import { sessionPrs } from './sessionTriage.js';
import { sessionCwd } from './notify.js';
import { overBudget } from './usage.js';
import { waitingLines } from './watch.js';
export const SMART_MAX = 8;
const MID_TURN_DAY_MS = 24 * 3600_000;
/** Unseen news older than this is not why to open a session now. */
const NEWS_DAYS = 7;
const short = (s, n = 90) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const tidy = (line) => line.replace(/ — jirallm [^—]+$/, '');
/** The closed sessions to open to get back to work, best first. */
export function workQueue(outputDir, sessions, max = SMART_MAX, now = Date.now(), over = (cwd) => overBudget(cwd, { now }), handedOff = (id) => existsSync(path.join(os.tmpdir(), 'jirallm-sessions', `${id}.handedoff`))) {
    const since = stampOf(now - NEWS_DAYS * 24 * 3600_000);
    const ranked = [];
    for (const s of sessions) {
        if (s.running)
            continue;
        // Handed off: its project goes on in the new session. Get back to work opened a closed one as the
        // side project, still pinned from before (2026-12-28).
        if (handedOff(s.id))
            continue;
        // A pinned project (`jirallm pin`) has no ticket to act on: it comes back for its open to-do, after
        // the ticket work (a question or request its last answer left for the user).
        // News on what it follows (a comment on its article, a new issue in its repo) brings it back too.
        if (s.project) {
            // Over its token caps (`jirallm pin --budget-day/--budget-week`): it waits until it is under them again.
            if (over(sessionCwd(s.id)))
                continue;
            const why = s.asks ? [`project to-do: ${short(s.asks.text)}`] : [];
            const news = [...new Set(waitingLines(outputDir, s.id, s.keys, since).filter((l) => ACTIONABLE.test(l)).map(tidy))];
            why.push(...news.slice(0, 2).map((l) => short(l)));
            // Like any session: one that was working when the machine went down comes back too (2026-12-17, the
            // side-income project worked through the night, was cut off by a reboot and was not resumed).
            let score = news.length ? 30 + Math.min(news.length, 5) : why.length ? 20 : 0;
            // Open when VS Code or the machine went down: its timers (CronCreate, /loop) live in the session and stopped
            // with it, so it comes back even when the triage calls it idle (2026-12-21: the side-income session, last
            // prompted by the user 15 h before, ran its timers until the shutdown and was not brought back).
            if (!score && ((s.midTurn && now - Date.parse(s.lastActivity) < MID_TURN_DAY_MS) || (s.lastOpen && Date.parse(s.lastActivity) > 0))) {
                score = 10;
                why.push(s.midTurn ? 'project cut off mid-turn' : 'project open when you stopped (its timers stopped with it)');
            }
            if (score)
                ranked.push({ id: s.id, title: s.title || 'project', score, why, wake: news.length > 0, claims: [], at: s.lastActivity });
            continue;
        }
        if (s.triage && s.triage.verdict !== 'act' && s.triage.verdict !== 'working')
            continue;
        let score = 0;
        const why = [];
        const claims = [];
        if (s.asks) {
            score += 100;
            why.push(`asks you: ${short(s.asks.text)}`);
        }
        const prs = sessionPrs(outputDir, s.keys);
        // News about a PR that has merged or closed since is history.
        const closed = prs.filter((p) => p.state && p.state !== 'OPEN').map((p) => new RegExp(`PR #${p.number}\\b`));
        for (const p of prs) {
            if (p.state && p.state !== 'OPEN')
                continue;
            const label = `PR #${p.number}${p.key ? ` (${p.key})` : ''}`;
            const needs = [
                !p.reviewing && p.failed?.length ? 'CI failed' : '',
                p.awaiting ? `${p.awaiting} review thread(s) waiting for your reply` : '',
                !p.reviewing && Object.values(p.reviews ?? {}).some((r) => r.startsWith('CHANGES_REQUESTED')) ? 'changes requested' : '',
            ].filter(Boolean);
            if (!needs.length)
                continue;
            score += 50;
            why.push(`${label}: ${needs.join(', ')}`);
            claims.push(`pr:${p.number}`);
        }
        const news = [...new Set(waitingLines(outputDir, s.id, s.keys, since).filter((l) => ACTIONABLE.test(l) && !closed.some((c) => c.test(l))).map(tidy))];
        if (news.length) {
            score += 30 + Math.min(news.length, 5);
            why.push(...news.slice(0, 2).map((l) => short(l)));
            claims.push(...news.map((l) => `news:${l}`));
        }
        const wake = score > 0;
        // Without a reason above: a session cut off while it worked (a reboot mid-turn, in the last day; one cut off
        // days ago was given up), or one still in progress that was open when the user stopped (the work they left
        // off). 'In progress' alone (an open ticket, a recent prompt) reopened 12 sessions after a reboot
        // (2026-12-15); without it, the next morning only one came back and not the session the user had been
        // working in all day (2026-12-16).
        if (!score && s.midTurn && now - Date.parse(s.lastActivity) < MID_TURN_DAY_MS) {
            score = 10;
            why.push(`cut off mid-turn${s.triage ? `: ${short(s.triage.why)}` : ''}`);
        }
        else if (!score && s.lastOpen && s.triage?.verdict === 'working') {
            score = 10;
            why.push(`open when you stopped, in progress: ${short(s.triage.why)}`);
        }
        if (score)
            ranked.push({ id: s.id, title: s.title || s.keys.slice(0, 3).join(', '), score, why, wake, claims, at: s.lastActivity });
    }
    ranked.sort((a, b) => b.score - a.score || b.at.localeCompare(a.at));
    const claimed = new Set();
    const out = [];
    for (const r of ranked) {
        // Everything this session would act on is already another (higher) session's: opening it doubles the work.
        if (r.claims.length && r.claims.every((c) => claimed.has(c)) && r.score < 100)
            continue;
        r.claims.forEach((c) => claimed.add(c));
        out.push({ id: r.id, title: r.title, score: r.score, why: r.why, wake: r.wake });
        if (out.length >= max)
            break;
    }
    return out;
}
//# sourceMappingURL=smartResume.js.map