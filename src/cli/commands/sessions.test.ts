import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { claudeSessions, endsMidTurn, makeProjectFolder, markShared, projectFolderWorkspace, removeSession, shownTitle, type SessionOverview } from './sessions.js';
import { changesReport, tagDelivery } from './watch.js';

describe('shownTitle', () => {
  it('is the custom title, else the AI title, as the terminal tab shows it (the last of each)', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'title-')), 't.jsonl');
    const ai = (t: string) => JSON.stringify({ type: 'ai-title', aiTitle: t });
    writeFileSync(file, [JSON.stringify({ type: 'user', message: { content: 'hi' } }), ai('Old'), ai('ZOD-4455 jirallm implementation'), ''].join('\n'));
    expect(shownTitle(file)).toBe('ZOD-4455 jirallm implementation');
    writeFileSync(file, [ai('ZOD-4455 work'), JSON.stringify({ type: 'custom-title', customTitle: '2 PR viplive · group DM' }), ai('Later AI')].join('\n'));
    expect(shownTitle(file)).toBe('2 PR viplive · group DM');
    expect(shownTitle(path.join(tmpdir(), 'missing-transcript.jsonl'))).toBe('');
  });
});

describe('endsMidTurn', () => {
  const file = (...entries: object[]) => {
    const f = path.join(mkdtempSync(path.join(tmpdir(), 'midturn-')), 't.jsonl');
    writeFileSync(f, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
    return f;
  };
  const prompt = { type: 'user', message: { content: 'fix it' } };
  const work = { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } };
  const result = { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } };
  const end = { type: 'system', subtype: 'turn_duration' };
  it('is true when a reboot cut a turn off, false once the turn ended', () => {
    expect(endsMidTurn(file(prompt, work, result))).toBe(true);
    expect(endsMidTurn(file(prompt))).toBe(true);
    expect(endsMidTurn(file(prompt, work, result, end))).toBe(false);
    expect(endsMidTurn(file(prompt, work, end, { type: 'system', subtype: 'away_summary' }))).toBe(false);
    expect(endsMidTurn(file(prompt, end, { type: 'user', message: { content: '<command-name>/exit</command-name>' } }))).toBe(false);
    expect(endsMidTurn(file(prompt, work, { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }))).toBe(false);
    expect(endsMidTurn(path.join(tmpdir(), 'no-such-transcript.jsonl'))).toBe(false);
  });
});

describe('claudeSessions', () => {
  it('lists recent sessions with what they were handed and whether Claude read it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sessions-'));
    const tmp = mkdtempSync(path.join(tmpdir(), 'sessions-tmp-'));
    writeFileSync(path.join(dir, 'CHANGES.md'), '\n## 2026-11-12 10:00\n\n- PR #12 (ZOD-1): CI failed\n');
    writeFileSync(path.join(tmp, 'abc.keys'), 'ZOD-1\n');
    writeFileSync(path.join(tmp, 'abc.title'), 'Fix the ION mock');
    tagDelivery(dir, 'abc', 'monitor', changesReport(dir, false, 20, 'abc', { keys: ['ZOD-1'], pushOnly: true }));
    writeFileSync(path.join(dir, 'CHANGES.md'), '\n## 2026-11-12 10:00\n\n- PR #12 (ZOD-1): CI failed\n\n## 2026-11-12 10:05\n\n- ZOD-1: Comments changed\n');
    // Claude read the monitor's delivery before the next prompt, so the prompt does not repeat it.
    writeFileSync(path.join(dir, '.changes.seen.d', 'abc.acked'), JSON.stringify({ n: 1, at: new Date().toISOString(), reply: 'Fixing CI' }));
    tagDelivery(dir, 'abc', 'prompt', changesReport(dir, true, 20, 'abc', { keys: ['ZOD-1'] }));

    const [s, ...rest] = claudeSessions(dir, 7, tmp);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({ id: 'abc', title: 'Fix the ION mock', keys: ['ZOD-1'], monitor: false, waiting: 0, reply: 'Fixing CI' });
    expect(s!.deliveries.map((d) => [d.n, d.via, d.read, d.items])).toEqual([
      [2, 'prompt', false, ['ZOD-1']],
      [1, 'monitor', true, ['PR #12 (ZOD-1)']],
    ]);
    expect(s!.deliveries[1]!.text).toMatch(/^Changes to this session's tickets \(ZOD-1;[^\n]*\n- PR #12 \(ZOD-1\): CI failed/);
  });

  it('lists a live session before its first delivery, titled from its transcript, and never a throwaway resume session', () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), 'sessions-')), 'jira-export');
    mkdirSync(dir);
    const tmp = mkdtempSync(path.join(tmpdir(), 'sessions-tmp-'));
    const transcript = path.join(tmp, 'real.jsonl');
    writeFileSync(
      transcript,
      [
        { type: 'user', isMeta: true, message: { content: '<local-command-caveat>x</local-command-caveat>' } },
        { type: 'user', message: { content: '<command-message>jirallm:implement</command-message>\n<command-name>/jirallm:implement</command-name>\n<command-args>ZOD-4155</command-args>' } },
      ].map((e) => JSON.stringify(e)).join('\n') + '\n'
    );
    const project = path.dirname(dir);
    writeFileSync(path.join(tmp, 'real.start'), `${project}\nresume\n${transcript}`);
    writeFileSync(path.join(tmp, 'throwaway.start'), `${project}\nstartup\n${path.join(tmp, 'missing.jsonl')}`);
    writeFileSync(path.join(tmp, 'throwaway.monitor'), String(process.pid));
    writeFileSync(path.join(tmp, 'elsewhere.start'), `${tmp}\nstartup\n${transcript}`);
    const list = claudeSessions(dir, 7, tmp);
    expect(list.map((s) => [s.id, s.live, s.title, s.deliveries.length])).toEqual([['real', true, '/jirallm:implement ZOD-4155', 0]]);
  });

  it('leaves out sessions idle for longer than the window', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sessions-'));
    mkdirSync(path.join(dir, '.changes.seen.d'));
    const log = path.join(dir, '.changes.seen.d', 'old.log');
    writeFileSync(log, JSON.stringify({ n: 1, at: '2026-01-01T00:00:00Z', via: 'prompt', items: ['ZOD-1'] }) + '\n');
    const old = new Date('2026-01-01T00:00:00Z');
    utimesSync(log, old, old);
    expect(claudeSessions(dir, 7, dir)).toEqual([]);
  });
});

describe('removeSession', () => {
  const id = '70ab4bf2-f36a-44e8-aa11-497a0c125fc3';
  const other = '22fe6fe9-0000-4000-8000-000000000000';
  const setup = () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), 'sessions-')), 'jira-export');
    const seen = path.join(dir, '.changes.seen.d');
    mkdirSync(seen, { recursive: true });
    const tmp = mkdtempSync(path.join(tmpdir(), 'sessions-tmp-'));
    for (const s of [id, other]) {
      for (const ext of ['', '.start', '.keys', '.title', '.follow', '.open']) writeFileSync(path.join(tmp, s + ext), 'x');
      for (const ext of ['', '.log', '.acked', '.pushed', '.reply']) writeFileSync(path.join(seen, s + ext), 'x');
    }
    return { dir, seen, tmp };
  };

  it('hides the session and stops its reopen, but keeps its records for a later /resume', () => {
    const { dir, seen, tmp } = setup();
    // A transcript written just now: both sessions are live, so the view lists them.
    for (const s of [id, other]) {
      writeFileSync(path.join(tmp, s + '.jsonl'), '');
      writeFileSync(path.join(tmp, s + '.start'), [path.dirname(dir), 'startup', path.join(tmp, s + '.jsonl')].join('\n'));
    }
    expect(claudeSessions(dir, 7, tmp).map((s) => s.id).sort()).toEqual([other, id].sort());
    expect(removeSession(id, dir, tmp)).toBe(2);
    expect(claudeSessions(dir, 7, tmp).map((s) => s.id)).toEqual([other]);
    expect(existsSync(path.join(tmp, id + '.open'))).toBe(false);
    for (const ext of ['.keys', '.follow', '.title']) expect(existsSync(path.join(tmp, id + ext))).toBe(true);
    expect(existsSync(path.join(seen, id + '.log'))).toBe(true);
    expect(readdirSync(tmp).filter((f) => f.startsWith(other) && !f.endsWith('.jsonl'))).toHaveLength(6);
    // Resumed: the SessionStart hook drops the hidden mark, and the session is listed again.
    rmSync(path.join(tmp, id + '.hidden'));
    expect(claudeSessions(dir, 7, tmp).map((s) => s.id)).toContain(id);
  });

  it('refuses a running session and anything that is not a session id', () => {
    const { dir, tmp } = setup();
    writeFileSync(path.join(tmp, id + '.monitor'), String(process.pid));
    expect(() => removeSession(id, dir, tmp)).toThrow(/running/);
    expect(existsSync(path.join(tmp, id + '.start'))).toBe(true);
    expect(() => removeSession('..', dir, tmp)).toThrow(/Not a session id/);
  });
});

describe('shared items', () => {
  it('flags what two running sessions both follow, not a closed one or the channel below a thread', () => {
    const s = (id: string, keys: string[], running = true) => ({ id, title: `T ${id}`, keys, running }) as SessionOverview;
    const list = [s('a', ['ZOD-1', 'below/c1-1', 'pr/o/r/2']), s('b', ['ZOD-1', 'below/c1-1']), s('c', ['pr/o/r/2'], false)];
    markShared(list);
    expect(list[0]!.shared).toEqual([{ item: 'ZOD-1', with: 'T b' }]);
    expect(list[1]!.shared).toEqual([{ item: 'ZOD-1', with: 'T a' }]);
    expect(list[2]!.shared).toBeUndefined();
  });
});

describe('project folders', () => {
  it('lists the sessions of a project folder of this workspace, not of other folders', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'ws-'));
    const dir = path.join(workspace, 'jira-export');
    mkdirSync(dir);
    const folder = path.join(mkdtempSync(path.join(tmpdir(), 'side-')), 'side-income');
    makeProjectFolder(folder, workspace);
    expect(projectFolderWorkspace(folder)).toBe(path.resolve(workspace));
    expect(projectFolderWorkspace(workspace)).toBeUndefined();
    expect(() => makeProjectFolder(folder, folder)).toThrow(/no jirallm workspace/);
    const tmp = mkdtempSync(path.join(tmpdir(), 'sessions-tmp-'));
    const transcript = path.join(tmp, 'p.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'plan the week' } }) + '\n');
    writeFileSync(path.join(tmp, 'p.start'), `${folder}\nstartup\n${transcript}`);
    writeFileSync(path.join(tmp, 'p.project'), '');
    writeFileSync(path.join(tmp, 'o.start'), `${tmp}\nstartup\n${transcript}`);
    expect(claudeSessions(dir, 7, tmp).map((s) => [s.id, s.project])).toEqual([['p', true]]);
  });
});
