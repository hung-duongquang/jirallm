import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIONABLE } from './autoReopen.js';
import { itemsToFollow } from './follows.js';
import { CHECK_MS, describeFeedChange, feedChanges, feedItems, followedFeeds, plainText, TRACTION_MS, type FeedLook } from './feedWatch.js';
import { concerns } from './watch.js';

const NOW = Date.parse('2026-12-16T09:00:00Z');

const look = (ids: Array<[string, string]>, score = 3): FeedLook => ({
  title: 'Outbox pattern in .NET',
  author: 'me',
  score,
  scoreName: 'points',
  url: 'https://news.ycombinator.com/item?id=1',
  comments: ids.map(([id, author]) => ({ id, author, text: `comment ${id} & more` })),
});

describe('feedItems', () => {
  it('names dev.to articles, HN items, Reddit posts and bare GitHub repos, not PRs or files', () => {
    const text =
      'https://dev.to/hng_x/the-outbox-pattern-1c37 and https://news.ycombinator.com/item?id=50716611 ' +
      'https://www.reddit.com/r/dotnet/comments/1AbC2d/my_post/ https://github.com/me/reliable-orders ' +
      'https://github.com/o/r/pull/12 https://github.com/o/r/blob/main/x.cs';
    expect(feedItems(text)).toEqual(['feed/devto/hng_x/the-outbox-pattern-1c37', 'feed/hn/50716611', 'feed/reddit/1abc2d', 'repo/me/reliable-orders']);
  });

  it('can be followed, and their change lines reach the session that follows them', () => {
    expect(itemsToFollow('https://news.ycombinator.com/item?id=5')).toEqual(['feed/hn/5']);
    expect(itemsToFollow('repo/me/sample')).toEqual(['repo/me/sample']);
    expect(concerns('- feed/hn/5: 1 new comment on "x" — a: "b"', ['feed/hn/5'])).toBe(true);
    expect(concerns('- feed/hn/55: 1 new comment on "x"', ['feed/hn/5'])).toBe(false);
  });
});

describe('describeFeedChange', () => {
  it('records the first look without reporting old comments', () => {
    const r = describeFeedChange('feed/hn/1', undefined, look([['1', 'a']]), NOW);
    expect(r.lines).toEqual([]);
    expect(r.next.seen).toEqual(['1']);
  });

  it('reports new comments by others, quoted as plain text, as news that needs the project', () => {
    const first = describeFeedChange('feed/hn/1', undefined, look([['1', 'a']]), NOW).next;
    const r = describeFeedChange('feed/hn/1', first, look([['1', 'a'], ['2', 'bob'], ['3', 'me']]), NOW + CHECK_MS);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^feed\/hn\/1: 1 new comment on "Outbox pattern in \.NET" — bob: "comment 2 & more"/);
    expect(ACTIONABLE.test(r.lines[0]!)).toBe(true);
    expect(describeFeedChange('feed/hn/1', r.next, look([['1', 'a'], ['2', 'bob'], ['3', 'me']]), NOW + 2 * CHECK_MS).lines).toEqual([]);
  });

  it('reports points now and then, not on every look', () => {
    const first = describeFeedChange('feed/hn/1', undefined, look([], 3), NOW).next;
    expect(describeFeedChange('feed/hn/1', first, look([], 9), NOW + CHECK_MS).lines).toEqual([]);
    const later = describeFeedChange('feed/hn/1', first, look([], 9), NOW + TRACTION_MS);
    expect(later.lines).toEqual(['feed/hn/1: points 3 → 9 on "Outbox pattern in .NET"']);
    expect(ACTIONABLE.test(later.lines[0]!)).toBe(false);
  });

  it('names new issues and pull requests of a repo', () => {
    const first = describeFeedChange('repo/me/r', undefined, { ...look([['1', 'x']]), scoreName: 'stars' }, NOW).next;
    const r = describeFeedChange('repo/me/r', first, { ...look([['1', 'x'], ['2', 'y'], ['3', 'z']]), scoreName: 'stars' }, NOW + CHECK_MS);
    expect(r.lines[0]).toMatch(/^repo\/me\/r: 2 new issues or pull requests on/);
    expect(ACTIONABLE.test(r.lines[0]!)).toBe(true);
  });
});

describe('feedChanges', () => {
  it('reads each feed at most every CHECK_MS and keeps its state', async () => {
    const outputDir = mkdtempSync(path.join(tmpdir(), 'feeds-'));
    let calls = 0;
    let kids: unknown[] = [{ id: 11, author: 'alice', text: 'hi', children: [] }];
    const get = async (url: string) => {
      calls++;
      expect(url).toBe('https://hn.algolia.com/api/v1/items/7');
      return { title: 'Show HN', author: 'me', points: 1, children: kids };
    };
    const gh = () => '';
    expect(await feedChanges(outputDir, false, { feeds: ['feed/hn/7'], get, gh, now: NOW })).toEqual([]);
    kids = [...kids, { id: 12, author: 'carol', text: 'nested <i>reply</i>', children: [{ id: 13, author: 'dan', text: 'deep', children: [] }] }];
    expect(await feedChanges(outputDir, false, { feeds: ['feed/hn/7'], get, gh, now: NOW + 60_000 })).toEqual([]);
    expect(calls).toBe(1);
    const r = await feedChanges(outputDir, false, { feeds: ['feed/hn/7'], get, gh, now: NOW + CHECK_MS });
    expect(r.map((c) => c.line)).toEqual([
      'feed/hn/7: 2 new comments on "Show HN" — carol: "nested reply"; dan: "deep" — https://news.ycombinator.com/item?id=7',
    ]);
  });

  it('reports a failed read as an error and tries again later', async () => {
    const outputDir = mkdtempSync(path.join(tmpdir(), 'feeds-'));
    const get = async () => {
      throw new Error('429 Too Many Requests');
    };
    const r = await feedChanges(outputDir, false, { feeds: ['feed/reddit/abc'], get, gh: () => '', now: NOW });
    expect(r).toEqual([{ line: 'feed/reddit/abc: check failed (429 Too Many Requests)', error: true }]);
    expect(await feedChanges(outputDir, false, { feeds: ['feed/reddit/abc'], get, gh: () => '', now: NOW + 60_000 })).toEqual([]);
  });
});

describe('followedFeeds', () => {
  it('takes the feeds of pinned projects, also while they are closed', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'feed-sessions-'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'p.follow'), 'feed/hn/1\nslack/c1-1\nrepo/me/r');
    writeFileSync(path.join(dir, 'p.project'), '');
    writeFileSync(path.join(dir, 'q.follow'), 'feed/hn/2');
    expect(followedFeeds(dir).sort()).toEqual(['feed/hn/1', 'repo/me/r']);
  });
});

describe('plainText', () => {
  it('drops tags and entities', () => {
    expect(plainText('<p>It&#x27;s &quot;fine&quot;</p>\n<p>a &lt; b</p>')).toBe(`It's "fine" a < b`);
  });
});
