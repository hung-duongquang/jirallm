// `jirallm slack:triage <folder>`: what `watch --tags --auto-handle` does with a tag it could not hand to
// a session by its ticket key (a screenshot only, no key in the text). A headless Claude reads the thread
// and its images, read-only, and says what it is; jirallm then acts on that, checking the ticket against
// the running sessions itself:
// - chat / FYI: kept in the inbox, marked as such, no session and no toast;
// - about a ticket a running session works on: handed to that session (it follows the thread);
// - a request nobody has: a Claude session opens on it (as "Handle in Claude" would) and a toast says so.
// When unsure, Claude answers "request": a session the user can close beats a request nobody saw.
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { follow } from './follows.js';
import { toast } from './prStatus.js';
import { SLACK_DIR, dismissThread, openHandleTerminal, reactedDismiss, readTags, runningOwners, updateTag } from './slackTags.js';
import { loadSlackAuth, SlackClient } from '../../lib/slack.js';

export type Verdict = { kind: 'chat' | 'ticket' | 'request'; key?: string; summary: string };

// No ticket keys of the user's sessions in this prompt: jirallm's prompt hook moves a ticket named in a
// prompt to that session (2026-12-09 a triage listing them all took every running session's tickets).
// The hooks are off for this run as well (JIRALLM_HEADLESS); jirallm checks the owners itself.
export function triagePrompt(threadFile: string, images: string[], team = false): string {
  if (team)
    return [
      `A message in a Slack channel I am in was posted to the whole channel (nobody tagged me), exported at ${threadFile}${images.length ? `, with images ${images.join(', ')}` : ''}.`,
      'Read the thread and every image (the Read tool shows images). Do nothing else: no other tool, no writes.',
      'Decide whether its first message asks something of each member, me included:',
      '- "request": it plainly asks every reader to do something (try a tool and give feedback, fill in a form or survey, vote, sign up, review something by a date), and my own replies in the thread do not show it done;',
      '- "chat": anything else: an announcement or FYI, a question that one person answering settles, an ask aimed at a role or person I am not, something already handled in the replies, and anything company-wide about HR, culture or social life (awards, nominations, votes, polls, celebrations, parties, competitions, gifts, events, well-being or engagement surveys), even when it asks everyone to take part: I handle those myself in Slack.',
      '- Only work counts as "request": my team\'s tools, code, process or product, where my input shapes the work.',
      'When unsure, answer "chat": I only want sessions for asks that are clearly mine too.',
      'Answer with one line of JSON only, no prose: {"kind":"chat|request","summary":"what is asked, max 15 words"}',
    ].join('\n');
  return [
    `A teammate tagged me in a Slack thread, exported at ${threadFile}${images.length ? `, with images ${images.join(', ')}` : ''}.`,
    'Read the thread and every image (the Read tool shows images). Do nothing else: no other tool, no writes.',
    'Decide what the newest message that tags me (or the newest messages, when they go on without tagging) is:',
    '- "chat": banter, thanks, an FYI that needs nothing from me;',
    '- "ticket": a question, finding or request about one specific Jira ticket (give its key; from the text, an image, a PR or branch name);',
    '- "request": something asked of me that is not tied to one ticket you can name.',
    'When unsure between chat and the others, answer "request".',
    'Answer with one line of JSON only, no prose: {"kind":"chat|ticket|request","key":"the ticket key, or omitted","summary":"what is asked, max 15 words"}',
  ].join('\n');
}

export function parseVerdict(out: string): Verdict | undefined {
  const json = /\{[^{}]*"kind"[^{}]*\}/.exec(out)?.[0];
  if (!json) return undefined;
  try {
    const v = JSON.parse(json) as Partial<Verdict>;
    if (v.kind !== 'chat' && v.kind !== 'ticket' && v.kind !== 'request') return undefined;
    const key = typeof v.key === 'string' && /^[A-Z][A-Z0-9]{1,9}-\d+$/.test(v.key) ? v.key : undefined;
    return { kind: v.kind, ...(key && { key }), summary: String(v.summary ?? '').slice(0, 160) };
  } catch {
    return undefined;
  }
}

export type Outcome = 'chat' | 'routed' | 'opened';

/**
 * The running session for a ticket Claude named: the only one working on it; with several, the one that
 * already follows this thread, else the one the user prompted last (`<id>.last`). Never a new session
 * when one already works on the ticket.
 */
export function pickOwner(key: string, dir: string, sessionsDir: string): { session: string; key: string } | undefined {
  const ids = [...(runningOwners(sessionsDir).get(key) ?? [])];
  if (ids.length <= 1) return ids[0] ? { session: ids[0], key } : undefined;
  const following = ids.filter((id) => {
    try {
      return readFileSync(path.join(sessionsDir, `${id}.follow`), 'utf8').toLowerCase().includes(`slack/${dir}`);
    } catch {
      return false;
    }
  });
  const lastPrompt = (id: string) => {
    try {
      return statSync(path.join(sessionsDir, `${id}.last`)).mtimeMs;
    } catch {
      return 0;
    }
  };
  const pool = following.length ? following : ids;
  return { session: pool.sort((a, b) => lastPrompt(b) - lastPrompt(a))[0]!, key };
}

/** Acts on a verdict for the tag in `dir`; returns what it did. */
export function applyVerdict(
  outputDir: string,
  dir: string,
  verdict: Verdict,
  deps: { sessionsDir?: string; open?: typeof openHandleTerminal; show?: typeof toast; now?: number } = {}
): Outcome {
  const sessionsDir = deps.sessionsDir ?? path.join(os.tmpdir(), 'jirallm-sessions');
  const show = deps.show ?? toast;
  const now = new Date(deps.now ?? Date.now()).toISOString();
  const tag = readTags(outputDir).tags.find((t) => t.dir === dir);
  const who = tag?.from ?? 'Someone';
  if (verdict.kind === 'chat') {
    updateTag(outputDir, dir, { triage: `FYI: ${verdict.summary}`, handledAt: now });
    return 'chat';
  }
  const owner = verdict.key ? pickOwner(verdict.key, dir, sessionsDir) : undefined;
  if (owner) {
    follow(owner.session, [`slack/${dir}`], sessionsDir);
    updateTag(outputDir, dir, { triage: verdict.summary, routedTo: owner, handledAt: now });
    show(`${who} tagged you → the ${owner.key} session has it`, [verdict.summary], tag?.url, tag?.url ? [{ label: 'Open in Slack', url: tag.url }] : []);
    return 'routed';
  }
  // One session per thread: a triage that runs again (a new reply, a new tag) never opens a second one.
  if (tag?.openedAt) {
    updateTag(outputDir, dir, { triage: verdict.summary, handledAt: now });
    return 'opened';
  }
  (deps.open ?? openHandleTerminal)(dir, outputDir);
  updateTag(outputDir, dir, { triage: verdict.summary, handledAt: now, openedAt: now });
  show(`${who} tagged you → Claude opened a session on it`, [`${verdict.key ? `${verdict.key}: ` : ''}${verdict.summary}`], tag?.url, tag?.url ? [{ label: 'Open in Slack', url: tag.url }] : []);
  return 'opened';
}

/** Runs the headless triage and acts on it. A failed or unclear answer opens a session (never dropped). */
/** Whether the user dismissed the thread (the toast's Dismiss, jirallm ui, `slack:dismiss`, or a :no_bell: reaction in Slack). */
async function dismissed(outputDir: string, dir: string, client?: Pick<SlackClient, 'call' | 'selfId'>): Promise<boolean> {
  const t = readTags(outputDir).tags.find((x) => x.dir === dir);
  if (!t) return false;
  if (t.dismissed || t.muted) return true;
  try {
    const c = client ?? new SlackClient(await loadSlackAuth());
    if (!(await reactedDismiss(c, t))) return false;
    dismissThread(outputDir, dir);
    return true;
  } catch {
    return false;
  }
}

export async function runSlackTriage(
  dir: string,
  opts: { outputDir?: string; grace?: string | number; sleep?: (ms: number) => Promise<void>; client?: Pick<SlackClient, 'call' | 'selfId'> } = {}
): Promise<Outcome | 'dismissed'> {
  if (!SLACK_DIR.test(dir)) throw new Error(`Not a Slack thread folder: ${dir}`);
  const outputDir = path.resolve(opts.outputDir ?? './jira-export');
  // --grace: the tag's toast offers Dismiss; the triage waits that long first, so a dismissed tag never opens a
  // session (2026-12-21: the user wanted to wave a tag off before any session took it on).
  const grace = Number(opts.grace ?? 0);
  if (grace > 0) await (opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(grace * 1000);
  if (await dismissed(outputDir, dir, opts.client)) {
    console.log(`${dir}: dismissed by the user, left alone`);
    return 'dismissed';
  }
  const folder = path.join(outputDir, 'slack', dir);
  const threadFile = path.join(folder, 'thread.md');
  if (!existsSync(threadFile)) throw new Error(`No exported thread at ${threadFile}.`);
  const images = readdirSync(folder).filter((f) => /\.(png|jpe?g|gif|webp)$/i.test(f)).map((f) => path.join(folder, f));
  const team = !!readTags(outputDir).tags.find((t) => t.dir === dir)?.team;
  const prompt = triagePrompt(threadFile, images, team);
  // The prompt goes in on stdin (`claude -p` reads it there): no shell, so no quoting of its quotes and newlines.
  const out = await new Promise<string>((resolve) => {
    const child = execFile(
      'claude',
      ['-p', '--allowedTools', 'Read', '--output-format', 'text'],
      { cwd: path.dirname(outputDir), timeout: 240_000, maxBuffer: 1 << 20, windowsHide: true, env: { ...process.env, JIRALLM_HEADLESS: '1' } },
      (_err, stdout) => resolve(String(stdout ?? ''))
    );
    child.stdin?.end(prompt);
  });
  // A team ask nobody could read stays an FYI (no session); a tag does not.
  const verdict = parseVerdict(out) ?? (team ? { kind: 'chat' as const, summary: 'a channel-wide message the triage could not read' } : { kind: 'request' as const, summary: 'could not read it automatically: have a look' });
  // Dismissed while the headless Claude read it.
  if (await dismissed(outputDir, dir, opts.client)) {
    console.log(`${dir}: dismissed by the user, left alone`);
    return 'dismissed';
  }
  const outcome = applyVerdict(outputDir, dir, verdict);
  console.log(`${dir}: ${outcome} (${verdict.kind}${verdict.key ? ` ${verdict.key}` : ''}: ${verdict.summary})`);
  return outcome;
}
