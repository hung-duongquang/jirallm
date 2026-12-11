import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lastWords, tagHandlers, whoHas, whoText } from './who.js';

describe('who', () => {
  it('names the sessions that follow a thread or work on a ticket it names, by their tab title, with their last words', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'who-'));
    const outputDir = path.join(root, 'jira-export');
    const sessionsDir = path.join(root, 'sessions');
    mkdirSync(path.join(outputDir, 'slack', 'c1-1796871297118839'), { recursive: true });
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(path.join(outputDir, 'slack', 'c1-1796871297118839', 'thread.md'), '# t\n\nbrowse/ZOD-4383 and ZOD-4455\n');
    const session = (id: string, title: string, keys: string, follows: string, said: string) => {
      const transcript = path.join(root, `${id}.jsonl`);
      const lines = [
        { type: 'user', message: { content: 'hi' } },
        { type: 'ai-title', aiTitle: title },
        { type: 'assistant', message: { content: [{ type: 'text', text: said }] } },
      ];
      writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
      writeFileSync(path.join(sessionsDir, `${id}.start`), `${root}\nresume\n${transcript}\n`);
      writeFileSync(path.join(sessionsDir, `${id}.keys`), keys);
      writeFileSync(path.join(sessionsDir, `${id}.follow`), follows);
    };
    session('s1', 'ZOD-4455 jirallm implementation', 'ZOD-4455', 'slack/c1-1796871297118839', 'Waiting for your go on the test.');
    session('s2', 'Other work', 'ZOD-9', '', 'Done.');
    const hits = whoHas(outputDir, 'https://ws.slack.com/archives/C1/p1796871297118839', sessionsDir);
    expect(hits.map((h) => [h.session.id, h.via])).toEqual([['s1', ['follows it', 'works on ZOD-4455']]]);
    const text = whoText(hits, 'x', sessionsDir);
    expect(text).toContain('"ZOD-4455 jirallm implementation"');
    expect(text).toContain('last said: Waiting for your go on the test.');
    expect(lastWords('s2', sessionsDir)).toBe('Done.');
    expect(whoText([], 'ZOD-1')).toMatch(/^No Claude session has ZOD-1/);
    expect(tagHandlers(outputDir, ['c1-1796871297118839', 'c1-1'], sessionsDir)).toEqual({
      'c1-1796871297118839': { id: 's1', title: 'ZOD-4455 jirallm implementation', running: false, via: 'follows it, works on ZOD-4455' },
    });
  });
});
