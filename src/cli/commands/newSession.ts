// `jirallm new "<prompt>"`: a new Claude session in a VS Code terminal of the workspace, started with
// that prompt. Meant for the phone: the user asks a running (Remote Control) session to start one,
// that session runs this, and with Claude Code's remoteControlAtStartup the new session shows up in
// the Claude app a few seconds later, while on the laptop it is an ordinary Claude terminal tab.
//
// The prompt never travels in the vscode:// link or on a command line a shell parses: it is written
// to a file named by a random token, the link carries only the token, and the terminal runs
// `jirallm new --start <token>`, which reads (and deletes) the file and hands the text to claude.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXTENSION_ID, extensionAvailable, installExtension, openUri } from '../../lib/vscodeExtension.js';
import { openJirallmWindow } from './resume.js';

export const NEW_TOKEN = /^[a-f0-9]{16}$/;

export const newPromptsDir = (sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions')) => path.join(sessionsDir, 'new');

/** Link that opens a VS Code terminal running `jirallm new --start <token>`. */
export function newSessionUri(token: string, cwd: string): string {
  return `vscode://${EXTENSION_ID}/new?${new URLSearchParams({ token, cwd }).toString()}`;
}

/** How the new session starts besides its prompt: a set session id and name (a project handoff, handoff.ts). */
export type StartArgs = { sessionId?: string; name?: string; model?: string };

const MODEL = /^[a-z0-9][a-z0-9.\-[\]]{1,40}$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Saves the prompt (and start args) under a fresh token; returns the token. */
export function savePrompt(prompt: string, dir = newPromptsDir(), args: StartArgs = {}): string {
  const token = randomBytes(8).toString('hex');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${token}.txt`), prompt);
  if (args.sessionId || args.name || args.model) writeFileSync(path.join(dir, `${token}.json`), JSON.stringify(args));
  return token;
}

/** The saved start args for a token, removed once read: only a valid session id and a plain name pass. */
export function takeArgs(token: string, dir = newPromptsDir()): StartArgs {
  if (!NEW_TOKEN.test(token)) throw new Error(`Not a jirallm new token: ${token}`);
  const file = path.join(dir, `${token}.json`);
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as StartArgs;
    const out: StartArgs = {};
    if (typeof raw.sessionId === 'string' && UUID.test(raw.sessionId)) out.sessionId = raw.sessionId;
    if (typeof raw.name === 'string' && raw.name.trim()) out.name = raw.name.replace(/[\r\n"]/g, ' ').trim().slice(0, 100);
    if (typeof raw.model === 'string' && MODEL.test(raw.model)) out.model = raw.model;
    return out;
  } catch {
    return {};
  } finally {
    rmSync(file, { force: true });
  }
}

/** claude's arguments for a start: --session-id, --name, --model, then the prompt. */
export function claudeArgs(prompt: string, args: StartArgs): string[] {
  return [...(args.sessionId ? ['--session-id', args.sessionId] : []), ...(args.name ? ['--name', args.name] : []), ...(args.model ? ['--model', args.model] : []), ...(prompt ? [prompt] : [])];
}

/** The saved prompt for a token, removed once read ('' when there is none). */
export function takePrompt(token: string, dir = newPromptsDir()): string {
  if (!NEW_TOKEN.test(token)) throw new Error(`Not a jirallm new token: ${token}`);
  const file = path.join(dir, `${token}.txt`);
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  } finally {
    rmSync(file, { force: true });
  }
}

export type NewOptions = { outputDir?: string; start?: string; folder?: string };

/** `jirallm new [prompt]`: opens the terminal (VS Code, else a terminal window). */
export function runNew(words: string[], opts: NewOptions = {}): string {
  // --folder: another project or a worktree (2026-12-20: asked from the phone in one session, for a session elsewhere).
  const workspace = opts.folder ? path.resolve(opts.folder) : path.dirname(path.resolve(opts.outputDir ?? './jira-export'));
  if (opts.folder && !existsSync(workspace)) throw new Error(`No such folder: ${workspace}`);
  const prompt = words.join(' ').trim();
  const token = savePrompt(prompt);
  if (extensionAvailable() && !installExtension()) {
    openUri(newSessionUri(token, workspace));
    return `Opening a new Claude session in a VS Code terminal of ${workspace}${prompt ? ' with that prompt' : ''}; with Remote Control at startup it shows in the Claude app in a few seconds.`;
  }
  openJirallmWindow(['new', '--start', token], workspace, 'claude');
  return `VS Code's jirallm extension is not available: opened the new Claude session in a terminal window in ${workspace}.`;
}

/** `jirallm new --start <token>` (in the new terminal): claude with the saved prompt, in the workspace. */
export async function runNewStart(token: string, opts: NewOptions = {}): Promise<void> {
  const prompt = takePrompt(token);
  const args = takeArgs(token);
  const workspace = path.dirname(path.resolve(opts.outputDir ?? './jira-export'));
  process.on('SIGINT', () => {});
  const child = spawn('claude', claudeArgs(prompt, args), { cwd: workspace, stdio: 'inherit' });
  await new Promise<void>((resolve) => {
    child.on('exit', (code) => {
      process.exitCode = code ?? 0;
      resolve();
    });
    child.on('error', (err) => {
      console.error(`Could not start claude: ${err.message}`);
      process.exitCode = 1;
      resolve();
    });
  });
}
