/**
 * The day job's workload, for how much of the weekly Claude limit a pinned side project may use (2026-12-21:
 * the week stood at 23% used against a 59% pace with the reset three days off, while the side project worked
 * one item per cycle; the user asked to ramp it up when the day job is quiet, judged from the Jira board).
 * The watch records, once an hour on its Jira rounds, the tickets assigned to the user that are not done and
 * the open PRs waiting for the user's review. The factor compares today's load with the usual one (the mean
 * daily load of the 14 days before, once 3 days are known): a quiet board lowers the day job's reserve.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JiraClient } from '../../lib/jiraClient.js';
import type { ResolvedProfile } from '../../lib/config.js';

export type WorkloadSample = { at: string; open: number; inProgress: number; reviews: number };

export const workloadFile = () => path.join(os.homedir(), '.config', 'jirallm', 'workload.jsonl');
const RECORD_EVERY_MS = 3600_000;
const DAY_MS = 24 * 3600_000;
export const FACTOR_MIN = 0.5;
export const FACTOR_MAX = 1.5;

/** The load of a sample: each ticket not done counts 1, one in progress 1 more, each review asked of the user 1. */
export const loadOf = (s: WorkloadSample) => s.open + s.inProgress + s.reviews;

export function readWorkload(file = workloadFile()): WorkloadSample[] {
  try {
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          const s = JSON.parse(l) as WorkloadSample;
          return s?.at ? [s] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

const localDay = (ms: number) => new Date(ms).toLocaleDateString('sv-SE');

/** How busy the day job is today against the usual (1 = as usual), and why; 1 while the history is short. */
export function workloadFactor(now = Date.now(), file = workloadFile()): { factor: number; why: string } {
  const samples = readWorkload(file);
  const today = localDay(now);
  const latest = samples.filter((s) => localDay(Date.parse(s.at)) === today).at(-1);
  if (!latest) return { factor: 1, why: 'no workload reading today' };
  const byDay = new Map<string, number>();
  for (const s of samples) {
    const at = Date.parse(s.at);
    if (now - at > 15 * DAY_MS || localDay(at) === today) continue;
    byDay.set(localDay(at), Math.max(byDay.get(localDay(at)) ?? 0, loadOf(s)));
  }
  const what = `${latest.open} open ticket(s), ${latest.inProgress} in progress, ${latest.reviews} review(s) asked`;
  if (byDay.size < 3) return { factor: 1, why: `${what}; usual load not known yet` };
  const usual = [...byDay.values()].reduce((a, b) => a + b, 0) / byDay.size;
  const factor = usual > 0 ? Math.min(FACTOR_MAX, Math.max(FACTOR_MIN, loadOf(latest) / usual)) : 1;
  return { factor, why: `${what}; usual load ${usual.toFixed(1)}` };
}

/** Reads the board and the review requests; appends a sample at most once an hour. Never throws. */
export async function recordWorkload(profile: ResolvedProfile, now = Date.now(), file = workloadFile()): Promise<void> {
  try {
    const last = readWorkload(file).at(-1);
    if (last && now - Date.parse(last.at) < RECORD_EVERY_MS) return;
    const client = new JiraClient(profile.config, profile.apiToken);
    const page = await client.searchIssues('assignee = currentUser() AND statusCategory != Done', { fields: ['status'], limit: 100 });
    const issues = page.issues as unknown as Array<{ fields?: { status?: { statusCategory?: { key?: string } } } }>;
    const inProgress = issues.filter((i) => i.fields?.status?.statusCategory?.key === 'indeterminate').length;
    let reviews = 0;
    try {
      const out = execFileSync('gh', ['search', 'prs', '--review-requested=@me', '--state=open', '--json', 'number', '--limit', '100'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 30_000,
      });
      reviews = (JSON.parse(out) as unknown[]).length;
    } catch {
      // gh missing or offline: the tickets alone.
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const sample: WorkloadSample = { at: new Date(now).toISOString(), open: issues.length, inProgress, reviews };
    appendFileSync(file, JSON.stringify(sample) + '\n');
  } catch {
    // Jira unreachable: the factor stays at its last reading.
  }
}
