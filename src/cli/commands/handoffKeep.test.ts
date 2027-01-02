import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { keepSession } from './handoff.js';

describe('handoff:keep', () => {
  it('records until when the session stays (hooks/stop.mjs keptUntil reads it) and drops a pending ask', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'jl-keep-'));
    const id = '11111111-2222-3333-4444-555555555555';
    writeFileSync(path.join(dir, `${id}.handoff`), new Date().toISOString());
    const now = Date.UTC(2026, 11, 30, 12);
    keepSession(id, 2, dir, now);
    expect(existsSync(path.join(dir, `${id}.handoff`))).toBe(false);
    expect(Date.parse(readFileSync(path.join(dir, `${id}.keep`), 'utf8'))).toBe(now + 2 * 3600_000);
    keepSession(id, Number('x'), dir, now);
    expect(Date.parse(readFileSync(path.join(dir, `${id}.keep`), 'utf8'))).toBe(now + 3600_000);
    keepSession(id, 24, dir, now);
    expect(Date.parse(readFileSync(path.join(dir, `${id}.keep`), 'utf8'))).toBe(now + 4 * 3600_000);
    expect(() => keepSession(undefined, 2, dir)).toThrow(/No session/);
  });
});
