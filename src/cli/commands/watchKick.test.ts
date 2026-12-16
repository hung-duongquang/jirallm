import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { KICK_MARKER, kickStaleWatch, lastWatchRun, WATCH_STALE_MS } from './watchTask.js';

describe('kickStaleWatch', () => {
  const NOW = Date.parse('2026-12-16T02:15:00Z');
  const dir = (at?: string, kicked = false) => {
    const d = mkdtempSync(path.join(tmpdir(), 'kick-'));
    if (at) writeFileSync(path.join(d, '.watch.at'), `${at} 1 error(s)`);
    if (kicked) writeFileSync(path.join(d, KICK_MARKER), 'x');
    return d;
  };

  it('reads when the watch last finished a round', () => {
    expect(lastWatchRun(dir('2026-12-15T10:24:14.000Z'))).toBe(Date.parse('2026-12-15T10:24:14Z'));
    expect(lastWatchRun(dir())).toBeNaN();
  });

  it('leaves a running watch, a never set up one and one just kicked alone', () => {
    expect(kickStaleWatch(dir(new Date(NOW - 60_000).toISOString()), NOW)).toBe(false);
    expect(kickStaleWatch(dir(), NOW)).toBe(false);
    // The marker was just written (mtime now), so a stale watch is not asked again within the period.
    expect(kickStaleWatch(dir(new Date(NOW - 16 * 3600_000).toISOString(), true), Date.now())).toBe(false);
    expect(WATCH_STALE_MS).toBe(600_000);
  });
});
