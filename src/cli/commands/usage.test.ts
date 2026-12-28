import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// These tests pace the week over all its hours; the working-hours pace has its own test.
process.env.JIRALLM_WORK_HOURS = '0-24';
import { loadUsageCache, saveUsageCache, normalStop, overdriveDeadline, agentAdvice, setOverdrive, burnRate, weekElapsed, workMs, autoCaps, calibrate, headroom, encodeFolder, gate, overBudget, paceAllowance, paceCheck, parseCap, readLimitSamples, recordRateLimits, setBudget, unitsOf, unitsPerPercentFromSamples, usageReport } from './usage.js';

const NOW = new Date('2026-12-17T15:00:00').getTime();
const rec = (at: number, id: string, usage: object, model = 'claude-opus-5-5', requestId = 'r') =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), requestId, message: { id, model, usage } });

function logs() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'jirallm-usage-'));
  const folder = path.join(root, 'side');
  const dir = path.join(root, 'projects', encodeFolder(folder));
  mkdirSync(path.join(dir, 's1', 'subagents'), { recursive: true });
  writeFileSync(
    path.join(dir, 's1.jsonl'),
    [
      rec(NOW - 3600_000, 'm1', { input_tokens: 1000, output_tokens: 100 }),
      // The same response once per content block: counted once.
      rec(NOW - 3600_000, 'm1', { input_tokens: 1000, output_tokens: 100 }),
      rec(NOW - 3 * 86_400_000, 'm2', { cache_read_input_tokens: 100_000, cache_creation_input_tokens: 800 }),
      rec(NOW - 9 * 86_400_000, 'm3', { input_tokens: 1e9 }),
      '{"type":"user","message":{"content":"no usage"}}',
    ].join('\n')
  );
  writeFileSync(path.join(dir, 's1', 'subagents', 'a.jsonl'), rec(NOW - 7200_000, 'm4', { input_tokens: 1000 }, 'claude-haiku-5-5'));
  const other = path.join(root, 'projects', 'C--elsewhere');
  mkdirSync(other);
  writeFileSync(path.join(other, 'x.jsonl'), rec(NOW - 3600_000, 'm5', { input_tokens: 5000 }));
  return { root: path.join(root, 'projects'), folder, file: path.join(root, 'budgets.json') };
}

describe('usage', () => {
  it('weighs tokens by price and model', () => {
    expect(unitsOf({ input_tokens: 10, cache_creation_input_tokens: 4, cache_read_input_tokens: 100, output_tokens: 2 })).toBe(10 + 5 + 10 + 10);
    expect(unitsOf({ input_tokens: 10 }, 'claude-sonnet-5-5')).toBe(6);
  });

  it('sums a folder per local day, subagents included, each response once, the rolling 7 days', () => {
    const l = logs();
    const r = usageReport(l.folder, { now: NOW, root: l.root });
    expect(r.today).toBe(1500 + 200);
    expect(r.week).toBe(1700 + 10_000 + 1000);
    expect(Object.keys(r.days)).toHaveLength(7);
    expect(usageReport(undefined, { now: NOW, root: l.root }).today).toBe(1700 + 5000);
  });

  it('gates on day and week caps, in units or calibrated %', () => {
    const l = logs();
    const o = { now: NOW, root: l.root, file: l.file };
    expect(gate(l.folder, o)).toMatchObject({ over: false, capped: false });
    expect(overBudget(l.folder, o)).toBe('');
    setBudget(l.folder, { day: '1k' }, l.file);
    expect(gate(l.folder, o).line).toMatch(/^OVER BUDGET: today 2k > day cap 1k/);
    expect(overBudget(l.folder, o)).toMatch(/day cap/);
    setBudget(l.folder, { day: 'off', week: '1%' }, l.file);
    expect(gate(l.folder, o).capped).toBe(false);
    // All projects: 1700 + 5000 + 11000 = 17700 units = 50% → 1% = 354 units.
    expect(calibrate(50, { now: NOW, root: l.root, file: l.file }).unitsPerPercent).toBe(354);
    expect(gate(l.folder, o).over).toBe(true);
    setBudget(l.folder, { week: '50%' }, l.file);
    expect(gate(l.folder, o)).toMatchObject({ over: false, capped: true });
    expect(overBudget(path.join(l.root, 'nowhere'), o)).toBe('');
  });

  it('reads caps as units, k, M or %', () => {
    expect(parseCap('12M')).toBe('12000000');
    expect(parseCap('500k')).toBe('500000');
    expect(parseCap('5%')).toBe('5%');
    expect(() => parseCap('lots')).toThrow(/Not a cap/);
  });
});

describe('usage cache on disk', () => {
  const setup = () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'jirallm-usage-cache-'));
    const kept = path.join(dir, 'kept.jsonl');
    const gone = path.join(dir, 'gone.jsonl');
    writeFileSync(kept, 'x');
    writeFileSync(gone, 'x');
    const u = { bytes: 1, ids: ['m1r'], at: [NOW], units: [1500.5] };
    return { dir, kept, gone, u, file: path.join(dir, 'sub', 'usage-cache.json'), map: new Map([[kept, u], [gone, u]]) };
  };

  it('gives the next process the same records, without deleted transcripts or a left-over temp file', () => {
    const s = setup();
    rmSync(s.gone);
    saveUsageCache(s.file, s.map);
    const next: typeof s.map = new Map();
    loadUsageCache(s.file, next);
    expect([...next]).toEqual([[s.kept, s.u]]);
    expect(readdirSync(path.dirname(s.file))).toEqual(['usage-cache.json']);
  });

  it('keeps what this process already read, and ignores a damaged or other-version cache', () => {
    const s = setup();
    saveUsageCache(s.file, s.map);
    const newer = { bytes: 9, ids: [], at: [], units: [] };
    const own: typeof s.map = new Map([[s.kept, newer]]);
    loadUsageCache(s.file, own);
    expect(own.get(s.kept)).toBe(newer);
    for (const bad of ['{"version":1,"files":', '{"version":0,"files":{"a":{"bytes":1,"ids":[],"at":[],"units":[]}}}', '{"version":1,"files":{"a":{"bytes":1,"ids":["x"],"at":[],"units":[]},"b":null}}']) {
      writeFileSync(s.file, bad);
      const empty: typeof s.map = new Map();
      loadUsageCache(s.file, empty);
      expect(empty.size).toBe(0);
    }
    expect(existsSync(s.file)).toBe(true);
  });
});

describe('account limits', () => {
  const H = 3600_000;
  const tmp = () => path.join(mkdtempSync(path.join(os.tmpdir(), 'jirallm-limits-')), 'rate-limits.jsonl');

  it('records the status line limits, at most every 5 minutes unless they change', () => {
    const file = tmp();
    const rl = (week: number, five = 10) => ({ seven_day: { used_percentage: week, resets_at: Math.floor((NOW + 3 * 24 * H) / 1000) }, five_hour: { used_percentage: five, resets_at: new Date(NOW + H).toISOString() } });
    expect(recordRateLimits(undefined, NOW, file)).toBe(false);
    expect(recordRateLimits(rl(40), NOW, file)).toBe(true);
    expect(recordRateLimits(rl(40), NOW + 60_000, file)).toBe(false);
    expect(recordRateLimits(rl(41), NOW + 120_000, file)).toBe(true);
    expect(recordRateLimits(rl(41), NOW + 10 * 60_000, file)).toBe(true);
    const s = readLimitSamples(file);
    expect(s).toHaveLength(3);
    expect(s[0]).toMatchObject({ week: 40, five: 10, weekResets: new Date(NOW + 3 * 24 * H).toISOString() });
  });

  it('holds a side project ahead of an even pace or with the 5-hour window at 70%', () => {
    // 4 of 7 days gone: pace allows 4/7 * 90 + 5 ≈ 56%.
    const s = (week: number, five = 10) => ({ at: new Date(NOW).toISOString(), week, five, weekResets: new Date(NOW + 3 * 24 * H).toISOString() });
    expect(paceAllowance(s(0), NOW)).toBeCloseTo(56.43, 1);
    expect(paceCheck(s(50), NOW).over).toBe('');
    expect(paceCheck(s(60), NOW).over).toMatch(/week 60% used > 56% pace/);
    expect(paceCheck(s(20, 75), NOW).over).toMatch(/5-hour window 75%/);
  });

  it('lets a side project past the pace up to the measured stop line, out of overdrive', () => {
    const s = (week: number) => ({ at: new Date(NOW).toISOString(), week, five: 10, weekResets: new Date(NOW + 3 * 24 * H).toISOString() });
    // Day job keeps 12%: the line is min(overdrive line, 90 - 12) = 78%.
    expect(normalStop(12)).toBe(78);
    expect(paceCheck(s(60), NOW, undefined, undefined, 78).over).toBe('');
    expect(paceCheck(s(60), NOW, undefined, undefined, 78).line).toMatch(/of 78% stop line \(day job kept\) \(pace 56%\)/);
    expect(paceCheck(s(80), NOW, undefined, undefined, 78).over).toMatch(/week 80% used > 78% stop line/);
    // A stop line below the pace never tightens it.
    expect(paceCheck(s(50), NOW, undefined, undefined, 40).over).toBe('');
  });

  it('gates a folder with pace on by the fresh limits, and ignores stale ones', () => {
    const l = logs();
    const limits = tmp();
    setBudget(l.folder, { pace: true }, l.file);
    const o = { now: NOW, root: l.root, file: l.file, limits };
    expect(gate(l.folder, o).capped).toBe(false);
    writeFileSync(limits, JSON.stringify({ at: new Date(NOW - H).toISOString(), week: 80, five: 5, weekResets: new Date(NOW + 3 * 24 * H).toISOString() }) + '\n');
    expect(gate(l.folder, o)).toMatchObject({ over: true });
    expect(gate(l.folder, { ...o, now: NOW + 7 * H }).capped).toBe(false);
  });

  it('lets fresh limits decide over unit caps, which only count when the sample is stale', () => {
    const l = logs();
    const limits = tmp();
    setBudget(l.folder, { day: '1k', pace: true }, l.file);
    const o = { now: NOW, root: l.root, file: l.file, limits };
    writeFileSync(limits, JSON.stringify({ at: new Date(NOW - H).toISOString(), week: 17, five: 5, weekResets: new Date(NOW + 3 * 24 * H).toISOString() }) + '\n');
    expect(gate(l.folder, o)).toMatchObject({ over: false, capped: true });
    expect(gate(l.folder, o).line).toMatch(/today 2k, .*token counts only/);
    expect(gate(l.folder, { ...o, now: NOW + 7 * H }).line).toMatch(/^OVER BUDGET: today/);
  });

  it('derives units per % from two samples of the same week', () => {
    const l = logs();
    const resets = new Date(NOW + 3 * 24 * H).toISOString();
    const samples = [
      { at: new Date(NOW - 4 * 24 * H).toISOString(), week: 10, weekResets: resets },
      { at: new Date(NOW).toISOString(), week: 15, weekResets: resets },
    ];
    // All projects in that span: 1700 + 5000 + 11000 units over 5 points.
    expect(unitsPerPercentFromSamples(samples, l.root)).toBe(17_700 / 5);
    expect(unitsPerPercentFromSamples(samples.slice(1), l.root)).toBeUndefined();
  });

  it('works "auto" caps out from the recorded limits and the other work, once a day', () => {
    const l = logs();
    const limits = tmp();
    const cache = path.join(path.dirname(limits), 'auto-caps.json');
    const resets = new Date(NOW + 3 * 24 * H).toISOString();
    const sample = (at: number, week: number) => JSON.stringify({ at: new Date(at).toISOString(), week, five: 5, weekResets: resets });
    // Only 10 h recorded: too little to go by.
    writeFileSync(limits, [sample(NOW - 10 * H, 10), sample(NOW, 15)].join('\n') + '\n');
    expect(autoCaps(l.folder, { now: NOW, root: l.root, limits, cache })).toBeUndefined();
    // 30 h and 5 points: all projects used 1500 + 200 + 5000 units then → 1% ≈ 1340. A day later the other
    // project's 5000 that Thursday is past other work: 90 x 1340 - 5 x 5000 = 95,600 for the week.
    writeFileSync(limits, [sample(NOW - 30 * H, 10), sample(NOW, 15)].join('\n') + '\n');
    expect(autoCaps(l.folder, { now: NOW, root: l.root, limits, cache })).toBeUndefined(); // cached for today
    const a = autoCaps(l.folder, { now: NOW + 24 * H, root: l.root, limits, cache: cache + '2' });
    expect(a).toMatchObject({ week: 95_600, day: 19_120, unitsPerPercent: 1340, otherWeekday: 5000, otherWeekend: 0 });
    // The other project's session is personal (voucher hunting): not the day job, so the project gets the whole 90%.
    expect(autoCaps(l.folder, { now: NOW + 24 * H, root: l.root, limits, cache: cache + '3', personal: new Set(['x']) })).toMatchObject({ week: 120_600, otherWeekday: 0 });
    setBudget(l.folder, { day: 'auto', week: 'auto', pace: true }, l.file);
    // With the sample stale, the auto caps stand in: 7 days 12.7k (today 1.7k + 3 days ago 11k) is under 95.6k.
    expect(gate(l.folder, { now: NOW + 24 * H, root: l.root, file: l.file, limits, cache: cache + '2' }).line).toMatch(/^OK: today 0k\/19k, 7 days 13k\/96k/);
  });


  it('tells the project to ramp up when the week has room after the day job, normal when tight, hold when over', () => {
    const l = logs();
    const limits = tmp();
    const cache = path.join(path.dirname(limits), 'auto-caps.json');
    const resets = new Date(NOW + 3 * 24 * H).toISOString();
    const at = (t: number, week: number, five = 5) => JSON.stringify({ at: new Date(t).toISOString(), week, five, weekResets: resets });
    setBudget(l.folder, { day: 'auto', week: 'auto', pace: true }, l.file);
    const o = { now: NOW, root: l.root, file: l.file, limits, cache, factor: { factor: 1, why: 'test' } };
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 15)].join('\n') + '\n');
    // 1% ≈ 1340 units, no other work: nothing kept for the day job, 90 - 15 = 75 points spare.
    const r = headroom(l.folder, o);
    expect(r).toMatchObject({ level: 'ramp' });
    expect(r.spare).toBeCloseTo(75, 0);
    expect(r.line).toMatch(/^LEVEL: ramp \(~75% of the week/);
    // The 5-hour window busy: normal.
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 15, 60)].join('\n') + '\n');
    expect(headroom(l.folder, o).level).toBe('normal');
    // Over the pace but under the stop line that keeps the day job's share (none here): not held.
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 80)].join('\n') + '\n');
    expect(headroom(l.folder, o).level).not.toBe('hold');
    // Over the stop line too: hold.
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 92)].join('\n') + '\n');
    expect(headroom(l.folder, o).level).toBe('hold');
    // No recent reading: normal.
    expect(headroom(l.folder, { ...o, now: NOW + 7 * H }).level).toBe('normal');
  });

  it('overdrive, the user\'s switch: past the pace to the stop line, paced to use the spare part by the reset', () => {
    const l = logs();
    const limits = tmp();
    const cache = path.join(path.dirname(limits), 'auto-caps.json');
    const resets = new Date(NOW + 8 * H).toISOString();
    const at = (t: number, week: number, five = 13) => JSON.stringify({ at: new Date(t).toISOString(), week, five, weekResets: resets });
    setBudget(l.folder, { day: 'auto', week: 'auto', pace: true }, l.file);
    const o = { now: NOW, root: l.root, file: l.file, limits, cache, factor: { factor: 1, why: 'test' }, freeReset: {}, cpu: 0.3 };
    // The week 93%, past the normal pace with the reset 8 h off: hold.
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 92), at(NOW, 93)].join('\n') + '\n');
    expect(headroom(l.folder, o).level).toBe('hold');
    // The user switches overdrive on: stop line 99 (no day job in these logs), 6 points in 8 h.
    expect(setOverdrive(true, { now: NOW, file: l.file, limits })?.until).toBe(resets);
    const r = headroom(l.folder, o);
    expect(r.level).toBe('overdrive');
    expect(r.line).toMatch(/counts as ramp/);
    expect(r.line).toMatch(/~6\.0% .* in 8\.0 h, by the weekly reset .*: need 0\.8%\/h/);
    expect(r.line).toMatch(/stop line 99%/);
    expect(gate(l.folder, o).over).toBe(false);
    // Near the 5-hour limit: back to the gate's hold.
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 92), at(NOW, 93, 75)].join('\n') + '\n');
    expect(headroom(l.folder, o).level).toBe('hold');
    // At the stop line: hold.
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 92), at(NOW, 99.5)].join('\n') + '\n');
    expect(headroom(l.folder, o).level).toBe('hold');
    // An unused free reset inside the week: pace to use it all 45 min before it expires (4 h from now).
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 92), at(NOW, 93)].join('\n') + '\n');
    const f = headroom(l.folder, { ...o, freeReset: { by: new Date(NOW + 4.75 * H).toISOString() } });
    expect(f.line).toMatch(/in 4\.0 h, by pressing the free reset/);
    // A used free reset leaves overdrive on.
    expect(headroom(l.folder, { ...o, freeReset: { usedAt: new Date(NOW + 1000).toISOString() } }).level).toBe('overdrive');
    setOverdrive(false, { file: l.file });
    expect(headroom(l.folder, o).level).toBe('hold');
  });

  it('overdrives one project when the user names its folder, not the others', () => {
    const l = logs();
    const limits = tmp();
    const cache = path.join(path.dirname(limits), 'auto-caps.json');
    const resets = new Date(NOW + 8 * H).toISOString();
    const at = (t: number, week: number) => JSON.stringify({ at: new Date(t).toISOString(), week, five: 13, weekResets: resets });
    setBudget(l.folder, { day: 'auto', week: 'auto', pace: true }, l.file);
    const other = path.join(path.dirname(l.folder), 'other-project');
    setBudget(other, { pace: true }, l.file);
    const o = { now: NOW, root: l.root, file: l.file, limits, cache, factor: { factor: 1, why: 'test' }, freeReset: {}, cpu: 0.3 };
    writeFileSync(limits, [at(NOW - 30 * H, 10), at(NOW - H, 92), at(NOW, 93)].join('\n') + '\n');
    expect(setOverdrive(true, { now: NOW, file: l.file, limits, folder: l.folder })?.folders).toHaveLength(1);
    expect(headroom(l.folder, o).level).toBe('overdrive');
    expect(gate(other, o).over).toBe(true);
    // Off for that folder: the scoped overdrive is gone.
    expect(setOverdrive(false, { file: l.file, folder: l.folder })).toBeUndefined();
    expect(headroom(l.folder, o).level).toBe('hold');
  });

  it('paces overdrive to the first of the free reset, the promotion end and the weekly reset', () => {
    const now = Date.parse('2026-12-24T00:30:00Z');
    const resets = Date.parse('2026-12-30T22:00:00Z');
    const promos = [{ x: 2, from: '2026-12-21T19:00:00Z', until: '2027-01-04T00:00:00Z' }];
    expect(overdriveDeadline(now, resets, { by: '2026-12-25T07:59:00Z' }, promos).at).toBe(Date.parse('2026-12-25T07:14:00Z'));
    expect(overdriveDeadline(now, resets, { by: '2026-12-25T07:59:00Z', usedAt: '2026-12-25T07:00:00Z' }, promos).why).toBe('the weekly reset');
    const next = Date.parse('2026-12-31T00:00:00Z');
    expect(overdriveDeadline(next, Date.parse('2027-01-06T22:00:00Z'), {}, promos).why).toMatch(/end of the 2x promotion/);
  });

  it('suggests agents by the pace and the computer\'s load', () => {
    expect(agentAdvice(2, 1, 0.3)).toMatch(/behind the pace: about 2x/);
    expect(agentAdvice(2, 1, 0.95)).toMatch(/no more agents/);
    expect(agentAdvice(0.5, 1, 0.3)).toMatch(/ahead of the pace: fewer/);
    expect(agentAdvice(1, 1, 0.3)).toMatch(/on pace/);
    expect(agentAdvice(1, undefined, undefined)).toMatch(/start 3 agents/);
  });
});

describe('working hours', () => {
  it('paces the week by weekday working hours and measures the last hour of use', () => {
    const was = process.env.JIRALLM_WORK_HOURS;
    process.env.JIRALLM_WORK_HOURS = '8-17';
    try {
      const mon = new Date(2026, 11, 21, 0, 0, 0).getTime(); // Monday
      const h = 3600_000;
      expect(workMs(mon, mon + 24 * h)).toBe(9 * h);
      expect(workMs(mon - 2 * 24 * h, mon)).toBe(0); // the weekend
      // The week from Thursday 05:00: Thu 9 + Fri 9 + Mon 9 + Tue 9 + Wed 9 = 45 working hours.
      const resets = new Date(2026, 11, 24, 5, 0, 0).getTime();
      expect(weekElapsed(resets, new Date(2026, 11, 21, 12, 30).getTime())).toBeCloseTo((18 + 4.5) / 45, 3);
      // Nights don't move the pace.
      expect(weekElapsed(resets, new Date(2026, 11, 21, 23, 0).getTime())).toBeCloseTo(weekElapsed(resets, new Date(2026, 11, 22, 7, 0).getTime()), 6);
      const at = (min: number, week: number) => ({ at: new Date(mon + 14 * h + min * 60_000).toISOString(), week, weekResets: 'r' });
      const samples = [at(0, 25), at(30, 27), at(90, 30)];
      expect(burnRate(samples, samples[2]!, mon + 14 * h + 91 * 60_000)).toBeCloseTo(3, 1);
      expect(burnRate([samples[2]!], samples[2]!, mon + 14 * h + 91 * 60_000)).toBeUndefined();
    } finally {
      process.env.JIRALLM_WORK_HOURS = was;
    }
  });
});

describe('limit samples from idle sessions', () => {
  it('keep the highest week reading so far, and the burn rate looks back about an hour', async () => {
    const { readLimitSamples } = await import('./usage.js');
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'jl-rl-')), 'rl.jsonl');
    const t = (m: number) => new Date(Date.UTC(2026, 11, 21, 5, 0) + m * 60_000).toISOString();
    const r = 'reset';
    const rows = [
      { at: t(0), week: 30, weekResets: r },
      { at: t(60), week: 34, weekResets: r },
      { at: t(61), week: 24, weekResets: r }, // an idle session's old reading
      { at: t(180), week: 37, weekResets: r },
    ];
    writeFileSync(file, rows.map((x) => JSON.stringify(x)).join('\n'));
    const s = readLimitSamples(file);
    expect(s.map((x) => x.week)).toEqual([30, 34, 34, 37]);
    // Last hour-ish: 34 → 37 over two hours back to the newest sample ≥ 1 h old (t61) = 3 / 1.98 h.
    expect(burnRate(s, s[3]!, Date.parse(t(181)))).toBeCloseTo(3 / (119 / 60), 2);
  });
});

describe('holiday promotion', () => {
  it('counts usage at half in the promotion and not outside it', async () => {
    const { usageMultiplier } = await import('./usage.js');
    expect(usageMultiplier(Date.parse('2026-12-22T03:00:00Z'))).toBe(2);
    expect(usageMultiplier(Date.parse('2027-01-04T01:00:00Z'))).toBe(1);
  });

  it('a free reset due inside the week opens a free window until shortly before its deadline', async () => {
    const { freeWindowEnd } = await import('./usage.js');
    const r = { by: '2026-12-25T07:59:00Z' };
    // This week resets before the deadline: the reset would clear nothing the natural one does not.
    expect(freeWindowEnd({ weekResets: '2026-12-23T22:00:00Z' }, Date.parse('2026-12-22T03:00:00Z'), r)).toBeUndefined();
    // Next week: free until 45 minutes before the deadline.
    const end = freeWindowEnd({ weekResets: '2026-12-30T22:00:00Z' }, Date.parse('2026-12-24T02:00:00Z'), r);
    expect(end).toBe(Date.parse('2026-12-25T07:14:00Z'));
    expect(freeWindowEnd({ weekResets: '2026-12-30T22:00:00Z' }, Date.parse('2026-12-25T07:20:00Z'), r)).toBeUndefined();
    expect(freeWindowEnd({ weekResets: '2026-12-30T22:00:00Z' }, Date.parse('2026-12-24T02:00:00Z'), { ...r, usedAt: '2026-12-24T01:00:00Z' })).toBeUndefined();
  });

  it('notes the pressed reset from the usage screen, reminds once before the deadline, and readings start over', async () => {
    const { freeResetReminder, noteFreeReset, readFreeReset, readLimitSamples } = await import('./usage.js');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = (await import('node:path')).default;
    const dir = mkdtempSync(path.join(tmpdir(), 'jl-free-'));
    const file = path.join(dir, 'free.json');
    const limits = path.join(dir, 'limits.jsonl');
    writeFileSync(file, JSON.stringify({ by: '2026-12-25T07:59:00Z' }));
    writeFileSync(limits, JSON.stringify({ at: '2026-12-25T05:00:00Z', week: 40, five: 20, weekResets: '2026-12-30T22:00:00Z' }) + '\n');
    expect(freeResetReminder(Date.parse('2026-12-25T05:30:00Z'), { file, limits })).toBeUndefined();
    expect(freeResetReminder(Date.parse('2026-12-25T06:50:00Z'), { file, limits })).toMatch(/press Reset for free/);
    expect(freeResetReminder(Date.parse('2026-12-25T06:55:00Z'), { file, limits })).toBeUndefined(); // once
    expect(noteFreeReset(35, Date.parse('2026-12-25T07:00:00Z'), { file, limits })).toBe(false);
    expect(noteFreeReset(2, Date.parse('2026-12-25T07:01:00Z'), { file, limits })).toBe(true);
    expect(readFreeReset(file).usedAt).toBe('2026-12-25T07:01:00.000Z');
    void readLimitSamples;
  });

describe('overdrive over Christmas', () => {
  it('uses the night five-hour line all day from 24 Dec to 1 Jan, and up to 5x the agents', async () => {
    const { overdriveFiveMax, agentAdvice, OVERDRIVE_AGENTS_MAX } = await import('./usage.js');
    const was = process.env.JIRALLM_WORK_HOURS;
    process.env.JIRALLM_WORK_HOURS = '8-17';
    expect(overdriveFiveMax(new Date(2026, 11, 28, 10).getTime())).toBe(90);
    expect(overdriveFiveMax(new Date(2027, 0, 5, 10).getTime())).toBe(70);
    expect(overdriveFiveMax(new Date(2027, 0, 5, 23).getTime())).toBe(98);
    expect(overdriveFiveMax(new Date(2027, 0, 5, 20).getTime())).toBe(90);
    const at = new Date(2026, 11, 28, 10).getTime();
    expect(overdriveFiveMax(at, { by: new Date(at + 2 * 3600_000).toISOString() })).toBe(98);
    expect(overdriveFiveMax(at, { by: new Date(at + 2 * 3600_000).toISOString(), usedAt: new Date(at).toISOString() })).toBe(90);
    expect(overdriveFiveMax(at, { by: new Date(at + 8 * 3600_000).toISOString() })).toBe(90);
    expect(agentAdvice(4, 0.8, 0, OVERDRIVE_AGENTS_MAX, new Date(2026, 11, 24, 23).getTime())).toMatch(/keep at least 8 agents running at once.*about 5x/);
    expect(agentAdvice(4, 0.8, 0)).toMatch(/about 3x/);
    expect(agentAdvice(4, 0.8, 0.9, OVERDRIVE_AGENTS_MAX)).toMatch(/at least \d agents.*agents that write, research or review are fine/);
    expect(agentAdvice(4, 0.8, 0.9)).toMatch(/no more agents/);
    process.env.JIRALLM_WORK_HOURS = was;
  });
});

describe('review prep after hours', () => {
  it('holds outside working hours', async () => {
    const { prepLevel } = await import('./usage.js');
    const was = process.env.JIRALLM_WORK_HOURS;
    process.env.JIRALLM_WORK_HOURS = '8-17';
    expect(prepLevel({ now: new Date(2026, 11, 24, 22).getTime(), file: '/nonexistent/budgets.json' })).toBe('hold');
    process.env.JIRALLM_WORK_HOURS = was;
  });
});
});

describe('overdrivePlanHours', () => {
  it('plans to be done in the first 60% of a long stretch, keeping the rest as buffer', async () => {
    const { overdrivePlanHours } = await import('./usage.js');
    expect(overdrivePlanHours(134)).toBeCloseTo(80.4);
    expect(overdrivePlanHours(30)).toBe(24);
    expect(overdrivePlanHours(10)).toBe(10);
  });
});

describe('readLimitSamples after a free reset', () => {
  it('ignores the old readings idle sessions keep writing after the reset', async () => {
    const { readLimitSamples } = await import('./usage.js');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'jl-lim-')), 'l.jsonl');
    const w = (at: string, week: number) => ({ at, week, weekResets: '2026-12-30T22:00:00.000Z' });
    writeFileSync(f, [w('2026-12-25T07:50:00Z', 55), w('2026-12-25T08:01:00Z', 59), w('2026-12-25T08:02:00Z', 1), w('2026-12-25T08:10:00Z', 60), w('2026-12-25T08:15:00Z', 2)].map((x) => JSON.stringify(x)).join('\n'));
    expect(readLimitSamples(f, '2026-12-25T08:00:00Z').at(-1)!.week).toBe(2);
  });
});

describe('burnRate after a free reset', () => {
  it('measures from the first reading after the reset, not from one before it', async () => {
    const { burnRate } = await import('./usage.js');
    const w = (at: string, week: number) => ({ at, week, weekResets: '2026-12-30T22:00:00.000Z' });
    const s = [w('2026-12-25T07:00:00Z', 55), w('2026-12-25T08:00:00Z', 1), w('2026-12-25T08:30:00Z', 3)];
    expect(burnRate(s, s[2]!, Date.parse('2026-12-25T08:31:00Z'), '2026-12-25T07:57:00Z')).toBeCloseTo(4);
    expect(burnRate(s, s[2]!, Date.parse('2026-12-25T08:31:00Z'), '')).toBe(0);
  });
});

describe('burnRate in whole percents', () => {
  it('reads the finer 5-hour rise when the week stays on the same whole percent', async () => {
    const { burnRate } = await import('./usage.js');
    const w = (at: string, week: number, five: number) => ({ at, week, five, weekResets: '2026-12-30T22:00:00.000Z', fiveResets: '2026-12-25T12:50:00.000Z' });
    const s = [w('2026-12-25T09:10:00Z', 5, 24), w('2026-12-25T10:10:00Z', 5, 30)];
    expect(burnRate(s, s[1]!, Date.parse('2026-12-25T10:11:00Z'), '')).toBeCloseTo(1);
  });
});

describe('fallbackDayJobReserve', () => {
  it('keeps 8% a weekday (halved in the 2x promotion), nothing on weekends', async () => {
    const { fallbackDayJobReserve } = await import('./usage.js');
    // Sat 26 Dec 2026 09:00 to Thu 31 Dec 05:00: Mon, Tue, Wed whole and Thu 5 h, in the 2x promotion.
    const r = fallbackDayJobReserve(new Date(2026, 11, 26, 9).getTime(), new Date(2026, 11, 31, 5).getTime());
    expect(r).toBeCloseTo((3 + 5 / 24) * 4);
  });
});

describe('readLimitSamples with an idle session\'s old number', () => {
  it('does not let a sudden high reading stick', async () => {
    const { readLimitSamples } = await import('./usage.js');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'jl-lim-')), 'l.jsonl');
    const w = (at: string, week: number) => ({ at, week, weekResets: '2026-12-30T22:00:00.000Z' });
    writeFileSync(f, [w('2026-12-26T01:00:00Z', 30), w('2026-12-26T01:05:00Z', 40), w('2026-12-26T02:00:00Z', 32), w('2026-12-26T03:00:00Z', 34)].map((x) => JSON.stringify(x)).join('\n'));
    expect(readLimitSamples(f, '').map((x) => x.week)).toEqual([30, 32, 34]);
  });
});

describe('readLimitSamples with a week-only writer', () => {
  it('carries the 5-hour of its window into readings without one', async () => {
    const { readLimitSamples } = await import('./usage.js');
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'jl-lim-')), 'l.jsonl');
    const lines = [
      { at: '2026-12-26T05:23:00Z', week: 39, weekResets: '2026-12-30T22:00:00.000Z', five: 10, fiveResets: '2026-12-26T08:50:00.000Z' },
      { at: '2026-12-26T05:24:00Z', week: 14, weekResets: '2026-12-30T22:00:00.000Z' },
    ];
    writeFileSync(f, lines.map((x) => JSON.stringify(x)).join('\n'));
    const last = readLimitSamples(f, '').at(-1)!;
    expect([last.week, last.five, last.fiveResets]).toEqual([39, 10, '2026-12-26T08:50:00.000Z']);
  });
});

describe('burnRate across a 5-hour refill', () => {
  it('adds the old window\'s rise to the new one\'s', async () => {
    const { burnRate } = await import('./usage.js');
    const W = '2026-12-30T22:00:00.000Z';
    const s = (at: string, week: number, five: number, fiveResets: string) => ({ at, week, weekResets: W, five, fiveResets });
    const samples = [s('2026-12-26T18:20:00Z', 48, 10, '2026-12-26T19:00:00Z'), s('2026-12-26T18:58:00Z', 48, 16, '2026-12-26T19:00:00Z'), s('2026-12-26T19:20:00Z', 48, 0, '2026-12-27T00:00:00Z')];
    // 6 points of the old window + 0 of the new in an hour: 1%/h of the week.
    expect(burnRate(samples, samples[2]!, Date.parse('2026-12-26T19:21:00Z'), '')).toBeCloseTo(1);
  });
});
