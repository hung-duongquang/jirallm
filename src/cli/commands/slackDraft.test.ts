import { describe, expect, it } from 'vitest';
import type { SlackClient } from '../../lib/slack.js';
import { richInline, toSlackRichText } from '../../lib/slackFormat.js';
import { draftDestination, padDraftTs, SlackDrafts, withThreadParent } from './slackDraft.js';

describe('toSlackRichText', () => {
  it('turns markdown into the rich text Slack stores for a typed message', () => {
    const block = toSlackRichText('**Fixed** in `#3446`, see [the PR](https://gh/pr/1).\n\n- deployed to *feature3*\n- ping <@U123>\n\n```\nx = 1\n```');
    expect(block.elements).toEqual([
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: 'Fixed', style: { bold: true } },
          { type: 'text', text: ' in ' },
          { type: 'text', text: '#3446', style: { code: true } },
          { type: 'text', text: ', see ' },
          { type: 'link', url: 'https://gh/pr/1', text: 'the PR' },
          { type: 'text', text: '.\n' },
        ],
      },
      {
        type: 'rich_text_list',
        style: 'bullet',
        indent: 0,
        elements: [
          { type: 'rich_text_section', elements: [{ type: 'text', text: 'deployed to ' }, { type: 'text', text: 'feature3', style: { italic: true } }] },
          { type: 'rich_text_section', elements: [{ type: 'text', text: 'ping ' }, { type: 'user', user_id: 'U123' }] },
        ],
      },
      { type: 'rich_text_preformatted', elements: [{ type: 'text', text: 'x = 1' }] },
    ]);
  });

  it('keeps Slack links, bare URLs and line breaks; a table becomes one bullet per row', () => {
    expect(richInline('see <https://a.b|here> and https://c.d')).toEqual([
      { type: 'text', text: 'see ' },
      { type: 'link', url: 'https://a.b', text: 'here' },
      { type: 'text', text: ' and ' },
      { type: 'link', url: 'https://c.d' },
    ]);
    expect(toSlackRichText('a\nb').elements).toEqual([{ type: 'rich_text_section', elements: [{ type: 'text', text: 'a\nb' }] }]);
    const table = toSlackRichText('| Env | Who |\n|---|---|\n| feature3 | Trang |').elements[0];
    expect(table).toEqual({
      type: 'rich_text_list',
      style: 'bullet',
      indent: 0,
      elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: 'feature3', style: { bold: true } }, { type: 'text', text: ' — Trang' }] }],
    });
  });
});

describe('slack:draft', () => {
  const link = { workspace: 'ws', channel: 'C1', ts: '1793000000.000200', threadTs: '1793000000.000100' };

  it('replies in the thread of the linked message, or in the conversation with --top-level', () => {
    expect(draftDestination(link)).toEqual({ channel_id: 'C1', thread_ts: '1793000000.000100', broadcast: false });
    expect(draftDestination({ ...link, threadTs: undefined })).toEqual({ channel_id: 'C1', thread_ts: '1793000000.000200', broadcast: false });
    expect(draftDestination(link, true)).toEqual({ channel_id: 'C1' });
    expect(padDraftTs('1700000000.123')).toBe('1700000000.1230000');
  });

  const fake = (drafts: unknown[]) => {
    const calls: Array<[string, Record<string, string>]> = [];
    const client = {
      call: async (method: string, params: Record<string, string>) => {
        calls.push([method, params]);
        return method === 'drafts.list' ? { ok: true, drafts } : { ok: true, draft: { id: 'Dnew' } };
      },
    } as unknown as SlackClient;
    return { client, calls };
  };

  it('creates a draft, or replaces the one already waiting in that thread', async () => {
    const dest = draftDestination(link);
    const a = fake([{ id: 'Dother', destinations: [{ channel_id: 'C1', thread_ts: '9.9' }], last_updated_ts: '1.1' }]);
    expect(await new SlackDrafts(a.client).save(dest, 'hi **there**')).toEqual({ id: 'Dnew', updated: false });
    const [method, params] = a.calls[1]!;
    expect(method).toBe('drafts.create');
    expect(JSON.parse(params.destinations!)).toEqual([dest]);
    expect(JSON.parse(params.blocks!)[0].elements[0].elements[1]).toEqual({ type: 'text', text: 'there', style: { bold: true } });
    expect(params.is_from_composer).toBe('false'); // a thread reply, as Slack's apps mark it

    const b = fake([{ id: 'Dold', destinations: [{ channel_id: 'C1', thread_ts: '1793000000.000100' }], last_updated_ts: '1700000000.5' }]);
    expect(await new SlackDrafts(b.client).save(dest, 'v2')).toEqual({ id: 'Dnew', updated: true });
    expect(b.calls[1]![0]).toBe('drafts.update');
    expect(b.calls[1]![1]).toMatchObject({ draft_id: 'Dold', client_last_updated_ts: '1700000000.5000000' });
  });

  it('drafts a reply linked without thread_ts in its thread, not under the reply', async () => {
    const reply = { ...link, ts: '1797239596.844909', threadTs: undefined };
    const slack = (messages: unknown[]) => ({ call: async () => ({ ok: true, messages }) }) as unknown as SlackClient;
    expect((await withThreadParent(slack([{ ts: reply.ts, thread_ts: '1797233070.306699' }]), reply)).threadTs).toBe('1797233070.306699');
    expect((await withThreadParent(slack([{ ts: reply.ts }]), reply)).threadTs).toBeUndefined(); // a channel message: its own thread
    expect((await withThreadParent(slack([{ ts: reply.ts, thread_ts: reply.ts }]), reply)).threadTs).toBeUndefined(); // a thread parent
  });

  it('only ever calls drafts methods', async () => {
    const drafts = new SlackDrafts(fake([]).client) as unknown as { call: (m: string, p: Record<string, string>) => Promise<unknown> };
    expect(() => drafts.call('chat.postMessage', {})).toThrow('never calls chat.postMessage');
  });
});

describe('settleSentDrafts', () => {
  it("clears a session's draft question once its drafts left the user's Drafts", async () => {
    const { rememberDraft, settleSentDrafts } = await import('./slackDraft.js');
    const { mkdtempSync, writeFileSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = (await import('node:path')).default;
    const dir = mkdtempSync(path.join(tmpdir(), 'jl-drafts-'));
    const s = 'b9a77efc-8f82-4a6d-9b78-234e3eee3ed1';
    rememberDraft(s, 'Dr1', dir);
    writeFileSync(path.join(dir, `${s}.asks`), JSON.stringify({ at: 'T', text: 'The message is in your Slack Drafts' }));
    expect(await settleSentDrafts({ activeIds: async () => new Set(['Dr1']) }, dir)).toEqual([]);
    expect(existsSync(path.join(dir, `${s}.asks`))).toBe(true);
    expect(await settleSentDrafts({ activeIds: async () => new Set() }, dir)).toEqual([s]);
    expect(existsSync(path.join(dir, `${s}.asks`))).toBe(false);
    expect(existsSync(path.join(dir, `${s}.drafts`))).toBe(false);
  });
});

describe('replaceMentions', () => {
  it('tags @names of the conversation by their user id, first names and accents included', async () => {
    const { replaceMentions } = await import('./slackDraft.js');
    const people = [
      { id: 'U1', names: ['Trung Nguyen Duc', 'Trung', 'trung.nguyen'] },
      { id: 'U2', names: ['Trang Mai Thi Thu', 'Trang'] },
      { id: 'U3', names: ['Hưng Dương', 'Hưng'] },
      { id: 'U4', names: ['Trung Le', 'Trung'] },
    ];
    const r = replaceMentions('@Trang test giúp em nha, @Hung cũng vậy. Mail me@x.nl, @Trung Le check, @Trung?', people);
    expect(r.text).toBe('<@U2> test giúp em nha, <@U3> cũng vậy. Mail me@x.nl, <@U4> check, @Trung?');
    expect(r.unknown).toEqual(['Trung?'.replace('?', '')]);
  });
});
