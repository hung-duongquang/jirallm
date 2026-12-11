import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** Runs hooks/stop.mjs in a scratch workspace (no real CLI on PATH: the toast call fails quietly). */
function run(reply: string, opener: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'jl-stop-'));
  const project = path.join(root, 'project');
  const temp = path.join(root, 'temp');
  const sessions = path.join(temp, 'jirallm-sessions');
  mkdirSync(path.join(project, 'jira-export'), { recursive: true });
  mkdirSync(sessions, { recursive: true });
  const transcript = path.join(root, 't.jsonl');
  writeFileSync(transcript, [{ type: 'user', message: { content: opener } }, { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), TEMP: temp, TMP: temp, TMPDIR: temp, CLAUDE_PROJECT_DIR: project, PATH: temp };
  spawnSync(process.execPath, ['hooks/stop.mjs'], { env, input: JSON.stringify({ session_id: 's1', transcript_path: transcript, last_assistant_message: reply }), encoding: 'utf8', timeout: 20000 });
  const asks = path.join(sessions, 's1.asks');
  return existsSync(asks) ? (JSON.parse(readFileSync(asks, 'utf8')) as { text: string }).text : undefined;
}

describe('stop hook: a session waiting on the user', () => {
  it('records the question its answer ends on', () => {
    expect(run('CI is green.\n\nThe F2 fix is ready. Shall I commit, push and open the PR?', '<task-notification>x</task-notification>')).toBe('Shall I commit, push and open the PR?');
    expect(run('Done. Still waiting for your go on the reproduction test.', 'go on')).toBe('Still waiting for your go on the reproduction test');
  });

  it('records nothing for an answer that asks nothing', () => {
    expect(run('Pushed and replied to Trang.', 'push it')).toBeUndefined();
    expect(run('Fixed.\n\nNext time, ask *"which session has this?"* with a link, or run `jirallm who x?`.', 'fix it')).toBeUndefined();
  });
});
