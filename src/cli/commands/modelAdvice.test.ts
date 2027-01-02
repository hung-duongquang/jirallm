import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// These tests pace the week over all its hours; the working-hours pace has its own test.
process.env.JIRALLM_WORK_HOURS = '0-24';
import { modelAdvice, parseUsageScreen, readUsageScreen } from './modelAdvice.js';

const SCREEN = `You are currently using your subscription to power your Claude Code usage

Current session: 27% used · 4h 3m of 5h · resets Dec 21, 2:20pm (Asia/Ho_Chi_Minh)
Current week (all models): 27% used · day 5 of 7 · resets Dec 24, 5am (Asia/Ho_Chi_Minh)
Current week (Fable): 4% used · resets Dec 24, 5am (Asia/Ho_Chi_Minh)
`;
const NOW = Date.parse('2026-12-21T06:00:00Z');
const RESETS = '2026-12-23T22:00:00.000Z';

describe('modelAdvice', () => {
  it('reads every bucket of the /usage screen', () => {
    expect(parseUsageScreen(SCREEN, 'x')).toEqual({ at: 'x', session: 27, week: 27, models: { fable: 4 } });
    expect(parseUsageScreen('nothing here')).toBeUndefined();
  });

  it('picks Fable while its own week is spare, Sonnet for subagents once it is used up', () => {
    const s = parseUsageScreen(SCREEN)!;
    expect(modelAdvice(s, RESETS, NOW).model).toBe('fable');
    expect(modelAdvice(s, RESETS, NOW).line).toMatch(/^MODEL: fable \(its own week 4% used, 62% of the week's working hours gone/);
    expect(modelAdvice({ ...s, models: { fable: 50 } }, RESETS, NOW).model).toBeUndefined();
    // No working hours gone yet (start of the week, days off): an untouched allowance is still spare.
    expect(modelAdvice({ ...s, models: { fable: 0 } }, new Date(Date.now() + 7 * 86400_000).toISOString()).model).toBe("fable");
    expect(modelAdvice({ ...s, models: { fable: 12 } }, new Date(Date.now() + 7 * 86400_000).toISOString()).model).toBeUndefined();
    expect(modelAdvice(undefined, RESETS, NOW).line).toMatch(/^MODEL: sonnet \(.*haiku.*opus only for code/);
    expect(modelAdvice({ ...s, models: { fable: 50 } }, RESETS, NOW).line).toMatch(/^MODEL: sonnet \(no model's own week is spare/);
  });

  it('caches the reading and keeps the last one when claude fails', () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'jl-ma-')), 'screen.json');
    let runs = 0;
    const run = () => {
      runs++;
      return SCREEN;
    };
    expect(readUsageScreen({ now: NOW, file, run })?.models.fable).toBe(4);
    readUsageScreen({ now: NOW + 60_000, file, run });
    expect(runs).toBe(1);
    const failing = () => {
      throw new Error('no claude');
    };
    expect(readUsageScreen({ now: NOW + 3600_000, file, run: failing })?.models.fable).toBe(4);
  });
});
