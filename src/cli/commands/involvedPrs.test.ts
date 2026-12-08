import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { involvedPrChanges } from './involvedPrs.js';

/**
 * A fake `gh`: one search hit (my Playwright PR #85), the notifications the test queues (a 304 when
 * none), and `pr view` of any PR with the comments the test adds.
 */
function fakeGh() {
  const s = {
    notes: [] as Array<{ reason: string; repo: string; n: number }>,
    comments: [] as unknown[],
    views: [] as string[],
  };
  const gh = (_cwd: string, args: string[]) => {
    if (args[0] === 'search') return JSON.stringify(args.includes('--reviewed-by') ? [] : [{ number: 85, repository: { nameWithOwner: 'topicus/playwright' } }]);
    if (args[0] === 'api' && args[2]?.startsWith('/notifications')) {
      if (!s.notes.length) return 'HTTP/2.0 304 Not Modified\nLast-Modified: t1\n\n';
      const body = JSON.stringify(s.notes.map((x) => ({ reason: x.reason, repository: { full_name: x.repo }, subject: { type: 'PullRequest', url: `https://api.github.com/repos/${x.repo}/pulls/${x.n}` } })));
      s.notes = [];
      return `HTTP/2.0 200 OK\nLast-Modified: t2\n\n${body}`;
    }
    if (args[0] === 'api') return JSON.stringify({ data: { viewer: { login: 'me' }, repository: { pullRequest: { reviewThreads: { nodes: [] } } } } });
    const url = args[2]!;
    s.views.push(url);
    const n = Number(/(\d+)$/.exec(url)![1]);
    return JSON.stringify({
      number: n, title: 'ZOD-4449: e2e', url, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', reviewDecision: '',
      headRefName: 'feature/ZOD-4449-e2e', baseRefName: 'main', headRefOid: 'h1', latestReviews: [], comments: s.comments,
      commits: [{ committedDate: '2026-12-07T01:00:00Z' }], author: { login: n === 85 ? 'me' : 'linh' },
      statusCheckRollup: [{ __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'SUCCESS' }],
    });
  };
  return { s, gh };
}

describe('involvedPrChanges', () => {
  it('reports a comment on my PR in another repo that no session follows, read only when notified', () => {
    const out = mkdtempSync(path.join(tmpdir(), 'jl-involved-'));
    const f = fakeGh();
    const t0 = Date.parse('2026-12-08T04:00:00Z');
    // First run: old notifications are no news, the PR is only read to know where it stands.
    f.s.notes = [{ reason: 'author', repo: 'topicus/playwright', n: 85 }];
    expect(involvedPrChanges(out, false, 'topicus', new Set(), f.gh, t0)).toEqual([]);
    expect(f.s.views).toEqual(['https://github.com/topicus/playwright/pull/85']);

    // Trang comments; GitHub notifies: one read, one line.
    f.s.comments = [{ author: { login: 'trang' }, body: 'please fix', createdAt: '2026-12-08T04:08:46Z', url: 'u' }];
    f.s.notes = [{ reason: 'author', repo: 'topicus/playwright', n: 85 }];
    expect(involvedPrChanges(out, false, 'topicus', new Set(), f.gh, t0 + 60_000).map((c) => c.line)).toEqual([
      'PR #85 (topicus/playwright, ZOD-4449): 1 new comment(s) — jirallm pr-status 85',
    ]);

    // Quiet (304) and my PR read less than 5 minutes ago: no call.
    const views = f.s.views.length;
    expect(involvedPrChanges(out, false, 'topicus', new Set(), f.gh, t0 + 120_000)).toEqual([]);
    expect(f.s.views).toHaveLength(views);
    // After 5 minutes my own PR is read anyway (a failed CI run sends no PR notification).
    involvedPrChanges(out, false, 'topicus', new Set(), f.gh, t0 + 7 * 60_000);
    expect(f.s.views).toHaveLength(views + 1);
  });

  it('names what a notification was about for a PR it had not seen, and leaves alone what other checks read', () => {
    const out = mkdtempSync(path.join(tmpdir(), 'jl-involved-'));
    const f = fakeGh();
    const t0 = Date.parse('2026-12-08T04:00:00Z');
    involvedPrChanges(out, false, 'topicus', new Set(), f.gh, t0);
    f.s.notes = [
      { reason: 'mention', repo: 'topicus/app', n: 9 },
      { reason: 'comment', repo: 'topicus/app', n: 10 },
      { reason: 'mention', repo: 'someone/else', n: 1 },
    ];
    const lines = involvedPrChanges(out, false, 'topicus', new Set(['pr/topicus/app/10']), f.gh, t0 + 60_000).map((c) => c.line);
    expect(lines).toEqual(['PR #9 (topicus/app, ZOD-4449): you were mentioned']);
  });
});
