import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoReopenSessions } from './autoReopen.js';
import { stampOf } from './closedSessions.js';
import { isDayOff, localDate, parseDay, readDaysOff, runDayOff } from './dayOff.js';
import { runResume } from './resume.js';
import { dayJobReserve, memoryAdvice, prepLevel, reserveFromEstimate, workMs, type AutoCaps, type DayJobEstimate } from './usage.js';

const at = (d: number, h = 0, m = 0) => new Date(2026, 11, d, h, m).getTime();
const HOUR = 3600_000;
const file = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'jl-off-')), 'conf', 'days-off.json');
const off = (...days: string[]) => {
  const f = file();
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify(days));
  vi.stubEnv('JIRALLM_DAYS_OFF_FILE', f);
};
afterEach(() => vi.unstubAllEnvs());

describe('jirallm dayoff', () => {
  it('sets today by default, lists and cancels, and drops past days', () => {
    const f = file();
    expect(runDayOff([], { now: at(29, 9), file: f })).toMatch(/Days off: 2026-12-29\./);
    runDayOff(['tomorrow', '2027-01-04'], { now: at(29, 9), file: f });
    expect(readDaysOff(f)).toEqual(['2026-12-29', '2026-12-30', '2027-01-04']);
    expect(runDayOff([], { cancel: true, now: at(30, 9), file: f })).toBe('Days off: 2027-01-04');
    expect(runDayOff([], { list: true, now: at(30, 9), file: f })).toBe('Days off: 2027-01-04');
    expect(parseDay('tomorrow', at(31, 23))).toBe('2027-01-01');
    for (const bad of ['2026-02-30', 'friday', '2026-12-01']) expect(() => parseDay(bad, at(29))).toThrow();
  });

  it('holds from midnight to midnight; a missing or broken file means none', () => {
    off('2026-12-29');
    expect([at(28, 23, 59), at(29), at(29, 23, 59), at(30)].map((t) => isDayOff(t))).toEqual([false, true, true, false]);
    writeFileSync(process.env.JIRALLM_DAYS_OFF_FILE!, '{broken');
    expect(isDayOff(at(29))).toBe(false);
  });

  it('counts no working hours and keeps no workday for the day job', () => {
    vi.stubEnv('JIRALLM_WORK_HOURS', '8-17');
    const resets = at(31, 5);
    const a = { otherWeekday: 200, otherWeekend: 0, unitsPerPercent: 10 } as AutoCaps;
    const e = { weekdayPct: 4, weekendPct: 0 } as DayJobEstimate;
    expect(workMs(at(29, 9), resets)).toBe(17 * HOUR);
    const before = dayJobReserve(a, at(29), resets, 1);
    off('2026-12-29');
    expect(workMs(at(29, 9), resets)).toBe(9 * HOUR);
    expect(dayJobReserve(a, at(29), resets, 1)).toBeCloseTo(before - 10, 5); // one weekday less, at half cost in the promotion
    expect(reserveFromEstimate(e, at(29), resets)).toBeCloseTo(4 * (1 + 5 / 24), 5);
    expect(prepLevel({ now: at(29, 10) })).toBe('hold');
  });

  /** A workspace with closed sessions left open at the shutdown, each on its ticket. */
  function workspace(ids: Record<string, string>) {
    const root = mkdtempSync(path.join(os.tmpdir(), 'jl-off-w-'));
    const outputDir = path.join(root, 'jira-export');
    const sessionsDir = path.join(root, 'sessions');
    mkdirSync(outputDir);
    mkdirSync(sessionsDir);
    const old = new Date(Date.now() - HOUR);
    for (const [id, key] of Object.entries(ids)) {
      const transcript = path.join(root, `${id}.jsonl`);
      writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'go on' } }) + '\n');
      writeFileSync(path.join(sessionsDir, `${id}.start`), `${root}\nstartup\n${transcript}\n`);
      writeFileSync(path.join(sessionsDir, `${id}.open`), root);
      writeFileSync(path.join(sessionsDir, `${id}.keys`), key);
      for (const file of [transcript, path.join(sessionsDir, `${id}.start`)]) utimesSync(file, old, old);
    }
    return { root, outputDir, sessionsDir };
  }

  it('after a restart leaves work sessions closed, still marked open for the next workday', async () => {
    const { sessionsDir } = workspace({ aaaa1111: 'ZOD-1' });
    off(localDate(Date.now()));
    const said: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((l: string) => void said.push(l));
    try {
      await runResume(undefined, { last: true, sessionsDir });
      await runResume('aaaa1111', { ifLast: true, sessionsDir });
    } finally {
      log.mockRestore();
    }
    expect(said).toEqual(['No session from the last shutdown is waiting to be resumed.', expect.stringMatching(/left closed: today is a day off/)]);
    expect(existsSync(path.join(sessionsDir, 'aaaa1111.open'))).toBe(true);
  });

  it('news reopens a pinned project but no work session, whose news waits for the next workday', () => {
    const { outputDir, sessionsDir } = workspace({ aaaa1111: 'ZOD-1', bbbb2222: 'ZOD-2' });
    writeFileSync(path.join(sessionsDir, 'bbbb2222.project'), 'x');
    const now = Date.now();
    writeFileSync(path.join(outputDir, 'CHANGES.md'), `\n## ${stampOf(now - 60_000)}\n\n- ZOD-1: 1 new comment (Ann)\n- ZOD-2: 1 new comment (Ann)\n`);
    const round = () => {
      const opened: string[] = [];
      autoReopenSessions(outputDir, { sessionsDir, now, overBudget: () => '', open: (id) => void opened.push(id) });
      return opened;
    };
    off(localDate(now));
    expect(round()).toEqual(['bbbb2222']);
    off();
    expect(round()).toContain('aaaa1111');
  });
});

describe('memory advice', () => {
  it('asks for no new local heavy work while little memory is free', () => {
    expect(memoryAdvice(6.8 * 2 ** 30)).toMatch(/6\.8 GB free.*no new render/);
    expect(memoryAdvice(15 * 2 ** 30)).toBe('');
  });
});
