import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { completePhone, phoneText, remindPhone, runNotify, splitNotice, type PhoneClient } from './notify.js';

describe('splitNotice', () => {
  it('uses the part before the first colon as the title', () => {
    expect(splitNotice('ZOD-4455 · Linh: pull main + deploy feature3 → on it')).toEqual({ title: 'ZOD-4455 · Linh', body: 'pull main + deploy feature3 → on it' });
  });
  it('falls back to a jirallm title without a short lead', () => {
    expect(splitNotice('deployed to Feature3')).toEqual({ title: 'jirallm', body: 'deployed to Feature3' });
  });
});

describe('runNotify', () => {
  afterEach(() => vi.restoreAllMocks());
  it('shows one toast with an Open button for the link', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const show = vi.fn();
    runNotify(['ZOD-1 · Linh:', 'deploy', 'feature3'], { url: 'https://slack.test/x', show });
    expect(show).toHaveBeenCalledWith('ZOD-1 · Linh', ['deploy feature3'], 'https://slack.test/x', [{ label: 'Open', url: 'https://slack.test/x' }]);
  });
  it('refuses an empty message', () => {
    expect(() => runNotify([], { show: vi.fn() })).toThrow(/Nothing to notify/);
  });
});

describe('remindPhone', () => {
  const client = (items: string[], onRemind: () => void = () => {}) => {
    const c = {
      remindSelf: vi.fn(async (_text: string) => {
        onRemind();
        return items;
      }),
      completeLater: vi.fn(async (_id: string) => {}),
    };
    return c as typeof c & PhoneClient;
  };
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = '';
  });

  it('sends the notice and where to answer; without a session it completes the reminder once it fired', async () => {
    const c = client(['Sa1']);
    expect(await remindPhone('❓ #ccba ZOD-4547:  asks   reply?', { client: c })).toMatch(/marked complete/);
    expect(c.remindSelf).toHaveBeenCalledWith('❓ #ccba ZOD-4547: asks reply?\nAnswer in the Claude app: https://claude.ai/code');
    expect(c.completeLater).toHaveBeenCalledWith('Sa1');
  });
  it('keeps the reminder in Later while the session question is still open, recording it in .asks', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'phone-'));
    const file = path.join(dir, 's1.asks');
    writeFileSync(file, JSON.stringify({ at: 'T1', text: 'q?' }));
    const c = client(['Sa1']);
    expect(await remindPhone('x', { session: 's1', sessionsDir: dir, client: c })).toMatch(/until you answer/);
    expect(c.completeLater).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ at: 'T1', text: 'q?', phone: ['Sa1'] });
  });
  it('completes it right away when the question was answered while it fired', async () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'phone-'));
    const file = path.join(dir, 's1.asks');
    writeFileSync(file, JSON.stringify({ at: 'T1', text: 'q?' }));
    const c = client(['Sa1'], () => rmSync(file));
    await remindPhone('x', { session: 's1', sessionsDir: dir, client: c });
    expect(c.completeLater).toHaveBeenCalledWith('Sa1');
    expect(() => readFileSync(file)).toThrow();
  });
  it('puts a link between the notice and the answer line', () => {
    expect(phoneText('x', 'https://example.test/pr/1')).toBe('x\nhttps://example.test/pr/1\nAnswer in the Claude app: https://claude.ai/code');
  });
  it('reports a Slack refusal instead of throwing', async () => {
    const c = client([]);
    c.remindSelf.mockRejectedValueOnce(new Error('Slack reminders.add: not_allowed'));
    expect(await remindPhone('x', { client: c })).toBe('Phone: not sent (Slack reminders.add: not_allowed).');
  });
  it('completePhone completes only plausible item ids', async () => {
    const c = client([]);
    await completePhone(['Sa1', 'bad id;'], c);
    expect(c.completeLater.mock.calls).toEqual([['Sa1']]);
  });
});

describe('sweepPhone', () => {
  it("completes jirallm's To-do items no open question holds, leaves the rest", async () => {
    const { sweepPhone, phoneText } = await import('./notify.js');
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
    writeFileSync(path.join(dir, 'a.asks'), JSON.stringify({ at: 'T', text: 'q?', phone: ['Held'] }));
    const now = 1_797_906_000_000;
    const old = now / 1000 - 600;
    const items = [
      { id: 'Stale', created: old, text: phoneText('❓ #4e37 Review prep: asks Shall I post?') },
      { id: 'Held', created: old, text: phoneText('❓ #a: asks q?') },
      { id: 'Fresh', created: now / 1000 - 30, text: phoneText('❓ #b: asks r?') },
      { id: 'Mine', created: old, text: 'buy milk' },
    ];
    const done: string[] = [];
    const out = await sweepPhone({ openLaterReminders: async () => items, completeLater: async (id) => void done.push(id) }, dir, now);
    expect(out).toEqual(['Stale']);
    expect(done).toEqual(['Stale']);
    // A handed-off session's question no longer holds its reminder, and its file goes.
    writeFileSync(path.join(dir, 'a.handedoff'), '');
    expect(await sweepPhone({ openLaterReminders: async () => items, completeLater: async () => {} }, dir, now)).toEqual(['Stale', 'Held']);
    expect(existsSync(path.join(dir, 'a.asks'))).toBe(false);
  });
});
