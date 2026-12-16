// Public feeds a pinned project follows (2026-12-16): the reader side of work that is no Jira ticket,
// such as an article on dev.to, a post on Hacker News or Reddit, or a public GitHub repo. A project
// session that published something otherwise never heard when people answered: watch only knew Jira,
// PRs and Slack. Follow items in a session's .follow:
//   feed/devto/<user>/<slug>   comments and reactions on a dev.to article
//   feed/hn/<id>               comments and points on a Hacker News item
//   feed/reddit/<id>           comments and score on a Reddit post
//   repo/<owner>/<repo>        new issues and pull requests, stars and forks of a GitHub repo
// All are read without signing in (the repo through `gh api`). A new comment is news that needs the
// project (it reopens it, like a new Slack reply); points, reactions and stars are reported at most
// every TRACTION_MS. The author's own comments are left out. Each feed is read at most every CHECK_MS,
// as watch runs every minute and the sites limit anonymous readers. The first look only records what
// is there: following an old post does not report its old comments.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultGh, type Gh } from './prStatus.js';
import { isRunning } from './resume.js';

const FEEDS_FILE = '.feeds.json';
export const CHECK_MS = 10 * 60_000;
export const TRACTION_MS = 6 * 3600_000;
const MAX_SEEN = 500;
const QUOTE = 160;

export const FEED_ITEM = /^(?:feed\/(?:devto\/[\w-]+\/[\w-]+|hn\/\d+|reddit\/[a-z0-9]+)|repo\/[\w.-]+\/[\w.-]+)$/i;

/** The feed items of the links in `text`: dev.to articles, HN items, Reddit posts, and bare GitHub repo links. */
export function feedItems(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/https?:\/\/dev\.to\/([\w-]+)\/([\w-]+)/gi)) out.push(`feed/devto/${m[1]}/${m[2]}`);
  for (const m of text.matchAll(/https?:\/\/news\.ycombinator\.com\/item\?id=(\d+)/gi)) out.push(`feed/hn/${m[1]}`);
  for (const m of text.matchAll(/https?:\/\/(?:www\.|old\.)?reddit\.com\/r\/\w+\/comments\/([a-z0-9]+)/gi)) out.push(`feed/reddit/${m[1]!.toLowerCase()}`);
  // A repo itself, not a PR, run, issue or file in it.
  for (const m of text.matchAll(/https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?(?=$|[\s)>"'])/gi)) out.push(`repo/${m[1]}/${m[2]}`);
  return [...new Set(out)];
}

/** Feeds that running or pinned sessions follow: a pinned project hears of comments while it is closed. */
export function followedFeeds(sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): string[] {
  const feeds = new Set<string>();
  if (!existsSync(sessionsDir)) return [];
  for (const f of readdirSync(sessionsDir)) {
    if (!f.endsWith('.follow')) continue;
    const id = f.slice(0, -'.follow'.length);
    if (!existsSync(path.join(sessionsDir, `${id}.project`)) && !isRunning(id, sessionsDir)) continue;
    for (const l of readFileSync(path.join(sessionsDir, f), 'utf8').split(/\r?\n/)) if (FEED_ITEM.test(l.trim())) feeds.add(l.trim());
  }
  return [...feeds];
}

export type FeedComment = { id: string; author: string; text: string };
export type FeedLook = { title: string; author?: string; score: number; scoreName: string; comments: FeedComment[]; url: string };
export type FeedState = { title?: string; score?: number; scoreAt?: number; reportedScore?: number; seen?: string[]; checkedAt?: number };

/** Fetches JSON from a public API. */
export type GetJson = (url: string) => Promise<unknown>;

export const defaultGetJson: GetJson = async (url) => {
  const res = await fetch(url, { headers: { 'User-Agent': 'jirallm-feed-watch/1.0', Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.json();
};

/** Plain text of an HTML comment body, on one line. */
export function plainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&#x2F;/g, '/')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

type Tree = { children?: Tree[] } & Record<string, unknown>;
function flatten<T extends Tree>(nodes: T[] | undefined, out: T[] = []): T[] {
  for (const n of nodes ?? []) {
    out.push(n);
    flatten(n.children as T[] | undefined, out);
  }
  return out;
}

/** One look at a feed. */
export async function lookAt(item: string, get: GetJson, gh: Gh, cwd: string): Promise<FeedLook> {
  const [kind, ...rest] = item.split('/');
  if (kind === 'repo') {
    const [owner, repo] = rest;
    const r = JSON.parse(gh(cwd, ['api', `repos/${owner}/${repo}`])) as { full_name: string; stargazers_count: number; forks_count: number; html_url: string };
    const issues = JSON.parse(gh(cwd, ['api', `repos/${owner}/${repo}/issues?state=all&sort=created&direction=desc&per_page=30`])) as Array<{
      number: number;
      title: string;
      user?: { login?: string };
      pull_request?: unknown;
    }>;
    return {
      title: r.full_name,
      author: owner,
      score: r.stargazers_count,
      scoreName: 'stars',
      url: r.html_url,
      comments: issues.map((i) => ({ id: String(i.number), author: i.user?.login ?? '?', text: `${i.pull_request ? 'pull request' : 'issue'} #${i.number}: ${i.title}` })),
    };
  }
  const feed = rest.join('/');
  if (feed.startsWith('devto/')) {
    const [, user, slug] = feed.split('/');
    const a = (await get(`https://dev.to/api/articles/${user}/${slug}`)) as { id: number; title: string; public_reactions_count?: number; url: string; user?: { username?: string } };
    const comments = flatten((await get(`https://dev.to/api/comments?a_id=${a.id}`)) as Array<Tree & { id_code: string; body_html?: string; user?: { username?: string } }>);
    return {
      title: a.title,
      author: a.user?.username ?? user,
      score: a.public_reactions_count ?? 0,
      scoreName: 'reactions',
      url: a.url,
      comments: comments.map((c) => ({ id: c.id_code, author: c.user?.username ?? '?', text: plainText(c.body_html ?? '') })),
    };
  }
  if (feed.startsWith('hn/')) {
    const id = feed.slice(3);
    const it = (await get(`https://hn.algolia.com/api/v1/items/${id}`)) as Tree & { title?: string; author?: string; points?: number };
    const comments = flatten(it.children as Array<Tree & { id: number; author?: string; text?: string }>).filter((c) => c.author);
    return {
      title: it.title ?? `HN item ${id}`,
      author: it.author,
      score: it.points ?? 0,
      scoreName: 'points',
      url: `https://news.ycombinator.com/item?id=${id}`,
      comments: comments.map((c) => ({ id: String(c.id), author: c.author!, text: plainText(c.text ?? '') })),
    };
  }
  if (feed.startsWith('reddit/')) {
    const id = feed.slice(7);
    const [post, thread] = (await get(`https://www.reddit.com/comments/${id}.json?limit=500&raw_json=1`)) as Array<{ data: { children: RedditThing[] } }>;
    const p = post!.data.children[0]!.data;
    const comments: FeedComment[] = [];
    const walk = (things: RedditThing[] | undefined) => {
      for (const t of things ?? []) {
        if (t.kind !== 't1') continue;
        comments.push({ id: t.data.id!, author: t.data.author ?? '?', text: plainText(t.data.body ?? '') });
        const replies = t.data.replies;
        if (replies && typeof replies === 'object') walk(replies.data.children);
      }
    };
    walk(thread?.data.children);
    return { title: p.title ?? `Reddit post ${id}`, author: p.author, score: p.score ?? 0, scoreName: 'score', url: `https://www.reddit.com${p.permalink ?? `/comments/${id}`}`, comments };
  }
  throw new Error(`not a feed: ${item}`);
}

type RedditThing = { kind: string; data: { id?: string; author?: string; body?: string; title?: string; score?: number; permalink?: string; replies?: '' | { data: { children: RedditThing[] } } } };

const quote = (s: string) => (s.length > QUOTE ? `${s.slice(0, QUOTE - 1)}…` : s);

/** What is new in a look compared to the state, and the next state. The first look records only. */
export function describeFeedChange(item: string, old: FeedState | undefined, look: FeedLook, now: number): { lines: string[]; next: FeedState } {
  const ids = look.comments.map((c) => c.id);
  const next: FeedState = { title: look.title, score: look.score, scoreAt: old?.scoreAt, reportedScore: old?.reportedScore ?? look.score, seen: ids.slice(-MAX_SEEN), checkedAt: now };
  if (!old?.seen) return { lines: [], next: { ...next, scoreAt: now, reportedScore: look.score } };
  const seen = new Set(old.seen);
  next.seen = [...new Set([...old.seen, ...ids])].slice(-MAX_SEEN);
  const own = (a: string) => !!look.author && a.toLowerCase() === look.author.toLowerCase();
  const fresh = look.comments.filter((c) => !seen.has(c.id) && !own(c.author));
  const lines: string[] = [];
  if (fresh.length) {
    const what = item.startsWith('repo/') ? `new issue${fresh.length > 1 ? 's' : ''} or pull request${fresh.length > 1 ? 's' : ''}` : `new comment${fresh.length > 1 ? 's' : ''}`;
    const said = fresh.slice(0, 3).map((c) => `${c.author}: "${quote(c.text)}"`).join('; ');
    lines.push(`${item}: ${fresh.length} ${what} on "${quote(look.title)}" — ${said}${fresh.length > 3 ? `; +${fresh.length - 3} more` : ''} — ${look.url}`);
  }
  const reported = old.reportedScore ?? old.score ?? 0;
  if (look.score > reported && now - (old.scoreAt ?? 0) >= TRACTION_MS) {
    lines.push(`${item}: ${look.scoreName} ${reported} → ${look.score} on "${quote(look.title)}"`);
    next.scoreAt = now;
    next.reportedScore = look.score;
  }
  return { lines, next };
}

/** Changes of the followed feeds since the last look (state in .feeds.json). */
export async function feedChanges(
  outputDir: string,
  dryRun: boolean | undefined,
  opts: { feeds?: string[]; get?: GetJson; gh?: Gh; now?: number } = {}
): Promise<Array<{ line: string; url?: string; error?: boolean }>> {
  const feeds = opts.feeds ?? followedFeeds();
  if (!feeds.length) return [];
  const now = opts.now ?? Date.now();
  const file = path.join(outputDir, FEEDS_FILE);
  const prev = ((): Record<string, FeedState> => {
    try {
      return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, FeedState>) : {};
    } catch {
      return {};
    }
  })();
  const next: Record<string, FeedState> = { ...prev };
  const changes: Array<{ line: string; url?: string; error?: boolean }> = [];
  for (const raw of feeds) {
    const item = raw.startsWith('feed/reddit/') ? raw.toLowerCase() : raw;
    const old = prev[item];
    if (old?.checkedAt && now - old.checkedAt < CHECK_MS) continue;
    try {
      const look = await lookAt(item, opts.get ?? defaultGetJson, opts.gh ?? defaultGh, outputDir);
      const { lines, next: state } = describeFeedChange(item, old, look, now);
      next[item] = state;
      for (const line of lines) changes.push({ line, url: look.url });
    } catch (err) {
      // Checked again after CHECK_MS, not every minute.
      next[item] = { ...old, checkedAt: now };
      changes.push({ line: `${item}: check failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`, error: true });
    }
  }
  if (!dryRun) {
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(file, JSON.stringify(next, null, 1));
  }
  return changes;
}
