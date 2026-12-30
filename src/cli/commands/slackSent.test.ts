import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { rememberDraft, settleSentDrafts, type DraftInfo } from './slackDraft.js';
import { findSentMessage } from './slackSent.js';

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 60);

describe('findSentMessage', () => {
  it('finds the sent text as a new message, or as a reply in a thread', async () => {
    const calls: Record<string, unknown> = {
      'conversations.history': { messages: [{ ts: '2.0', text: 'other' }, { ts: '3.0', text: 'ask about  CI skipping builds', reply_count: 2 }] },
    };
    const client = { call: async (m: string) => calls[m] };
    expect(await findSentMessage(client, 'C1', norm('ask about CI skipping builds'), '1', norm)).toBe('3.0');
    const threaded = {
      call: async (m: string) => (m === 'conversations.history' ? { messages: [{ ts: '2.0', text: 'parent', reply_count: 1 }] } : { messages: [{ ts: '2.0', text: 'parent' }, { ts: '2.5', text: 'ask about CI skipping builds' }] }),
    };
    expect(await findSentMessage(threaded, 'C1', norm('ask about CI'), '1', norm)).toBe('2.0');
    expect(await findSentMessage(threaded, 'C1', norm('not there'), '1', norm)).toBeUndefined();
  });
});

describe('settleSentDrafts', () => {
  it('reports each sent draft with what it said, once', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'jl-drafts-'));
    const s = '11111111-2222-3333-4444-555555555555';
    rememberDraft(s, 'D1', dir, { workspace: 'w', channel: 'C1', text: 'hello there' });
    rememberDraft(s, 'D2', dir, { workspace: 'w', channel: 'C1', text: 'still waiting' });
    writeFileSync(path.join(dir, 'unrelated.txt'), '');
    const seen: DraftInfo[] = [];
    await settleSentDrafts({ activeIds: async () => new Set(['D2']) }, dir, async (_s, info) => void seen.push(info));
    expect(seen.map((i) => i.text)).toEqual(['hello there']);
    await settleSentDrafts({ activeIds: async () => new Set(['D2']) }, dir, async (_s, info) => void seen.push(info));
    expect(seen).toHaveLength(1);
  });
});
