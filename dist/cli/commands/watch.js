import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { listOrgs, loadProfile } from '../../lib/config.js';
import { ConfluenceClient, exportConfluencePage } from '../../lib/confluence.js';
import { JiraExporter } from '../../lib/exporter.js';
import { writeFileAtomic } from '../../lib/safePath.js';
import { JiraClient, jiraMillis, latestCommentUpdate } from '../../lib/jiraClient.js';
import { exportSlackThread, hasSlackToken, isDirectMessage, lastEditOf, loadSlackAuth, parseSlackUrl, reactionEmoji, reactionKeys, SlackClient, threadFrontmatter } from '../../lib/slack.js';
import { isDayOff } from './dayOff.js';
import { isRunning } from './resume.js';
import { runChanges as actionRunChanges } from './runWatch.js';
import { involvedPrChanges } from './involvedPrs.js';
import { followedRepoPrs, followThreadLinks, REPO_PR_ITEM, repoPrChanges, splitByRepo } from './repoPrWatch.js';
import { belowChanges, followedBelow } from './slackBelow.js';
import { finishedItems, retireFollows } from './follows.js';
import { runningSessionKeys, slackMentionChanges } from './slackMentions.js';
import { checksSignature, defaultGh, describePrChange, fetchPrState, myOpenPrs, notifiedPrs, repoSlug, snapshotOf, toast } from './prStatus.js';
import { answeredInThreads, bumpTagsOnReplies, pendingTriage, reactionDismissals, readTags, slackTagChanges, updateTag } from './slackTags.js';
import { runOnBattery, TASK_NAME } from './watchTask.js';
import { dismissUri, extensionAvailable, focusUri, handleUri, installExtension, ticketHandleUri } from '../../lib/vscodeExtension.js';
import { tagHandlers } from './who.js';
/** `jirallm resume --last` once, this long after the watch started (sessions left closed by a reboot). */
const RESTORE_AFTER_MS = 3 * 60_000;
/**
 * Whether this boot's restore is due: 3 minutes after the machine started (the folder tasks go first), once per
 * boot. Each watch round can be its own process, so "3 minutes after the watch started" came true on every slow
 * round: 30 restores on 2026-12-25 for one boot. The boot it ran for is kept in `<outputDir>/.restored-boot`.
 */
export function restoreDue(outputDir, now = Date.now(), uptimeS = os.uptime()) {
    const boot = now - uptimeS * 1000;
    if (now - boot < RESTORE_AFTER_MS)
        return false;
    const file = path.join(outputDir, '.restored-boot');
    try {
        if (Math.abs(Date.parse(readFileSync(file, 'utf8').trim()) - boot) < 5 * 60_000)
            return false;
    }
    catch {
        // Never restored.
    }
    try {
        writeFileSync(file, new Date(boot).toISOString());
    }
    catch {
        return false;
    }
    return true;
}
const MINE_JQL = 'assignee = currentUser() AND statusCategory != Done';
const CHANGES_FILE = 'CHANGES.md';
/** Newest entry stamp any session has seen: the starting point of a session without its own marker. */
const SEEN_MARKER = '.changes.seen';
/** One marker per Claude Code session, so every open session hears about every change. */
const SESSION_SEEN_DIR = '.changes.seen.d';
/** ISO time of the last finished `watch` run, plus an error count (the status line shows whether the watcher is alive). */
export const WATCH_AT_MARKER = '.watch.at';
const SESSION_MARKER_DAYS = 30;
const PRS_FILE = '.prs.json';
const JIRA_MARKER = '.watch.jira-at';
const SLACK_MARKER = '.watch.slack-at';
/** Slack is checked at most this often by default (one conversations.replies call per thread). */
const SLACK_EVERY_DEFAULT = 5;
/** Threads quiet for longer than this are no longer checked; exporting one again picks it back up. */
export const SLACK_IDLE_DAYS = 14;
/** Reads `key: "value"` lines from a markdown file's frontmatter (top-level and one nested level). */
export function frontmatter(md) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
    const out = {};
    for (const line of match?.[1].split(/\r?\n/) ?? []) {
        const m = /^\s{0,2}([A-Za-z][\w-]*):\s*(.+)$/.exec(line);
        if (m)
            out[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
    }
    return out;
}
const toMillis = jiraMillis;
function localIssues(outputDir) {
    if (!existsSync(outputDir))
        return [];
    return readdirSync(outputDir, { withFileTypes: true }).flatMap((d) => {
        const file = path.join(outputDir, d.name, 'task.md');
        if (!d.isDirectory() || !existsSync(file))
            return [];
        const fm = frontmatter(readFileSync(file, 'utf-8'));
        if (!fm.key)
            return [];
        const commentCount = fm.commentCount === undefined ? undefined : Number(fm.commentCount);
        return [{ key: fm.key, updatedAt: fm.updatedAt, commentsUpdatedAt: fm.commentsUpdatedAt, commentCount }];
    });
}
function localPages(outputDir) {
    const root = path.join(outputDir, 'confluence');
    if (!existsSync(root))
        return [];
    return readdirSync(root, { withFileTypes: true }).flatMap((d) => {
        const file = path.join(root, d.name, 'page.md');
        if (!d.isDirectory() || !existsSync(file))
            return [];
        const fm = frontmatter(readFileSync(file, 'utf-8'));
        if (!fm.id || !fm.url)
            return [];
        return [{ id: fm.id, origin: new URL(fm.url).origin.toLowerCase(), version: Number(fm.version ?? 0), dir: d.name }];
    });
}
/**
 * Runs a JQL search; when it names issue keys that no longer exist (deleted, or no access),
 * Jira rejects the whole query, so those keys are dropped and the query retried.
 */
async function searchKeys(client, keys) {
    let remaining = keys;
    for (;;) {
        if (remaining.length === 0)
            return [];
        try {
            return await client.searchByJql(`key in (${remaining.join(',')})`, ['updated', 'comment']);
        }
        catch (err) {
            const bad = [...err.message.matchAll(/'([A-Z][A-Z0-9_]*-\d+)'/g)].map((m) => m[1].toUpperCase());
            const next = remaining.filter((k) => !bad.includes(k.toUpperCase()));
            if (next.length === remaining.length)
                throw err;
            remaining = next;
        }
    }
}
/** One line per changed frontmatter field plus the `##` sections whose text changed. */
export function describeChange(previous, current) {
    if (previous === null)
        return 'new';
    const before = frontmatter(previous);
    const after = frontmatter(current);
    const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter((k) => !['updatedAt', 'commentsUpdatedAt', 'commentCount'].includes(k) && before[k] !== after[k])
        .map((k) => `${k}: ${before[k] ?? '∅'} → ${after[k] ?? '∅'}`);
    const sections = (md) => {
        const map = new Map();
        for (const part of md.split(/^## /m).slice(1)) {
            const nl = part.indexOf('\n');
            map.set(part.slice(0, nl).trim(), part.slice(nl + 1));
        }
        return map;
    };
    const s1 = sections(previous);
    const s2 = sections(current);
    const comments = commentChange(before, after, current);
    // Comments live in "Comments", or in "History" next to status changes: when only comments moved,
    // say what happened to them instead of naming the section.
    const statusLines = (text = '') => text.split('\n').filter((l) => l.startsWith('[STATUS CHANGE]') || l.startsWith('[FIELD CHANGE]')).join('\n');
    const changed = [...new Set([...s1.keys(), ...s2.keys()])]
        .filter((k) => s1.get(k) !== s2.get(k))
        .filter((k) => !(comments && (k === 'Comments' || (k === 'History' && statusLines(s1.get(k)) === statusLines(s2.get(k))))))
        .map((k) => `${k} changed`);
    return [...fields, ...(comments ? [comments] : []), ...changed].join('; ') || 'no visible change';
}
/** "1 new comment (Ann)", "1 comment deleted" or "comment edited", from the export frontmatter; '' when comments did not move. */
function commentChange(before, after, current) {
    const n1 = Number(before.commentCount ?? NaN);
    const n2 = Number(after.commentCount ?? NaN);
    if (Number.isFinite(n1) && Number.isFinite(n2) && n2 !== n1) {
        if (n2 < n1)
            return `${n1 - n2} comment${n1 - n2 === 1 ? '' : 's'} deleted`;
        const authors = [...current.matchAll(/^\[COMMENT\] (.+?) — /gm)].slice(-(n2 - n1)).map((m) => m[1]);
        const by = [...new Set(authors)].join(', ');
        return `${n2 - n1} new comment${n2 - n1 === 1 ? '' : 's'}${by ? ` (${by})` : ''}`;
    }
    if (before.commentsUpdatedAt !== undefined && before.commentsUpdatedAt !== after.commentsUpdatedAt)
        return 'comment edited';
    return '';
}
/**
 * Jira does not move the issue's `updated` when a comment is edited or deleted, so compare the newest
 * comment timestamp (exports without `commentsUpdatedAt` fall back to `updatedAt`) and the comment count
 * (skipped for exports without `commentCount`) with what the export saw.
 */
export function commentsChangedSince(known, issue) {
    const field = issue.fields.comment;
    const comments = field?.comments ?? [];
    if (known.commentCount !== undefined && (field?.total ?? comments.length) !== known.commentCount)
        return true;
    const seen = Math.max(toMillis(known.commentsUpdatedAt) || 0, toMillis(known.updatedAt) || 0);
    return toMillis(latestCommentUpdate(comments)) > seen;
}
async function runOnce(profile, opts, outputDir) {
    const client = new JiraClient(profile.config, profile.apiToken);
    const local = localIssues(outputDir);
    const localByKey = new Map(local.map((i) => [i.key.toUpperCase(), i]));
    const stale = new Set();
    for (let i = 0; i < local.length; i += 100) {
        for (const issue of await searchKeys(client, local.slice(i, i + 100).map((l) => l.key))) {
            const known = localByKey.get(issue.key.toUpperCase());
            if (!known || toMillis(known.updatedAt) !== toMillis(issue.fields.updated))
                stale.add(issue.key);
            else if (commentsChangedSince(known, issue))
                stale.add(issue.key);
        }
    }
    const scopes = [opts.mine !== false ? MINE_JQL : undefined, opts.jql].filter((q) => Boolean(q));
    for (const jql of scopes) {
        for (const issue of await client.searchByJql(jql, ['updated'])) {
            if (!localByKey.has(issue.key.toUpperCase()))
                stale.add(issue.key);
        }
    }
    const lines = [];
    if (opts.dryRun) {
        lines.push(...[...stale].map((k) => `${k}: would re-export`));
    }
    else if (stale.size > 0) {
        const org = profile.org;
        const exporter = new JiraExporter(profile.config, profile.apiToken);
        const result = await exporter.exportIssues([...stale], {
            outputDir,
            includeSubtasks: org.includeSubtasks ?? true,
            fieldSelector: org.export?.fieldSelector,
            customFieldDefs: org.export?.customFieldDefs,
            confluenceSites: org.confluenceUrls,
            videoFrames: {
                enabled: org.videoFrames?.enabled !== false,
                fps: org.videoFrames?.fps ?? 5,
                maxFrames: org.videoFrames?.maxFrames ?? 10,
            },
            onIssueWritten: ({ key, previous, current, requested }) => {
                if (requested)
                    lines.push(`${key}: ${describeChange(previous, current)}`);
            },
        });
        for (const f of result.failed)
            lines.push(`${f.key}: export failed (${f.error.split('\n')[0]})`);
    }
    if (opts.pages !== false) {
        // The API token goes to these hosts, so only the Jira site and configured Confluence sites qualify.
        const allowed = new Set([profile.config.baseUrl, ...(profile.org.confluenceUrls ?? [])].map((u) => new URL(u).origin.toLowerCase()));
        const byOrigin = new Map();
        for (const p of localPages(outputDir)) {
            if (allowed.has(p.origin))
                byOrigin.set(p.origin, [...(byOrigin.get(p.origin) ?? []), p]);
        }
        for (const [origin, pages] of byOrigin) {
            const confluence = new ConfluenceClient(origin, profile.config.userEmail, profile.apiToken);
            const versions = await confluence.pageVersions(pages.map((p) => p.id));
            for (const p of pages) {
                const version = versions.get(p.id);
                if (version === undefined || version === p.version)
                    continue;
                if (opts.dryRun) {
                    lines.push(`confluence/${p.dir}: would re-export (v${p.version} → v${version})`);
                    continue;
                }
                const page = await exportConfluencePage(confluence, p.id, { outputDir });
                lines.push(`confluence/${p.dir}: "${page.title}" v${p.version} → v${version}`);
            }
        }
    }
    return lines;
}
export function runningSessionFollows(outputDir, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')) {
    const prs = new Set();
    const repoPrs = new Set();
    if (existsSync(sessionsDir)) {
        for (const f of readdirSync(sessionsDir)) {
            if (!f.endsWith('.follow') || !isRunning(f.slice(0, -'.follow'.length), sessionsDir))
                continue;
            for (const l of readFileSync(path.join(sessionsDir, f), 'utf8').split(/\r?\n/)) {
                const n = /^pr\/(\d+)$/.exec(l.trim())?.[1];
                if (n)
                    prs.add(Number(n));
                if (REPO_PR_ITEM.test(l.trim()))
                    repoPrs.add(l.trim());
            }
        }
    }
    return { keys: [...runningSessionKeys(outputDir, sessionsDir).keys()], prs: [...prs], repoPrs: [...repoPrs] };
}
/** Whether a session follows an item (`slack/<dir>`, `pr/12`, … in its .follow). */
export function followsItem(session, item, sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')) {
    try {
        const want = item.toLowerCase();
        return readFileSync(path.join(sessionsDir, `${session}.follow`), 'utf8').split(/\r?\n/).some((l) => l.trim().toLowerCase() === want);
    }
    catch {
        return false;
    }
}
/** Export folders (`<channel>-<ts>`) of the Slack threads running sessions follow (`slack/<dir>` in .follow). */
export function followedSlackThreads(sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')) {
    const dirs = new Set();
    if (!existsSync(sessionsDir))
        return dirs;
    for (const f of readdirSync(sessionsDir)) {
        if (!f.endsWith('.follow') || !isRunning(f.slice(0, -'.follow'.length), sessionsDir))
            continue;
        for (const l of readFileSync(path.join(sessionsDir, f), 'utf8').split(/\r?\n/)) {
            const dir = /^slack\/([\w-]+)$/i.exec(l.trim())?.[1];
            if (dir)
                dirs.add(dir.toLowerCase());
        }
    }
    return dirs;
}
/**
 * Open PRs of others that a running session works on: a PR it named, or one whose title or branch holds
 * one of its ticket keys (reviewing Trung's PR for ZOD-1 follows its CI and reviews like my own PRs).
 * Made only while sessions follow something: one light `gh pr list` (numbers, titles, branches), then
 * the checks of the matching PRs only. Asking for the checks of every open PR at once timed out at
 * GitHub (HTTP 504) once the repo had many open PRs.
 */
export function followedPrs(gh, cwd, follow, mine) {
    if (!follow.keys.length && !follow.prs.length)
        return [];
    const open = JSON.parse(gh(cwd, ['pr', 'list', '--state', 'open', '--json', 'number,title,headRefName', '--limit', '200']));
    return open
        .filter((p) => !mine.has(p.number))
        .filter((p) => follow.prs.includes(p.number) || follow.keys.some((k) => concerns(`${p.title} ${p.headRefName}`, [k])))
        .slice(0, MAX_FOLLOWED_PRS)
        .map((p) => {
        const pr = JSON.parse(gh(cwd, ['pr', 'view', String(p.number), '--json', 'headRefOid,statusCheckRollup']));
        return { number: p.number, sig: checksSignature(pr.headRefOid, pr.statusCheckRollup ?? []) };
    });
}
/** Others' PRs followed per run at most (each costs one `gh pr view`). */
const MAX_FOLLOWED_PRS = 15;
/** The useful part of a failed `gh` call: its last stderr line ("HTTP 504: …"), not "Command failed: gh …". */
function ghError(err) {
    const stderr = String(err?.stderr ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    return stderr || String(err instanceof Error ? err.message : err).split('\n')[0];
}
const PARK_DAYS = 14;
/** Ticket statuses past "a PR merged": no reminder to move the ticket on. */
const DONE_STATUS = /resolved|done|closed|released|gesloten|afgerond|opgeleverd/i;
/**
 * "; ZOD-1 is still In Review (last export): if this PR finishes it, offer to move it on" when a
 * merged PR's ticket has not moved past it yet, per its local export.
 */
export function mergedTicketHint(outputDir, key) {
    if (!key)
        return '';
    const file = path.join(outputDir, key.toLowerCase(), 'task.md');
    if (!existsSync(file))
        return '';
    const status = frontmatter(readFileSync(file, 'utf-8')).status;
    if (!status || DONE_STATUS.test(status))
        return '';
    return `; ${key} is still ${status} (last export): if this PR finishes it, offer to move the ticket on (the team's status after a merge, e.g. Resolved)`;
}
/** `owner/name` of the repo `watch --prs` checks, as its last run stored it. */
function prsRepo(outputDir) {
    try {
        return JSON.parse(readFileSync(path.join(outputDir, PRS_FILE), 'utf8')).meta?.repo;
    }
    catch {
        return undefined;
    }
}
/**
 * CI and review changes on my open PRs in the repo at `repo` since the last run (state in .prs.json):
 * new check failures, CI back to green, new reviews, review threads awaiting me, comments, merged/closed.
 * Cheap enough to run every minute: one `gh pr list` (checks of all my PRs) plus a notifications poll
 * that is a free 304 when nothing happened; a PR is only read in full when its checks changed or it
 * got a notification.
 */
export function prChanges(repo, outputDir, dryRun, gh = defaultGh, follow = runningSessionFollows(outputDir)) {
    const file = path.join(outputDir, PRS_FILE);
    // Unreadable (e.g. left empty by a run killed mid-write, such as by an upgrade): start over as a first
    // run, which reports only news, instead of failing every later watch run.
    const stored = readJsonFile(file);
    const state = stored && 'prs' in stored ? stored : { prs: (stored ?? {}) };
    const parkedAt = (p) => Date.parse(p.parkedAt ?? '') || 0;
    const parked = Object.fromEntries(Object.entries(state.parked ?? {}).filter(([, p]) => Date.now() - parkedAt(p) < PARK_DAYS * 86_400_000));
    const prev = state.prs;
    const cwd = path.resolve(repo);
    const firstLine = ghError;
    const changes = [];
    const next = {};
    // The last 100 finished PRs: enough for the follows of the sessions that named them to be dropped.
    const finished = Object.fromEntries(Object.entries(state.finished ?? {}).slice(-100));
    const startedAt = new Date().toISOString();
    let meta = state.meta ?? {};
    try {
        const slug = meta.repo ?? repoSlug(gh, cwd);
        const since = meta.checkedAt ? new Date(Date.parse(meta.checkedAt) - 120_000).toISOString() : undefined;
        const notified = notifiedPrs(gh, cwd, slug, meta.lastModified, since);
        const mine = myOpenPrs(gh, cwd);
        // A PR link into this repo (`pr/<owner>/<repo>/<n>`) is followed here; links to other repos in repoPrWatch.ts.
        const linked = splitByRepo(follow.repoPrs ?? [], slug).local;
        const all = { ...follow, prs: [...new Set([...follow.prs, ...linked])] };
        const mineSet = new Set(mine.map((p) => p.number));
        // Others' PRs failing (GitHub busy) must not stop my own: they keep their last state for this run.
        let followed = [];
        let followedFailed = false;
        try {
            followed = followedPrs(gh, cwd, all, mineSet);
        }
        catch (err) {
            followedFailed = true;
            changes.push({ line: `PRs followed by sessions: gh failed (${firstLine(err)})`, error: true });
        }
        for (const [n, old] of Object.entries(prev))
            if (followedFailed && !mineSet.has(Number(n)))
                next[n] = old;
        for (const { number: n, sig } of [...mine, ...followed]) {
            const wasParked = parked[n];
            delete parked[n];
            const old = prev[n] ?? (wasParked && (({ parkedAt: _, ...p }) => p)(wasParked));
            if (old && old.sig === sig && notified.prs && !notified.prs.includes(n)) {
                next[n] = old;
                continue;
            }
            try {
                const snap = { ...snapshotOf(fetchPrState(gh, cwd, String(n))), sig };
                next[n] = snap;
                const line = describePrChange(old, snap);
                if (line)
                    changes.push({ line, url: snap.url });
            }
            catch (err) {
                if (old)
                    next[n] = old;
                changes.push({ line: `PR #${n}: status check failed (${firstLine(err)})`, error: true });
            }
        }
        for (const [n, old] of Object.entries(prev)) {
            if (next[n])
                continue;
            let pr = 'closed';
            try {
                pr = JSON.parse(gh(cwd, ['pr', 'view', n, '--json', 'state'])).state.toLowerCase();
            }
            catch { /* keep "closed" */ }
            // Someone else's PR that no running session follows any more: still open, nothing to report; parked
            // so that a session following it again only hears what is new.
            if (pr === 'open') {
                parked[n] = { ...old, parkedAt: new Date().toISOString() };
                continue;
            }
            finished[n] = pr;
            changes.push({ line: `PR #${n}${old.key ? ` (${old.key})` : ''}: ${pr}${pr === 'merged' ? mergedTicketHint(outputDir, old.key) : ''}`, url: old.url });
        }
        meta = { repo: slug, repoPath: cwd, lastModified: notified.lastModified, checkedAt: startedAt };
    }
    catch (err) {
        return [{ line: `PRs: gh failed (${firstLine(err)})`, error: true }];
    }
    if (!dryRun) {
        mkdirSync(outputDir, { recursive: true });
        writeFileAtomic(file, JSON.stringify({ meta, prs: next, finished, parked }, null, 1));
    }
    return changes;
}
/**
 * A toast per new tag (at most 3 a round): "Handle in Claude" starts a session on it in VS Code
 * through the jirallm extension (when VS Code is there), "Open in Slack" opens the message.
 */
/**
 * `--for-me`: mentions become change lines (an assignment is one already: "assignee: … → you"), and
 * each item a toast (at most 3 a round). A ticket a running session follows was assigned by that
 * session (`jirallm start`) or is in hand: no toast. "Start in Claude" opens a session on a new ticket.
 */
async function forMeChanges(outputDir, profile) {
    const { forMeRound, forMeLine } = await import('./forMe.js');
    const { items, errors } = await forMeRound(outputDir, profile);
    const running = new Set([...runningSessionKeys(outputDir).keys()].map((k) => k.toUpperCase()));
    const fresh = items.filter((i) => !(i.kind === 'assigned' && i.key && running.has(i.key)));
    const changes = [
        ...fresh.filter((i) => i.kind !== 'assigned').map((i) => ({ line: forMeLine(i), url: i.url })),
        ...errors.map((e) => ({ line: `For you (mentions, assignments): check failed (${e})`, error: true })),
    ];
    if (process.platform !== 'win32' || !fresh.length)
        return changes;
    const workspace = path.dirname(path.resolve(outputDir));
    const vscode = fresh.some((i) => i.kind === 'assigned') && extensionAvailable() && !installExtension();
    const shown = fresh.slice(-3);
    for (const i of shown) {
        if (i.kind === 'assigned' && i.key) {
            toast(`Assigned to you: ${i.key}`, [i.title, i.text].filter(Boolean), i.url, [
                ...(vscode ? [{ label: 'Start in Claude', url: ticketHandleUri(i.key, workspace) }] : []),
                { label: 'Open in Jira', url: i.url },
            ]);
        }
        else if (i.kind === 'github') {
            toast(`${i.title} (${i.from})`, [i.text], i.url, [{ label: 'Open', url: i.url }]);
        }
        else {
            toast(`${i.from || 'Someone'} mentioned you${i.key ? ` on ${i.key}` : ''}`, [i.title, i.text].filter(Boolean), i.url, [{ label: 'Open', url: i.url }]);
        }
    }
    if (fresh.length > shown.length)
        toast(`jirallm: ${fresh.length - shown.length} more for you`, ['jirallm catchup lists them']);
    return changes;
}
/**
 * New or re-surfaced tags: a toast for each, except, with auto-handle, the ones no session took by their key:
 * those go to a background  (a headless Claude reads them; it toasts what it did, or nothing for chat).
 */
function surfaceTags(outputDir, tags, autoHandle) {
    // On a day off nothing is triaged: a tag still open is on the next workday (pendingTriage).
    if (!autoHandle || isDayOff())
        return toastTags(outputDir, tags);
    // A tag in a thread the user dismissed: a toast like any mention, but no session.
    toastTags(outputDir, tags.filter((t) => t.routedTo || t.muted));
    // Also recent tags nobody handled yet: one that came in while auto-handle was off (or just before it
    // was turned on, 2026-12-09) would otherwise wait for a click.
    // Not a thread a session was opened on: that one is the session's, triaged once.
    const fresh = tags.filter((x) => !x.routedTo && !x.openedAt && !x.muted);
    const pending = pendingTriage(readTags(outputDir).tags).filter((p) => !fresh.some((f) => f.dir === p.dir));
    // A new tag shows at once with Dismiss; its triage waits TAG_GRACE_S, so a dismissed one never opens a session.
    toastNewTags(outputDir, fresh);
    for (const t of [...fresh, ...pending]) {
        updateTag(outputDir, t.dir, { triagingAt: new Date().toISOString() });
        const grace = fresh.includes(t) ? ['--grace', String(TAG_GRACE_S)] : [];
        const child = spawn(process.execPath, [process.argv[1], 'slack:triage', t.dir, '--output-dir', path.resolve(outputDir), ...grace], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
    }
}
/** Seconds a new tag's triage waits for the toast's Dismiss before reading the thread. */
export const TAG_GRACE_S = 120;
/** With auto-handle: a toast per new tag, with Dismiss (no session takes it on) and Open in Slack. */
function toastNewTags(outputDir, tags) {
    if (!tags.length || process.platform !== 'win32')
        return;
    const workspace = path.dirname(path.resolve(outputDir));
    const vscode = extensionAvailable() && !installExtension();
    for (const t of tags.slice(-3)) {
        const title = t.repliedAt ? `${t.from} replied in ${t.where}, in a thread you were tagged in` : `${t.from} tagged you in ${t.where}`;
        toast(`${title} → Claude looks at it in ${TAG_GRACE_S / 60} min`, [t.text, "Not for Claude? Dismiss, or react :no_bell: to it in Slack"], t.url, [
            ...(vscode ? [{ label: 'Dismiss', url: dismissUri(t.dir, workspace) }] : []),
            { label: 'Open in Slack', url: t.url },
        ]);
    }
}
function toastTags(outputDir, tags) {
    if (!tags.length || process.platform !== 'win32')
        return;
    const workspace = path.dirname(path.resolve(outputDir));
    const vscode = extensionAvailable() && !installExtension();
    const shown = tags.slice(-3);
    // The session that has the thread already (follows it or works on its ticket, running or closed):
    // the toast names it and offers Go to session instead of a second session on the same thread.
    let handlers = {};
    try {
        handlers = tagHandlers(outputDir, shown.map((t) => t.dir));
    }
    catch {
        // Toasts without who has what.
    }
    for (const t of shown) {
        const title = t.repliedAt ? `${t.from} replied in ${t.where}, in a thread you were tagged in` : `${t.from} tagged you in ${t.where}`;
        const h = handlers[t.dir];
        const who = h ? `${h.title.replace(/\s+·\s+#[0-9a-f]{2,4}$/i, '').slice(0, 40)} #${h.id.slice(0, 4)}${h.running ? '' : ' (closed)'}` : '';
        toast(h ? `${title} → ${who} has it` : t.routedTo ? `${title} → the ${t.routedTo.key} session has it` : title, [t.text], t.url, [
            ...(vscode && h ? [{ label: 'Go to session', url: focusUri(h.id, workspace) }] : []),
            ...(vscode && !h && !t.routedTo ? [{ label: 'Handle in Claude', url: handleUri(t.dir, workspace) }] : []),
            { label: 'Open in Slack', url: t.url },
        ]);
    }
}
/** Threads with fewer messages than this are read whole by the watcher (one page of 200), so edits show. */
export const SLACK_WHOLE_THREAD_MAX = 190;
/** Sets one field under `slack:` in a thread.md's frontmatter (added after lastTs when missing). */
function setThreadField(file, key, value) {
    const text = readFileSync(file, 'utf8');
    const line = `  ${key}: ${JSON.stringify(value)}`;
    const re = new RegExp(`^ {2}${key}: .*$`, 'm');
    const next = re.test(text) ? text.replace(re, line) : text.replace(/^( {2}lastTs: .*)$/m, `$1\n${line}`);
    if (next !== text)
        writeFileSync(file, next);
}
/** "new reaction 👍 by Phuong Nguyen" from "ts|name|user" keys. */
async function reactionsLine(keys, slack) {
    const parts = [];
    for (const k of keys.slice(0, 5)) {
        const [, name, user] = k.split('|');
        let who = user;
        try {
            who = await slack.userName(who);
        }
        catch {
            // The id then.
        }
        parts.push(`${reactionEmoji(name)} by ${who}`);
    }
    const more = keys.length > 5 ? ` +${keys.length - 5} more` : '';
    return `new reaction${keys.length === 1 ? '' : 's'} ${parts.join(', ')}${more} (a 👍 on a question or proposal means agreed)`;
}
/**
 * New replies, edits, deletions and reactions in exported Slack threads (slack/<channel>-<ts>/thread.md) since
 * their export: one conversations.replies call per thread. Short threads come back whole and are
 * compared with the export (lastTs, lastEditTs, messages); long ones only for messages after lastTs.
 * A thread with new replies is exported again (which marks them as new). Threads without a reply for
 * SLACK_IDLE_DAYS are skipped; Slack rate limiting stops the round and the rest waits for the next.
 */
export async function slackChanges(outputDir, dryRun, client, now = Date.now(), only, 
/** Check every thread of `only` now (the monitor's hot checks, which pick what is due themselves). */
checkAll = false) {
    const root = path.join(outputDir, 'slack');
    if (!existsSync(root))
        return [];
    const threads = readdirSync(root, { withFileTypes: true }).flatMap((d) => {
        if (only && !only.has(d.name.toLowerCase()))
            return [];
        const file = path.join(root, d.name, 'thread.md');
        const ts = /-(\d{10})(\d{6})$/.exec(d.name);
        if (!d.isDirectory() || !ts || !existsSync(file))
            return [];
        const fm = threadFrontmatter(readFileSync(file, 'utf8'));
        if (!fm.url || !fm.lastTs || fm.gone)
            return [];
        if (now - Date.parse(fm.lastReplyAt ?? '') > SLACK_IDLE_DAYS * 86_400_000)
            return [];
        const count = Number(fm.messages);
        return [{
                dir: d.name, file, threadTs: `${ts[1]}.${ts[2]}`, url: fm.url, lastTs: fm.lastTs, lastEditTs: fm.lastEditTs, reactions: fm.reactions,
                count: count > 0 ? count : undefined, lastReplyAt: Date.parse(fm.lastReplyAt ?? '') || 0, dm: isDirectMessage(fm.channel),
            }];
    });
    if (threads.length === 0)
        return [];
    // Slack allows only so many conversations.replies calls a minute: a thread is checked as often as its
    // conversation is going on, the longest-unchecked first, and at most SLACK_CHECKS_PER_RUN per run.
    const checkedFile = path.join(outputDir, SLACK_CHECKED_FILE);
    const checked = readJsonFile(checkedFile) ?? {};
    const due = threads
        // A thread a running session follows (`only`) at least every 5 minutes: someone may be waiting on it.
        .filter((t) => checkAll || now - (checked[t.dir] ?? 0) >= Math.min(slackCheckInterval(now - t.lastReplyAt), only ? 5 * 60_000 : Infinity))
        .sort((a, b) => (checked[a.dir] ?? 0) - (checked[b.dir] ?? 0))
        .slice(0, SLACK_CHECKS_PER_RUN);
    if (due.length === 0)
        return [];
    const slack = client ?? new SlackClient(await loadSlackAuth());
    const changes = [];
    const markChecked = (dir) => {
        if (dryRun)
            return;
        // Re-read: the monitors' hot checks write it too.
        const latest = readJsonFile(checkedFile) ?? {};
        latest[dir] = now;
        for (const [k, v] of Object.entries(latest))
            if (now - v > SLACK_IDLE_DAYS * 86_400_000)
                delete latest[k];
        try {
            writeFileSync(checkedFile, JSON.stringify(latest));
        }
        catch {
            // Checked again next run.
        }
    };
    for (const t of due) {
        try {
            const { channel } = parseSlackUrl(t.url);
            // A thread that fits one page is read whole: Slack counts calls, not messages, so seeing edits and
            // deletions costs no extra call. A longer one only asks for what came after the export.
            // A 1:1 DM goes on as new messages, not thread replies (the export reads them as replies): its history
            // after the followed message; new replies in the followed message's own thread count as one.
            const whole = !t.dm && t.count !== undefined && t.count < SLACK_WHOLE_THREAD_MAX;
            const page = t.dm
                ? await slack.call('conversations.history', { channel, oldest: t.threadTs, inclusive: 'true', limit: '200' })
                : await slack.call('conversations.replies', whole
                    ? { channel, ts: t.threadTs, limit: '200' }
                    : { channel, ts: t.threadTs, oldest: t.lastTs, inclusive: 'false', limit: '50' });
            markChecked(t.dir);
            const messages = t.dm
                ? (page.messages ?? []).filter((m) => !/^(channel|group)_(join|leave)$/.test(m.subtype ?? '') && (Number(m.ts) > Number(t.lastTs) || (m.ts === t.threadTs && Number(m.latest_reply ?? 0) > Number(t.lastTs))))
                    .map((m) => (Number(m.ts) > Number(t.lastTs) ? m : { ...m, ts: m.latest_reply, user: '' }))
                : page.messages ?? [];
            const fresh = messages.filter((m) => Number(m.ts) > Number(t.lastTs)).length;
            let edited = 0;
            let deleted = 0;
            let reacted = [];
            if (whole && !page.has_more) {
                const known = messages.filter((m) => Number(m.ts) <= Number(t.lastTs));
                if (t.lastEditTs === undefined) {
                    // Exported before edits were tracked: what is there now is where it starts.
                    if (!dryRun)
                        setThreadField(t.file, 'lastEditTs', lastEditOf(known));
                }
                else {
                    edited = known.filter((m) => m.edited && !m.bot_id && Number(m.edited.ts) > Number(t.lastEditTs)).length;
                }
                deleted = Math.max(0, t.count - known.length);
                // A 👍 is often the only answer to a question: new reactions count like a reply.
                const current = reactionKeys(known);
                if (t.reactions === undefined) {
                    if (!dryRun)
                        setThreadField(t.file, 'reactions', current.join(' '));
                }
                else {
                    const before = new Set(t.reactions.split(' ').filter(Boolean));
                    reacted = current.filter((k) => !before.has(k));
                }
            }
            if (fresh === 0 && edited === 0 && deleted === 0 && reacted.length === 0)
                continue;
            if (dryRun) {
                changes.push({ line: `slack/${t.dir}: would re-export (${fresh ? 'new replies' : edited || deleted ? 'edited or deleted messages' : 'new reactions'})`, url: t.url });
                continue;
            }
            const exported = await exportSlackThread(t.url, { outputDir, client: slack });
            // The export moved the thread's lastTs: from here on the news must be reported whatever fails.
            // A rate limit on the look-ups below once dropped four replies without a line (2026-12-15).
            const n = fresh ? exported.newReplies || fresh : 0;
            const freshAuthors = messages.filter((m) => Number(m.ts) > Number(t.lastTs)).map((m) => m.user ?? '');
            const me = await slack.selfId().catch(() => '');
            const mine = ownRepliesOnly(me, { freshAuthors, reactions: reacted.length, edited, deleted });
            const reactions = reacted.length
                ? await reactionsLine(reacted, slack).catch(() => `${reacted.length} new reaction${reacted.length === 1 ? '' : 's'}`)
                : '';
            const what = [
                n ? `${n} new repl${n === 1 ? 'y' : 'ies'}` : '',
                edited ? `${edited} message${edited === 1 ? '' : 's'} edited` : '',
                deleted ? `${deleted} message${deleted === 1 ? '' : 's'} deleted` : '',
                reactions,
            ].filter(Boolean).join(', ');
            // The new replies themselves, so a session need not read the whole thread.md to know what was said.
            const said = n ? newMessagesQuote(readFileSync(t.file, 'utf8')) : '';
            changes.push({ line: `slack/${t.dir}: ${what}${mine ? MINE_MARK : ''} in "${exported.title}"${said ? `${SAID} ${said}` : ''}`, url: t.url });
        }
        catch (err) {
            const msg = String(err instanceof Error ? err.message : err).split('\n')[0];
            // Rate limited: the rest waits for the next run, longest-unchecked first, so nothing is lost and
            // a line per minute about it is only noise.
            if (/ratelimited|HTTP 429/.test(msg))
                break;
            // The thread's first message was deleted (or the thread is no longer visible): say so once and stop
            // checking it, instead of a failed check every run.
            if (/thread_not_found/.test(msg)) {
                if (!dryRun)
                    setThreadField(t.file, 'gone', new Date(now).toISOString());
                changes.push({ line: `slack/${t.dir}: the thread is gone from Slack (deleted?): no longer checked`, url: t.url });
                continue;
            }
            changes.push({ line: `slack/${t.dir}: check failed (${msg})`, error: true });
            if (/invalid_auth|not_authed|token_revoked/.test(msg))
                break;
        }
    }
    return changes;
}
/** In a Slack change line: everything new is the user's own (the monitor does not push it). */
export const MINE_MARK = ' (all by me)';
/**
 * True when a thread's news is only replies by the user (`me`), often a Claude draft the session already
 * knows: no session is woken for it (MINE_MARK), it comes with the next prompt. The user's own reaction
 * does wake it: a ✅ or ⏳ is a status the session acts on ("done", "on it"), and one went unseen until
 * the user said so.
 */
export function ownRepliesOnly(me, news) {
    return !!me && !news.edited && !news.deleted && !news.reactions && news.freshAuthors.length > 0 && news.freshAuthors.every((u) => u === me);
}
/** In a Slack change line: what follows quotes the new replies (not matched against ticket keys). */
export const SAID = ' — new:';
const QUOTE_MAX = 280;
const QUOTES_MAX = 3;
/** `Trang: "…" · Linh: "…"` from the messages an export marked "(new)", newest last; '' when none. */
export function newMessagesQuote(md) {
    const thread = md.split(/^# In the channel, outside the thread/m)[0];
    const quotes = [];
    for (const section of thread.split(/^## /m).slice(1)) {
        const [head = '', ...body] = section.split('\n');
        if (!/\(new\)\s*$/.test(head))
            continue;
        const author = head.split(' · ')[0].trim().split(' ')[0];
        const text = body
            .filter((l) => !/^!\[|^\s*$|^\[.*\]\(.*\)$/.test(l))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
        quotes.push(`${author}: "${text.length > QUOTE_MAX ? `${text.slice(0, QUOTE_MAX)}…` : text || '(attachment)'}"`);
    }
    const shown = quotes.slice(-QUOTES_MAX);
    return (quotes.length > shown.length ? `(+${quotes.length - shown.length} earlier) ` : '') + shown.join(' · ');
}
const SLACK_CHECKED_FILE = '.slack-checked.json';
/** conversations.replies calls one watch or hot run makes at most. */
export const SLACK_CHECKS_PER_RUN = 12;
/**
 * How long a thread goes unchecked, by how long ago its last reply was: a conversation going on now
 * every run, one from today every 5 minutes, this week's every 30, older ones (up to SLACK_IDLE_DAYS) hourly.
 */
export function slackCheckInterval(sinceReplyMs) {
    if (sinceReplyMs < 2 * 3600_000)
        return 0;
    if (sinceReplyMs < 86_400_000)
        return 5 * 60_000;
    if (sinceReplyMs < 3 * 86_400_000)
        return 30 * 60_000;
    return 60 * 60_000;
}
function readJsonFile(file) {
    try {
        return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
    }
    catch {
        return undefined;
    }
}
/** Path of the seen marker for a session (validated id), or of the shared one without a session. */
export function seenMarkerPath(outputDir, session) {
    if (!session)
        return path.join(outputDir, SEEN_MARKER);
    if (!/^[\w-]{1,100}$/.test(session))
        throw new Error('--session takes a Claude Code session id (letters, digits, - and _).');
    return path.join(outputDir, SESSION_SEEN_DIR, session);
}
/** The stamp a session has seen up to: its own marker, else the shared one (what earlier sessions saw). */
export function seenStamp(outputDir, session) {
    const files = session ? [seenMarkerPath(outputDir, session), seenMarkerPath(outputDir)] : [seenMarkerPath(outputDir)];
    for (const file of files) {
        if (existsSync(file))
            return readFileSync(file, 'utf-8').trim();
    }
    return '';
}
/** Marks `stamp` seen for the session, moves the shared marker forward, and clears session markers idle for 30 days. */
function markSeen(outputDir, stamp, session) {
    const shared = seenMarkerPath(outputDir);
    if (!existsSync(shared) || readFileSync(shared, 'utf-8').trim() < stamp)
        writeFileSync(shared, stamp);
    if (!session)
        return;
    const dir = path.join(outputDir, SESSION_SEEN_DIR);
    mkdirSync(dir, { recursive: true });
    writeFileSync(seenMarkerPath(outputDir, session), stamp);
    const cutoff = Date.now() - SESSION_MARKER_DAYS * 24 * 3600 * 1000;
    for (const f of readdirSync(dir)) {
        try {
            if (statSync(path.join(dir, f)).mtimeMs < cutoff)
                unlinkSync(path.join(dir, f));
        }
        catch {
            // Another session may be clearing too.
        }
    }
}
/** Number of change lines (latest state per item) the session has not seen yet; nothing is marked. */
export function unseenCount(outputDir, session) {
    const file = path.join(outputDir, CHANGES_FILE);
    if (!existsSync(file))
        return 0;
    const seen = seenStamp(outputDir, session);
    const items = new Set();
    for (const e of changeEntriesOf(file)) {
        if (e.stamp > seen)
            for (const l of e.lines)
                items.add(l.slice(2).split(':')[0]);
    }
    return items.size;
}
/**
 * Appends one `## <stamp>` entry to CHANGES.md, stamped when it is written and later than every entry
 * before it. Readers skip entries up to a marker stamp, so a stamp older than the one above it hides
 * its entry: a 6 s watch poll stamped at its start once landed below a `jirallm slack` entry written
 * meanwhile, and the monitor, already past that one, never pushed a reply on the session's ticket.
 */
export function appendChanges(outputDir, lines, now = new Date()) {
    const file = path.join(outputDir, CHANGES_FILE);
    mkdirSync(outputDir, { recursive: true });
    let stamp = now.toLocaleString('sv-SE').slice(0, 19);
    const last = lastStamp(file);
    if (last && stamp <= last) {
        const ms = new Date(last.replace(' ', 'T')).getTime();
        if (Number.isFinite(ms))
            stamp = new Date(ms + 1000).toLocaleString('sv-SE').slice(0, 19);
    }
    appendFileSync(file, `\n## ${stamp}\n\n${lines.map((l) => `- ${l}`).join('\n')}\n`);
    return stamp;
}
/** The stamp of the last CHANGES.md entry, read from its tail only. */
function lastStamp(file) {
    let fd;
    try {
        fd = openSync(file, 'r');
        const size = fstatSync(fd).size;
        const len = Math.min(size, 64 * 1024);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        const all = [...buf.toString('utf8').matchAll(/^## (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\s*$/gm)];
        return all.at(-1)?.[1];
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
/** Splits CHANGES.md into its `## <stamp>` entries, oldest first. */
/**
 * CHANGES.md parsed, cached by size and modification time: `jirallm ui` lists ~85 sessions every few seconds
 * and each read the whole file (680 KB on 2026-12-21), which kept the server too busy to answer.
 */
let changesCache;
export function changeEntriesOf(file) {
    const st = statSync(file);
    if (changesCache && changesCache.file === file && changesCache.size === st.size && changesCache.mtime === st.mtimeMs)
        return changesCache.entries;
    const entries = changeEntries(readFileSync(file, 'utf-8'));
    changesCache = { file, size: st.size, mtime: st.mtimeMs, entries };
    return entries;
}
export function changeEntries(md) {
    return md.split(/^## /m).slice(1).map((part) => {
        const [head, ...rest] = part.split(/\r?\n/);
        return { stamp: head.trim(), lines: rest.filter((l) => l.startsWith('- ')) };
    });
}
/** Lines a session already read itself (`<session>.read`: "<stamp>\t<line>"), so they are not handed to it again. */
const readByPath = (outputDir, session) => `${seenMarkerPath(outputDir, session)}.read`;
function readBySession(outputDir, session) {
    if (!session)
        return new Set();
    try {
        return new Set(readFileSync(readByPath(outputDir, session), 'utf-8').split(/\r?\n/).filter(Boolean));
    }
    catch {
        return new Set();
    }
}
/**
 * Appends one CHANGES.md entry as `watch` does, for a change found outside it (`jirallm slack <url>`
 * refreshing an export), so every other session following the item still hears about it. With
 * `readBy`, that session read the change itself: it is not handed to it again.
 */
export function logChanges(outputDir, lines, readBy, now = new Date()) {
    const stamp = appendChanges(outputDir, lines, now);
    if (readBy) {
        const file = readByPath(outputDir, readBy);
        mkdirSync(path.dirname(file), { recursive: true });
        appendFileSync(file, lines.map((l) => `${stamp}\t- ${l}\n`).join(''));
    }
    return stamp;
}
/**
 * Prints the logged changes, newest last, capped at `--max` lines. With `--unseen` only entries
 * after the last `--unseen` call are printed (nothing at all when there are none), so a
 * session-start hook adds context only when something moved. `--follow [seconds]` keeps going:
 * every N seconds (default 30) it prints what `watch` appended since, as `--unseen` does, so an
 * agent's background monitor (each stdout line is an event) hears about it mid-session.
 */
export async function runChanges(opts) {
    const outputDir = opts.outputDir ?? './jira-export';
    const max = opts.max === undefined ? 20 : Number(opts.max);
    if (!Number.isInteger(max) || max < 1)
        throw new Error('--max must be a positive integer.');
    const keys = opts.keys === undefined ? undefined : opts.keys.split(',').map((k) => k.trim().toUpperCase()).filter(Boolean);
    if ((keys || opts.pushOnly) && !opts.session)
        throw new Error('--keys and --push-only need --session.');
    const focus = keys || opts.pushOnly ? { keys: keys ?? [], pushOnly: opts.pushOnly } : undefined;
    if (opts.log) {
        console.log(deliveryLogReport(outputDir, opts.session, max));
        return;
    }
    const following = opts.follow !== undefined && opts.follow !== false;
    const via = opts.via ?? (following ? 'follow' : opts.pushOnly ? 'monitor' : 'cli');
    if (!following) {
        const unseen = !!opts.unseen || !!focus;
        const report = changesReport(outputDir, unseen, max, opts.session, focus);
        // Only reports that move a marker are deliveries; a plain `changes` listing is not.
        const out = unseen ? tagDelivery(outputDir, opts.session, via, report) : report;
        if (out)
            console.log(out);
        return;
    }
    const seconds = opts.follow === true ? 30 : Number(opts.follow);
    if (!(seconds >= 1))
        throw new Error('--follow takes a number of seconds.');
    for (;;) {
        const report = tagDelivery(outputDir, opts.session, via, changesReport(outputDir, true, max, opts.session, focus));
        if (report)
            console.log(report);
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    }
}
export const deliveryLogPath = (outputDir, session) => `${seenMarkerPath(outputDir, session)}.log`;
export const deliveryAckPath = (outputDir, session) => `${seenMarkerPath(outputDir, session)}.acked`;
const MAX_LOG_LINES = 200;
export const OTHER_ITEM = 'other tickets (names only)';
const MAX_TEXT = 4000;
const hhmm = (iso) => new Date(iso).toLocaleTimeString('sv-SE').slice(0, 5);
export function readDeliveries(outputDir, session) {
    const file = deliveryLogPath(outputDir, session);
    if (!existsSync(file))
        return [];
    return readFileSync(file, 'utf-8')
        .split('\n')
        .flatMap((l) => {
        try {
            return l.trim() ? [JSON.parse(l)] : [];
        }
        catch {
            return [];
        }
    });
}
/**
 * The session's read receipt (written by the plugin's PostToolUse/Stop hooks when Claude acted after a
 * delivery), with the first line of Claude's latest reply from `<id>.reply` (Stop hook) when there is one.
 */
export function readAck(outputDir, session) {
    let ack;
    try {
        ack = JSON.parse(readFileSync(deliveryAckPath(outputDir, session), 'utf-8'));
    }
    catch {
        return undefined;
    }
    try {
        const reply = JSON.parse(readFileSync(`${seenMarkerPath(outputDir, session)}.reply`, 'utf-8'));
        if (reply.text)
            ack.reply = reply.text;
    }
    catch {
        // No reply recorded yet (or a receipt from 0.30–0.32, which kept it inline).
    }
    return ack;
}
/** Names of the items a report lists ("ZOD-1", "PR #12 (ZOD-1)", "slack/…"); the "other changes" line counts as one. */
function reportItems(report) {
    const items = [];
    for (const line of report.split('\n')) {
        if (line.startsWith('- ') && !line.startsWith('- …'))
            items.push(line.slice(2).split(':')[0].trim());
        else if (line.startsWith('Other changes,'))
            items.push(OTHER_ITEM);
    }
    return [...new Set(items)];
}
/**
 * Logs a report handed to a session and prefixes it with "[jirallm delivery #N · via HH:MM]", so the
 * plugin's Stop hook can tell from the transcript which deliveries a finished Claude turn had in
 * context, and the status line can show "delivered → read". Without a session: the report as is.
 */
export function tagDelivery(outputDir, session, via, report, now = new Date()) {
    if (!report || !session)
        return report;
    const items = reportItems(report);
    // Only other tickets' names: nothing for this session to act on, so not worth tracking.
    if (items.every((i) => i === OTHER_ITEM))
        return report;
    const log = readDeliveries(outputDir, session);
    const n = (log[log.length - 1]?.n ?? 0) + 1;
    const entry = { n, at: now.toISOString(), via, items, text: report.slice(0, MAX_TEXT) };
    const file = deliveryLogPath(outputDir, session);
    mkdirSync(path.dirname(file), { recursive: true });
    if (log.length >= MAX_LOG_LINES)
        writeFileSync(file, [...log.slice(-MAX_LOG_LINES / 2), entry].map((d) => JSON.stringify(d)).join('\n') + '\n');
    else
        appendFileSync(file, JSON.stringify(entry) + '\n');
    return `[jirallm delivery #${n} · ${via} ${hhmm(entry.at)}]\n${report}`;
}
/** The most recently written session delivery log, for `changes --log` without `--session`. */
function newestLogSession(outputDir) {
    const dir = path.join(outputDir, SESSION_SEEN_DIR);
    if (!existsSync(dir))
        return undefined;
    return readdirSync(dir)
        .filter((f) => f.endsWith('.log'))
        .map((f) => ({ id: f.slice(0, -'.log'.length), at: statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.at - a.at)[0]?.id;
}
/** `changes --log`: what was handed to a session, when and how, and whether a Claude turn has read it. */
export function deliveryLogReport(outputDir, session, max) {
    const id = session ?? newestLogSession(outputDir);
    if (!id)
        return 'No deliveries logged yet (each session logs to jira-export/.changes.seen.d/<id>.log).';
    const log = readDeliveries(outputDir, id).slice(-max);
    if (!log.length)
        return `Session ${id}: nothing delivered yet.`;
    const ack = readAck(outputDir, id);
    const out = [`Deliveries to session ${id}${session ? '' : ' (most recent session)'}:`];
    for (const d of log) {
        const read = ack && ack.n >= d.n ? '✓ read' : '⏳ not read yet';
        out.push(`#${d.n} ${d.at.slice(0, 10)} ${hhmm(d.at)} via ${d.via}: ${d.items.join(', ') || '(empty)'} — ${read}`);
    }
    if (ack)
        out.push(`Read up to #${ack.n} at ${hhmm(ack.at)} (Claude acted after it reached its context)${ack.reply ? `; latest reply: "${ack.reply}"` : ''}`);
    return out.join('\n');
}
/**
 * For the status line: unseen changes to the session's tickets not handed to it yet (`waiting`),
 * and unseen changes to other tickets (`others`, which only arrive as one line of names).
 */
export function pendingCounts(outputDir, session, keys) {
    const file = path.join(outputDir, CHANGES_FILE);
    if (!existsSync(file))
        return { waiting: 0, others: 0 };
    const seen = seenStamp(outputDir, session);
    const pushed = session ? readStamp(pushedMarkerPath(outputDir, session)) : '';
    const read = readBySession(outputDir, session);
    const waiting = new Set();
    const others = new Set();
    for (const e of changeEntriesOf(file)) {
        if (e.stamp <= seen)
            continue;
        for (const l of e.lines) {
            if (read.has(`${e.stamp}\t${l}`))
                continue;
            const item = l.slice(2).split(':')[0];
            if (keys.length && concerns(l, keys)) {
                if (e.stamp > pushed)
                    waiting.add(item);
            }
            else
                others.add(item);
        }
    }
    return { waiting: waiting.size, others: others.size };
}
/** The change lines (without their "- " prefix) waiting for a session: about its items, not yet handed to it or read. */
export function waitingLines(outputDir, session, keys, since = '') {
    const file = path.join(outputDir, CHANGES_FILE);
    if (!keys.length || !existsSync(file))
        return [];
    const seen = seenStamp(outputDir, session);
    const pushed = readStamp(pushedMarkerPath(outputDir, session));
    const read = readBySession(outputDir, session);
    const out = [];
    for (const e of changeEntriesOf(file)) {
        if (e.stamp <= seen || e.stamp <= pushed || e.stamp < since)
            continue;
        for (const l of e.lines)
            if (!read.has(`${e.stamp}\t${l}`) && concerns(l, keys))
                out.push(l.slice(2));
    }
    return out;
}
/**
 * The compact change report (header, then one line per item with the latest state), or null when
 * there is nothing to show. With `unseen` only entries after the seen marker count, and the marker
 * moves past them: the session's own marker when `session` is given (so each Claude Code session
 * hears about every change, not only the first one to look), else the shared `.changes.seen`.
 */
export function changesReport(outputDir, unseen, max, session, focus) {
    if (focus && session)
        return focusedReport(outputDir, session, focus);
    const file = path.join(outputDir, CHANGES_FILE);
    if (!existsSync(file))
        return null;
    const seen = unseen ? seenStamp(outputDir, session) : '';
    if (unseen && session && !existsSync(seenMarkerPath(outputDir, session))) {
        // Pin the session's starting point now, or other sessions moving the shared marker would hide changes from it.
        mkdirSync(path.join(outputDir, SESSION_SEEN_DIR), { recursive: true });
        writeFileSync(seenMarkerPath(outputDir, session), seen);
    }
    const entries = changeEntriesOf(file).filter((e) => e.stamp > seen);
    if (entries.length === 0)
        return null;
    if (unseen)
        markSeen(outputDir, entries[entries.length - 1].stamp, session);
    // One line per item, latest state wins: a ticket that changed twice is listed once.
    const latest = new Map();
    for (const e of entries) {
        for (const l of e.lines) {
            const item = l.slice(2).split(':')[0];
            latest.delete(item);
            latest.set(item, `${l} (${e.stamp})`);
        }
    }
    const lines = [...latest.values()];
    const shown = lines.slice(-max);
    const header = unseen ? `Jira/Confluence/Slack/PR changes since ${seen || 'the start of the log'}` : 'Jira/Confluence/Slack/PR changes';
    const out = [`${header} (re-exported to ${outputDir}; diff task.md with .task.previous.md for details):`];
    if (shown.length < lines.length)
        out.push(`- … ${lines.length - shown.length} older line(s) in ${file}`);
    out.push(...shown);
    return out.join('\n');
}
const pushedMarkerPath = (outputDir, session) => `${seenMarkerPath(outputDir, session)}.pushed`;
const readStamp = (file) => (existsSync(file) ? readFileSync(file, 'utf-8').trim() : '');
/**
 * "ZOD-1, 2 Slack threads, its Confluence page": the session's tickets, and its followed Slack threads
 * ("slack/<channel>-<ts>") and Confluence pages ("confluence/<id>") counted.
 */
function followedNames(keys) {
    const isThread = (k) => k.toLowerCase().startsWith('slack/');
    const isPage = (k) => k.toLowerCase().startsWith('confluence/');
    const threads = keys.filter(isThread).length;
    const pages = keys.filter(isPage).length;
    const names = keys
        // "below/<dir>" goes with its "slack/<dir>" thread, counted there.
        .filter((k) => !isThread(k) && !isPage(k) && !/^(below|session)\//i.test(k))
        .map((k) => k.replace(/^pr\/(\d+)$/i, 'PR #$1').replace(/^pr\/[\w.-]+\/([\w.-]+)\/(\d+)$/i, '$1#$2').replace(/^run\/[\w.-]+\/[\w.-]+\/(\d+)$/i, 'run $1'));
    if (threads)
        names.push(threads === 1 ? 'its Slack thread' : `${threads} Slack threads`);
    if (pages)
        names.push(pages === 1 ? 'its Confluence page' : `${pages} Confluence pages`);
    return names.join(', ');
}
/** True when a change line names one of the keys (a ticket, its PR "(KEY)", a Slack thread title). */
export function concerns(full, keys) {
    // A ticket named in a quoted reply does not make the thread that ticket's.
    const line = full.split(SAID)[0];
    return keys.some((k) => {
        // A PR the session named ("pr/12") matches its change lines ("PR #12 (ZOD-1): …").
        const pr = /^pr\/(\d+)$/i.exec(k)?.[1];
        if (pr)
            return new RegExp(`PR #${pr}(?![0-9])`).test(line);
        // A PR link ("pr/o/r/12") matches "PR #12 (o/r, …): …", and "PR #12 (ZOD-1): …" of the watched repo.
        const linked = /^pr\/([\w.-]+\/[\w.-]+)\/(\d+)$/i.exec(k);
        if (linked) {
            const m = new RegExp(`PR #${linked[2]}(?![0-9])(?: \\(([\\w.-]+/[\\w.-]+)[,)])?`).exec(line);
            return !!m && (!m[1] || m[1].toLowerCase() === linked[1].toLowerCase());
        }
        // A followed Actions run ("run/o/r/12") matches "Run 12 (o/r …): …".
        const run = /^run\/[\w.-]+\/[\w.-]+\/(\d+)$/i.exec(k)?.[1];
        return run ? new RegExp(`Run ${run}(?![0-9])`).test(line) : new RegExp(`(^|[^A-Z0-9-])${k}(?![0-9])`, 'i').test(line);
    });
}
/** The text of the session's deliveries Claude acted on (its read receipt), to tell what it really got. */
function acknowledgedText(outputDir, session) {
    const acked = readAck(outputDir, session)?.n ?? 0;
    return readDeliveries(outputDir, session)
        .filter((d) => d.n <= acked)
        .map((d) => d.text)
        .join('\n');
}
/**
 * The change report for one Claude Code session, focused on its tickets. Changes to other tickets
 * do not interrupt it: the monitor (pushOnly) skips them, and a prompt or session start lists them
 * as one short line of names. Changes to its own tickets come in full, once.
 */
function focusedReport(outputDir, session, focus) {
    const file = path.join(outputDir, CHANGES_FILE);
    if (!existsSync(file))
        return null;
    const seen = seenStamp(outputDir, session);
    if (!existsSync(seenMarkerPath(outputDir, session))) {
        mkdirSync(path.join(outputDir, SESSION_SEEN_DIR), { recursive: true });
        writeFileSync(seenMarkerPath(outputDir, session), seen);
    }
    const pushedFile = pushedMarkerPath(outputDir, session);
    const pushed = readStamp(pushedFile);
    // A pinned project (`jirallm pin`) is no ticket work: the workspace's other tickets are not its business.
    const project = existsSync(path.join(os.tmpdir(), 'jirallm-sessions', `${session}.project`));
    const from = focus.pushOnly && pushed > seen ? pushed : seen;
    const entries = changeEntriesOf(file).filter((e) => e.stamp > from);
    if (entries.length === 0)
        return null;
    const last = entries[entries.length - 1].stamp;
    const read = readBySession(outputDir, session);
    const delivered = focus.pushOnly ? '' : acknowledgedText(outputDir, session);
    const mine = new Map();
    const others = new Map();
    for (const e of entries) {
        for (const l of e.lines) {
            // The session read this change itself (`jirallm slack <url>` in it): not handed to it again.
            if (read.has(`${e.stamp}\t${l}`))
                continue;
            const item = l.slice(2).split(':')[0];
            // The user's own Slack replies and reactions wake no session: they come with its next prompt. Except in a
            // thread the session follows: there the user often answers what the session asked (posted the text it
            // offered to draft), and the session did not hear of it (2026-12-21, #0c9b).
            if (focus.pushOnly && l.startsWith('- slack/') && l.split(SAID)[0].includes(`${MINE_MARK} in "`) && !followsItem(session, item))
                continue;
            if (concerns(l, focus.keys)) {
                // Already pushed by the monitor and read in the session: the prompt does not repeat it. The pushed
                // marker alone is not proof: it once moved past a PR push the session never got (VS Code closing
                // with the monitor's report unread), and the resumed session then skipped it.
                if (!focus.pushOnly && e.stamp <= pushed && delivered.includes(`${l} (${e.stamp})`))
                    continue;
                mine.delete(item);
                mine.set(item, `${l} (${e.stamp})`);
            }
            else if (!focus.pushOnly && !project) {
                others.delete(item);
                others.set(item, true);
            }
        }
    }
    if (focus.pushOnly) {
        mkdirSync(path.dirname(pushedFile), { recursive: true });
        writeFileSync(pushedFile, last);
    }
    else {
        markSeen(outputDir, last, session);
    }
    const out = [];
    if (mine.size)
        out.push(`Changes to this session's tickets (${followedNames(focus.keys)}; re-exported to ${outputDir}):`, ...mine.values());
    if (others.size) {
        const names = [...others.keys()].map((n) => n.startsWith('slack/') ? 'a Slack thread' : n.startsWith('confluence/') ? 'a Confluence page' : n.replace(/ \([^)]*\)$/, ''));
        const unique = [...new Set(names)];
        const shown = unique.slice(-8).join(', ') + (unique.length > 8 ? `, +${unique.length - 8} more` : '');
        out.push(`Other changes, not this session's tickets (only on request: \`jirallm changes\`): ${shown}`);
    }
    return out.length ? out.join('\n') : null;
}
/** Windows Task Scheduler entry running `jirallm watch` every N minutes from this directory, without a console window. */
function install(opts, outputDir) {
    const minutes = typeof opts.install === 'string' ? Number(opts.install) : 15;
    if (!Number.isInteger(minutes) || minutes < 1)
        throw new Error('--install takes a whole number of minutes.');
    const args = ['watch', '--output-dir', path.resolve(outputDir)];
    if (opts.org)
        args.push('--org', opts.org);
    if (opts.jql)
        args.push('--jql', opts.jql);
    if (opts.mine === false)
        args.push('--no-mine');
    if (opts.pages === false)
        args.push('--no-pages');
    if (opts.prs)
        args.push('--prs', path.resolve(opts.prs));
    if (opts.jiraEvery)
        args.push('--jira-every', opts.jiraEvery);
    if (opts.slack === false)
        args.push('--no-slack');
    if (opts.slackEvery)
        args.push('--slack-every', opts.slackEvery);
    if (opts.notify)
        args.push('--notify');
    if (opts.tags)
        args.push('--tags');
    if (opts.autoHandle)
        args.push('--auto-handle');
    if (opts.closedSessions)
        args.push('--closed-sessions');
    if (opts.autoClose)
        args.push('--auto-close');
    if (opts.autoReopen)
        args.push('--auto-reopen');
    if (opts.forMe)
        args.push('--for-me');
    args.push('--quiet');
    const quote = (s) => `"${s.replace(/"/g, '""')}"`;
    const script = path.resolve(outputDir, '.jirallm-watch.cmd');
    const log = path.resolve(outputDir, '.watch.log');
    if (process.platform !== 'win32') {
        console.log(`Add this line with \`crontab -e\`:\n*/${minutes} * * * * cd ${quote(process.cwd())} && ${quote(process.execPath)} ${quote(process.argv[1])} ${args.map(quote).join(' ')} >> ${quote(log)} 2>&1`);
        return;
    }
    mkdirSync(path.dirname(script), { recursive: true });
    writeFileSync(script, `@echo off\r\ncd /d ${quote(process.cwd())}\r\n${quote(process.execPath)} ${quote(process.argv[1])} ${args.map(quote).join(' ')} >> ${quote(log)} 2>&1\r\n`);
    execFileSync('schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', String(minutes), '/TN', TASK_NAME, '/TR', `conhost.exe --headless ${quote(script)}`], { stdio: 'inherit' });
    runOnBattery();
    console.log(`✓ "${TASK_NAME}" runs every ${minutes} min; changes go to ${path.join(outputDir, CHANGES_FILE)}, output to ${log}`);
}
/**
 * Re-exports what changed in Jira or Confluence since the local copy: exported tickets whose
 * `updated` moved, open tickets assigned to me (and `--jql` matches) not yet exported, and exported
 * Confluence pages with a newer version. Each change is printed and appended to CHANGES.md.
 */
export async function runWatch(opts) {
    if (opts.uninstall) {
        execFileSync('schtasks', ['/Delete', '/F', '/TN', TASK_NAME], { stdio: 'inherit' });
        return;
    }
    const orgs = listOrgs();
    const org = opts.org ?? (orgs.length === 1 ? orgs[0] : undefined);
    if (!org)
        throw new Error('Several organizations configured; pass --org.');
    const profile = await loadProfile({ org });
    const outputDir = opts.outputDir ?? profile.project.outputDir ?? './jira-export';
    if (opts.install) {
        install(opts, outputDir);
        return;
    }
    const every = opts.every === undefined ? undefined : Number(opts.every);
    if (every !== undefined && !(every > 0))
        throw new Error('--every takes a number of minutes.');
    const jiraEvery = opts.jiraEvery === undefined ? undefined : Number(opts.jiraEvery);
    if (jiraEvery !== undefined && !(jiraEvery > 0))
        throw new Error('--jira-every takes a number of minutes.');
    const slackEvery = opts.slackEvery === undefined ? SLACK_EVERY_DEFAULT : Number(opts.slackEvery);
    if (!(slackEvery > 0))
        throw new Error('--slack-every takes a number of minutes.');
    const watchSlack = opts.slack !== false && (await hasSlackToken());
    const jiraMarker = path.join(outputDir, JIRA_MARKER);
    const slackMarker = path.join(outputDir, SLACK_MARKER);
    for (;;) {
        const stamp = new Date().toLocaleString('sv-SE').slice(0, 19);
        const lastJira = existsSync(jiraMarker) ? Date.parse(readFileSync(jiraMarker, 'utf8').trim()) : NaN;
        const jiraDue = jiraEvery === undefined || !(Date.now() - lastJira < jiraEvery * 60_000 - 30_000);
        const changes = [];
        if (jiraDue) {
            const base = profile.config.baseUrl.replace(/\/$/, '');
            changes.push(...(await runOnce(profile, opts, outputDir)).map((line) => {
                const key = /^([A-Z][A-Z0-9]+-\d+):/.exec(line)?.[1];
                return { line, url: key ? `${base}/browse/${key}` : undefined };
            }));
            if (jiraEvery !== undefined && !opts.dryRun) {
                mkdirSync(outputDir, { recursive: true });
                writeFileSync(jiraMarker, new Date().toISOString());
            }
            if (opts.forMe && !opts.dryRun)
                changes.push(...(await forMeChanges(outputDir, profile)));
            // The day job's load (open tickets, reviews asked), for how much a pinned side project may use (usage.ts headroom).
            if (!opts.dryRun)
                await (await import('./workload.js')).recordWorkload(profile);
            // Spare room in the week (level ramp): prepare a waiting review in a session of its own (reviewPrep.ts).
            if (opts.autoReopen && !opts.dryRun && !isDayOff()) {
                const { reviewPrepRound, slackAskedPrs } = await import('./reviewPrep.js');
                const { prepLevel } = await import('./usage.js');
                let asked = new Set();
                try {
                    asked = await slackAskedPrs(new SlackClient(await loadSlackAuth()));
                }
                catch {
                    // No Slack: the plain order.
                }
                for (const l of reviewPrepRound(outputDir, { level: () => prepLevel(), asked }))
                    console.log(`${stamp} ${l}`);
            }
        }
        const lastSlack = existsSync(slackMarker) ? Date.parse(readFileSync(slackMarker, 'utf8').trim()) : NaN;
        if (watchSlack && !(Date.now() - lastSlack < slackEvery * 60_000 - 30_000)) {
            // Threads a running session follows first, at their 5-minute floor: a full round alone checks a thread as
            // often as its own talk goes, so with --slack-every 1 (every run a full round) a followed thread quiet for
            // three days was not checked for hours (2026-12-21: Trung's "merge đi" in #5b79's thread was never delivered).
            const followed = followedSlackThreads();
            const hot = followed.size ? await slackChanges(outputDir, opts.dryRun, undefined, Date.now(), followed) : [];
            const rest = (await slackChanges(outputDir, opts.dryRun)).filter((c) => !hot.some((h) => h.line === c.line));
            const replies = [...hot, ...rest];
            changes.push(...replies);
            // A reply (no new tag) in a thread the user was tagged in brings it back to the inbox.
            if (opts.tags && !opts.dryRun)
                surfaceTags(outputDir, bumpTagsOnReplies(outputDir, replies.map((c) => c.line)), opts.autoHandle);
            if (!opts.dryRun)
                answeredInThreads(replies.map((c) => c.line));
            // After the replies round: a thread it exports has no "new replies" to report twice.
            try {
                changes.push(...(await slackMentionChanges(outputDir, new SlackClient(await loadSlackAuth()), { dryRun: opts.dryRun })));
            }
            catch (err) {
                changes.push({ line: `slack mentions: check failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`, error: true });
            }
            // After the mentions: a tag in a thread a session now follows goes to that session instead.
            if (opts.tags) {
                try {
                    const client = new SlackClient(await loadSlackAuth());
                    // A :no_bell: reaction of the user's in Slack on a message that tags them: Dismiss, before any session takes it on.
                    if (!opts.dryRun) {
                        // Drafts sessions saved that the user has sent: their "it is in your Drafts" questions are done.
                        try {
                            const d = await import('./slackDraft.js');
                            const done = await d.settleSentDrafts(new d.SlackDrafts(client), undefined, async (session, info) => {
                                // The sent message, wherever the user sent it in that conversation: its thread is followed.
                                const norm = (s) => s.replace(/<[^>]*>/g, ' ').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
                                const want = norm(info.text);
                                if (!want)
                                    return;
                                const oldest = String(((info.at ?? Date.now() - 86_400_000) - 60_000) / 1000);
                                const found = await (await import('./slackSent.js')).findSentMessage(client, info.channel, want, oldest, norm);
                                if (!found)
                                    return;
                                const { runFollow } = await import('./follows.js');
                                await runFollow([`https://${info.workspace}.slack.com/archives/${info.channel}/p${found.replace('.', '')}`], { session, outputDir });
                            });
                            if (done.length && !opts.quiet)
                                console.log(`${stamp} sent draft(s): cleared the question of ${done.map((s) => '#' + s.slice(0, 4)).join(', ')}`);
                        }
                        catch {
                            // Next round (drafts need the browser token).
                        }
                        // A Windows Update restart waiting: tell the user so they can postpone it (the night's work stops).
                        try {
                            const { restartReminder } = await import('./restartWatch.js');
                            const say = restartReminder(outputDir);
                            if (say)
                                console.log(`${stamp} ${await (await import('./notify.js')).remindPhone(say)}`);
                        }
                        catch {
                            // Next round.
                        }
                        // The holiday free limit reset: a reminder to press it before it expires (or when a limit blocks).
                        try {
                            const { freeResetReminder } = await import('./usage.js');
                            const say = freeResetReminder(Date.now());
                            if (say) {
                                toast('Claude usage', [say], 'https://claude.ai/settings/usage', [{ label: 'Open', url: 'https://claude.ai/settings/usage' }]);
                                console.log(await (await import('./notify.js')).remindPhone(say));
                            }
                        }
                        catch {
                            // Next round.
                        }
                        // Phone reminders of questions no longer open (a missed `asks --done`) leave Slack's To-do list.
                        try {
                            const swept = await (await import('./notify.js')).sweepPhone(client);
                            if (swept.length && !opts.quiet)
                                console.log(`${stamp} completed ${swept.length} stale phone reminder(s) in Slack's To-do list`);
                        }
                        catch {
                            // Next round.
                        }
                        const waved = await reactionDismissals(outputDir, client);
                        if (waved.length && !opts.quiet)
                            console.log(`${stamp} dismissed by a :no_bell: reaction: ${waved.join(', ')}`);
                    }
                    const tags = await slackTagChanges(outputDir, client, { dryRun: opts.dryRun });
                    changes.push(...tags.filter((t) => !t.quiet));
                    if (!opts.dryRun)
                        surfaceTags(outputDir, tags.flatMap((t) => (t.tag ? [t.tag] : [])), opts.autoHandle);
                }
                catch (err) {
                    changes.push({ line: `slack tags: check failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`, error: true });
                }
            }
            if (!opts.dryRun) {
                mkdirSync(outputDir, { recursive: true });
                writeFileSync(slackMarker, new Date().toISOString());
            }
        }
        else if (watchSlack) {
            // Between full rounds, threads a running session follows are checked every run: a reply someone
            // is waiting on in a session should not wait for the next round (up to --slack-every minutes).
            const followed = followedSlackThreads();
            if (followed.size) {
                const found = await slackChanges(outputDir, opts.dryRun, undefined, Date.now(), followed);
                changes.push(...found);
                if (!opts.dryRun)
                    answeredInThreads(found.map((c) => c.line));
            }
        }
        if (watchSlack) {
            // "<link> and below": the channel after a followed message, every run while its conversation goes on.
            const below = followedBelow(undefined, outputDir);
            if (below.size)
                changes.push(...(await belowChanges(outputDir, opts.dryRun, new SlackClient(await loadSlackAuth()), below)));
        }
        // PR and run links posted later in a thread a session follows: the session follows them as well.
        if (!opts.dryRun)
            followThreadLinks(outputDir);
        if (opts.prs)
            changes.push(...prChanges(opts.prs, outputDir, opts.dryRun));
        // Actions runs a session follows (a deploy waiting for approval): only `gh api` calls, no repo needed.
        changes.push(...actionRunChanges(outputDir, opts.dryRun));
        // Public feeds a project follows (article comments, HN and Reddit posts, a GitHub repo): read by URL.
        try {
            const { feedChanges } = await import('./feedWatch.js');
            changes.push(...(await feedChanges(outputDir, opts.dryRun)));
        }
        catch (err) {
            changes.push({ line: `feeds: check failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`, error: true });
        }
        // PR links into other repos (an infra or deploy PR waiting for approval): read by URL, no checkout.
        const otherFollowed = splitByRepo(followedRepoPrs(), opts.prs ? prsRepo(outputDir) : undefined).other;
        changes.push(...repoPrChanges(outputDir, opts.dryRun, otherFollowed));
        // Every open PR of the org that involves me (my own in other repos, ones I commented on or reviewed),
        // whether or not a session follows it; what the two checks above read is left to them.
        const slug = opts.prs ? prsRepo(outputDir) : undefined;
        if (slug) {
            const local = Object.keys(readJsonFile(path.join(outputDir, PRS_FILE))?.prs ?? {}).map((n) => `pr/${slug.toLowerCase()}/${n}`);
            const skip = new Set([...local, ...otherFollowed.map((i) => i.toLowerCase())]);
            try {
                changes.push(...involvedPrChanges(outputDir, opts.dryRun, slug.split('/')[0], skip));
            }
            catch (err) {
                changes.push({ line: `PRs that involve you: check failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`, error: true });
            }
        }
        // Follows of finished PRs, runs and "below" windows end an hour after watch saw them finished.
        if (!opts.dryRun) {
            const retired = retireFollows(finishedItems(outputDir));
            if (retired.length && !opts.quiet)
                console.log(`${stamp} no longer followed (finished): ${retired.join(', ')}`);
        }
        const errors = changes.filter((c) => c.error);
        const real = changes.filter((c) => !c.error);
        if (errors.length)
            console.log(`${stamp} ${errors.map((c) => c.line).join('; ')}`);
        if (real.length === 0) {
            if (!opts.quiet)
                console.log(`${stamp} no changes`);
        }
        else {
            const lines = real.map((c) => c.line);
            console.log(`${stamp} ${lines.length} change(s):\n${lines.map((l) => `  ${l}`).join('\n')}`);
            if (!opts.dryRun) {
                appendChanges(outputDir, lines);
                if (opts.notify)
                    toast(lines.length === 1 ? 'jirallm' : `jirallm: ${lines.length} changes`, lines, real.find((c) => c.url)?.url);
            }
        }
        if (!opts.dryRun) {
            mkdirSync(outputDir, { recursive: true });
            writeFileSync(path.join(outputDir, WATCH_AT_MARKER), `${new Date().toISOString()}${errors.length ? ` ${errors.length} error(s)` : ''}`);
            // The laptop is on: one mark per round (at most every 4 min) for the overdrive plan's on/off pattern.
            (await import('./presence.js')).recordPresence();
        }
        // A project whose handoff got lost stands still: started again whatever the other options are.
        if (!opts.dryRun) {
            try {
                const { retryHandoffs } = await import('./handoff.js');
                for (const line of await retryHandoffs())
                    console.log(`${stamp} handoff: ${line}`);
            }
            catch (err) {
                console.log(`${stamp} handoff: retry failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`);
            }
        }
        // With --auto-reopen the watch reopens what needs action itself: no toasts about closed sessions for the user.
        if (opts.closedSessions && !opts.autoReopen && !opts.dryRun) {
            // Imported here: closedSessions builds on sessions.ts, which imports this module.
            try {
                const { notifyClosedSessions } = await import('./closedSessions.js');
                const told = notifyClosedSessions(outputDir);
                if (told.length)
                    console.log(`${stamp} told about closed sessions with news: ${told.map((n) => n.id.slice(0, 8)).join(', ')}`);
            }
            catch (err) {
                console.log(`${stamp} closed sessions: check failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`);
            }
        }
        if (opts.autoReopen && !opts.dryRun) {
            try {
                const { autoReopenSessions, nudgeIdleProjects } = await import('./autoReopen.js');
                // After a reboot the sessions open at the shutdown came back only through VS Code's folder-open tasks; when
                // VS Code did not open the folder, they stayed closed (2026-12-24 21:00: 13 of 20 left closed). A few minutes
                // after the watch starts (the folder tasks go first), `jirallm resume --last` runs once by itself.
                if (restoreDue(outputDir)) {
                    const { runResume } = await import('./resume.js');
                    const log = console.log;
                    console.log = (...a) => log(`${stamp} restore after start: ${a.join(' ')}`);
                    try {
                        await runResume(undefined, { last: true });
                    }
                    finally {
                        console.log = log;
                    }
                }
                for (const line of autoReopenSessions(outputDir))
                    console.log(`${stamp} auto-reopen: ${line}`);
                for (const line of nudgeIdleProjects(outputDir))
                    console.log(`${stamp} auto-reopen: ${line}`);
            }
            catch (err) {
                console.log(`${stamp} auto-reopen: failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`);
            }
        }
        if (opts.autoClose && !opts.dryRun) {
            try {
                const { autoCloseSessions } = await import('./autoClose.js');
                for (const line of autoCloseSessions(outputDir))
                    console.log(`${stamp} auto-close: ${line}`);
            }
            catch (err) {
                console.log(`${stamp} auto-close: failed (${String(err instanceof Error ? err.message : err).split('\n')[0]})`);
            }
        }
        if (every === undefined)
            return;
        await new Promise((resolve) => setTimeout(resolve, every * 60_000));
    }
}
//# sourceMappingURL=watch.js.map