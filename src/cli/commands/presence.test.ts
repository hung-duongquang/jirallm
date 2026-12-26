import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectedOnHours, hourOfWeek, patternLines, presenceProfile, readPresence, recordPresence } from './presence.js';
import { overdrivePlanHours } from './usage.js';

const H = 3600_000;

describe('presence', () => {
  it('records one mark per 4 minutes and reads them back', () => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'jl-pres-')), 'p.jsonl');
    const t = Date.parse('2026-12-26T02:00:00Z');
    expect(recordPresence(t, f)).toBe(true);
    expect(recordPresence(t + 60_000, f)).toBe(false);
    expect(recordPresence(t + 5 * 60_000, f)).toBe(true);
    expect(readPresence(f)).toEqual([t, t + 5 * 60_000]);
  });

  it('learns the hours the laptop is off (a daily commute) and expects them off ahead', () => {
    // Two weeks of marks every 10 minutes, except 17:00-18:59 local each day (the commute home).
    const start = new Date(2026, 11, 1, 0, 0).getTime();
    const now = start + 14 * 24 * H;
    const marks: number[] = [];
    for (let t = start; t < now; t += 10 * 60_000) {
      const h = new Date(t).getHours();
      if (h !== 17 && h !== 18) marks.push(t);
    }
    const p = presenceProfile(marks, now);
    const commute = hourOfWeek(new Date(2026, 11, 15, 17, 30).getTime());
    expect(p.on[commute]).toBe(0);
    expect(p.seen[commute]).toBe(2);
    // The next 24 hours: 22 of them on.
    expect(expectedOnHours(now, now + 24 * H, p)).toBeCloseTo(22);
    expect(patternLines(p).join('\n')).toContain('█████████████████··█████');
  });

  it('counts hours not seen enough as on, and plans on the expected on-hours less a stall buffer', () => {
    const p = presenceProfile([], Date.now());
    expect(expectedOnHours(0, 10 * H, p)).toBe(10);
    expect(overdrivePlanHours(100, 50)).toBeCloseTo(40);
    expect(overdrivePlanHours(20, 15)).toBe(15);
    expect(overdrivePlanHours(100)).toBe(60);
  });
});
