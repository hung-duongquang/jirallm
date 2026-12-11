import { afterEach, describe, expect, it, vi } from 'vitest';
import { phoneText, remindPhone, runNotify, splitNotice } from './notify.js';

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
  it('sends the notice and where to answer as a Slackbot reminder', async () => {
    const remind = vi.fn(async () => {});
    expect(await remindPhone('❓ #ccba ZOD-4547:  asks   reply?', undefined, remind)).toMatch(/sent/);
    expect(remind).toHaveBeenCalledWith('❓ #ccba ZOD-4547: asks reply?\nAnswer in the Claude app: https://claude.ai/code');
  });
  it('puts a link between the notice and the answer line', () => {
    expect(phoneText('x', 'https://example.test/pr/1')).toBe('x\nhttps://example.test/pr/1\nAnswer in the Claude app: https://claude.ai/code');
  });
  it('reports a Slack refusal instead of throwing', async () => {
    const remind = vi.fn(async () => {
      throw new Error('Slack reminders.add: not_allowed');
    });
    expect(await remindPhone('x', undefined, remind)).toBe('Phone: not sent (Slack reminders.add: not_allowed).');
  });
});
