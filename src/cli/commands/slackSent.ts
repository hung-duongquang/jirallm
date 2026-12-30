/**
 * The message the user sent from a draft, found by its text among the conversation's newest messages and
 * thread replies since the draft was saved (slackDraft.ts settleSentDrafts). Returns its thread's ts.
 */
type Msg = { ts: string; thread_ts?: string; text?: string; reply_count?: number };
type Client = { call: (method: string, params: Record<string, string>) => Promise<unknown> };

export async function findSentMessage(client: Client, channel: string, want: string, oldest: string, norm: (s: string) => string): Promise<string | undefined> {
  const history = (await client.call('conversations.history', { channel, oldest, limit: '100' })) as { messages?: Msg[] };
  const top = history.messages ?? [];
  const hit = top.find((m) => norm(m.text ?? '').startsWith(want));
  if (hit) return hit.thread_ts ?? hit.ts;
  // A reply in a thread: look in the threads that had replies since then.
  for (const m of top.filter((x) => (x.reply_count ?? 0) > 0).slice(0, 20)) {
    const replies = (await client.call('conversations.replies', { channel, ts: m.ts, oldest, limit: '200' })) as { messages?: Msg[] };
    const r = (replies.messages ?? []).find((x) => x.ts !== m.ts && norm(x.text ?? '').startsWith(want));
    if (r) return m.ts;
  }
  return undefined;
}
