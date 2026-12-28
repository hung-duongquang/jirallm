import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runningBackgroundTasks, STALE_TASK_MS } from './backgroundTasks.js';

describe('runningBackgroundTasks', () => {
  it('counts started tasks with no end notice and a recent output file; not the plugin monitor, ended or stale ones', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'bgtasks-'));
    const id = '11111111-2222-3333-4444-555555555555';
    const tasks = path.join(tmp, 'claude', 'abc123', id, 'tasks');
    mkdirSync(tasks, { recursive: true });
    for (const t of ['bshell1', 'aagent2', 'bdone3', 'bmonitor4', 'bold5']) writeFileSync(path.join(tasks, `${t}.output`), '');
    const now = Date.now();
    const old = (now - STALE_TASK_MS - 1000) / 1000;
    utimesSync(path.join(tasks, 'bold5.output'), old, old);
    const transcript = path.join(tmp, 't.jsonl');
    writeFileSync(transcript, [
      JSON.stringify({ type: 'user', toolUseResult: { backgroundTaskId: 'bshell1' } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'Async agent launched, agentId: aagent2' }] } }),
      JSON.stringify({ type: 'user', toolUseResult: { backgroundTaskId: 'bdone3' } }),
      JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<task-id>bdone3</task-id>\n<output-file>x</output-file>\n<status>completed</status>' }),
      JSON.stringify({ type: 'user', toolUseResult: { backgroundTaskId: 'bold5' } }),
    ].join('\n'));
    expect(runningBackgroundTasks(id, transcript, { tmpDir: tmp, now }).sort()).toEqual(['aagent2', 'bshell1']);
    expect(runningBackgroundTasks('99999999-2222-3333-4444-555555555555', transcript, { tmpDir: tmp, now })).toEqual([]);
  });
});
