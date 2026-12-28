import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { stampOf } from './closedSessions.js';
import type { SessionOverview } from './sessions.js';
import { workQueue } from './smartResume.js';

const NOW = Date.parse('2026-12-14T08:00:00Z');

function session(id: string, keys: string[], extra: Partial<SessionOverview> = {}): SessionOverview {
  return {
    id, title: `T ${id}`, keys, monitor: false, live: false, running: false, reopen: true, lastOpen: false, maybeRunning: false,
    lastActivity: '2026-12-11T10:00:00Z', waiting: 1, deliveries: [], triage: { verdict: 'act', why: '' }, ...extra,
  };
}

function workspace() {
  const outputDir = path.join(mkdtempSync(path.join(tmpdir(), 'smart-')), 'jira-export');
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(path.join(outputDir, '.prs.json'), JSON.stringify({ meta: { repo: 'o/r' }, prs: {
    7: { key: 'ZOD-7', state: 'OPEN', failed: ['Build'] },
    9: { key: 'ZOD-9', state: 'MERGED' },
  } }));
  const log = (ms: number, lines: string[]) =>
    appendFileSync(path.join(outputDir, 'CHANGES.md'), `\n## ${stampOf(ms)}\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
  return { outputDir, log };
}

describe('smart resume (get back to work)', () => {
  it('ranks a question first, then failed CI, then news that needs action; drops merges, old news and duplicates', () => {
    const w = workspace();
    w.log(NOW - 3600_000, ['ZOD-3: 2 new comments (Trang)', 'ZOD-4: status: Test → Resolved', 'PR #9 (ZOD-9): author pushed (head now abc)', 'PR #5 (ZOD-5): merged']);
    w.log(NOW - 10 * 24 * 3600_000, ['ZOD-6: 1 new comment (old)']);
    const q = workQueue(w.outputDir, [
      session('news', ['ZOD-3']),
      session('ci', ['ZOD-7']),
      session('ci-twin', ['ZOD-7']),
      session('asks', ['ZOD-8'], { asks: { at: '', text: 'Shall I push?' } }),
      session('status-only', ['ZOD-4']),
      session('merged-pr', ['ZOD-9']),
      session('merge-news', ['ZOD-5']),
      session('old-news', ['ZOD-6']),
      session('running', ['ZOD-3'], { running: true }),
      session('done', ['ZOD-3'], { triage: { verdict: 'done', why: '' } }),
    ], 4, NOW);
    expect(q.map((x) => x.id)).toEqual(['asks', 'ci', 'news']);
    expect(q[1].why[0]).toBe('PR #7 (ZOD-7): CI failed');
    expect(q.every((x) => x.wake)).toBe(true);
  });

  it('adds a session cut off mid-turn last, without the news prompt, and stops at the limit; in progress alone is not enough', () => {
    const w = workspace();
    const working = { verdict: 'working', why: 'ZOD-1 In Progress' } as const;
    const q = workQueue(w.outputDir, [session('wip', ['ZOD-1'], { waiting: 0, triage: working, midTurn: true, lastActivity: new Date(NOW - 3600_000).toISOString() }), session('old-cut', ['ZOD-3'], { waiting: 0, triage: working, midTurn: true, lastActivity: new Date(NOW - 3 * 86_400_000).toISOString() }), session('idle-wip', ['ZOD-2'], { waiting: 0, triage: working }), session('ci', ['ZOD-7'])], 4, NOW);
    expect(q.map((x) => [x.id, x.wake])).toEqual([['ci', true], ['wip', false]]);
    expect(q[1].why[0]).toBe('cut off mid-turn: ZOD-1 In Progress');
    // Open when the user stopped and still in progress: the work they left off comes back; waiting work does not.
    const left = workQueue(w.outputDir, [session('left', ['ZOD-4'], { waiting: 0, triage: working, lastOpen: true }), session('left-waiting', ['ZOD-5'], { waiting: 0, triage: { verdict: 'waiting', why: '' }, lastOpen: true })], 4, NOW);
    expect(left.map((x) => [x.id, x.why[0]])).toEqual([['left', 'open when you stopped, in progress: ZOD-1 In Progress']]);
    expect(workQueue(w.outputDir, [session('wip', ['ZOD-1'], { waiting: 0, triage: working, midTurn: true, lastActivity: new Date(NOW - 3600_000).toISOString() }), session('ci', ['ZOD-7'])], 1, NOW).map((x) => x.id)).toEqual(['ci']);
    // A handed-off session is never opened again: its project runs in the new session.
    expect(workQueue(w.outputDir, [session('off', ['ZOD-7']), session('ci', ['ZOD-7'])], 4, NOW, () => '', (id) => id === 'off').map((x) => x.id)).toEqual(['ci']);
  });

  it('brings a pinned project back for its open to-do, after ticket work, whatever its triage says', () => {
    const w = workspace();
    const idle = { verdict: 'idle', why: '' } as const;
    const q = workQueue(w.outputDir, [
      session('project', [], { project: true, triage: idle, asks: { at: '', text: 'Your 4 drafts are waiting for you to press Send' } }),
      session('project-quiet', [], { project: true, triage: idle }),
      session('ci', ['ZOD-7']),
    ], 4, NOW);
    expect(q.map((x) => x.id)).toEqual(['ci', 'project']);
    expect(q[1].why[0]).toMatch(/^project to-do: Your 4 drafts/);
  });

  it("leaves a pinned project over its token budget closed, never a ticket session", () => {
    const w = workspace();
    const idle = { verdict: 'idle', why: '' } as const;
    const q = workQueue(w.outputDir, [
      session('project', [], { project: true, triage: idle, asks: { at: '', text: 'Send the drafts' } }),
      session('ci', ['ZOD-7']),
    ], 4, NOW, () => 'today 30M > day cap 10M');
    expect(q.map((x) => x.id)).toEqual(['ci']);
  });

  it('brings a pinned project back that was working when the machine went down', () => {
    const w = workspace();
    const working = { verdict: 'working', why: 'no ticket, last prompt 3 h ago' } as const;
    const q = workQueue(w.outputDir, [
      session('night-shift', [], { project: true, triage: working, lastOpen: true }),
      session('cut', [], { project: true, triage: working, midTurn: true, lastActivity: new Date(NOW - 3600_000).toISOString() }),
      session('closed-earlier', [], { project: true, triage: working }),
    ], 4, NOW);
    expect(q.map((x) => x.id).sort()).toEqual(['cut', 'night-shift']);
    expect(q.find((x) => x.id === 'night-shift')!.why[0]).toMatch(/open when you stopped/);
  });

  it('brings back an idle pinned project open at the shutdown (its timers stopped), not one that never talked', () => {
    const w = workspace();
    const idle = { verdict: 'idle', why: 'no ticket, last prompt 15 h ago' } as const;
    const q = workQueue(w.outputDir, [
      session('timers', [], { project: true, triage: idle, lastOpen: true }),
      session('empty', [], { project: true, triage: idle, lastOpen: true, lastActivity: new Date(0).toISOString() }),
    ], 4, NOW, () => '');
    expect(q.map((x) => x.id)).toEqual(['timers']);
    expect(q[0].why[0]).toMatch(/timers stopped/);
  });

  it('brings a pinned project back for news on what it follows, before a mere to-do', () => {
    const w = workspace();
    w.log(NOW - 3600_000, ['feed/hn/7: 1 new comment on "Show HN" — a: "how?"', 'feed/hn/8: points 1 → 9 on "Other"']);
    const idle = { verdict: 'idle', why: '' } as const;
    const q = workQueue(w.outputDir, [
      session('todo', [], { project: true, triage: idle, asks: { at: '', text: 'Press Send' } }),
      session('commented', ['feed/hn/7'], { project: true, triage: idle }),
      session('points', ['feed/hn/8'], { project: true, triage: idle }),
    ], 4, NOW);
    expect(q.map((x) => [x.id, x.wake])).toEqual([['commented', true], ['todo', false]]);
    expect(q[0].why[0]).toMatch(/^feed\/hn\/7: 1 new comment/);
  });
});
