// VS Code side of `jirallm ui`'s Resume button: vscode://jirallm.jirallm-sessions/resume?id=<session>&cwd=<dir>&title=<t>
// opens a terminal in this window running `jirallm resume <session>` (which starts `claude --resume`
// unless the session already runs). Only a session id is taken from the link, never a command.
// /handle?tag=<slack export folder>&cwd=<dir> (a Slack message that tags the user: the toast's and
// the UI's "Handle in Claude") runs `jirallm slack:handle <folder>`, which starts a new Claude session on it.
const vscode = require('vscode');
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

/** pid → parent pid of every process (Windows: one CIM query; elsewhere `ps`). */
function parentMap() {
  const { execFileSync } = require('child_process');
  const map = new Map();
  try {
    const out =
      process.platform === 'win32'
        ? execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'], { encoding: 'utf8', windowsHide: true, timeout: 15000 })
        : execFileSync('ps', ['-Ao', 'pid=,ppid='], { encoding: 'utf8', timeout: 15000 });
    for (const line of out.split('\n')) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid > 0) map.set(pid, ppid);
    }
  } catch (err) {
    log(`process list failed: ${err}`);
  }
  return map;
}

/**
 * The terminal of a running Claude session: the one whose shell is an ancestor of the session's Claude
 * Code process (its pid is line 4 of <sessions dir>/<id>.start, written by the plugin's SessionStart hook).
 */
async function terminalOf(id) {
  let claudePid = 0;
  try {
    claudePid = Number(fs.readFileSync(path.join(os.tmpdir(), 'jirallm-sessions', `${id}.start`), 'utf8').split('\n')[3]?.trim());
  } catch {
    return undefined;
  }
  if (!(claudePid > 0)) return undefined;
  const parents = parentMap();
  const ancestors = new Set();
  for (let pid = claudePid, i = 0; pid > 0 && i < 30; pid = parents.get(pid) ?? 0, i++) ancestors.add(pid);
  for (const t of vscode.window.terminals) {
    const shell = await t.processId;
    if (shell && ancestors.has(shell)) return t;
  }
  return undefined;
}

exports.activate = (context) => {
  log(`activated in ${vscode.workspace.name ?? '(no folder)'}`);
  context.subscriptions.push(
    vscode.window.registerUriHandler({
      async handleUri(uri) {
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
          const terminal = await terminalOf(id);
          if (terminal) {
            log(`focus ${id}: terminal "${terminal.name}" (shell ${await terminal.processId}), window focused: ${vscode.window.state.focused}`);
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
        if (uri.path === '/handle' && q.has('ticket')) {
          const key = q.get('ticket') ?? '';
          if (!TICKET_KEY.test(key)) {
            vscode.window.showErrorMessage(`jirallm: not a Jira key: ${key}`);
            return;
          }
          run(cwd, `jirallm ticket:handle ${key}`);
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
        if (uri.path !== '/resume') return;
        const id = q.get('id') ?? '';
        if (!SESSION_ID.test(id)) {
          vscode.window.showErrorMessage(`jirallm: not a Claude session id: ${id}`);
          return;
        }
        run(cwd, `jirallm resume ${id}`);
      },
    })
  );
};

exports.deactivate = () => {};
