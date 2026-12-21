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
import os from 'node:os';
import path from 'node:path';
import { extensionAvailable, installExtension, openUri } from '../../lib/vscodeExtension.js';
import { newPromptsDir, newSessionUri, savePrompt } from './newSession.js';
import { modelAdvice, readUsageScreen } from './modelAdvice.js';
import { isRunning, openJirallmWindow } from './resume.js';
import { asksOf, endsMidTurn } from './sessions.js';
import { readLimitSamples } from './usage.js';

export const PREP_MAX_RUNNING = 3;
/** Drafts waiting for the user's answer: no new preparation past this many, so the checks don't pile up. */
export const PREP_MAX_WAITING = 6;
/**
 * The model prep sessions start on: one whose own weekly allowance is spare on the /usage screen (Fable stood
 * unused while the shared week was far behind pace, 2026-12-21), else Claude Code's default.
 * JIRALLM_PREP_MODEL overrides it ('' = the default).
 */
export const prepModel = () => process.env.JIRALLM_PREP_MODEL ?? modelAdvice(readUsageScreen(), readLimitSamples().at(-1)?.weekResets).model;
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

/** "owner/repo#123" (lowercased) for a PR link, the key the Slack asks are matched on. */
export const prKey = (url: string) => {
  const m = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/i.exec(url);
  return m ? `${m[1]!.toLowerCase()}#${m[2]}` : '';
};

/**
 * PRs a colleague asked for a review of in Slack the last two days (a PR link in a message): a teammate is
 * waiting on those, so they are prepared first. Linh asked in Team 3 devs for #3747, and review prep went on
 * with older PRs oldest first (2026-12-21). Never throws.
 */
export async function slackAskedPrs(client: { search: (q: string, max: number) => Promise<{ matches: { text?: string }[] }> }, now = Date.now()): Promise<Set<string>> {
  const out = new Set<string>();
  try {
    const since = new Date(now - 2 * 24 * 3600_000).toISOString().slice(0, 10);
    const { matches } = await client.search(`"github.com" "pull" after:${since}`, 100);
    for (const m of matches) for (const u of (m.text ?? '').match(/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/gi) ?? []) out.add(prKey(u));
  } catch {
    // Without Slack: the plain order.
  }
  return out;
}

/** Starts the session in a VS Code terminal of the workspace (else a terminal window), under a known id. */
function startSession(workspace: string, prompt: string, name: string, sessionId: string, model?: string): void {
  const token = savePrompt(prompt, newPromptsDir(), { sessionId, name, ...(model && { model }) });
  if (extensionAvailable() && !installExtension()) openUri(newSessionUri(token, workspace));
  else openJirallmWindow(['new', '--start', token], workspace, 'claude');
}

/** What an open prep session is doing: a transcript not written yet counts as working (it is starting). */
export function sessionState(id: string, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')): 'working' | 'waiting' | 'idle' {
  if (asksOf(id, sessionsDir)) return 'waiting';
  let transcript = '';
  try {
    transcript = readFileSync(path.join(sessionsDir, `${id}.start`), 'utf8').split('\n')[2]?.trim() ?? '';
  } catch {
    // not handshaken yet
  }
  if (!transcript || !existsSync(transcript)) return 'working';
  return endsMidTurn(transcript) ? 'working' : 'idle';
}

export type PrepDeps = {
  level: () => string;
  list?: () => ReviewRequest[];
  start?: (prompt: string, name: string, sessionId: string) => void;
  running?: (sessionId: string) => boolean;
  /** prKey()s of PRs asked for in Slack: first in line, and prepared on a normal level too (not on hold). */
  asked?: Set<string>;
  /** working: mid-turn; waiting: stopped on a question the user has not answered. */
  state?: (sessionId: string) => 'working' | 'waiting' | 'idle';
  now?: number;
};

/** One watch round: at most one new preparation session; returns log lines. Never throws. */
export function reviewPrepRound(outputDir: string, deps: PrepDeps): string[] {
  try {
    const level = deps.level();
    const asked = deps.asked ?? new Set<string>();
    if (level !== 'ramp' && !(level === 'normal' && asked.size)) return [];
    const file = path.join(outputDir, STATE);
    let state: PrepState = {};
    try {
      state = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as PrepState) : {};
    } catch {
      state = {};
    }
    // A finished prep session left open (posted, answered) took a slot for good: the first three of
    // 2026-12-21 blocked the other fourteen. Only sessions still working count, and drafts waiting for the user.
    const running = deps.running ?? ((id: string) => isRunning(id));
    const stateOf = deps.state ?? sessionState;
    const live = Object.values(state).filter((s) => running(s.session)).map((s) => stateOf(s.session));
    const working = live.filter((s) => s === 'working').length;
    if (live.filter((s) => s === 'waiting').length >= PREP_MAX_WAITING) return [];
    const all = (deps.list ?? listReviewRequests)().filter((p) => !state[p.url]);
    // Full slots hold spare-room prep only: a PR a colleague asked for gets one extra slot.
    const waiting = working >= PREP_MAX_RUNNING + 1 ? [] : working >= PREP_MAX_RUNNING ? all.filter((p) => asked.has(prKey(p.url))) : all;
    // Asked for in Slack first; on a normal level only those.
    const next = waiting.find((p) => asked.has(prKey(p.url))) ?? (level === 'ramp' ? waiting[0] : undefined);
    if (!next) return [];
    const session = randomUUID();
    const name = `Review prep: PR #${next.number} ${next.repo.split('/').pop() ?? ''} · #${session.slice(0, 4)}`;
    const workspace = path.dirname(path.resolve(outputDir));
    (deps.start ?? ((p, n, id) => startSession(workspace, p, n, id, prepModel())))(reviewPrepPrompt(next.url), name, session);
    state[next.url] = { at: new Date(deps.now ?? Date.now()).toISOString(), session };
    writeFileSync(file, JSON.stringify(state, null, 2));
    return [`review prep: started "${name}" for ${next.url} (${asked.has(prKey(next.url)) ? 'asked for in Slack' : 'the week has spare room'})`];
  } catch (err) {
    return [`review prep: skipped (${String(err instanceof Error ? err.message : err).split('\n')[0]})`];
  }
}
