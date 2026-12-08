// Open PRs that involve me in any repo of the org, followed whether or not a Claude Code session runs:
// my own PRs in repos other than the one `watch --prs` checks (a Playwright or frontend PR), and other
// people's PRs I commented on, reviewed or was mentioned in. Without this, a comment on one of them only
// reached me while a session happened to follow it.
//
// Cheap: one GitHub search every SEARCH_EVERY_MS finds the PRs; each is read once to know where it stands
// (a few per run), and after that only when a GitHub notification names it (the notifications poll is a
// free 304 while nothing happened).
import path from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { writeFileAtomic } from '../../lib/safePath.js';
import { defaultGh, parseHttp, type Gh } from './prStatus.js';
import { readRepoPrs, REPO_PR_ITEM, repoPrChanges } from './repoPrWatch.js';

const FILE = '.involved-prs.json';
const SEARCH_EVERY_MS = 15 * 60_000;
/** PRs read for the first time per run: the first search can find dozens. */
const BASELINES_PER_RUN = 8;

type State = { searchedAt?: number; items?: string[]; mine?: string[]; readAt?: Record<string, number>; lastModified?: string; checkedAt?: string };
/** My own PRs are read this often anyway: a failed CI run sends no PR notification. */
const MINE_EVERY_MS = 5 * 60_000;
type Change = { line: string; url?: string; error?: boolean };

/** What a notification's reason means on a PR, for a PR first seen through it. */
const REASON: Record<string, string> = {
  author: 'new activity on your PR',
  comment: 'new activity on a PR you commented on',
  mention: 'you were mentioned',
  team_mention: 'your team was mentioned',
  review_requested: 'your review was requested',
  assign: 'assigned to you',
  state_change: 'state changed',
};

const item = (repo: string, n: number | string) => `pr/${repo.toLowerCase()}/${n}`;

function readState(outputDir: string): State {
  try {
    const file = path.join(outputDir, FILE);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as State) : {};
  } catch {
    return {};
  }
}

/** Open PRs in the org that involve me (author, commenter, mentioned, assignee) or that I reviewed; `mine` are my own. */
export function searchInvolved(gh: Gh, cwd: string, owner: string): { items: string[]; mine: string[] } {
  const found = new Set<string>();
  const mine = new Set<string>();
  for (const who of ['--involves', '--reviewed-by']) {
    const prs = JSON.parse(gh(cwd, ['search', 'prs', who, '@me', '--state', 'open', '--owner', owner, '--limit', '100', '--json', 'number,repository'])) as Array<{
      number: number;
      repository: { nameWithOwner: string };
    }>;
    for (const p of prs) found.add(item(p.repository.nameWithOwner, p.number));
  }
  const own = JSON.parse(gh(cwd, ['search', 'prs', '--author', '@me', '--state', 'open', '--owner', owner, '--limit', '100', '--json', 'number,repository'])) as Array<{ number: number; repository: { nameWithOwner: string } }>;
  for (const p of own) {
    mine.add(item(p.repository.nameWithOwner, p.number));
    found.add(item(p.repository.nameWithOwner, p.number));
  }
  return { items: [...found], mine: [...mine] };
}

/** PRs (any repo) that GitHub notified me about since the last look, with the notification's reason. */
export function notifiedItems(gh: Gh, cwd: string, lastModified: string | undefined, since: string | undefined): { items?: Map<string, string>; lastModified?: string } {
  const args = ['api', '-i', `/notifications?all=true&participating=true&per_page=50${since ? `&since=${encodeURIComponent(since)}` : ''}`];
  if (lastModified) args.push('-H', `If-Modified-Since: ${lastModified}`);
  let raw: string;
  try { raw = gh(cwd, args); } catch (err) { raw = String((err as { stdout?: unknown }).stdout ?? ''); }
  const res = parseHttp(raw);
  if (res.status === 304) return { items: new Map(), lastModified };
  if (res.status !== 200) return { lastModified };
  const list = JSON.parse(res.body) as Array<{ reason?: string; repository: { full_name: string }; subject: { type: string; url: string | null } }>;
  const items = new Map<string, string>();
  for (const n of list) {
    const num = n.subject.type === 'PullRequest' ? /\/pulls\/(\d+)$/.exec(n.subject.url ?? '')?.[1] : undefined;
    if (num && !items.has(item(n.repository.full_name, num))) items.set(item(n.repository.full_name, num), n.reason ?? '');
  }
  return { items, lastModified: res.headers['last-modified'] ?? lastModified };
}

/**
 * Changes on the open PRs that involve me and that nothing else in this run checks (`skip`: my PRs and
 * the followed PRs of the repo `watch --prs` reads, and the PRs sessions follow by link).
 */
export function involvedPrChanges(
  outputDir: string,
  dryRun: boolean | undefined,
  owner: string,
  skip: Set<string>,
  gh: Gh = defaultGh,
  now = Date.now()
): Change[] {
  const state = readState(outputDir);
  const changes: Change[] = [];
  const cwd = outputDir;
  let items = state.items ?? [];
  let mine = state.mine ?? [];
  const readAt = { ...state.readAt };
  let searchedAt = state.searchedAt ?? 0;
  if (now - searchedAt >= SEARCH_EVERY_MS) {
    try {
      ({ items, mine } = searchInvolved(gh, cwd, owner));
      searchedAt = now;
    } catch (err) {
      changes.push({ line: `PRs that involve you: search failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`, error: true });
    }
  }
  const since = state.checkedAt ? new Date(Date.parse(state.checkedAt) - 120_000).toISOString() : undefined;
  const startedAt = new Date(now).toISOString();
  const polled = notifiedItems(gh, cwd, state.lastModified, since);
  // The very first run only learns where things stand: old notifications are no news.
  const notified = state.checkedAt || !polled.items ? polled : { ...polled, items: new Map<string, string>() };
  const known = readRepoPrs(outputDir);
  const listed = new Set(items);
  // Only the org's PRs: a notification from a personal or open-source repo is not this team's work.
  const inOrg = (i: string) => REPO_PR_ITEM.exec(i)?.[1]?.toLowerCase() === owner.toLowerCase();
  const fresh = [...(notified.items?.keys() ?? [])].filter((i) => inOrg(i) && !listed.has(i) && !skip.has(i));
  let budget = BASELINES_PER_RUN;
  const mineSet = new Set(mine);
  const due = [
    // Seen before: read again only when GitHub notified about it. A failed poll waits for the next run,
    // which asks from the last good one on (checkedAt), so nothing is lost.
    ...items.filter((i) => !skip.has(i) && (notified.items?.has(i) || (mineSet.has(i) && now - (readAt[i] ?? 0) >= MINE_EVERY_MS) || (!known[i] && budget-- > 0))),
    ...fresh,
  ];
  for (const i of due) readAt[i] = now;
  for (const i of Object.keys(readAt)) if (!items.includes(i)) delete readAt[i];
  changes.push(
    ...repoPrChanges(outputDir, dryRun, due, gh, (i, label) => {
      // First read because of a notification: what it was about came before the read, so name it.
      if (!notified.items?.has(i)) return undefined;
      return `${label}: ${REASON[notified.items?.get(i) ?? ''] ?? 'new activity'}`;
    })
  );
  if (!dryRun) {
    writeFileAtomic(
      path.join(outputDir, FILE),
      JSON.stringify({ searchedAt, items: [...new Set([...items, ...fresh])], mine, readAt, lastModified: notified.lastModified, checkedAt: notified.items ? startedAt : state.checkedAt } satisfies State, null, 1)
    );
  }
  return changes;
}
