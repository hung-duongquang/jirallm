import { describe, expect, it } from 'vitest';
import { sessionsToClose } from './autoClose.js';
import type { SessionOverview } from './sessions.js';
import type { Verdict } from './sessionTriage.js';

const NOW = Date.parse('2026-12-10T04:00:00Z');
const MIN = 60_000;
const s = (id: string, verdict: Verdict, quietMin: number, extra: Partial<SessionOverview> = {}): SessionOverview =>
  ({
    id, title: id, keys: [], monitor: true, live: true, running: true, reopen: true, lastOpen: false, maybeRunning: false,
    lastActivity: new Date(NOW - quietMin * MIN).toISOString(), waiting: 0, deliveries: [], triage: { verdict, why: '' }, ...extra,
  }) as SessionOverview;

describe('sessionsToClose', () => {
  it('closes done or idle sessions after 30 min, waiting ones after 2 h; never one in progress, needing or asking the user, or not running', () => {
    const picked = sessionsToClose(
      [
        s('done-old', 'done', 31),
        s('idle-new', 'idle', 10),
        s('wait-1h', 'waiting', 60),
        s('wait-3h', 'waiting', 180),
        s('working', 'working', 600),
        s('act', 'act', 600),
        s('asks', 'idle', 600, { asks: { at: 'x', text: 'Shall I push?' } }),
        s('closed', 'idle', 600, { running: false }),
      ],
      NOW
    ).map((c) => c.session.id);
    expect(picked).toEqual(['done-old', 'wait-3h']);
  });
});
