import { mkdtempSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIONABLE, DAY_PROMPT, resumePrompt, TIMERS_PROMPT, markWake, MAX_RUNNING, projectsToStart, sessionsToReopen, takeWake, takeWakePrompt, WAKE_PROMPT } from './autoReopen.js';
import type { ClosedNews } from './closedSessions.js';

const news = (id: string, lines: string[], cwd = 'C:/ws'): ClosedNews => ({ id, title: `T ${id}`, lines, cwd });

describe('auto-reopen', () => {
  it('counts failed CI, review threads, replies and tags as needing action, not merges or approvals', () => {
    expect(ACTIONABLE.test('PR #7 (ZOD-1): CI failed: Build')).toBe(true);
    expect(ACTIONABLE.test('PR #7 (ZOD-1): 1 new review thread(s)/repl(ies) awaiting me')).toBe(true);
    expect(ACTIONABLE.test('slack/c1-2: 3 new replies')).toBe(true);
    expect(ACTIONABLE.test('slack/c1-2: someone tagged you in a group DM')).toBe(true);
    expect(ACTIONABLE.test('PR #7 (ZOD-1): author pushed (head now abc1234)')).toBe(true);
    expect(ACTIONABLE.test('PR #7 (ZOD-1): merged')).toBe(false);
    expect(ACTIONABLE.test('PR #7 (ZOD-1): github-actions reviewed: APPROVED')).toBe(false);
  });

  it('reopens only sessions with actionable news, one session per news line, at most two a round', () => {
    const due = sessionsToReopen([
      news('a', ['PR #7: CI failed: Build']),
      news('b', ['PR #7: CI failed: Build']),
      news('c', ['PR #8: merged']),
      news('d', ['slack/c1-2: 1 new reply']),
      news('e', ['slack/c1-3: 1 new reply']),
    ], {}, 0);
    expect(due.map((d) => d.news.id)).toEqual(['a', 'd']);
  });

  it('does not reopen for the same news twice, without a folder, or while many sessions run', () => {
    expect(sessionsToReopen([news('a', ['PR #7: CI failed: Build'])], { a: 'PR #7: CI failed: Build' }, 0)).toEqual([]);
    expect(sessionsToReopen([news('a', ['PR #7: CI failed: Build'], '')], {}, 0)).toEqual([]);
    expect(sessionsToReopen([news('a', ['PR #7: CI failed: Build'])], {}, MAX_RUNNING)).toEqual([]);
    expect(sessionsToReopen([news('a', ['PR #7: CI failed: Build', 'PR #7: 1 new reply'])], { a: 'PR #7: CI failed: Build' }, 0)).toHaveLength(1);
  });

  it('takes a fresh wake marker once, and ignores a stale one', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reopen-'));
    writeFileSync(path.join(dir, 'x.wake'), 'now');
    expect(takeWake('x', dir)).toBe(true);
    expect(existsSync(path.join(dir, 'x.wake'))).toBe(false);
    expect(takeWake('x', dir)).toBe(false);
    writeFileSync(path.join(dir, 'y.wake'), 'old');
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(path.join(dir, 'y.wake'), old, old);
    expect(takeWake('y', dir)).toBe(false);
  });
});

describe('the workday of a pinned project', () => {
  const at = (iso: string) => new Date(iso);
  const project = (id: string, lastActivity: string, extra = {}) => ({ id, project: true, running: false, lastActivity, ...extra });

  it('starts a pinned project not worked on today, once, on workdays in work hours', () => {
    const mon = at('2026-12-14T09:00:00');
    const r = projectsToStart([project('p', '2026-12-11T15:00:00'), { id: 't', running: false, lastActivity: '2026-12-11T15:00:00' }], {}, 0, mon);
    expect(r.ids).toEqual(['p']);
    expect(projectsToStart([project('p', '2026-12-11T15:00:00')], r.started, 0, at('2026-12-14T11:00:00')).ids).toEqual([]);
    expect(projectsToStart([project('p', '2026-12-11T15:00:00')], {}, 0, at('2026-12-13T09:00:00')).ids).toEqual([]);
    expect(projectsToStart([project('p', '2026-12-11T15:00:00')], {}, 0, at('2026-12-14T06:30:00')).ids).toEqual([]);
    expect(projectsToStart([project('p', '2026-12-11T15:00:00')], {}, 0, at('2026-12-14T18:00:00')).ids).toEqual([]);
    expect(projectsToStart([project('p', '2026-12-11T15:00:00')], {}, MAX_RUNNING, mon).ids).toEqual([]);
  });

  it('leaves one alone that runs or already ran today, and starts one per round', () => {
    const mon = at('2026-12-14T09:00:00');
    expect(projectsToStart([project('p', '2026-12-14T07:30:00')], {}, 0, mon).ids).toEqual([]);
    expect(projectsToStart([project('p', '2026-12-11T15:00:00', { running: true })], {}, 0, mon).ids).toEqual([]);
    expect(projectsToStart([project('a', '2026-12-11T15:00:00'), project('b', '2026-12-11T15:00:00')], {}, 0, mon).ids).toEqual(['a']);
  });

  it('starts the newest session of a project folder that had a conversation, also when a shutdown cut it off today', () => {
    const mon = at('2026-12-21T09:20:00');
    const dir = 'C:/Users/me/side-income';
    const sessions = [
      // Started on 18 Dec and never talked to: nothing to resume.
      project('empty', new Date(0).toISOString(), { cwd: dir }),
      // An older session of the folder, handed off since.
      project('old', '2026-12-20T10:00:00', { cwd: dir }),
      // Its timers ran until 06:23 when VS Code closed: still open at the shutdown, so its day has not begun.
      project('current', '2026-12-21T06:23:00', { cwd: 'c:\\Users\\me\\side-income', lastOpen: true }),
    ];
    expect(projectsToStart(sessions, {}, 0, mon).ids).toEqual(['current']);
    // Ended by the user this morning (not open at a shutdown): its day has begun.
    expect(projectsToStart([{ ...sessions[2], lastOpen: false }], {}, 0, mon).ids).toEqual([]);
    expect(projectsToStart([sessions[0]], {}, 0, mon).ids).toEqual([]);
  });

  it('starts it with the workday prompt', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'reopen-'));
    markWake('d', dir, Date.now(), 'day');
    expect(takeWakePrompt('d', dir)).toBe(DAY_PROMPT);
    markWake('n', dir);
    expect(takeWakePrompt('n', dir)).toBe(WAKE_PROMPT);
    expect(DAY_PROMPT).not.toContain('"');
  });
});

describe('resuming a pinned project', () => {
  it('has it set its timers up again, before the wake or workday prompt; other sessions are unchanged', () => {
    expect(resumePrompt('', true)).toBe(TIMERS_PROMPT);
    expect(resumePrompt(DAY_PROMPT, true)).toBe(`${TIMERS_PROMPT} ${DAY_PROMPT}`);
    expect(resumePrompt(DAY_PROMPT, false)).toBe(DAY_PROMPT);
    expect(resumePrompt('', false)).toBe('');
    // It goes on a shell line in double quotes.
    expect(TIMERS_PROMPT).not.toMatch(/"/);
  });
});

describe('overdrive nudge', () => {
  it('wakes a quiet pinned project while overdrive is behind pace, at most every 15 minutes', async () => {
    const { nudgeIdleProjects, NUDGE_PROMPT } = await import('./autoReopen.js');
    const { readFileSync, mkdirSync } = await import('node:fs');
    const root = mkdtempSync(path.join(os.tmpdir(), 'jl-nudge-'));
    const out = path.join(root, 'out');
    const sessions = path.join(root, 'sessions');
    mkdirSync(out);
    mkdirSync(sessions);
    const budgets = path.join(root, 'budgets.json');
    const side = path.join(root, 'side');
    mkdirSync(side);
    writeFileSync(budgets, JSON.stringify({ caps: { side: { pace: true, folder: side } } }));
    writeFileSync(path.join(sessions, 's1.start'), side);
    const now = Date.parse('2026-12-24T05:00:00Z');
    const s = (min: number, running = true) => [{ id: 's1', title: 'Side', project: true, running, lastActivity: new Date(now - min * 60_000).toISOString() }] as never;
    const behind = () => ({ level: 'overdrive' as const, line: '', burn: 0.9, target: 3.6 });
    const opened: string[] = [];
    const open = (id: string) => opened.push(id);
    // Closed 5 minutes ago (its turn just ended): left alone.
    expect(nudgeIdleProjects(out, { now, sessionsDir: sessions, budgets, level: behind, sessions: s(3, false), open })).toEqual([]);
    // Quiet 20 minutes and running: a notice for the session itself.
    expect(nudgeIdleProjects(out, { now, sessionsDir: sessions, budgets, level: behind, sessions: s(20), open })[0]).toMatch(/^nudging project "Side"/);
    expect(readFileSync(path.join(out, 'CHANGES.md'), 'utf8')).toContain(`- session/s1: overdrive behind pace (last hour 0.9%/h, needs 3.6%/h), quiet 20 min. ${NUDGE_PROMPT}`);
    // Again within 30 minutes: nothing.
    expect(nudgeIdleProjects(out, { now: now + 10 * 60_000, sessionsDir: sessions, budgets, level: behind, sessions: s(50), open })).toEqual([]);
    // Closed later: resumed.
    expect(nudgeIdleProjects(out, { now: now + 50 * 60_000, sessionsDir: sessions, budgets, level: behind, sessions: s(70, false), open })[0]).toMatch(/^resuming project/);
    expect(opened).toEqual(['s1']);
    expect(takeWakePrompt('s1', sessions, now + 50 * 60_000)).toBe(NUDGE_PROMPT);
    // After a shutdown there is no last-hour reading: behind too.
    expect(nudgeIdleProjects(out, { now: now + 100 * 60_000, sessionsDir: sessions, budgets, level: () => ({ level: 'overdrive', line: '', target: 5 }), sessions: s(300, false), open })[0]).toMatch(/no reading/);
    // On pace but quiet 70 minutes (it ended its turn with nothing running): nudged as idle.
    expect(nudgeIdleProjects(out, { now: now + 200 * 60_000, sessionsDir: sessions, budgets, level: () => ({ level: 'overdrive', line: '', burn: 3, target: 3.6 }), sessions: s(70), open })[0]).toMatch(/overdrive idle/);
    // On pace and busy (quiet 5 min), far ahead, or no overdrive: nothing.
    expect(nudgeIdleProjects(out, { now: now + 300 * 60_000, sessionsDir: sessions, budgets, level: () => ({ level: 'overdrive', line: '', burn: 3, target: 3.6 }), sessions: s(-295), open })).toEqual([]);
    expect(nudgeIdleProjects(out, { now: now + 400 * 60_000, sessionsDir: sessions, budgets, level: () => ({ level: 'overdrive', line: '', burn: 8, target: 3.6 }), sessions: s(70), open })).toEqual([]);
    expect(nudgeIdleProjects(out, { now: now + 200 * 60_000, sessionsDir: sessions, budgets, level: () => ({ level: 'ramp', line: '', burn: 0, target: 3.6 }), sessions: s(70), open })).toEqual([]);
  });
  it('nudges the session doing the work, not a one-off task resumed later in the folder', async () => {
    const { nudgeIdleProjects } = await import('./autoReopen.js');
    const { mkdirSync, utimesSync } = await import('node:fs');
    const root = mkdtempSync(path.join(os.tmpdir(), 'jl-nudge2-'));
    const out = path.join(root, 'out');
    const sessions = path.join(root, 'sessions');
    const side = path.join(root, 'side');
    for (const d of [out, sessions, side]) mkdirSync(d);
    const budgets = path.join(root, 'budgets.json');
    writeFileSync(budgets, JSON.stringify({ caps: { side: { pace: true, folder: side } } }));
    const now = Date.parse('2026-12-26T08:00:00Z');
    writeFileSync(path.join(sessions, 'main.start'), side);
    writeFileSync(path.join(sessions, 'bike.start'), side);
    utimesSync(path.join(sessions, 'main.start'), new Date(now - 9 * 3600_000), new Date(now - 9 * 3600_000));
    const quiet = new Date(now - 20 * 60_000).toISOString();
    const list = [
      { id: 'main', title: 'Main', project: true, running: true, lastActivity: quiet },
      { id: 'bike', title: 'Bike', project: true, running: true, lastActivity: quiet },
    ] as never;
    const sizes: Record<string, number> = { main: 400e6, bike: 9e6 };
    const r = nudgeIdleProjects(out, { now, sessionsDir: sessions, budgets, sessions: list, level: () => ({ level: 'overdrive', line: '', burn: 0.3, target: 0.7 }), workSize: (id) => sizes[id]!, open: () => undefined });
    expect(r[0]).toMatch(/^nudging project "Main"/);
  });
});
