// VS Code side of `jirallm ui`'s Resume button: vscode://jirallm.jirallm-sessions/resume?id=<session>&cwd=<dir>&title=<t>
// opens a terminal in this window running `jirallm resume <session>` (which starts `claude --resume`
// unless the session already runs). Only a session id is taken from the link, never a command.
// /handle?tag=<slack export folder>&cwd=<dir> (a Slack message that tags the user: the toast's and
// the UI's "Handle in Claude") runs `jirallm slack:handle <folder>`, which starts a new Claude session on it.
// Loaded fresh for every link by extension.js from the installed jirallm, so a jirallm upgrade changes
// how links are handled without restarting VS Code's extension host. No require('vscode') here: the
// module is handed in, since a file outside the extension's folder cannot require it.
/** @type {any} */
let vscode;
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Activation and each link, in the sessions dir, so `jirallm ui` problems can be traced. */
function log(line) {
  try {
    const dir = path.join(os.tmpdir(), 'jirallm-sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'vscode-extension.log'), `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging is a bonus.
  }
}

const SESSION_ID = /^[\w-]{1,100}$/;
/** A Slack export folder: <channel id>-<thread ts without the dot>. */
const SLACK_DIR = /^[a-z0-9]{1,20}-\d{16}$/;
/** A Jira key: /handle?ticket=<KEY> runs `jirallm ticket:handle <KEY>` (the "Assigned to you" toast's "Start in Claude"). */
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,7}$/;

/**
 * The icon Claude Code's own extension gives its terminals (its claude-logo.svg), so a resumed session
 * looks like any other Claude terminal; the plain terminal icon when that extension is not installed.
 */
function claudeIcon() {
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  const logo = ext && path.join(ext.extensionPath, 'resources', 'claude-logo.svg');
  return logo && fs.existsSync(logo) ? vscode.Uri.file(logo) : new vscode.ThemeIcon('terminal');
}

/**
 * A PowerShell line that sets the terminal's title (OSC 0) before the command. A resumed Claude session sits
 * idle and sets no title until its next turn, so its tab read "pwsh" among the named ones (2026-12-28); Claude's
 * own title (with its spinner and ✳) replaces this one once it works.
 */
function titled(title, command) {
  const clean = String(title ?? '').replace(/[\u0000-\u001f\u007f"'`$;|&<>(){}\[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!clean || process.platform !== 'win32') return command;
  return `Write-Host -NoNewline "$([char]27)]0;${clean}$([char]7)"; ${command}`;
}

/** A Claude-looking terminal in `cwd` running one jirallm command. */
function run(cwd, command) {
  // No name: a named terminal's tab keeps that name, while an unnamed one shows the title Claude
  // keeps setting (its session title with a spinner while it works, ✳ while it waits), like a
  // terminal where `claude` was typed by hand.
  const terminal = vscode.window.createTerminal({
    cwd: cwd && fs.existsSync(cwd) ? cwd : undefined,
    iconPath: claudeIcon(),
  });
  terminal.show();
  terminal.sendText(command);
}

/**
 * pid → parent pid of every process (Windows: one CIM query; elsewhere `ps`). Asynchronous with a hard
 * 10 s limit: a synchronous call blocked VS Code's extension host and links stopped after "link …" (2026-12-10).
 */
function parentMap() {
  const { execFile } = require('child_process');
  return new Promise((resolve) => {
    const map = new Map();
    let done = false;
    const finish = (why) => {
      if (done) return;
      done = true;
      if (why) log(`process list: ${why}`);
      resolve(map);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      finish('timed out after 10 s');
    }, 10000);
    const child =
      process.platform === 'win32'
        ? execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, onDone)
        : execFile('ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }, onDone);
    try { child.stdin && child.stdin.end(); } catch { /* no stdin */ }
    function onDone(err, out) {
      clearTimeout(timer);
      for (const line of String(out || '').split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (pid > 0) map.set(pid, ppid);
      }
      finish(err ? `failed: ${err.message || err}` : map.size ? '' : 'empty');
    }
  });
}

/**
 * The terminal of a running Claude session: the one whose shell is an ancestor of the session's Claude
 * Code process (its pid is line 4 of <sessions dir>/<id>.start, written by the plugin's SessionStart hook).
 */
async function terminalOf(id) {
  // Fast path: the plugin ends every session title with "· #<first 4 of id>", and an unnamed terminal's
  // name follows the title Claude sets.
  const tag = `#${id.slice(0, 4)}`;
  const named = vscode.window.terminals.filter((t) => (t.name || '').includes(tag));
  if (named.length === 1) return named[0];
  let claudePid = 0;
  try {
    claudePid = Number(fs.readFileSync(path.join(os.tmpdir(), 'jirallm-sessions', `${id}.start`), 'utf8').split('\n')[3]?.trim());
  } catch {
    return undefined;
  }
  if (!(claudePid > 0)) return undefined;
  log(`find ${id}: claude pid ${claudePid}, ${vscode.window.terminals.length} terminals, reading the process tree`);
  const parents = await parentMap();
  log(`find ${id}: ${parents.size} processes`);
  const ancestors = new Set();
  for (let pid = claudePid, i = 0; pid > 0 && i < 30; pid = parents.get(pid) ?? 0, i++) ancestors.add(pid);
  // A terminal still reconnecting (after an extension host restart) may never give its pid: wait 2 s at most.
  const pidOf = (t) => Promise.race([Promise.resolve(t.processId).catch(() => undefined), new Promise((r) => setTimeout(() => r(undefined), 2000))]);
  const pids = await Promise.all(vscode.window.terminals.map(pidOf));
  log(`focus ${id}: claude ${claudePid}, terminals ${vscode.window.terminals.map((t, i) => `"${t.name}"=${pids[i] ?? '?'}`).join(', ')}`);
  const i = pids.findIndex((p) => p && ancestors.has(p));
  return i >= 0 ? vscode.window.terminals[i] : undefined;
}

exports.log = log;

/** One vscode://jirallm.jirallm-sessions/… link; `api` is the extension's `vscode` module. */
exports.handleUri = async (api, uri) => {
  vscode = api;
  {
    {
      {
        log(`link ${uri.path}?${uri.query}`);
        const q = new URLSearchParams(uri.query);
        const cwd = q.get('cwd') ?? '';
        // /focus?id=<session>: bring the terminal the session runs in to the front (a session waiting for
        // the user's go); resume it in a new terminal when it does not run in this window.
        if (uri.path === '/focus') {
          const id = q.get('id') ?? '';
          if (!SESSION_ID.test(id)) {
            vscode.window.showErrorMessage(`jirallm: not a Claude session id: ${id}`);
            return;
          }
          let terminal;
          try {
            terminal = await terminalOf(id);
          } catch (err) {
            log(`focus ${id}: failed: ${err && err.stack ? err.stack : err}`);
          }
          if (terminal) {
            log(`focus ${id}: showing terminal "${terminal.name}", window focused: ${vscode.window.state.focused}`);
            // Show it in the panel, then move the keyboard focus there; a terminal opened as an editor tab is shown by show() alone.
            terminal.show(false);
            await vscode.commands.executeCommand('workbench.action.terminal.focus').then(undefined, () => {});
            terminal.show(false);
            if (!vscode.window.state.focused) {
              vscode.window.showInformationMessage(`jirallm: "${terminal.name}" is the active terminal now (VS Code may only flash in the taskbar: Windows keeps another app in front).`);
            }
            return;
          }
          log(`focus ${id}: none of ${vscode.window.terminals.length} terminals runs it`);
          log(`focus ${id}: no terminal in this window, resuming`);
          run(cwd, `jirallm resume ${id}`);
          return;
        }
        // /close?id=<session>: `watch --auto-close` ends a session that is done, idle or only waiting on
        // others by typing /exit in its terminal (nothing is lost: news brings it back). Never the terminal
        // the user has in front of them.
        if (uri.path === '/close') {
          const id = q.get('id') ?? '';
          if (!SESSION_ID.test(id)) return;
          let terminal;
          try {
            terminal = await terminalOf(id);
          } catch (err) {
            log(`close ${id}: failed: ${err && err.stack ? err.stack : err}`);
          }
          if (!terminal) {
            log(`close ${id}: no terminal in this window`);
            return;
          }
          // A handoff closes it anyway: its project goes on in the new session's terminal.
          if (q.get('handoff') !== '1' && vscode.window.activeTerminal === terminal && vscode.window.state.focused) {
            log(`close ${id}: skipped, it is the terminal in front of the user`);
            return;
          }
          log(`close ${id}: /exit in "${terminal.name}"`);
          terminal.sendText('/exit', true);
          return;
        }
        if (uri.path === '/handle' && q.has('ticket')) {
          const key = q.get('ticket') ?? '';
          if (!TICKET_KEY.test(key)) {
            vscode.window.showErrorMessage(`jirallm: not a Jira key: ${key}`);
            return;
          }
          run(cwd, `jirallm ticket:handle ${key}`);
          return;
        }
        // /dismiss?tag=<folder>&cwd=<dir>: the tag toast's Dismiss, before the triage opens anything (2026-12-21).
        // In the background, no terminal: `jirallm slack:dismiss <folder>`, then a short note.
        if (uri.path === '/dismiss') {
          const tag = q.get('tag') ?? '';
          if (!SLACK_DIR.test(tag)) {
            vscode.window.showErrorMessage(`jirallm: not a Slack thread folder: ${tag}`);
            return;
          }
          const out = path.join(cwd && fs.existsSync(cwd) ? cwd : process.cwd(), 'jira-export');
          require('child_process').exec(`jirallm slack:dismiss ${tag} --output-dir "${out}"`, { windowsHide: true, timeout: 60_000 }, (err) => {
            log(`dismiss ${tag}: ${err ? `failed (${String(err.message).split('\n')[0]})` : 'done'}`);
            if (err) vscode.window.showErrorMessage(`jirallm: could not dismiss the thread (${String(err.message).split('\n')[0]})`);
            else vscode.window.setStatusBarMessage('jirallm: thread dismissed, no session will take it on', 5000);
          });
          return;
        }
        if (uri.path === '/handle') {
          const tag = q.get('tag') ?? '';
          if (!SLACK_DIR.test(tag)) {
            vscode.window.showErrorMessage(`jirallm: not a Slack thread folder: ${tag}`);
            return;
          }
          run(cwd, `jirallm slack:handle ${tag}`);
          return;
        }
        // /new?token=: a new Claude session (`jirallm new "<prompt>"`); the prompt waits in a file under the token.
        if (uri.path === '/new') {
          const token = q.get('token') ?? '';
          if (!/^[a-f0-9]{16}$/.test(token)) {
            vscode.window.showErrorMessage(`jirallm: not a new-session token: ${token}`);
            return;
          }
          run(cwd, `jirallm new --start ${token}`);
          return;
        }
        if (uri.path !== '/resume') return;
        const id = q.get('id') ?? '';
        if (!SESSION_ID.test(id)) {
          vscode.window.showErrorMessage(`jirallm: not a Claude session id: ${id}`);
          return;
        }
        run(cwd, titled(q.get('title'), `jirallm resume ${id}`));
      }
    }
  }
};
