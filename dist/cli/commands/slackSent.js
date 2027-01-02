export async function findSentMessage(client, channel, want, oldest, norm) {
    const history = (await client.call('conversations.history', { channel, oldest, limit: '100' }));
    const top = history.messages ?? [];
    const hit = top.find((m) => norm(m.text ?? '').startsWith(want));
    if (hit)
        return hit.thread_ts ?? hit.ts;
    // A reply in a thread: look in the threads that had replies since then.
    for (const m of top.filter((x) => (x.reply_count ?? 0) > 0).slice(0, 20)) {
        const replies = (await client.call('conversations.replies', { channel, ts: m.ts, oldest, limit: '200' }));
        const r = (replies.messages ?? []).find((x) => x.ts !== m.ts && norm(x.text ?? '').startsWith(want));
        if (r)
            return m.ts;
    }
    return undefined;
}
//# sourceMappingURL=slackSent.js.map