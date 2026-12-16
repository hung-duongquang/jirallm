import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendChanges, changesReport, concerns, newMessagesQuote, ownRepliesOnly, tagDelivery } from './watch.js';
import { RUN_ON_BATTERY_PS } from './watchTask.js';

let dir: string;
const log = (entries: Array<[string, string[]]>) =>
  writeFileSync(path.join(dir, 'CHANGES.md'), `# Changes\n\n${entries.map(([stamp, lines]) => `## ${stamp}\n${lines.join('\n')}\n`).join('\n')}`);

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'jirallm-focus-'));
  log([
    ['2026-11-11 09:31', ['- ZOD-4001: status: To Do → Code Review', '- ZOD-4082: Comments changed']],
    ['2026-11-11 09:33', ['- PR #3198 (ZOD-4001): copilot reviewed: COMMENTED — jirallm pr-status 3198', '- slack/c0-1: 1 new reply in "ZOD-4082 resend"']],
  ]);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('concerns', () => {
  it('matches whole keys only', () => {
    expect(concerns('- PR #3198 (ZOD-4001): x', ['ZOD-4001'])).toBe(true);
    expect(concerns('- ZOD-40011: x', ['ZOD-4001'])).toBe(false);
    expect(concerns('- XZOD-4001: x', ['ZOD-4001'])).toBe(false);
    expect(concerns('- ZOD-4001: x', [])).toBe(false);
  });
});

describe('a followed Slack thread', () => {
  it('pushes its new replies even when the thread title names no ticket', () => {
    log([['2026-11-12 10:31', ['- slack/c0asdakdk9t-1794453154441869: 1 new reply in "cái current phase nó empty"', '- ZOD-4001: Comments changed']]]);
    // As runChanges passes them: upper-cased.
    const report = changesReport(dir, false, 20, 's9', { keys: ['SLACK/C0ASDAKDK9T-1794453154441869'], pushOnly: true })!;
    expect(report).toContain("Changes to this session's tickets (its Slack thread;");
    expect(report).toContain('- slack/c0asdakdk9t-1794453154441869: 1 new reply');
    expect(report).not.toContain('ZOD-4001');
    expect(concerns('- slack/c0asdakdk9t-17944531544418690: x', ['SLACK/C0ASDAKDK9T-1794453154441869'])).toBe(false);
  });
});

describe('a followed Confluence page', () => {
  it('pushes its new versions, matched by page id whatever the folder slug', () => {
    log([['2026-11-12 11:40', ['- confluence/2190574225-payment-module: "Payment module" v3 → v4', '- ZOD-4001: Comments changed']]]);
    const report = changesReport(dir, false, 20, 's10', { keys: ['CONFLUENCE/2190574225'], pushOnly: true })!;
    expect(report).toContain("Changes to this session's tickets (its Confluence page;");
    expect(report).toContain('- confluence/2190574225-payment-module: "Payment module" v3 → v4');
    expect(report).not.toContain('ZOD-4001');
    expect(concerns('- confluence/21905742250-other: x', ['CONFLUENCE/2190574225'])).toBe(false);
  });
});

describe('changes focused on a session', () => {
  it('prints the session tickets in full and others as one line of names', () => {
    const report = changesReport(dir, true, 20, 's1', { keys: ['ZOD-4082'] })!;
    expect(report).toContain("Changes to this session's tickets (ZOD-4082");
    expect(report).toContain('- ZOD-4082: Comments changed');
    expect(report).toContain('- slack/c0-1: 1 new reply in "ZOD-4082 resend"');
    expect(report).not.toContain('copilot');
    expect(report).toMatch(/Other changes, not this session's tickets .*: ZOD-4001, PR #3198$/);
    expect(changesReport(dir, true, 20, 's1', { keys: ['ZOD-4082'] })).toBeNull();
  });

  it('gives a session without tickets only the line of names', () => {
    const report = changesReport(dir, true, 20, 's2', { keys: [] })!;
    expect(report.split('\n')).toHaveLength(1);
    expect(report).toContain('ZOD-4001, ZOD-4082, PR #3198, a Slack thread');
  });

  it('lets the monitor push only the session tickets, once, without repeating them on the next prompt', () => {
    const pushed = tagDelivery(dir, 's3', 'monitor', changesReport(dir, true, 20, 's3', { keys: ['ZOD-4001'], pushOnly: true }))!;
    expect(pushed).toContain('- ZOD-4001: status');
    expect(pushed).toContain('PR #3198');
    expect(pushed).not.toContain('Other changes');
    expect(changesReport(dir, true, 20, 's3', { keys: ['ZOD-4001'], pushOnly: true })).toBeNull();
    // Claude acted after the delivery (the PostToolUse/Stop hooks write the receipt).
    writeFileSync(path.join(dir, '.changes.seen.d', 's3.acked'), JSON.stringify({ n: 1, at: '2026-11-11T09:40:00Z' }));
    const prompt = changesReport(dir, true, 20, 's3', { keys: ['ZOD-4001'] })!;
    expect(prompt).not.toContain('Changes to this session');
    expect(prompt).toContain('Other changes, not this session\'s tickets (only on request: `jirallm changes`): ZOD-4082, a Slack thread');
  });

  it('hands a pushed change to the next prompt when the session never read it (closed before its report arrived)', () => {
    tagDelivery(dir, 's5', 'monitor', changesReport(dir, true, 20, 's5', { keys: ['ZOD-4001'], pushOnly: true }));
    const prompt = changesReport(dir, true, 20, 's5', { keys: ['ZOD-4001'] })!;
    expect(prompt).toContain('Changes to this session');
    expect(prompt).toContain('PR #3198');
  });

  it("does not wake a session for the user's own Slack activity, but hands it to the next prompt", () => {
    log([
      ['2026-11-12 10:31', ['- slack/c0-1: 1 new reply (all by me) in "ZOD-4082 resend" — new: Hung: "done, merged"']],
      ['2026-11-12 10:32', ['- slack/c0-2: 1 new reply in "deploy" — new: Trang: "can you check ZOD-4001?"']],
    ]);
    expect(changesReport(dir, true, 20, 's6', { keys: ['slack/c0-1'], pushOnly: true })).toBeNull();
    expect(changesReport(dir, true, 20, 's6', { keys: ['slack/c0-1'] })).toContain('done, merged');
    // A ticket named only in a quoted reply does not make the thread that ticket's.
    expect(changesReport(dir, true, 20, 's7', { keys: ['ZOD-4001'], pushOnly: true })).toBeNull();
  });

  it('holds back only my own replies; my own reaction (✅ done) wakes the session', () => {
    const none = { reactions: 0, edited: 0, deleted: 0 };
    expect(ownRepliesOnly('UME', { ...none, freshAuthors: ['UME', 'UME'] })).toBe(true);
    expect(ownRepliesOnly('UME', { ...none, freshAuthors: ['UME', 'U2'] })).toBe(false);
    expect(ownRepliesOnly('UME', { ...none, freshAuthors: [], reactions: 1 })).toBe(false);
    expect(ownRepliesOnly('UME', { ...none, freshAuthors: ['UME'], edited: 1 })).toBe(false);
    expect(ownRepliesOnly('', { ...none, freshAuthors: ['UME'] })).toBe(false);
  });

  it('pushes nothing for a session without tickets', () => {
    expect(changesReport(dir, true, 20, 's4', { keys: [], pushOnly: true })).toBeNull();
  });
});

describe('appendChanges', () => {
  it('stamps an entry after every one above it, so a monitor already past them still pushes it', () => {
    log([['2026-11-11 09:33:06', ['- slack/c0-1: 1 new reply in "ZOD-4082 resend"']]]);
    expect(changesReport(dir, true, 20, 's8', { keys: ['ZOD-4082'], pushOnly: true })).toContain('slack/c0-1');
    // A poll that started at 09:33:01 finishes after the 09:33:06 entry was written.
    const stamp = appendChanges(dir, ['ZOD-4082: Comments changed'], new Date(2026, 10, 11, 9, 33, 1));
    expect(stamp).toBe('2026-11-11 09:33:07');
    expect(changesReport(dir, true, 20, 's8', { keys: ['ZOD-4082'], pushOnly: true })).toContain('- ZOD-4082: Comments changed');
  });
});

describe('the scheduled watch on a laptop', () => {
  it('is allowed to start and keep running on battery, changing only a task that is not', () => {
    expect(RUN_ON_BATTERY_PS).toContain("Get-ScheduledTask -TaskName 'jirallm watch'");
    expect(RUN_ON_BATTERY_PS).toContain('DisallowStartIfOnBatteries = $false');
    expect(RUN_ON_BATTERY_PS).toContain('StopIfGoingOnBatteries = $false');
    expect(RUN_ON_BATTERY_PS).toMatch(/if \(\$t\.Settings\.DisallowStartIfOnBatteries -or \$t\.Settings\.StopIfGoingOnBatteries\)/);
  });
});

describe('newMessagesQuote', () => {
  it('quotes the replies an export marked new, short, newest last, without the channel part', () => {
    const md = [
      '---', 'slack:', '  title: "x"', '---', '# x', '',
      '## Hung Duong Quang · 2026-11-26 13:56', '', 'old one', '',
      '## Anne Erdtsieck · 2026-11-26 14:44 (new)', '', 'Granted.', '![image](F1-image.png)', '',
      '## Koen Ekelschot · 2026-11-26 15:40 (edited) (new)', '', `${'long '.repeat(80)}`, '',
      '# In the channel, outside the thread', '', '## Linh · 2026-11-26 16:00 (new)', '', 'unrelated',
    ].join('\n');
    const q = newMessagesQuote(md);
    expect(q.startsWith('Anne: "Granted." · Koen: "long long')).toBe(true);
    expect(q).toContain('…"');
    expect(q).not.toContain('unrelated');
    expect(newMessagesQuote('## A · t\n\nold')).toBe('');
  });
});

describe('a pinned project', () => {
  it('hears what it follows and nothing about the workspace tickets', () => {
    const id = `project-${process.pid}-${Date.now()}`;
    const pin = path.join(os.tmpdir(), 'jirallm-sessions', `${id}.project`);
    mkdirSync(path.dirname(pin), { recursive: true });
    writeFileSync(pin, '');
    try {
      log([['2026-12-16 10:00', ['- feed/hn/7: 1 new comment on "Show HN" — a: "b"', '- ZOD-4001: Comments changed']]]);
      const report = changesReport(dir, true, 20, id, { keys: ['feed/hn/7'] })!;
      expect(report).toContain('- feed/hn/7: 1 new comment');
      expect(report).not.toContain('Other changes');
      expect(report).not.toContain('ZOD-4001');
    } finally {
      rmSync(pin, { force: true });
    }
  });
});
