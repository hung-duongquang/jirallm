/**
 * Review preparation on spare room (2026-12-21): the week stood at 23% used against a 60% pace with 17 PRs
 * waiting for the user's review. While the account level says ramp (usage.ts headroom), the watch starts
 * a Claude session per waiting PR, oldest first, at most PREP_MAX_RUNNING at a time and one per round, that
 * prepares the review (the jirallm review skill: ticket, Slack, where to look, findings) and posts nothing.
 * Each PR is prepared once (jira-export/.review-prep.json). Drafts are left out.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { extensionAvailable, installExtension, openUri } from '../../lib/vscodeExtension.js';
import { newPromptsDir, newSessionUri, savePrompt } from './newSession.js';
import { isRunning, openJirallmWindow } from './resume.js';

export const PREP_MAX_RUNNING = 3;
const STATE = '.review-prep.json';

export type ReviewRequest = { url: string; number: number; repo: string; title: string; createdAt: string; isDraft?: boolean };
type PrepState = Record<string, { at: string; session: string }>;

/** The first prompt: the PR link only (no ticket keys, no titles), and what not to do. */
export function reviewPrepPrompt(url: string): string {
  return [
    `/jirallm:review ${url}`,
    'jirallm started this session to prepare this review while the week has spare room; the user checks it later.',
    'Review it as the skill says, and post nothing: no GitHub review, comment or approval, no Slack message, no Jira change.',
    // A question as the last line: the stop hook turns it into a notice (toast, jirallm ui, Slack To-do); a plain
    // "ready to check" raised none, and the user found the drafts only by looking (2026-12-21).
    'End with the review as a draft in your reply, and make the very last line this question: Shall I post this review on GitHub?',
  ].join('\n');
}

/** Open PRs that ask for the user's review (`gh search prs`), oldest first, drafts left out. */
export function listReviewRequests(): ReviewRequest[] {
  const out = execFileSync('gh', ['search', 'prs', '--review-requested=@me', '--state=open', '--json', 'url,number,repository,title,createdAt,isDraft', '--limit', '50'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 60_000,
  });
  return (JSON.parse(out) as Array<{ url: string; number: number; repository?: { nameWithOwner?: string }; title: string; createdAt: string; isDraft?: boolean }>)
    .map((p) => ({ url: p.url, number: p.number, repo: p.repository?.nameWithOwner ?? '', title: p.title, createdAt: p.createdAt, isDraft: p.isDraft }))
    .filter((p) => !p.isDraft)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** Starts the session in a VS Code terminal of the workspace (else a terminal window), under a known id. */
function startSession(workspace: string, prompt: string, name: string, sessionId: string): void {
  const token = savePrompt(prompt, newPromptsDir(), { sessionId, name });
  if (extensionAvailable() && !installExtension()) openUri(newSessionUri(token, workspace));
  else openJirallmWindow(['new', '--start', token], workspace, 'claude');
}

export type PrepDeps = {
  level: () => string;
  list?: () => ReviewRequest[];
  start?: (prompt: string, name: string, sessionId: string) => void;
  running?: (sessionId: string) => boolean;
  now?: number;
};

/** One watch round: at most one new preparation session; returns log lines. Never throws. */
export function reviewPrepRound(outputDir: string, deps: PrepDeps): string[] {
  try {
    if (deps.level() !== 'ramp') return [];
    const file = path.join(outputDir, STATE);
    let state: PrepState = {};
    try {
      state = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as PrepState) : {};
    } catch {
      state = {};
    }
    const running = deps.running ?? ((id: string) => isRunning(id));
    if (Object.values(state).filter((s) => running(s.session)).length >= PREP_MAX_RUNNING) return [];
    const next = (deps.list ?? listReviewRequests)().find((p) => !state[p.url]);
    if (!next) return [];
    const session = randomUUID();
    const name = `Review prep: PR #${next.number} ${next.repo.split('/').pop() ?? ''} · #${session.slice(0, 4)}`;
    const workspace = path.dirname(path.resolve(outputDir));
    (deps.start ?? ((p, n, id) => startSession(workspace, p, n, id)))(reviewPrepPrompt(next.url), name, session);
    state[next.url] = { at: new Date(deps.now ?? Date.now()).toISOString(), session };
    writeFileSync(file, JSON.stringify(state, null, 2));
    return [`review prep: started "${name}" for ${next.url} (the week has spare room)`];
  } catch (err) {
    return [`review prep: skipped (${String(err instanceof Error ? err.message : err).split('\n')[0]})`];
  }
}
