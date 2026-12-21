import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PREP_MAX_RUNNING, PREP_MAX_WAITING, reviewPrepPrompt, reviewPrepRound, type ReviewRequest } from './reviewPrep.js';

const pr = (n: number, at: string): ReviewRequest => ({ url: `https://github.com/o/r/pull/${n}`, number: n, repo: 'o/r', title: `ZOD-${n}: thing`, createdAt: at });

describe('reviewPrepRound', () => {
  it('on ramp starts one session per round for the oldest waiting PR, each PR once, at most 3 running', () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'jl-prep-'));
    const list = () => [pr(1, '2026-12-01'), pr(2, '2026-12-02'), pr(3, '2026-12-03'), pr(4, '2026-12-04')];
    const started: { prompt: string; name: string; id: string }[] = [];
    const start = (prompt: string, name: string, id: string) => started.push({ prompt, name, id });
    const running = () => true;
    expect(reviewPrepRound(out, { level: () => 'normal', list, start, running })).toEqual([]);
    for (let i = 0; i < 5; i++) reviewPrepRound(out, { level: () => 'ramp', list, start, running });
    expect(started.map((s) => s.prompt.split('\n')[0])).toEqual(['/jirallm:review https://github.com/o/r/pull/1', '/jirallm:review https://github.com/o/r/pull/2', '/jirallm:review https://github.com/o/r/pull/3']);
    expect(started).toHaveLength(PREP_MAX_RUNNING);
    expect(started[0]!.name).toMatch(/^Review prep: PR #1 r · #/);
    // One finished: the next PR, never the same one again.
    reviewPrepRound(out, { level: () => 'ramp', list, start, running: (id) => id !== started[0]!.id });
    expect(started.at(-1)!.prompt).toMatch(/pull\/4/);
    expect(started).toHaveLength(4);
  });

  it('frees the slot of a prep session that finished but stays open, and stops at 6 drafts waiting', () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'jl-prep-'));
    const list = () => Array.from({ length: 12 }, (_, i) => pr(i + 1, `2026-12-${String(i + 1).padStart(2, '0')}`));
    const started: string[] = [];
    const start = (_p: string, _n: string, id: string) => started.push(id);
    const running = () => true;
    for (let i = 0; i < 4; i++) reviewPrepRound(out, { level: () => 'ramp', list, start, running, state: () => 'working' });
    expect(started).toHaveLength(PREP_MAX_RUNNING);
    // All open, all done (posted, answered): they no longer hold slots.
    reviewPrepRound(out, { level: () => 'ramp', list, start, running, state: () => 'idle' });
    expect(started).toHaveLength(PREP_MAX_RUNNING + 1);
    // Drafts the user has not checked yet: no more than PREP_MAX_WAITING.
    for (let i = 0; i < 10; i++) reviewPrepRound(out, { level: () => 'ramp', list, start, running, state: () => 'waiting' });
    expect(started).toHaveLength(PREP_MAX_WAITING);
  });

  it('prompts with the link only and forbids posting', () => {
    const p = reviewPrepPrompt('https://github.com/o/r/pull/9');
    expect(p).not.toMatch(/ZOD-/);
    expect(p).toMatch(/post nothing/);
    // Ends on a question the stop hook raises as a notice.
    expect(p).toMatch(/Shall I post this review on GitHub\?'?$/);
  });
});

describe('Slack-asked PRs', () => {
  it('prepares a PR a colleague asked for in Slack first, and on a normal level only those', async () => {
    const { slackAskedPrs } = await import('./reviewPrep.js');
    const asked = await slackAskedPrs({ search: async () => ({ matches: [{ text: '<https://github.com/o/r/pull/9|github.com/o/r/pull/9> review pr này giúp em với ạ' }] }) });
    expect([...asked]).toEqual(['o/r#9']);
    const out = mkdtempSync(path.join(os.tmpdir(), 'jl-prep-'));
    const list = () => [pr(1, '2026-12-01'), pr(9, '2026-12-21')];
    const started: string[] = [];
    const start = (p: string) => started.push(p.split('\n')[0]!);
    expect(reviewPrepRound(out, { level: () => 'normal', list, start, running: () => false, asked })[0]).toMatch(/asked for in Slack/);
    expect(started).toEqual(['/jirallm:review https://github.com/o/r/pull/9']);
    // Normal level, nothing else asked for: nothing more.
    reviewPrepRound(out, { level: () => 'normal', list, start, running: () => false, asked });
    expect(started).toHaveLength(1);
    expect(reviewPrepRound(out, { level: () => 'hold', list, start, running: () => false, asked })).toEqual([]);
  });
});

describe('Slack-asked PRs and full slots', () => {
  it('get one slot past the three working sessions', () => {
    const out = mkdtempSync(path.join(os.tmpdir(), 'jl-prep-'));
    const list = () => [pr(1, '2026-12-01'), pr(2, '2026-12-02'), pr(3, '2026-12-03'), pr(4, '2026-12-04'), pr(9, '2026-12-21')];
    const started: string[] = [];
    const start = (p: string) => started.push(p.split('\n')[0]!.split('/').pop()!);
    const deps = { level: () => 'ramp', list, start, running: () => true, state: () => 'working' as const };
    for (let i = 0; i < 3; i++) reviewPrepRound(out, deps);
    expect(started).toEqual(['1', '2', '3']);
    reviewPrepRound(out, deps);
    expect(started).toHaveLength(3);
    reviewPrepRound(out, { ...deps, asked: new Set(['o/r#9']) });
    expect(started).toEqual(['1', '2', '3', '9']);
  });
});
