import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { aliveAtOf, PROJECT_LEFT_OPEN_MS, projectLeftOpen, claudeResumeArgs, claudeResumeCommand, COMPOUND_LABEL, isRunning, remoteControlName, runResume, LAST_OPEN_WINDOW_MS, lastOpenIds, openSessions, parseJsonc, TASK_DETAIL, terminalCommand, writeVsCodeTasks, type OpenSession } from './resume.js';

let dir: string;
let sessions: string;
let project: string;
const cli = { node: 'C:/node/node.exe', entry: 'C:/npm/jirallm/dist/cli/index.js' };

/** A session the plugin marked open, with a transcript (unless `transcript` is false) written `ageMs` ago. */
function session(id: string, { transcript = true, ageMs = 0, title = '' } = {}) {
  writeFileSync(path.join(sessions, `${id}.open`), project);
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(path.join(sessions, `${id}.start`), [project, 'startup', file].join('\n'));
  if (title) writeFileSync(path.join(sessions, `${id}.title`), title);
  if (transcript) {
    writeFileSync(file, `${JSON.stringify({ type: 'user', message: { content: `first prompt of ${id}` } })}\n`);
    const t = new Date(Date.now() - ageMs);
    utimesSync(file, t, t);
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'jirallm-resume-'));
  sessions = path.join(dir, 'sessions');
  project = path.join(dir, 'workspace');
  mkdirSync(sessions);
  mkdirSync(project);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('openSessions', () => {
  it('lists the sessions left open, oldest first, named by their title or first prompt', () => {
    session('bbb', { ageMs: 1000, title: 'ZOD-4155 BTW rules' });
    session('aaa', { ageMs: 60_000 });
    expect(openSessions(sessions).map((s) => [s.id, s.title, s.cwd])).toEqual([
      ['aaa', 'first prompt of aaa', project],
      ['bbb', 'ZOD-4155 BTW rules', project],
    ]);
  });

  it('skips sessions untouched for days and the throwaway ones without a transcript', () => {
    session('old', { ageMs: 4 * 24 * 3600 * 1000 });
    session('throwaway', { transcript: false });
    session('new');
    expect(openSessions(sessions).map((s) => s.id)).toEqual(['new']);
    expect(existsSync(path.join(sessions, 'throwaway.open'))).toBe(true);
    // A day later the throwaway marker is cleaned up.
    expect(openSessions(sessions, 3, Date.now() + 25 * 3600 * 1000).map((s) => s.id)).toEqual(['new']);
    expect(existsSync(path.join(sessions, 'throwaway.open'))).toBe(false);
  });

  it('never reopens a headless run (claude -p), and drops its open mark', () => {
    session('headless');
    session('real');
    writeFileSync(path.join(dir, 'headless.jsonl'), `${JSON.stringify({ type: 'user', entrypoint: 'sdk-cli', message: { content: 'search jobs' } })}\n`);
    expect(openSessions(sessions).map((s) => s.id)).toEqual(['real']);
    expect(existsSync(path.join(sessions, 'headless.open'))).toBe(false);
  });
});

describe('lastOpenIds', () => {
  it('keeps the sessions whose heartbeats stopped together at the last shutdown, not one closed earlier', () => {
    const t = 1_800_000_000_000;
    session('earlier');
    session('a');
    session('b');
    session('runs');
    session('old-plugin');
    writeFileSync(path.join(sessions, 'earlier.alive'), String(t - LAST_OPEN_WINDOW_MS - 60_000));
    writeFileSync(path.join(sessions, 'a.alive'), String(t - 120_000));
    writeFileSync(path.join(sessions, 'b.alive'), String(t));
    writeFileSync(path.join(sessions, 'runs.alive'), String(t + 3600_000));
    const list = openSessions(sessions);
    expect(list.find((s) => s.id === 'b')?.aliveAt).toBe(t);
    expect([...lastOpenIds(list, (id) => id === 'runs')!].sort()).toEqual(['a', 'b']);
    // Before any heartbeat (an older plugin): unknown, every marked session counts.
    expect(lastOpenIds(list.filter((s) => s.id === 'old-plugin'), () => false)).toBeUndefined();
  });
});

describe('projectLeftOpen', () => {
  const now = Date.now();
  const mark = (id: string, ext: string, text = 'x') => writeFileSync(path.join(sessions, `${id}.${ext}`), text);

  it('keeps a pinned project an earlier shutdown stopped, not one that ended, was handed off or rests for days', () => {
    for (const id of ['bike', 'ticket', 'moved', 'rested', 'ended']) {
      session(id);
      mark(id, 'alive', String(now - (id === 'rested' ? PROJECT_LEFT_OPEN_MS + 60_000 : 15 * 3600_000)));
      if (id !== 'ticket') mark(id, 'project');
    }
    mark('moved', 'handedoff');
    rmSync(path.join(sessions, 'ended.open'));
    expect(['bike', 'ticket', 'moved', 'rested', 'ended'].filter((id) => projectLeftOpen(id, sessions, now))).toEqual(['bike']);
  });

  it("takes the file's time for a heartbeat a power cut left as null bytes", () => {
    mark('cut', 'alive', '\0'.repeat(13));
    const t = new Date(now - 3600_000);
    utimesSync(path.join(sessions, 'cut.alive'), t, t);
    expect(Math.abs(aliveAtOf('cut', sessions) - t.getTime())).toBeLessThan(1000);
    expect(aliveAtOf('never', sessions)).toBe(0);
  });
});

describe('Remote Control', () => {
  it('adds --remote-control with a shell-safe name only when asked', () => {
    expect(claudeResumeCommand('abc')).toBe('claude --resume abc');
    expect(claudeResumeArgs('abc', 'x "y"', 'handle the news')).toEqual(['--resume', 'abc', '--remote-control', 'x y', 'handle the news']);
    expect(claudeResumeCommand('abc', '/jirallm:implement ZOD-4455 "x" & del')).toBe('claude --resume abc --remote-control "jirallm:implement ZOD-4455 x del"');
    expect(remoteControlName('còn này anh')).toBe('còn này anh');
  });

  it('turns the lasting setting on and off', async () => {
    const file = path.join(sessions, 'cfg', 'remote-control');
    await runResume(undefined, { remoteControl: 'on', remoteControlFile: file, sessionsDir: sessions });
    expect(existsSync(file)).toBe(true);
    await runResume(undefined, { remoteControl: 'off', remoteControlFile: file, sessionsDir: sessions });
    expect(existsSync(file)).toBe(false);
    await expect(runResume(undefined, { remoteControl: 'maybe', remoteControlFile: file, sessionsDir: sessions })).rejects.toThrow(/on or off/);
  });
});

describe('isRunning', () => {
  it('counts a jirallm resume still waiting on its claude', () => {
    writeFileSync(path.join(sessions, 'r.resuming'), String(process.pid));
    expect(isRunning('r', sessions, Date.now() - 60_000)).toBe(true);
    expect(isRunning('other', sessions, Date.now() - 60_000)).toBe(false);
  });

  it('needs a live monitor started after this boot', () => {
    writeFileSync(path.join(sessions, 'a.monitor'), String(process.pid));
    expect(isRunning('a', sessions, Date.now() - 60_000)).toBe(true);
    // The same pid from before a reboot is someone else's now.
    expect(isRunning('a', sessions, Date.now() + 60_000)).toBe(false);
    writeFileSync(path.join(sessions, 'b.monitor'), '99999999');
    expect(isRunning('b', sessions, 0)).toBe(false);
    expect(isRunning('none', sessions, 0)).toBe(false);
  });

  it('a monitor left behind by a closed Claude Code (VS Code closed) does not count', () => {
    writeFileSync(path.join(sessions, 'c.monitor'), String(process.pid));
    // The handshake's Claude Code pid (4th line) is gone.
    writeFileSync(path.join(sessions, 'c.start'), `${sessions}\nstartup\nt.jsonl\n99999999\ncli`);
    expect(isRunning('c', sessions, Date.now() - 60_000)).toBe(false);
    writeFileSync(path.join(sessions, 'c.start'), `${sessions}\nstartup\nt.jsonl\n${process.pid}\ncli`);
    expect(isRunning('c', sessions, Date.now() - 60_000)).toBe(true);
  });
});

describe('writeVsCodeTasks', () => {
  const open = (id: string, title: string): OpenSession => ({ id, cwd: project, title, lastActivity: 1 });
  const tasksFile = () => path.join(project, '.vscode', 'tasks.json');
  const tasks = () => (JSON.parse(readFileSync(tasksFile(), 'utf-8')) as { tasks: Array<Record<string, unknown>> }).tasks;

  it('writes one terminal task per session and a folder-open task that starts them all', () => {
    const r = writeVsCodeTasks(project, [open('70ab4bf2-f36a', 'ZOD-4155 a very long title that goes on and on and on'), open('50e8e96b-a6a3', 'review')], cli);
    expect(r).toMatchObject({ changed: true, count: 2 });
    const [a, b, all] = tasks();
    expect(a).toMatchObject({
      label: 'claude: ZOD-4155 a very long title that goes on… (70ab4bf2)',
      detail: TASK_DETAIL,
      command: cli.node,
      args: [cli.entry, 'resume', '70ab4bf2-f36a', '--if-last'],
      options: { cwd: project },
    });
    expect(b!.label).toBe('claude: review (50e8e96b)');
    expect(all).toMatchObject({ label: COMPOUND_LABEL, dependsOn: [a!.label, b!.label], runOptions: { runOn: 'folderOpen' } });
  });

  it('keeps the user\'s own tasks (comments and trailing commas allowed) and replaces only its own', () => {
    mkdirSync(path.dirname(tasksFile()));
    writeFileSync(
      tasksFile(),
      '// my tasks\n{\n  "version": "2.0.0",\n  "tasks": [\n    { "label": "build // not a comment", "type": "shell", "command": "dotnet build", },\n  ],\n}\n'
    );
    writeVsCodeTasks(project, [open('a', 'one'), open('b', 'two')], cli);
    writeVsCodeTasks(project, [open('b', 'two')], cli);
    expect(tasks().map((t) => t.label)).toEqual(['build // not a comment', 'claude: two (b)', COMPOUND_LABEL]);
    expect(writeVsCodeTasks(project, [open('b', 'two')], cli).changed).toBe(false);
    writeVsCodeTasks(project, [], cli);
    expect(tasks().map((t) => t.label)).toEqual(['build // not a comment']);
  });

  it('creates no file when nothing is open, and leaves a file it cannot parse alone', () => {
    expect(writeVsCodeTasks(project, [], cli)).toMatchObject({ changed: false });
    expect(existsSync(tasksFile())).toBe(false);
    mkdirSync(path.dirname(tasksFile()));
    writeFileSync(tasksFile(), '{ "tasks": [ oops');
    expect(writeVsCodeTasks(project, [open('a', 'one')], cli).error).toMatch(/does not parse/);
    expect(readFileSync(tasksFile(), 'utf-8')).toBe('{ "tasks": [ oops');
  });
});

describe('parseJsonc', () => {
  it('keeps comment markers and escaped quotes inside strings', () => {
    expect(parseJsonc('{ "a": "x \\" // y", /* c */ "b": [1,], }')).toEqual({ a: 'x " // y', b: [1] });
  });
});

describe('terminalCommand', () => {
  it('opens Windows Terminal when installed, else a console window via start', () => {
    const wt = terminalCommand('abc', 'C:/my work', 'claude: x', 'win32', true);
    expect(wt.cmd).toBe('wt.exe');
    expect(wt.args.slice(0, 5)).toEqual(['new-tab', '--title', 'claude: x', '-d', 'C:/my work']);
    expect(wt.args.slice(-2)).toEqual(['resume', 'abc']);
    const start = terminalCommand('abc', 'C:/my work', 'claude: "x"', 'win32', false);
    expect(start.args.slice(0, 5)).toEqual(['/c', 'start', '"claude: x"', '/D', '"C:/my work"']);
  });

  it('quotes the folder for a POSIX shell', () => {
    const t = terminalCommand('abc', "/home/o'neil", 't', 'linux');
    const line = t.args.at(-1)!;
    expect(line.startsWith(`cd '/home/o'"'"'neil' && `.replace(`'"'"'`, String.raw`'\''`))).toBe(true);
    expect(line.endsWith(' resume abc')).toBe(true);
  });
});
