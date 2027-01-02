#!/usr/bin/env node
// Local web UI for jirallm: export Jira issues (or a whole GitHub PR stack) and preview the
// resulting task.md files. Listens on 127.0.0.1 only and reuses the CLI's config + keychain.
//
// The same page is also published on GitHub Pages; there it calls this server on
// http://127.0.0.1:<port>, so each user's Jira token stays in their own OS keychain.
// Jira Cloud sends no CORS headers, so a browser page cannot call Jira directly.
//
//   jirallm ui [--port 4321] [--output-dir ./jira-export] [--repo owner/name] [--org name] [--open]
//   node ui/server.mjs (same options)

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** A Get back to work click waiting for the watch: later clicks share it instead of waiting again. */
let workInFlight;
import { unifiedDiff } from './diff.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const lib = await import(new URL('../dist/index.js', import.meta.url)).catch(() => {
  console.error('jirallm is not built yet. Run `pnpm build` (or `npx pnpm@10 run build`) first.');
  process.exit(1);
});
const { JiraExporter, loadProfile, listOrgs } = lib;
const execFileAsync = promisify(execFile);

/** Hosted copies of this page that may call the local server (besides the server itself). */
export const DEFAULT_ALLOWED_ORIGINS = ['https://hung-duongquang.github.io'];
/** The published copy of the page (gh-pages branch). */
const HOSTED_PAGE = 'https://hung-duongquang.github.io/jirallm/';

// Set by startUiServer().
const args = { repo: '', org: undefined };
let port = 4321;

// The session list for the GET endpoints, shared for a few seconds: every open page polls it (every 3 s on the
// sessions view) and a listing reads all transcripts, so overlapping polls kept the server busy for good
// (2026-12-21: 26 s for the page itself). Any POST clears it, so an action shows at once.
// 10 s since 2026-12-28: with 128 sessions a listing took 0.7 s, so every 4 s was a sixth of a core all day.
const SESSIONS_TTL_MS = 10_000;
const sessionsCache = new Map();
function cachedSessions(outputDir) {
  const hit = sessionsCache.get(outputDir);
  if (hit && Date.now() - hit.at < SESSIONS_TTL_MS) return hit.list;
  const list = lib.claudeSessions(outputDir);
  sessionsCache.set(outputDir, { at: Date.now(), list });
  return list;
}
let defaultOutputDir = resolve('./jira-export');
let allowedOrigins = new Set();

const ISSUE_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/;
const ISSUE_KEY_STRICT = /^[A-Z][A-Z0-9]+-\d+$/i;
/** The task.md a changed re-export replaced; hidden so it is not picked up as context. */
const PREVIOUS_FILE = '.task.previous.md';
/** The same for a Confluence page.md. */
const PREVIOUS_PAGE_FILE = '.page.previous.md';

// ---------- helpers ----------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  // Requiring JSON blocks cross-site form posts: a browser cannot send this type cross-origin
  // without a CORS preflight, which this server never approves.
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    throw new HttpError(415, 'Expected application/json');
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

function resolveOutputDir(dir) {
  return resolve(typeof dir === 'string' && dir.trim() ? dir.trim() : defaultOutputDir);
}

function taskDirFor(outputDir, key) {
  if (!ISSUE_KEY_STRICT.test(key ?? '')) throw new HttpError(400, `Not an issue key: ${key}`);
  const dir = resolve(outputDir, key.toLowerCase());
  if (!dir.startsWith(outputDir + sep)) throw new HttpError(400, 'Invalid path');
  return dir;
}

/** --org wins; otherwise the only configured org (loadProfile cannot infer one without a key). */
function defaultOrg() {
  if (args.org) return args.org;
  const orgs = listOrgs();
  return orgs.length === 1 ? orgs[0] : undefined;
}

let profilePromise;
function profile() {
  profilePromise ??= loadProfile({ org: defaultOrg() }).catch((err) => {
    profilePromise = undefined;
    throw new HttpError(500, `Could not load jirallm config: ${err.message}. Run \`jirallm init\`.`);
  });
  return profilePromise;
}

// ---------- PR stack resolution (GitHub CLI) ----------

async function gh(ghArgs) {
  try {
    const { stdout } = await execFileAsync('gh', ghArgs, { maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const msg = (err.stderr || err.message || '').toString().trim();
    throw new HttpError(502, `gh ${ghArgs.slice(0, 3).join(' ')} failed: ${msg}`);
  }
}

/** "Stacked on #2813 (ZOD-3602) ← #2812 (ZOD-3601) ← …" → [{pr, key}] from top to bottom. */
function parseStackedOn(body) {
  const line = (body ?? '').split('\n').find((l) => /stacked on/i.test(l));
  if (!line) return [];
  return [...line.matchAll(/#(\d+)(?:\s*\(([A-Z][A-Z0-9]+-\d+)\))?/g)].map((m) => ({
    pr: Number(m[1]),
    key: m[2],
  }));
}

async function resolveStack(prNumber, repo) {
  const repoArgs = repo ? ['--repo', repo] : [];
  const fields = 'number,title,headRefName,body,state,url';
  const start = JSON.parse(await gh(['pr', 'view', String(prNumber), ...repoArgs, '--json', fields]));

  // The PR only lists what is *below* it. Find the top of the stack: the PR whose
  // "Stacked on" line mentions this one and has the longest chain.
  const mentions = JSON.parse(
    await gh([
      'pr', 'list', ...repoArgs, '--state', 'all', '--limit', '50',
      '--search', `"#${prNumber}" in:body`, '--json', fields,
    ])
  );
  let top = start;
  let topChain = parseStackedOn(start.body);
  for (const pr of mentions) {
    const chain = parseStackedOn(pr.body);
    if (chain.some((c) => c.pr === prNumber) && chain.length > topChain.length) {
      top = pr;
      topChain = chain;
    }
  }

  const ordered = [...topChain].reverse(); // bottom of the stack first
  ordered.push({ pr: top.number, key: top.title.match(ISSUE_KEY)?.[0] });

  const known = new Map([start, top, ...mentions].map((pr) => [pr.number, pr]));
  const items = await Promise.all(
    ordered.map(async ({ pr, key }) => {
      let info = known.get(pr);
      if (!info) {
        info = JSON.parse(await gh(['pr', 'view', String(pr), ...repoArgs, '--json', fields]));
      }
      const issueKey =
        key ?? info.title.match(ISSUE_KEY)?.[0] ?? info.headRefName.match(ISSUE_KEY)?.[0] ?? null;
      return { pr, key: issueKey, title: info.title, state: info.state, url: info.url };
    })
  );
  return { top: top.number, items };
}

// ---------- export ----------

/** Running exports by id, so the page can stop one (POST /api/export/cancel). */
const runningExports = new Map();

async function exportIssues(body, res) {
  const keys = [...new Set((body.keys ?? []).map((k) => String(k).trim().toUpperCase()))].filter(
    (k) => ISSUE_KEY_STRICT.test(k)
  );
  if (keys.length === 0) throw new HttpError(400, 'No valid issue keys given');

  const { config, org, project, apiToken } = await profile();
  const outputDir = resolveOutputDir(body.outputDir);
  const o = body.options ?? {};
  const exporter = new JiraExporter(
    { baseUrl: config.baseUrl, userEmail: config.userEmail, projectKey: project.key },
    apiToken
  );
  const videoDefaults = org.videoFrames ?? {};

  // Stream one NDJSON line per issue so the page can show progress.
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
  const emit = (event) => {
    if (!res.destroyed) res.write(JSON.stringify(event) + '\n');
  };
  // Cancelling (from the page, or by dropping the request) finishes the issue in progress
  // and stops there; the stream still ends normally so the page sees the final state.
  const cancel = new AbortController();
  const runId = randomUUID();
  runningExports.set(runId, cancel);
  res.on('close', () => {
    if (!res.writableEnded) cancel.abort();
  });
  emit({ type: 'start', total: keys.length, outputDir, runId });

  const exportOptions = {
    outputDir,
    includeSubtasks: o.subtasks ?? org.includeSubtasks ?? true,
    includeParent: o.parent ?? false,
    includeLinked: o.linked ?? false,
    fieldSelector: org.export?.fieldSelector,
    customFieldDefs: org.export?.customFieldDefs,
    withHistory: o.fieldChanges ?? false,
    withStatusChanges: o.statusChanges ?? false,
    withComments: o.comments ?? true,
    withWorklog: o.worklog ?? false,
    withConfluence: o.confluence ?? true,
    confluenceSites: org.confluenceUrls,
    videoFrames: {
      enabled: (o.videoFrames ?? true) && videoDefaults.enabled !== false,
      fps: videoDefaults.fps ?? 5,
      maxFrames: videoDefaults.maxFrames ?? 10,
    },
    onIssueStart: (key, { via }) => emit({ type: 'progress', key, via }),
    // A re-export reports whether Jira had anything new; a changed one keeps the version it
    // replaced for the diff view. An unchanged re-export leaves that copy alone, so the last
    // real change stays viewable.
    onIssueWritten: async ({ key, path, previous, current, via, attachmentCount }) => {
      let status = 'new';
      if (previous !== null) {
        status = previous === current ? 'unchanged' : 'changed';
        if (status === 'changed') await writeFile(join(dirname(path), PREVIOUS_FILE), previous, 'utf8');
      }
      emit({ type: 'done', key, status, via, path, attachmentCount });
    },
    onIssueFailed: (key, { via, error }) => emit({ type: 'failed', key, via, error }),
    onConfluenceItem: (item) => emit({ type: 'confluence', ...item }),
    signal: cancel.signal,
  };
  try {
    const result = await exporter.exportIssues(keys, exportOptions);
    if (result.cancelled.length > 0) emit({ type: 'cancelled', keys: result.cancelled });
  } catch (err) {
    emit({ type: 'failed', error: err.message });
  } finally {
    runningExports.delete(runId);
  }
  emit({ type: 'end' });
  res.end();
}


// ---------- library (already exported issues) ----------

/**
 * Local notes next to task.md (context.md, how-to-test.md, …) — written by hand or by an agent,
 * shown in the preview without publishing them. task.md and the test report have their own views.
 */
async function listDocs(dir) {
  const names = await readdir(dir).catch(() => []);
  return names
    .filter((n) => n.endsWith('.md') && !n.startsWith('.') && n !== 'task.md' && n !== 'test-report.md')
    .sort();
}

async function listLibrary(outputDir) {
  if (!existsSync(outputDir)) return [];
  const entries = await readdir(outputDir, { withFileTypes: true });
  const items = await Promise.all(
    entries
      .filter((e) => e.isDirectory() && ISSUE_KEY_STRICT.test(e.name))
      .map(async (e) => {
        const file = join(outputDir, e.name, 'task.md');
        if (!existsSync(file)) return null;
        const previous = join(outputDir, e.name, PREVIOUS_FILE);
        const [text, info, previousInfo, docs] = await Promise.all([
          readFile(file, 'utf8'),
          stat(file),
          stat(previous).catch(() => null),
          listDocs(join(outputDir, e.name)),
        ]);
        return {
          key: e.name.toUpperCase(),
          title: text.match(/^# (.+)$/m)?.[1] ?? '',
          status: text.match(/^status: "?([^"\n]+)"?$/m)?.[1] ?? '',
          modified: info.mtime.toISOString(),
          size: info.size,
          // When the last real change was exported (the earlier version was saved then).
          changedAt: previousInfo ? previousInfo.mtime.toISOString() : null,
          docs,
        };
      })
  );
  const tickets = items.filter(Boolean).map((it) => ({ kind: 'ticket', ...it }));
  const [pages, threads, spPages] = await Promise.all([listItems(outputDir, 'page'), listItems(outputDir, 'slack'), listItems(outputDir, 'sharepoint')]);
  return [...tickets, ...pages, ...threads, ...spPages].sort((a, b) => b.modified.localeCompare(a.modified));
}

// ---------- Confluence pages and Slack threads (exported next to the tickets) ----------

/** Folder below the output dir and the markdown file of each non-ticket kind. */
const ITEM_KINDS = {
  page: { folder: 'confluence', file: 'page.md' },
  slack: { folder: 'slack', file: 'thread.md' },
  sharepoint: { folder: 'sharepoint', file: 'page.md' },
};
/** Kinds that keep the previous copy as .page.previous.md (so they have a diff). */
const PAGE_KINDS = new Set(['page', 'sharepoint']);

function itemDirFor(outputDir, kind, id) {
  const spec = ITEM_KINDS[kind];
  if (!spec) throw new HttpError(400, `Unknown kind: ${kind}`);
  if (!/^[\w.-]+$/.test(id ?? '') || id.startsWith('.')) throw new HttpError(400, `Invalid id: ${id}`);
  return { dir: join(outputDir, spec.folder, id), file: spec.file };
}

/** `name: value` lines of the frontmatter's one nested block (confluence: / slack:). */
function frontmatterFields(text) {
  const block = text.replace(/\r/g, '').match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
  const fields = {};
  for (const m of block.matchAll(/^\s+(\w+):\s*(.*)$/gm)) {
    try { fields[m[1]] = JSON.parse(m[2]); } catch { fields[m[1]] = m[2]; }
  }
  return fields;
}

async function listItems(outputDir, kind) {
  const { folder, file } = ITEM_KINDS[kind];
  const root = join(outputDir, folder);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const items = await Promise.all(
    entries.filter((e) => e.isDirectory()).map(async (e) => {
      const path = join(root, e.name, file);
      const [text, info, previousInfo] = await Promise.all([
        readFile(path, 'utf8').catch(() => null),
        stat(path).catch(() => null),
        PAGE_KINDS.has(kind) ? stat(join(root, e.name, PREVIOUS_PAGE_FILE)).catch(() => null) : null,
      ]);
      if (text === null) return null;
      const f = frontmatterFields(text);
      return {
        kind,
        id: e.name,
        key: kind === 'page' ? 'Confluence' : kind === 'sharepoint' ? `SharePoint${f.site ? ` ${f.site}` : ''}` : `Slack${f.channel ? ` #${f.channel}` : ''}`,
        title: f.title ?? text.match(/^# (.+)$/m)?.[1] ?? e.name,
        status: kind === 'slack' && f.messages ? `${f.messages} message${f.messages === 1 ? '' : 's'}` : f.version ? `v${f.version}` : '',
        url: f.url ?? '',
        modified: info.mtime.toISOString(),
        size: info.size,
        // A page: when an update last changed it (the earlier copy was kept then). A thread: when
        // an update last brought new replies.
        changedAt: previousInfo ? previousInfo.mtime.toISOString() : f.newRepliesAt ?? null,
        newReplies: Number(f.newReplies) || 0,
        docs: [],
      };
    })
  );
  return items.filter(Boolean);
}

const FILE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf', json: 'application/json', txt: 'text/plain; charset=utf-8' };

/** Exports one pasted Slack, Confluence or SharePoint link into the output dir. */
async function exportLink(body) {
  const url = String(body.url ?? '').trim();
  const outputDir = resolveOutputDir(body.dir);
  if (/^https:\/\/[\w-]+\.slack\.com\/(archives|files)\//i.test(url)) {
    const t = await lib.exportSlackThread(url, { outputDir });
    const detail = `${t.messageCount} message(s)${t.newReplies ? `, ${t.newReplies} new` : ''}${t.fileCount ? `, ${t.fileCount} file(s)` : ''}`;
    return { kind: 'slack', id: t.dirName, title: t.title, detail, warnings: t.fileErrors };
  }
  if (/^https:\/\/[\w-]+\.sharepoint\.com\//i.test(url)) {
    const p = await lib.exportSharePointPage(url, { outputDir });
    return { kind: 'sharepoint', id: basename(p.dir), title: p.title, detail: `${p.changed ? 'updated' : 'unchanged'}${p.imageCount ? `, ${p.imageCount} image(s)` : ''}`, warnings: p.imageErrors };
  }
  if (/\/wiki\//.test(url)) {
    const p = await lib.exportConfluencePageByUrl(url, { org: defaultOrg(), outputDir });
    return { kind: 'page', id: p.dirName, title: p.title, detail: `${p.status}${p.attachmentCount ? `, ${p.attachmentCount} attachment(s)` : ''}`, warnings: [] };
  }
  throw new HttpError(400, `Not a Slack message, Confluence page or SharePoint page link: ${url}`);
}

/** A session `jirallm ui` lists for this workspace (so only ids it showed can be resumed or changed). */
function knownSession(outputDir, id) {
  const session = typeof id === 'string' ? lib.claudeSessions(outputDir).find((s) => s.id === id) : undefined;
  if (!session) throw new HttpError(404, 'No such Claude session in this workspace');
  return session;
}

function openInExplorer(target) {
  const [cmd, cmdArgs] =
    process.platform === 'win32'
      ? ['explorer.exe', [target]]
      : process.platform === 'darwin'
        ? ['open', [target]]
        : ['xdg-open', [target]];
  spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' }).unref();
}

// ---------- server ----------


/**
 * Cross-origin calls are only accepted from the hosted page(s). Preflights answer Chrome's
 * Private/Local Network Access check too, which a public https page needs to reach 127.0.0.1.
 * Requests from any other origin are refused before they do anything.
 */
function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!allowedOrigins.has(origin)) return false;
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('vary', 'Origin');
  return true;
}

async function handle(req, res) {
  try {
    // Reject requests for any other Host name (DNS-rebinding protection).
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    if (!allowedHosts.has(req.headers.host ?? '')) throw new HttpError(403, 'Forbidden host');
    if (!applyCors(req, res)) throw new HttpError(403, `Origin not allowed: ${req.headers.origin}`);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-private-network': 'true',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
    const route = `${req.method} ${url.pathname}`;
    if (req.method === 'POST') sessionsCache.clear();

    switch (route) {
      case 'GET /':
      case 'GET /index.html': {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(await readFile(join(here, 'index.html')));
        return;
      }
      case 'GET /api/info': {
        const { config, org, project } = await profile();
        sendJson(res, 200, {
          org: org.name,
          project: project.key,
          baseUrl: config.baseUrl,
          userEmail: config.userEmail,
          outputDir: defaultOutputDir,
          repo: args.repo,
          includeSubtasks: org.includeSubtasks ?? true,
        });
        return;
      }
      case 'POST /api/stack': {
        const body = await readJsonBody(req);
        const pr = Number(String(body.pr ?? '').replace('#', ''));
        if (!Number.isInteger(pr) || pr <= 0) throw new HttpError(400, 'Enter a PR number');
        const repo = String(body.repo ?? '').trim();
        if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new HttpError(400, 'Repo must be owner/name');
        sendJson(res, 200, await resolveStack(pr, repo));
        return;
      }
      case 'POST /api/export': {
        await exportIssues(await readJsonBody(req), res);
        return;
      }
      case 'POST /api/export/cancel': {
        const run = runningExports.get(String((await readJsonBody(req)).runId ?? ''));
        if (!run) throw new HttpError(404, 'That export is no longer running');
        run.abort();
        sendJson(res, 200, { ok: true });
        return;
      }
      case 'GET /api/sessions': {
        // Claude Code sessions and the jirallm changes handed to each (read receipts from the plugin's Stop hook).
        sendJson(res, 200, cachedSessions(resolveOutputDir(url.searchParams.get('dir'))));
        return;
      }
      case 'GET /api/slack-tags': {
        // Slack messages that tagged the user, as `jirallm watch` found them (newest first, not dismissed).
        // Each with `handler`: the session that has the thread (follows it or works on its ticket), so the
        // ui says who handles it and offers Go to session before a second session is started on it.
        const outputDir = resolveOutputDir(url.searchParams.get('dir'));
        const tags = lib.readTags(outputDir).tags.filter((t) => !t.dismissed);
        let handlers = {};
        try {
          handlers = lib.tagHandlers(outputDir, tags.slice(0, 10).map((t) => t.dir));
        } catch {
          // The list without who has what.
        }
        sendJson(res, 200, tags.map((t) => (handlers[t.dir] ? { ...t, handler: handlers[t.dir] } : t)));
        return;
      }
      case 'POST /api/slack-tags/handle': {
        // A new Claude session on the thread (`jirallm slack:handle <dir>`), in VS Code when it is there.
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        if (!lib.readTags(outputDir).tags.some((t) => t.dir === body.tag)) throw new HttpError(404, 'No such Slack tag');
        sendJson(res, 200, { ok: true, ...lib.openHandleTerminal(body.tag, outputDir) });
        return;
      }
      case 'POST /api/slack-tags/dismiss': {
        const body = await readJsonBody(req);
        // Done with the thread: no session follows it or is opened on a later tag in it (slackTags.ts dismissThread).
        if (!lib.readTags(resolveOutputDir(body.dir)).tags.some((t) => t.dir === body.tag)) throw new HttpError(404, 'No such Slack tag');
        sendJson(res, 200, { ok: true, ...lib.dismissThread(resolveOutputDir(body.dir), body.tag) });
        return;
      }
      case 'POST /api/sessions/reopen': {
        // Whether `jirallm resume` (and the workspace's VS Code folder-open tasks) bring this session back after a reboot.
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        const session = knownSession(outputDir, body.id);
        if (body.reopen) {
          if (!lib.markOpen(session.id)) throw new HttpError(404, 'This session has no start record to reopen it from');
        } else {
          lib.forget(session.id);
        }
        const tasks = lib.refreshVsCodeTasks(dirname(outputDir));
        sendJson(res, 200, { ok: true, ...(tasks.error && { warning: tasks.error }) });
        return;
      }
      case 'POST /api/sessions/delete': {
        // Hides a session from this view; its records stay, so a later /resume carries on as from here.
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        const session = knownSession(outputDir, body.id);
        if (session.running) throw new HttpError(409, 'This session is running: end it (/exit) before deleting it');
        const removed = lib.removeSession(session.id, outputDir);
        const tasks = lib.refreshVsCodeTasks(dirname(outputDir));
        sendJson(res, 200, { ok: true, removed, ...(tasks.error && { warning: tasks.error }) });
        return;
      }
      case 'POST /api/sessions/pin': {
        // Pins a long-running project session (or unpins it): auto-close leaves it, Get back to work brings it back for its to-do.
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        const session = knownSession(outputDir, body.id);
        sendJson(res, 200, { ok: true, project: lib.pinSession(session.id, body.on !== false) });
        return;
      }
      case 'GET /api/sessions/work': {
        // "Get back to work": the few closed sessions worth opening now, ranked (smartResume.ts).
        const outputDir = resolveOutputDir(url.searchParams.get('dir'));
        lib.kickStaleWatch(outputDir); // A watch stuck since a sleep: started again, the count follows.
        sendJson(res, 200, lib.workQueue(outputDir, cachedSessions(outputDir)));
        return;
      }
      case 'POST /api/sessions/work': {
        // Opens them, best first, spaced out; a session opened for news starts with a prompt to handle it.
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        // Right after a sleep or reboot the watch has not run yet (or Task Scheduler is stuck): the queue would be
        // the evening's (2026-12-16: one session, no overnight news). Start it, and wait for its round, 45 s at most:
        // a round with GitHub timing out took minutes, each click waited 3 minutes again, and the user pressed it four
        // times (2026-12-25). Clicks while one waits share it; news the round finds later reopens its session by
        // itself (auto-reopen).
        workInFlight ??= (async () => {
          const asked = Date.now();
          let waited = false;
          if (asked - (lib.lastWatchRun(outputDir) || 0) >= lib.WATCH_STALE_MS) {
            lib.kickStaleWatch(outputDir, asked);
            waited = true;
            while (Date.now() - asked < 45_000 && !(lib.lastWatchRun(outputDir) > asked)) await new Promise((r) => setTimeout(r, 2000));
          }
          return { caughtUp: !waited || lib.lastWatchRun(outputDir) > asked };
        })().finally(() => { workInFlight = undefined; });
        const { caughtUp } = await workInFlight;
        const due = lib.workQueue(outputDir, lib.claudeSessions(outputDir));
        due.forEach((w, i) =>
          setTimeout(() => {
            try {
              if (lib.isRunning(w.id)) return;
              if (w.wake) lib.markWake(w.id);
              lib.openInTerminal(w.id, w.title || w.id.slice(0, 8));
            } catch {
              // One session failing does not stop the others.
            }
          }, i * 1500)
        );
        sendJson(res, 200, { ok: true, opened: due.length, caughtUp, titles: due.map((w) => w.title || w.id.slice(0, 8)) });
        return;
      }
      case 'POST /api/sessions/resume-all': {
        // The sessions open at the last shutdown (VS Code closed, a reboot), oldest first, spaced out so VS
        // Code takes the links in order. Those active since this boot (they may still be open) only with includeMaybe.
        const body = await readJsonBody(req);
        const list = lib.claudeSessions(resolveOutputDir(body.dir));
        // Only what needs you or is in progress (the triage), unless body.all: news for the others brings them back.
        // A pinned project comes back even when idle: its timers stopped with it.
        const keep = (s) => body.all || s.project || !s.triage || s.triage.verdict === 'act' || s.triage.verdict === 'working';
        const due = list.filter((s) => s.lastOpen && !s.running && keep(s) && (body.includeMaybe || !s.maybeRunning)).sort((a, b) => String(a.lastActivity).localeCompare(String(b.lastActivity)));
        const skipped = body.includeMaybe ? 0 : list.filter((s) => s.lastOpen && !s.running && s.maybeRunning).length;
        if (!due.length) {
          sendJson(res, 200, { ok: true, opened: 0, skipped });
          return;
        }
        const first = lib.openInTerminal(due[0].id, due[0].title || due[0].id.slice(0, 8));
        due.slice(1).forEach((s, i) =>
          setTimeout(() => {
            try {
              if (!lib.isRunning(s.id)) lib.openInTerminal(s.id, s.title || s.id.slice(0, 8));
            } catch {
              // One session failing does not stop the others.
            }
          }, (i + 1) * 1500)
        );
        sendJson(res, 200, { ok: true, opened: due.length, skipped, ...first });
        return;
      }
      case 'POST /api/sessions/resume': {
        // Opens a terminal window running `claude --resume <id>` (VS Code's own terminals cannot be started from here).
        const body = await readJsonBody(req);
        const session = knownSession(resolveOutputDir(body.dir), body.id);
        if (lib.isRunning(session.id)) throw new HttpError(409, 'This session is already running in a terminal');
        const opened = lib.openInTerminal(session.id, session.title || session.id.slice(0, 8));
        sendJson(res, 200, { ok: true, ...opened });
        return;
      }
      case 'GET /api/library': {
        sendJson(res, 200, await listLibrary(resolveOutputDir(url.searchParams.get('dir'))));
        return;
      }
      case 'GET /api/diff': {
        // A ticket (key=) or a Confluence/SharePoint page (kind=page|sharepoint&id=).
        const outputDir = resolveOutputDir(url.searchParams.get('dir'));
        const kind = url.searchParams.get('kind');
        const page = PAGE_KINDS.has(kind);
        const dir = page
          ? itemDirFor(outputDir, kind, url.searchParams.get('id')).dir
          : taskDirFor(outputDir, url.searchParams.get('key'));
        const previousFile = join(dir, page ? PREVIOUS_PAGE_FILE : PREVIOUS_FILE);
        if (!existsSync(previousFile)) {
          throw new HttpError(404, `No earlier version yet. A diff appears after an update changes this ${page ? 'page' : 'ticket'}.`);
        }
        const [previous, current, info] = await Promise.all([
          readFile(previousFile, 'utf8'),
          readFile(join(dir, page ? 'page.md' : 'task.md'), 'utf8'),
          stat(previousFile),
        ]);
        sendJson(res, 200, { ...unifiedDiff(previous, current), changedAt: info.mtime.toISOString() });
        return;
      }
      case 'GET /api/task': {
        const dir = taskDirFor(resolveOutputDir(url.searchParams.get('dir')), url.searchParams.get('key'));
        const file = join(dir, 'task.md');
        if (!existsSync(file)) throw new HttpError(404, 'Not exported yet');
        sendJson(res, 200, { markdown: await readFile(file, 'utf8'), path: file, docs: await listDocs(dir) });
        return;
      }
      case 'GET /api/doc': {
        const dir = taskDirFor(resolveOutputDir(url.searchParams.get('dir')), url.searchParams.get('key'));
        const name = url.searchParams.get('name');
        // Only a listed file name — never a path the caller made up.
        if (!(await listDocs(dir)).includes(name)) throw new HttpError(404, `No ${name} for this ticket`);
        const file = join(dir, name);
        sendJson(res, 200, { markdown: await readFile(file, 'utf8'), path: file });
        return;
      }
      case 'GET /api/item': {
        const { dir, file } = itemDirFor(resolveOutputDir(url.searchParams.get('dir')), url.searchParams.get('kind'), url.searchParams.get('id'));
        const path = join(dir, file);
        if (!existsSync(path)) throw new HttpError(404, 'Not exported yet');
        sendJson(res, 200, { markdown: await readFile(path, 'utf8'), path });
        return;
      }
      case 'GET /api/task/file': {
        const dir = taskDirFor(resolveOutputDir(url.searchParams.get('dir')), url.searchParams.get('key'));
        // Only a file inside the ticket's folder (attachments and images task.md / context.md link to).
        const target = resolve(dir, url.searchParams.get('name') ?? '');
        if (!target.startsWith(dir + sep) || !existsSync(target)) throw new HttpError(404, 'No such file');
        res.writeHead(200, { 'content-type': FILE_TYPES[target.split('.').pop().toLowerCase()] ?? 'application/octet-stream' });
        res.end(await readFile(target));
        return;
      }
      case 'GET /api/item/file': {
        const { dir } = itemDirFor(resolveOutputDir(url.searchParams.get('dir')), url.searchParams.get('kind'), url.searchParams.get('id'));
        // Only a file inside the item's folder (images and attachments its markdown links to).
        const target = resolve(dir, url.searchParams.get('name') ?? '');
        if (!target.startsWith(dir + sep) || !existsSync(target)) throw new HttpError(404, 'No such file');
        res.writeHead(200, { 'content-type': FILE_TYPES[target.split('.').pop().toLowerCase()] ?? 'application/octet-stream' });
        res.end(await readFile(target));
        return;
      }
      case 'POST /api/link': {
        sendJson(res, 200, await exportLink(await readJsonBody(req)));
        return;
      }
      case 'POST /api/open': {
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        const target = body.kind ? itemDirFor(outputDir, body.kind, body.id).dir : body.key ? taskDirFor(outputDir, body.key) : outputDir;
        if (!existsSync(target)) throw new HttpError(404, 'Folder does not exist yet');
        // Folders only: explorer.exe / open / xdg-open start a program or open a file when given its path.
        if (!statSync(target).isDirectory()) throw new HttpError(400, 'Not a folder');
        openInExplorer(target);
        sendJson(res, 200, { ok: true });
        return;
      }
      case 'GET /api/qa': {
        const outputDir = resolveOutputDir(url.searchParams.get('dir'));
        const key = url.searchParams.get('key');
        taskDirFor(outputDir, key);
        const loaded = lib.loadReport(outputDir, key.toUpperCase());
        sendJson(res, 200, loaded
          ? {
            exists: true, ...loaded, counts: lib.countCases(loaded.report.cases),
            // Field per case-table column (null = free column kept in case.extra), so the editor follows the layout.
            columns: (loaded.report.columns ?? lib.REPORT_COLUMNS).map((label) => ({ label, field: lib.columnField(label) ?? null })),
          }
          : { exists: false, exported: existsSync(lib.qaPaths(outputDir, key).taskMd) });
        return;
      }
      case 'POST /api/qa/init': {
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        taskDirFor(outputDir, body.key);
        const result = await lib.qaInit(await profile(), String(body.key).toUpperCase(), {
          outputDir, env: body.env ? String(body.env) : undefined, force: body.force === true,
          template: body.template ? String(body.template) : undefined, api: body.api ? String(body.api) : undefined,
        }).catch((err) => { throw new HttpError(400, err.message); });
        sendJson(res, 200, result);
        return;
      }
      case 'POST /api/qa/save': {
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        taskDirFor(outputDir, body.key);
        const key = String(body.key).toUpperCase();
        const report = body.report;
        if (!report || typeof report.title !== 'string' || !Array.isArray(report.cases) || !Array.isArray(report.header)) {
          throw new HttpError(400, 'Invalid report');
        }
        const existing = lib.loadReport(outputDir, key);
        lib.saveReport(outputDir, key, report, existing?.page);
        sendJson(res, 200, { ok: true, counts: lib.countCases(report.cases) });
        return;
      }
      case 'POST /api/qa/result': {
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        taskDirFor(outputDir, body.key);
        const files = (Array.isArray(body.files) ? body.files : []).map((f) => ({
          name: String(f.name ?? 'evidence'),
          data: Buffer.from(String(f.data ?? ''), 'base64'),
        }));
        let result;
        try {
          result = lib.qaRecordResult(outputDir, String(body.key).toUpperCase(), String(body.caseId), String(body.verdict), {
            note: body.note ? String(body.note) : undefined, files,
          });
        } catch (err) {
          throw new HttpError(400, err.message);
        }
        sendJson(res, 200, result);
        return;
      }
      case 'POST /api/qa/publish': {
        const body = await readJsonBody(req);
        const outputDir = resolveOutputDir(body.dir);
        taskDirFor(outputDir, body.key);
        const result = await lib.qaPublish(await profile(), String(body.key).toUpperCase(), {
          outputDir,
          space: body.space ? String(body.space) : undefined,
          parent: body.parent ? String(body.parent) : undefined,
          link: body.link !== false,
          dryRun: body.dryRun === true,
        }).catch((err) => { throw new HttpError(400, err.message); });
        sendJson(res, 200, result);
        return;
      }
      case 'GET /api/qa/evidence': {
        const outputDir = resolveOutputDir(url.searchParams.get('dir'));
        const key = url.searchParams.get('key');
        taskDirFor(outputDir, key);
        const file = url.searchParams.get('file') ?? '';
        // A bare file name only: nothing outside the report's evidence folder can be read.
        if (!/^[\w.-]+$/.test(file)) throw new HttpError(400, 'Invalid file name');
        const target = join(lib.qaPaths(outputDir, key).evidence, file);
        if (!existsSync(target)) throw new HttpError(404, 'No such evidence file');
        const ext = file.split('.').pop().toLowerCase();
        const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', json: 'application/json' };
        res.writeHead(200, { 'content-type': types[ext] ?? 'application/octet-stream' });
        res.end(await readFile(target));
        return;
      }
      default:
        throw new HttpError(404, 'Not found');
    }
  } catch (err) {
    if (res.headersSent) {
      res.end(JSON.stringify({ type: 'failed', error: err.message }) + '\n');
      return;
    }
    sendJson(res, err.status ?? 500, { error: err.message });
  }
}

/**
 * Starts the UI server on 127.0.0.1.
 * @param {{ port?: number, outputDir?: string, repo?: string, org?: string, open?: boolean,
 *   allowOrigins?: string[] }} options
 */
export function startUiServer(options = {}) {
  port = Number(options.port ?? 4321);
  defaultOutputDir = resolve(options.outputDir ?? './jira-export');
  args.repo = options.repo ?? '';
  args.org = options.org;
  allowedOrigins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    ...DEFAULT_ALLOWED_ORIGINS,
    ...(options.allowOrigins ?? []),
  ]);

  const server = createServer(handle);
  return new Promise((resolveStart, rejectStart) => {
    server.once('error', (err) => {
      rejectStart(
        err.code === 'EADDRINUSE'
          ? new Error(`Port ${port} is already in use. Is the UI already running? Try --port.`)
          : err
      );
    });
    server.listen(port, '127.0.0.1', () => {
      const address = `http://127.0.0.1:${port}`;
      const hosted = new URL(HOSTED_PAGE);
      if (port !== 4321) hosted.searchParams.set('port', String(port));
      if (args.repo) hosted.searchParams.set('repo', args.repo);
      console.log(`jirallm helper listening on ${address}. Keep this open; Ctrl+C to stop.`);
      console.log(`Open the UI at ${hosted} (or the local copy at ${address})`);
      console.log(`Exporting to ${defaultOutputDir} (change it in the page).`);
      if (options.open) openInExplorer(address);
      restartOnUpgrade(server);
      resolveStart(server);
    });
  });
}

/** The version in the installed package.json ('' while it is being replaced). */
function installedVersion() {
  try {
    return JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')).version ?? '';
  } catch {
    return '';
  }
}

/**
 * The server keeps the library it loaded at start, so after `jirallm upgrade` it served old verdicts and
 * missed new routes until the user restarted it by hand (2026-12-15: Get back to work kept reopening a
 * session the new version calls done). Once a new version has been installed (seen twice, 30 s apart, so
 * the install is finished), it closes and starts again in the same terminal, same port and options.
 */
function restartOnUpgrade(server) {
  const loaded = installedVersion();
  if (!loaded || process.env.JIRALLM_UI_NO_RESTART) return;
  let seen = '';
  const timer = setInterval(() => {
    const now = installedVersion();
    if (!now || now === loaded) return void (seen = '');
    if (seen !== now) return void (seen = now);
    clearInterval(timer);
    console.log(`jirallm ${loaded} → ${now} installed: restarting the ui with it…`);
    server.close(() => {
      const child = spawn(process.execPath, process.argv.slice(1).filter((a) => a !== '--open'), { stdio: 'inherit', env: process.env });
      child.on('exit', (code) => process.exit(code ?? 0));
      child.on('error', (err) => {
        console.error(`Could not restart the ui: ${err.message}. Run \`jirallm ui\` again.`);
        process.exit(1);
      });
    });
    server.closeAllConnections?.();
  }, 30_000);
  timer.unref();
}

/** Parses `--port --output-dir --repo --org --allow-origin --open` (env vars as fallbacks). */
export function parseUiArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', default: process.env.JIRALLM_UI_PORT ?? '4321' },
      'output-dir': { type: 'string', default: process.env.JIRALLM_UI_OUTPUT_DIR },
      repo: { type: 'string', default: process.env.JIRALLM_UI_REPO ?? '' },
      org: { type: 'string', default: process.env.JIRALLM_UI_ORG },
      'allow-origin': { type: 'string', multiple: true, default: [] },
      open: { type: 'boolean', default: false },
    },
  });
  return {
    port: Number(values.port),
    outputDir: values['output-dir'],
    repo: values.repo,
    org: values.org,
    allowOrigins: values['allow-origin'],
    open: values.open,
  };
}

const runDirectly = (() => {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? '')).href;
  } catch {
    return false;
  }
})();
if (runDirectly) {
  startUiServer(parseUiArgs(process.argv.slice(2))).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
