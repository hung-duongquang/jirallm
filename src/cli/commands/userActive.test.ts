import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lastUserPrompt, userActiveLine } from './userActive.js';

const entry = (at: string, content: unknown, extra: object = {}) => JSON.stringify({ type: 'user', timestamp: at, message: { content }, ...extra });

describe('userActive', () => {
  it('finds the user\'s own last prompt, not timer prompts or notices', () => {
    const t = path.join(mkdtempSync(path.join(os.tmpdir(), 'jl-ua-')), 't.jsonl');
    writeFileSync(t, [
      entry('2027-01-02T00:50:00Z', 'Yes do all you recommend'),
      entry('2027-01-02T00:59:00Z', 'Read the work-cycle skill and follow it.', { isMeta: true }),
      entry('2027-01-02T01:05:00Z', '<task-notification> <task-id>x</task-id>'),
      entry('2027-01-02T01:06:00Z', [{ type: 'tool_result', content: 'ok' }]),
      entry('2027-01-02T01:07:00Z', 'Stop hook feedback: jirallm: this conversation is big'),
    ].join('\n') + '\n');
    expect(new Date(lastUserPrompt(t)).toISOString()).toBe('2027-01-02T00:50:00.000Z');
    const now = Date.parse('2027-01-02T01:00:00Z');
    expect(userActiveLine('s', now, t)).toMatch(/^LEVEL: hold \(the user is working with this session: their last prompt was 10 min ago/);
    expect(userActiveLine('s', now + 15 * 60_000, t)).toBe('');
    expect(userActiveLine(undefined, now, t)).toBe('');
  });
});
