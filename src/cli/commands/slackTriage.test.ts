import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readTags } from './slackTags.js';
import { applyVerdict, parseVerdict, runSlackTriage, triagePrompt } from './slackTriage.js';

const DIR = 'c1-1000000000000001';

function setup() {
  const outputDir = mkdtempSync(path.join(tmpdir(), 'jirallm-triage-'));
  const sessionsDir = mkdtempSync(path.join(tmpdir(), 'jirallm-triage-s-'));
  writeFileSync(path.join(outputDir, '.slack-tags.json'), JSON.stringify({ tags: [{ dir: DIR, url: 'https://s/x', from: 'Trang', where: 'a group DM', text: '@…', ts: '1' }] }));
  return { outputDir, sessionsDir, open: vi.fn(), show: vi.fn() };
}

describe('parseVerdict', () => {
  it('reads the JSON line, also inside prose or a code fence', () => {
    expect(parseVerdict('```json\n{"kind":"ticket","key":"ZOD-4383","summary":"F2 praktijk search"}\n```')).toEqual({ kind: 'ticket', key: 'ZOD-4383', summary: 'F2 praktijk search' });
    expect(parseVerdict('{"kind":"chat","summary":"joke"}')).toEqual({ kind: 'chat', summary: 'joke' });
  });
  it('drops a malformed key and refuses an unknown kind or no JSON', () => {
    expect(parseVerdict('{"kind":"request","key":"see PR","summary":"x"}')).toEqual({ kind: 'request', summary: 'x' });
    expect(parseVerdict('{"kind":"maybe","summary":"x"}')).toBeUndefined();
    expect(parseVerdict('I could not read it')).toBeUndefined();
  });
});

describe('triagePrompt', () => {
  it('is read-only, names the images and no ticket key (the prompt hook would take a named ticket)', () => {
    const p = triagePrompt('t.md', ['a.png']);
    expect(p).toContain('no writes');
    expect(p).not.toMatch(/ZOD-\d/);
    expect(p).toContain('a.png');
    expect(p).toContain('When unsure between chat and the others, answer "request"');
  });
});

describe('applyVerdict', () => {
  it('chat: quietly marked in the inbox, no session, no toast', () => {
    const s = setup();
    expect(applyVerdict(s.outputDir, DIR, { kind: 'chat', summary: 'banter' }, s)).toBe('chat');
    expect(readTags(s.outputDir).tags[0]).toMatchObject({ triage: 'FYI: banter' });
    expect(s.open).not.toHaveBeenCalled();
    expect(s.show).not.toHaveBeenCalled();
  });

  it('a ticket a running session works on: handed to it', () => {
    const s = setup();
    writeFileSync(path.join(s.sessionsDir, 's1.monitor'), String(process.pid));
    writeFileSync(path.join(s.sessionsDir, 's1.keys'), 'ZOD-4383');
    expect(applyVerdict(s.outputDir, DIR, { kind: 'ticket', key: 'ZOD-4383', summary: 'F2' }, s)).toBe('routed');
    expect(readFileSync(path.join(s.sessionsDir, 's1.follow'), 'utf8')).toContain(`slack/${DIR}`);
    expect(s.show.mock.calls[0]![0]).toBe('Trang tagged you → the ZOD-4383 session has it');
    expect(s.open).not.toHaveBeenCalled();
  });

  it('a ticket nobody runs, or a request: a session opens on it and a toast says so', () => {
    const s = setup();
    expect(applyVerdict(s.outputDir, DIR, { kind: 'ticket', key: 'ZOD-9', summary: 'deploy' }, s)).toBe('opened');
    expect(s.open).toHaveBeenCalledTimes(1);
    expect(s.show.mock.calls[0]![0]).toBe('Trang tagged you → Claude opened a session on it');
    expect(readTags(s.outputDir).tags[0]!.openedAt).toBeTruthy();
    // A second triage of the same thread (a new reply came in first) opens no second session.
    expect(applyVerdict(s.outputDir, DIR, { kind: 'request', summary: 'look at PRD' }, s)).toBe('opened');
    expect(s.open).toHaveBeenCalledTimes(1);
  });
});

describe('pickOwner', () => {
  it('with several sessions on the ticket: the one following the thread, else the one prompted last', async () => {
    const { pickOwner } = await import('./slackTriage.js');
    const { utimesSync } = await import('node:fs');
    const s = setup();
    for (const id of ['a', 'b']) {
      writeFileSync(path.join(s.sessionsDir, `${id}.monitor`), String(process.pid));
      writeFileSync(path.join(s.sessionsDir, `${id}.keys`), 'ZOD-1');
      writeFileSync(path.join(s.sessionsDir, `${id}.last`), 'x');
    }
    utimesSync(path.join(s.sessionsDir, 'a.last'), new Date(1000), new Date(1000));
    expect(pickOwner('ZOD-1', DIR, s.sessionsDir)).toEqual({ session: 'b', key: 'ZOD-1' });
    writeFileSync(path.join(s.sessionsDir, 'a.follow'), `slack/${DIR}`);
    expect(pickOwner('ZOD-1', DIR, s.sessionsDir)).toEqual({ session: 'a', key: 'ZOD-1' });
    expect(pickOwner('ZOD-2', DIR, s.sessionsDir)).toBeUndefined();
  });
});

describe('runSlackTriage --grace', () => {
  it('waits first, and leaves a thread the user dismissed meanwhile alone (no headless Claude, no session)', async () => {
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'jl-grace-')), 'jira-export');
    const dir = 'c1-1700000000000001';
    mkdirSync(path.join(out, 'slack', dir), { recursive: true });
    writeFileSync(path.join(out, 'slack', dir, 'thread.md'), '# thread\n');
    writeFileSync(path.join(out, '.slack-tags.json'), JSON.stringify({ tags: [{ dir, url: 'u', from: 'HR', where: 'a group DM', text: 'like the post', ts: '1700000000.000001' }] }));
    const sleep = vi.fn(async () => {
      // The user hits Dismiss in the toast while the triage waits.
      writeFileSync(path.join(out, '.slack-tags.json'), JSON.stringify({ tags: [{ dir, url: 'u', from: 'HR', where: 'a group DM', text: 'like the post', ts: '1700000000.000001', dismissed: 'x', muted: true }] }));
    });
    expect(await runSlackTriage(dir, { outputDir: out, grace: 120, sleep })).toBe('dismissed');
    expect(sleep).toHaveBeenCalledWith(120_000);
  });
});

describe('dismissing from Slack with a :no_bell: reaction', () => {
  const setup = () => {
    const out = path.join(mkdtempSync(path.join(tmpdir(), 'jl-bell-')), 'jira-export');
    const now = Date.now();
    const ts = (now / 1000 - 60).toFixed(6);
    const dirs = ['c1-1700000000000001', 'c1-1700000000000002'];
    for (const d of dirs) {
      mkdirSync(path.join(out, 'slack', d), { recursive: true });
      writeFileSync(path.join(out, 'slack', d, 'thread.md'), '# thread\n');
    }
    const url = 'https://x.slack.com/archives/C1/p1700000000000001';
    writeFileSync(path.join(out, '.slack-tags.json'), JSON.stringify({ tags: dirs.map((dir) => ({ dir, url, from: 'HR', where: 'a group DM', text: 'like it', ts })) }));
    return { out, dirs, ts, now };
  };
  // Me: U1. The first thread's tag has my :no_bell:, the second only someone else's.
  const client = (mineOn: string) => ({
    selfId: async () => 'U1',
    call: async <T>(_m: string, p: Record<string, string>) =>
      ({ message: { reactions: [{ name: 'no_bell', users: p.timestamp === mineOn ? ['U1'] : ['U2'] }] } }) as T,
  });

  it('dismisses the recent tags the user reacted to, not those someone else reacted to', async () => {
    const { reactionDismissals } = await import('./slackTags.js');
    const { out, ts, now } = setup();
    const sessions = mkdtempSync(path.join(tmpdir(), 'jl-bell-s-'));
    const waved = await reactionDismissals(out, client(ts), now, { sessionsDir: sessions });
    expect(waved).toEqual(['c1-1700000000000001', 'c1-1700000000000002']);
    expect(readTags(out).tags.every((t) => t.dismissed && t.muted)).toBe(true);
    const other = setup();
    expect(await reactionDismissals(other.out, client('0'), other.now, { sessionsDir: sessions })).toEqual([]);
  });

  it('the triage leaves a thread alone once the user reacted :no_bell: to the tag', async () => {
    const { out, dirs, ts } = setup();
    expect(await runSlackTriage(dirs[0]!, { outputDir: out, client: client(ts) })).toBe('dismissed');
    expect(readTags(out).tags.find((t) => t.dir === dirs[0])?.muted).toBe(true);
  });
});

describe('team asks', () => {
  it('needs both a group address and an ask', async () => {
    const { looksLikeTeamAsk } = await import('./slackTags.js');
    expect(looksLikeTeamAsk('Hey you guys, the first version of the ai toolkit is here. If you want to try it out and provide me feedback, most welcome.')).toBe(true);
    expect(looksLikeTeamAsk('Hi all, the release went out tonight.')).toBe(false);
    expect(looksLikeTeamAsk('Can you check the build?')).toBe(false);
  });

  it('triages a channel-wide message strictly, chat when unsure', async () => {
    const { triagePrompt } = await import('./slackTriage.js');
    const p = triagePrompt('t.md', [], true);
    expect(p).toMatch(/When unsure, answer "chat"/);
    expect(p).not.toMatch(/^A teammate tagged me/);
  });
});

describe('team ask triage scope', () => {
  it('keeps company HR and social asks out', async () => {
    const { triagePrompt } = await import('./slackTriage.js');
    expect(triagePrompt('t.md', [], true)).toMatch(/awards, nominations, votes/);
  });
});
