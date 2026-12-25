import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { restartReminder, windowsRestartPending } from './restartWatch.js';

describe('restartReminder', () => {
  it('reminds when a restart is pending, at most every 6 hours', () => {
    const out = mkdtempSync(path.join(tmpdir(), 'jl-restart-'));
    const now = Date.parse('2026-12-25T15:00:00Z');
    expect(restartReminder(out, now, () => false)).toBeUndefined();
    expect(restartReminder(out, now, () => true)).toMatch(/Pause updates/);
    expect(restartReminder(out, now + 3600_000, () => true)).toBeUndefined();
    expect(restartReminder(out, now + 7 * 3600_000, () => true)).toMatch(/Windows/);
  });

  it('reads the Windows Update restart keys', () => {
    expect(windowsRestartPending((k) => k.endsWith('RebootRequired'))).toBe(true);
    expect(windowsRestartPending(() => false)).toBe(false);
  });
});
