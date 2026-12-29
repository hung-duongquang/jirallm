import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionAvailable, installExtension, openUri, resumeUri } from '../../lib/vscodeExtension.js';
import { isDayOff } from './dayOff.js';
import { KEEP, sessionTriage, VERDICT_LABEL, type Triage, type Verdict } from './sessionTriage.js';
import { firstPrompt, shownTitle } from './sessions.js';
import { sessionKeys } from './statusLine.js';
import { pendingCounts } from './watch.js';

/**
 * Bringing Claude Code sessions back after a reboot. The plugin's SessionStart hook leaves
 * `<id>.open` (holding the session's project dir) in the sessions dir, and its SessionEnd hook
 * removes it when the user ends the session (/exit, /clear, logout). A reboot or a closed window
 * ends no session that way, so what is left are the sessions that were still open. `jirallm resume
 * --vscode <workspace>` turns them into VS Code tasks (one terminal each, run when the folder opens),
 * and each task runs `jirallm resume <id>`, which starts `claude --resume <id>` unless that session is
 * still running.
 */

export const defaultSessionsDir = () => path.join(os.tmpdir(), 'jirallm-sessions');
const SESSION_ID = /^[\w-]{1,100}$/;
/** Sessions untouched for longer are not brought back (an "open" marker of a session killed long ago). */
const MAX_AGE_DAYS = 3;
/** Marks the tasks jirallm owns in tasks.json; every other task there is left alone. */
export const TASK_DETAIL = 'jirallm resume';
export const COMPOUND_LABEL = 'Resume Claude sessions';
const MAX_LABEL_TITLE = 40;

/** Heartbeats that stopped within this of the last one stopped together (VS Code closed, a shutdown). */
export const LAST_OPEN_WINDOW_MS = 10 * 60_000;

/** `aliveAt`: the session's monitor last ran (`<id>.alive`, written every minute), 0 when unknown. */
export type OpenSession = { id: string; cwd: string; title: string; lastActivity: number; aliveAt?: number };

const read = (file: string) => {
  try {
    return readFileSync(file, 'utf-8').trim();
  } catch {
    return '';
  }
};
const pad = (n: number) => String(n).padStart(2, '0');
const mtime = (file: string) => {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
};

/**
 * Whether a transcript began as a headless run (`claude -p`: entrypoint sdk-*). Such a run has no terminal to
 * come back to: one marked open before 0.126.9 was put in VS Code's reopen tasks and came back as a pinned
 * side project session after a VS Code restart (2026-12-28).
 */
export function bornHeadless(transcript: string, maxBytes = 64 * 1024): boolean {
  try {
    const fd = openSync(transcript, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      const n = readSync(fd, buf, 0, maxBytes, 0);
      return /"entrypoint":"sdk-/.test(buf.subarray(0, n).toString('utf8'));
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

/** Where Claude Code keeps a session's transcript: from the start handshake, else its default location. */
function transcriptOf(sessionsDir: string, id: string, cwd: string): string {
  const fromStart = read(path.join(sessionsDir, `${id}.start`)).split('\n')[2]?.trim();
  return fromStart || path.join(os.homedir(), '.claude', 'projects', path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'), `${id}.jsonl`);
}

/**
 * The sessions left open: an `.open` marker and a transcript written in the last `maxDays` days,
 * oldest first (the order they get their terminals). A marker without a transcript is the
 * throwaway session `claude --resume` starts before switching ids; those are dropped after a day.
 */
export function openSessions(sessionsDir = defaultSessionsDir(), maxDays = MAX_AGE_DAYS, now = Date.now()): OpenSession[] {
  if (!existsSync(sessionsDir)) return [];
  const out: OpenSession[] = [];
  for (const f of readdirSync(sessionsDir)) {
    if (!f.endsWith('.open')) continue;
    const id = f.slice(0, -'.open'.length);
    const marker = path.join(sessionsDir, f);
    const cwd = read(marker);
    if (!SESSION_ID.test(id) || !cwd) continue;
    const transcript = transcriptOf(sessionsDir, id, cwd);
    const wrote = mtime(transcript);
    if (!wrote) {
      if (now - mtime(marker) > 24 * 3600 * 1000) forget(id, sessionsDir);
      continue;
    }
    if (now - wrote > maxDays * 24 * 3600 * 1000) continue;
    if (bornHeadless(transcript)) {
      rmSync(marker, { force: true });
      continue;
    }
    const title = shownTitle(transcript) || read(path.join(sessionsDir, `${id}.title`)) || firstPrompt(transcript) || id.slice(0, 8);
    const alive = aliveAtOf(id, sessionsDir);
    out.push({ id, cwd, title, lastActivity: wrote, ...(alive && { aliveAt: alive }) });
  }
  return out.sort((a, b) => a.lastActivity - b.lastActivity);
}

/**
 * The sessions that were open when VS Code closed or the machine went down: of those marked open and
 * not running, the ones whose monitor heartbeat stopped within LAST_OPEN_WINDOW_MS of the newest one.
 * A session closed earlier by just closing its terminal (no /exit, so still marked open) stopped
 * beating earlier and is left out. Undefined when no such session has a heartbeat (plugin before
 * 0.60): then every session marked open counts, as before.
 */
export function lastOpenIds(sessions: OpenSession[], running: (id: string) => boolean): Set<string> | undefined {
  const down = sessions.filter((s) => s.aliveAt && !running(s.id));
  if (!down.length) return undefined;
  const newest = Math.max(...down.map((s) => s.aliveAt!));
  return new Set(down.filter((s) => s.aliveAt! >= newest - LAST_OPEN_WINDOW_MS).map((s) => s.id));
}

/**
 * When the session's monitor last ran, 0 when unknown. A power cut leaves the file it was writing full of null
 * bytes (2026-12-28: six sessions counted as never open after a freeze): then the file's own time counts.
 */
export function aliveAtOf(id: string, sessionsDir = defaultSessionsDir()): number {
  const file = path.join(sessionsDir, `${id}.alive`);
  const text = read(file);
  return Number(text) || (text ? mtime(file) : 0);
}

/** A pinned project left open this long ago still comes back. */
export const PROJECT_LEFT_OPEN_MS = 3 * 24 * 3600_000;

/**
 * Whether a pinned project never ended (/exit drops the open mark; a handed-off one goes on elsewhere), whichever
 * shutdown stopped it. lastOpenIds knows only the last one: with three restarts in 40 minutes (2026-12-28) the
 * bike sale project came back from the first, stopped at the second, and was "closed earlier" from the third on,
 * so neither the restore after a start nor Get back to work the next morning opened it and its timers stayed dead.
 */
export function projectLeftOpen(id: string, sessionsDir = defaultSessionsDir(), now = Date.now()): boolean {
  const has = (ext: string) => existsSync(path.join(sessionsDir, `${id}.${ext}`));
  return has('project') && isMarkedOpen(id, sessionsDir) && !has('handedoff') && now - aliveAtOf(id, sessionsDir) < PROJECT_LEFT_OPEN_MS;
}

/** Drops a session from the ones brought back. */
export function forget(id: string, sessionsDir = defaultSessionsDir()): boolean {
  try {
    unlinkSync(path.join(sessionsDir, `${id}.open`));
    return true;
  } catch {
    return false;
  }
}

/**
 * True while the session runs: its plugin monitor is alive and was started after this boot (a pid
 * from before a reboot may belong to another process now).
 */
export function isRunning(id: string, sessionsDir = defaultSessionsDir(), bootMs = Date.now() - os.uptime() * 1000): boolean {
  // A monitor outlives Claude Code when VS Code closes (the bash processes between them stay), so a live
  // monitor counts only while the Claude Code pid its session's handshake recorded is alive too.
  const claudePid = Number(read(path.join(sessionsDir, `${id}.start`)).split('\n')[3]?.trim());
  const claudeGone = claudePid > 0 && mtime(path.join(sessionsDir, `${id}.start`)) >= bootMs && !pidAlive(claudePid);
  // `.resuming`: a `jirallm resume <id>` waiting on its claude, also before that session's monitor is up.
  return [`${id}.monitor`, `${id}.resuming`].some((name) => {
    if (name.endsWith('.monitor') && claudeGone) return false;
    const file = path.join(sessionsDir, name);
    const pid = Number(read(file));
    return pid > 0 && mtime(file) >= bootMs && pidAlive(pid);
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Task = Record<string, unknown> & { label?: string; detail?: string };

/** The tasks: one terminal per session, named after it, and a compound one that starts them all when the folder opens. */
export function resumeTasks(sessions: OpenSession[], cli: { node: string; entry: string }): Task[] {
  if (!sessions.length) return [];
  const tasks: Task[] = sessions.map((s) => {
    const title = s.title.replace(/\s+/g, ' ').trim();
    return {
      label: `claude: ${title.length > MAX_LABEL_TITLE ? `${title.slice(0, MAX_LABEL_TITLE - 1)}…` : title} (${s.id.slice(0, 8)})`,
      detail: TASK_DETAIL,
      type: 'process',
      command: cli.node,
      // Only the sessions open at the last shutdown come back; the others' terminals close at once.
      args: [cli.entry, 'resume', s.id, '--if-last'],
      options: { cwd: s.cwd },
      problemMatcher: [],
      presentation: { reveal: 'always', panel: 'dedicated', focus: false, echo: false, close: true, showReuseMessage: false },
    };
  });
  tasks.push({
    label: COMPOUND_LABEL,
    detail: TASK_DETAIL,
    dependsOn: tasks.map((t) => t.label),
    dependsOrder: 'parallel',
    runOptions: { runOn: 'folderOpen' },
    problemMatcher: [],
  });
  return tasks;
}

/** JSON with comments and trailing commas (VS Code's tasks.json), or undefined when it does not parse. */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
  } catch {
    return undefined;
  }
}

export type TasksResult = { file: string; changed: boolean; count: number; error?: string };

/**
 * Writes the resume tasks into `<workspace>/.vscode/tasks.json`, replacing the ones jirallm wrote
 * before and keeping every other task. Comments in the file are lost when it is rewritten, so it is
 * only rewritten when the tasks changed. With no open sessions no file is created.
 */
export function writeVsCodeTasks(workspace: string, sessions: OpenSession[], cli: { node: string; entry: string }): TasksResult {
  const file = path.join(workspace, '.vscode', 'tasks.json');
  const ours = resumeTasks(sessions, cli);
  let doc: { version?: string; tasks?: Task[] } = { version: '2.0.0', tasks: [] };
  const before = existsSync(file) ? readFileSync(file, 'utf-8') : '';
  if (before.trim()) {
    const parsed = parseJsonc(before);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { file, changed: false, count: 0, error: `${file} does not parse as JSON; left unchanged` };
    doc = parsed as typeof doc;
  } else if (!ours.length) {
    return { file, changed: false, count: 0 };
  }
  const others = (Array.isArray(doc.tasks) ? doc.tasks : []).filter((t) => t?.detail !== TASK_DETAIL);
  const next = { ...doc, version: doc.version ?? '2.0.0', tasks: [...others, ...ours] };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const old = before.trim() ? JSON.stringify(parseJsonc(before)) : '';
  if (old === JSON.stringify(next)) return { file, changed: false, count: sessions.length };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return { file, changed: true, count: sessions.length };
}

/**
 * This CLI as a task or terminal should start it: node and the real path of its entry script (not
 * the .cmd shim), found from this module so it is right whether the CLI or `jirallm ui` asks.
 */
export function cliCommand(): { node: string; entry: string } {
  const entry = fileURLToPath(new URL('../index.js', import.meta.url));
  let real = entry;
  try {
    real = realpathSync(entry);
  } catch {
    // Keep the path as given.
  }
  return { node: process.execPath, entry: real };
}

/** Marks a session open again (it is brought back after a reboot), in the folder its start handshake names. */
export function markOpen(id: string, sessionsDir = defaultSessionsDir()): boolean {
  if (!SESSION_ID.test(id)) return false;
  const cwd = read(path.join(sessionsDir, `${id}.start`)).split('\n')[0]?.trim();
  if (!cwd) return false;
  writeFileSync(path.join(sessionsDir, `${id}.open`), cwd);
  return true;
}

export const isMarkedOpen = (id: string, sessionsDir = defaultSessionsDir()) => SESSION_ID.test(id) && existsSync(path.join(sessionsDir, `${id}.open`));

/** Rewrites `<workspace>/.vscode/tasks.json` from the sessions left open now. */
export function refreshVsCodeTasks(workspace: string, sessionsDir = defaultSessionsDir()): TasksResult {
  return writeVsCodeTasks(workspace, openSessions(sessionsDir), cliCommand());
}

/** The program and arguments that open a new terminal window running `jirallm resume <id>` in `cwd`. */
export function terminalCommand(id: string, cwd: string, title: string, platform = process.platform, hasWt = false): { cmd: string; args: string[] } {
  return jirallmTerminal(['resume', id], cwd, title, platform, hasWt);
}

/**
 * A new terminal window running `jirallm <args>` in `cwd`. The arguments must be plain words (a session
 * id, an export folder name): on Windows they pass through cmd.exe unquoted.
 */
export function jirallmTerminal(cliArgs: string[], cwd: string, title: string, platform = process.platform, hasWt = false): { cmd: string; args: string[] } {
  if (cliArgs.some((a) => !/^[\w:.-]+$/.test(a))) throw new Error(`Not a plain argument: ${cliArgs.join(' ')}`);
  const { node, entry } = cliCommand();
  if (platform === 'win32') {
    return hasWt
      ? { cmd: 'wt.exe', args: ['new-tab', '--title', title, '-d', cwd, node, entry, ...cliArgs] }
      : // Passed verbatim (cmd's own quoting): the first quoted argument of `start` is the window title.
        { cmd: 'cmd.exe', args: ['/c', 'start', `"${title.replace(/"/g, '')}"`, '/D', `"${cwd}"`, `"${node}"`, `"${entry}"`, ...cliArgs] };
  }
  const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const line = `cd ${sh(cwd)} && ${sh(node)} ${sh(entry)} ${cliArgs.join(' ')}`;
  if (platform === 'darwin') return { cmd: 'osascript', args: ['-e', `tell application "Terminal" to do script ${JSON.stringify(line)}`, '-e', 'tell application "Terminal" to activate'] };
  return { cmd: 'x-terminal-emulator', args: ['-e', 'sh', '-c', line] };
}

/** Opens a terminal window that resumes the session (Windows Terminal when installed). */
/**
 * Brings the session back in a terminal: in VS Code (through the jirallm sessions extension, installed
 * on first use) when VS Code is there, else in a terminal window of its own. `note` says why VS Code was not used.
 */
export function openInTerminal(id: string, title: string, sessionsDir = defaultSessionsDir()): { where: 'vscode' | 'window'; note?: string } {
  if (!SESSION_ID.test(id)) throw new Error(`Not a session id: ${id}`);
  const saved = read(path.join(sessionsDir, `${id}.open`)) || read(path.join(sessionsDir, `${id}.start`)).split('\n')[0]?.trim() || '';
  const cwd = saved && existsSync(saved) ? saved : os.homedir();
  let note: string | undefined;
  if (extensionAvailable()) {
    note = installExtension() || undefined;
    if (!note) {
      openUri(resumeUri(id, cwd, title));
      return { where: 'vscode' };
    }
  }
  openInWindow(id, cwd, title);
  return { where: 'window', ...(note && { note }) };
}

function openInWindow(id: string, cwd: string, title: string): void {
  openJirallmWindow(['resume', id], cwd, `claude: ${title.slice(0, 40)}`);
}

/** Opens a terminal window (Windows Terminal when installed) running `jirallm <args>` in `cwd`. */
export function openJirallmWindow(cliArgs: string[], cwd: string, title: string): void {
  const hasWt = process.platform === 'win32' && !!process.env.LOCALAPPDATA && existsSync(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'wt.exe'));
  const { cmd, args } = jirallmTerminal(cliArgs, cwd, title, process.platform, hasWt);
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: cmd === 'cmd.exe' });
  child.on('error', () => {});
  child.unref();
}

export type ResumeOptions = {
  vscode?: string; forget?: boolean; last?: boolean; ifLast?: boolean; all?: boolean; outputDir?: string; sessionsDir?: string;
  /** 'on' / 'off': whether resumed sessions that need you or are in progress start with Remote Control. */
  remoteControl?: string;
  /** Where that setting lives (tests). */
  remoteControlFile?: string;
};

/** Marker file: present = resumed active sessions start with `--remote-control`. */
export const remoteControlFile = () => path.join(os.homedir(), '.config', 'jirallm', 'remote-control');

/** The Remote Control name of a session: its title, without characters a shell would read. */
export function remoteControlName(title: string): string {
  return title.replace(/[^\p{L}\p{N} .,:#()_-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'claude';
}

/**
 * The arguments that resume a session, for spawning claude itself. Through a shell (cmd.exe /c) a resumed
 * session's title never reached its VS Code tab, which read "pwsh"; new sessions, started without one, show
 * theirs (2026-12-28).
 */
export function claudeResumeArgs(id: string, remoteName?: string, prompt?: string): string[] {
  return ['--resume', id, ...(remoteName ? ['--remote-control', remoteControlName(remoteName)] : []), ...(prompt ? [prompt] : [])];
}

/** The command line that resumes a session, with Remote Control when asked for. */
export function claudeResumeCommand(id: string, remoteName?: string): string {
  return remoteName ? `claude --resume ${id} --remote-control "${remoteControlName(remoteName)}"` : `claude --resume ${id}`;
}

/** The jira-export folder of a session: --output-dir, else the one in its folder or the current one. */
function exportDirOf(cwd: string, opts: ResumeOptions): string {
  if (opts.outputDir) return path.resolve(opts.outputDir);
  const own = path.join(cwd, 'jira-export');
  return existsSync(own) ? own : path.resolve('jira-export');
}

/** Whether the session is worth having open, and why. */
function verdictOf(s: OpenSession, opts: ResumeOptions, sessionsDir: string): Triage {
  const outputDir = exportDirOf(s.cwd, opts);
  const keys = sessionKeys(s.id, sessionsDir);
  return sessionTriage(outputDir, s.id, keys, pendingCounts(outputDir, s.id, keys).waiting, sessionsDir);
}

const localTime = (ms: number) => {
  const at = new Date(ms);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};

export async function runResume(id: string | undefined, opts: ResumeOptions): Promise<void> {
  const sessionsDir = opts.sessionsDir ?? defaultSessionsDir();
  if (id !== undefined && !SESSION_ID.test(id)) throw new Error(`Not a session id: ${id}`);
  if (opts.forget) {
    if (!id) throw new Error('--forget needs a session id.');
    console.log(forget(id, sessionsDir) ? `Session ${id} will not be brought back.` : `Session ${id} was not marked open.`);
  }
  if (opts.vscode) {
    const r = refreshVsCodeTasks(path.resolve(opts.vscode), sessionsDir);
    if (r.error) throw new Error(r.error);
    console.log(r.changed ? `${r.file}: ${r.count} session task(s) written.` : `${r.file}: up to date (${r.count} session(s)).`);
    return;
  }
  const rcFile = opts.remoteControlFile ?? remoteControlFile();
  if (opts.remoteControl !== undefined) {
    const on = /^(on|true|yes|1)$/i.test(opts.remoteControl);
    if (!on && !/^(off|false|no|0)$/i.test(opts.remoteControl)) throw new Error('--remote-control takes on or off.');
    if (on) {
      mkdirSync(path.dirname(rcFile), { recursive: true });
      writeFileSync(rcFile, 'on\n');
    } else if (existsSync(rcFile)) unlinkSync(rcFile);
    console.log(on
      ? 'Remote Control on: sessions that need you or are in progress start with --remote-control when jirallm resumes them (folder-open tasks, Resume last open, jirallm resume <id>). Running sessions: type /remote-control there.'
      : 'Remote Control off: resumed sessions start without it.');
    return;
  }
  if (opts.forget) return;
  // A pinned project open at the shutdown comes back even when idle: its timers (CronCreate, /loop) live in the
  // session and stopped with it (2026-12-21: the side-income session was left closed as "idle").
  const pinned = (sid: string) => existsSync(path.join(sessionsDir, `${sid}.project`));
  if (!id) {
    const list = openSessions(sessionsDir);
    if (!list.length) return console.log('No Claude sessions left open.');
    const last = lastOpenIds(list, (s) => isRunning(s, sessionsDir));
    if (opts.last) {
      // A day off: only the pinned projects; work sessions stay marked open for the next workday.
      const work = opts.all || !isDayOff();
      const down = list.filter((s) => (work || pinned(s.id)) && !isRunning(s.id, sessionsDir) && (!last || last.has(s.id) || projectLeftOpen(s.id, sessionsDir)));
      // Only what needs you or is in progress, unless --all: news for the others reopens them (closed-sessions toast).
      const judged = down.map((s) => ({ s, t: verdictOf(s, opts, sessionsDir) }));
      const due = judged.filter((j) => opts.all || KEEP.has(j.t.verdict) || pinned(j.s.id)).map((j) => j.s);
      const left = judged.filter((j) => !opts.all && !KEEP.has(j.t.verdict) && !pinned(j.s.id));
      for (const j of left) console.log(`Left closed (${VERDICT_LABEL[j.t.verdict]}): ${j.s.title.slice(0, 50)} — ${j.t.why}  [jirallm resume ${j.s.id}]`);
      if (!due.length) return console.log(left.length ? 'Nothing from the last shutdown needs you now (--all resumes them anyway).' : 'No session from the last shutdown is waiting to be resumed.');
      if (!last) console.log('No heartbeats yet (they start with plugin 0.60): resuming every session marked open.');
      for (const s of due) openInTerminal(s.id, s.title);
      return console.log(`Resuming ${due.length} session(s): ${due.map((s) => s.title.slice(0, 40)).join('; ')}`);
    }
    const order: Verdict[] = ['act', 'working', 'waiting', 'done', 'idle'];
    const judged = list.map((s) => ({ s, t: verdictOf(s, opts, sessionsDir) })).sort((a, b) => Number(b.t.why.startsWith('asks:')) - Number(a.t.why.startsWith('asks:')) || order.indexOf(a.t.verdict) - order.indexOf(b.t.verdict));
    for (const { s, t } of judged) {
      const state = isRunning(s.id, sessionsDir) ? 'running' : last?.has(s.id) ? 'open at last shutdown' : 'not running';
      console.log(`${s.id}  ${state.padEnd(21)}  ${VERDICT_LABEL[t.verdict].padEnd(28)}  ${s.title.slice(0, 60)}\n    ${t.why}  (last written ${localTime(s.lastActivity)})`);
    }
    const close = judged.filter((j) => !KEEP.has(j.t.verdict) && isRunning(j.s.id, sessionsDir)).length;
    if (close) console.log(`
${close} running session(s) can be closed (/exit): nothing is lost, and news for them brings them back (toast + a line at your next prompt).`);
    return;
  }
  if (opts.ifLast) {
    if (!opts.all && !pinned(id) && isDayOff()) return console.log(`Session ${id} is left closed: today is a day off (jirallm dayoff). jirallm resume ${id} opens it now.`);
    const last = lastOpenIds(openSessions(sessionsDir), (s) => isRunning(s, sessionsDir));
    if (last && !last.has(id) && !projectLeftOpen(id, sessionsDir)) {
      console.log(`Session ${id} was not open at the last shutdown, so it is not resumed (without --if-last it is).`);
      return;
    }
    const s = openSessions(sessionsDir).find((o) => o.id === id);
    const t = s && !opts.all ? verdictOf(s, opts, sessionsDir) : undefined;
    if (t && !KEEP.has(t.verdict) && !pinned(id)) {
      console.log(`Session ${id} is left closed (${VERDICT_LABEL[t.verdict]}): ${t.why}. News for it brings it back; jirallm resume ${id} opens it now.`);
      return;
    }
  }
  if (isRunning(id, sessionsDir)) {
    console.log(`Claude session ${id} is already running in another terminal.`);
    return;
  }
  // The folder it ran in (Claude Code finds the transcript by it), if that still exists.
  const saved = read(path.join(sessionsDir, `${id}.open`));
  const cwd = saved && existsSync(saved) ? saved : process.cwd();
  // A pinned project too long to resume goes to a fresh session that reads its note instead.
  if (pinned(id)) {
    const { coldHandoffNote, runHandoff } = await import('./handoff.js');
    const note = coldHandoffNote(id, cwd, transcriptOf(sessionsDir, id, cwd), sessionsDir);
    if (note) {
      console.log(await runHandoff(id, { cwd, note, cold: true, sessionsDir }));
      return;
    }
  }
  // Running from now on, for Resume all and the folder-open tasks, before claude's monitor is up.
  const resuming = path.join(sessionsDir, `${id}.resuming`);
  try {
    writeFileSync(resuming, String(process.pid));
  } catch {
    // The sessions folder may be gone; the monitor mark follows.
  }
  const dropResuming = () => {
    try {
      unlinkSync(resuming);
    } catch {
      // Already gone.
    }
  };
  // Ctrl+C belongs to Claude (cancel, twice to quit); this process only waits for it.
  process.on('SIGINT', () => {});
  // Remote Control (when turned on) for a session that needs you or is in progress: reachable from the phone.
  let remoteName: string | undefined;
  if (existsSync(rcFile)) {
    const s = openSessions(sessionsDir).find((o) => o.id === id);
    if (s && (KEEP.has(verdictOf(s, opts, sessionsDir).verdict) || pinned(id))) remoteName = s.title;
  }
  // Reopened by `watch --auto-reopen`: its first prompt has it handle the news, or start a project's workday
  // (fixed texts without double quotes, safe on a shell line).
  // A pinned project also sets its timers up again: they did not survive the close.
  const { resumePrompt, takeWakePrompt } = await import('./autoReopen.js');
  const prompt = resumePrompt(takeWakePrompt(id, sessionsDir), pinned(id));
  const child = spawn('claude', claudeResumeArgs(id, remoteName, prompt || undefined), { cwd, stdio: 'inherit' });
  await new Promise<void>((resolve) => {
    child.on('exit', (code) => {
      dropResuming();
      process.exitCode = code ?? 0;
      resolve();
    });
    child.on('error', (err) => {
      dropResuming();
      console.error(`Could not start claude: ${err.message}`);
      process.exitCode = 1;
      resolve();
    });
  });
}
