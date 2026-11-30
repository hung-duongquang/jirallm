import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

interface Watch {
  tool: string;
  description: string;
  command: string;
  startedAt: number;
}
const hook = (await import(pathToFileURL(path.resolve('hooks/watches.mjs')).href)) as {
  interruptedWatches: (transcript: string, since?: number) => Watch[];
  watchesContext: (watches: Watch[]) => string;
};

const T0 = Date.parse('2026-11-27T09:00:00Z');
const at = (min: number) => new Date(T0 + min * 60_000).toISOString();

const use = (min: number, id: string, name: string, input: object) =>
  JSON.stringify({ type: 'assistant', timestamp: at(min), message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (min: number, id: string, text: string, toolUseResult?: object) =>
  JSON.stringify({ type: 'user', timestamp: at(min), toolUseResult, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const notice = (min: number, task: string, status?: string) =>
  JSON.stringify({
    type: 'user',
    timestamp: at(min),
    message: { role: 'user', content: `<task-notification>\n<task-id>${task}</task-id>\n${status ? `<status>${status}</status>\n` : ''}<summary>x</summary>\n</task-notification>` },
  });

function transcript(lines: string[]): string {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'jl-watch-')), 't.jsonl');
  writeFileSync(file, lines.join('\n'));
  return file;
}

describe('interruptedWatches', () => {
  const file = transcript([
    use(0, 'u1', 'Bash', { command: 'gh run watch 1 -R o/r', description: 'Wait for the deploy', run_in_background: true }),
    result(0, 'u1', 'Command running in background with ID: b1.', { backgroundTaskId: 'b1' }),
    use(1, 'u2', 'Bash', { command: 'gh run watch 2', description: 'done one', run_in_background: true }),
    result(1, 'u2', 'Command running in background with ID: b2.', { backgroundTaskId: 'b2' }),
    notice(5, 'b2', 'completed'),
    use(2, 'u3', 'Monitor', { command: 'poll.sh', description: 'short monitor', timeout_ms: 60_000 }),
    result(2, 'u3', 'Monitor started (task m3, expires in 1m).'),
    use(3, 'u4', 'Monitor', { command: 'tail -f log', description: 'persistent monitor', persistent: true }),
    result(3, 'u4', 'Monitor started (task m4, persistent).'),
    notice(4, 'm4'), // an event, not the end
    use(4, 'u5', 'PowerShell', { command: 'Start-Sleep 999', description: 'stopped one', run_in_background: true }),
    result(4, 'u5', 'Command running in background with ID: b5.', { backgroundTaskId: 'b5' }),
    use(6, 'u6', 'TaskStop', { task_id: 'b5' }),
    use(7, 'u7', 'Monitor', { command: 'node "C:/x/hooks/monitor.mjs" "C:/w" --session s', description: 'jirallm' }),
    result(7, 'u7', 'Monitor started (task m7).'),
    use(8, 'u8', 'Bash', { command: 'sleep 1', run_in_background: false }),
    result(8, 'u8', 'ok'),
    JSON.stringify({ type: 'user', timestamp: at(30), message: { role: 'user', content: 'later prompt' } }),
  ]);

  it('lists the background commands and monitors still running when the transcript ends', () => {
    const watches = hook.interruptedWatches(file);
    expect(watches.map((w) => w.description)).toEqual(['Wait for the deploy', 'persistent monitor']);
    expect(watches[0]).toMatchObject({ tool: 'Bash', command: 'gh run watch 1 -R o/r', startedAt: T0 });
  });

  it('only counts watches of the last run', () => {
    expect(hook.interruptedWatches(file, T0 + 2 * 60_000).map((w) => w.description)).toEqual(['persistent monitor']);
  });

  it('asks Claude to check and restart them', () => {
    const text = hook.watchesContext(hook.interruptedWatches(file));
    expect(text).toContain('`gh run watch 1 -R o/r`');
    expect(text).toContain('jirallm follow');
    expect(hook.watchesContext([])).toBe('');
  });
});
