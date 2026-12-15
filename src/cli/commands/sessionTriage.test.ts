import { describe, expect, it } from 'vitest';
import { triage, type TriageInput } from './sessionTriage.js';

const H = 3600_000;
const NOW = Date.parse('2026-12-09T08:00:00Z');
const base = (over: Partial<TriageInput>): TriageInput => ({ keys: ['ZOD-1'], status: { 'ZOD-1': 'In Progress' }, prs: [], waiting: 0, lastPrompt: NOW - H, now: NOW, ...over });

describe('triage', () => {
  it('needs you: unseen changes, failed CI or changes requested on my PR, threads waiting for my reply', () => {
    expect(triage(base({ waiting: 2 }))).toEqual({ verdict: 'act', why: '2 change(s) not seen yet' });
    const t = triage(base({ status: { 'ZOD-1': 'Code Review' }, lastPrompt: NOW - 20 * H, prs: [{ number: 7, key: 'ZOD-1', failed: ['Unit'], awaiting: 1 }] }));
    expect(t).toEqual({ verdict: 'act', why: 'PR #7 (ZOD-1): CI failed; PR #7 (ZOD-1): 1 thread(s) waiting for your reply' });
    expect(triage(base({ prs: [{ number: 7, reviews: { trung: 'CHANGES_REQUESTED@t' } }] })).why).toBe('PR #7: changes requested');
    // A failing PR I only review is the author's to fix; a merged one is over.
    expect(triage(base({ prs: [{ number: 8, reviewing: true, failed: ['Unit'] }, { number: 9, failed: ['Unit'], state: 'MERGED' }] })).verdict).toBe('working');
  });

  it('needs you while it waits on a question to the user, whatever its tickets', () => {
    expect(triage(base({ status: { 'ZOD-1': 'Resolved' }, asks: 'Shall I push?' }))).toEqual({ verdict: 'act', why: 'asks: Shall I push?' });
  });

  it('done when every ticket is finished and no PR is open', () => {
    expect(triage(base({ status: { 'ZOD-1': 'Resolved' } }))).toEqual({ verdict: 'done', why: 'ZOD-1 Resolved' });
    expect(triage(base({ status: { 'ZOD-1': 'Resolved' }, prs: [{ number: 7, state: 'OPEN' }] })).verdict).toBe('working');
    // Unseen news of a finished ticket (CI of its merged PR, an old tag) is history, not something to act on.
    expect(triage(base({ status: { 'ZOD-1': 'Resolved' }, waiting: 3, prs: [{ number: 7, failed: ['Unit'], state: 'MERGED' }] }))).toEqual({
      verdict: 'done',
      why: 'ZOD-1 Resolved; 3 old change(s) not seen',
    });
  });

  it('waiting when the tickets are with a reviewer or tester and nothing was asked for hours; idle after two days', () => {
    expect(triage(base({ status: { 'ZOD-1': 'Code Review' }, lastPrompt: NOW - 5 * H })).verdict).toBe('waiting');
    expect(triage(base({ status: { 'ZOD-1': 'Code Review' }, lastPrompt: NOW - H })).verdict).toBe('working');
    // Tickets only mentioned (never exported, status unknown) do not keep it in progress.
    expect(triage(base({ keys: ['ZOD-1', 'ZOD-2'], status: { 'ZOD-1': 'Ready for Release' }, lastPrompt: NOW - 20 * H })).verdict).toBe('waiting');
    expect(triage(base({ keys: ['ZOD-2'], status: {}, lastPrompt: NOW - 20 * H })).verdict).toBe('working');
    expect(triage(base({ lastPrompt: NOW - 3 * 24 * H })).verdict).toBe('idle');
    expect(triage(base({ lastPrompt: NOW - 20 * H })).verdict).toBe('working');
  });

  it('done when its last answer said it is finished, until news comes', () => {
    expect(triage(base({ keys: [], status: {}, lastPrompt: NOW - H, finished: true }))).toEqual({ verdict: 'done', why: 'said it is finished' });
    expect(triage(base({ keys: [], status: {}, lastPrompt: NOW - H, finished: true, waiting: 1 })).verdict).toBe('act');
  });

  it('a session without tickets is idle after a night without prompts', () => {
    expect(triage(base({ keys: ['slack/c1-1'], status: {}, lastPrompt: NOW - 30 * H }))).toEqual({ verdict: 'idle', why: 'no ticket, last prompt 30 h ago' });
    expect(triage(base({ keys: ['slack/c1-1'], status: {}, lastPrompt: NOW - 18 * H })).verdict).toBe('idle');
    expect(triage(base({ keys: [], status: {}, lastPrompt: NOW - 2 * H })).verdict).toBe('working');
  });
});
