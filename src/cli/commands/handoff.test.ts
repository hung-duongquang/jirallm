import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { baseTitle, handoffPrompt, moveProjectMarks, runHandoff } from './handoff.js';
import { claudeArgs, savePrompt, takeArgs, takePrompt } from './newSession.js';

const NEW = '0f1e2d3c-4b5a-4697-8877-665544332211';

describe('jirallm handoff', () => {
  it('moves the pin, every-stop notice and follows to the new session; the old one is done and not reopened', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jl-ho-'));
    for (const ext of ['project', 'everystop', 'follow', 'open']) writeFileSync(path.join(dir, `old1.${ext}`), ext === 'follow' ? 'repo/o/r' : 'x');
    expect(moveProjectMarks('old1', NEW, dir)).toEqual(['project', 'everystop', 'follow']);
    expect(readFileSync(path.join(dir, `${NEW}.follow`), 'utf8')).toBe('repo/o/r');
    for (const ext of ['project', 'everystop', 'follow', 'open']) expect(existsSync(path.join(dir, `old1.${ext}`))).toBe(false);
    expect(existsSync(path.join(dir, 'old1.finished'))).toBe(true);
    expect(readFileSync(path.join(dir, 'old1.handedoff'), 'utf8')).toBe(NEW);
  });

  it('starts the new session under its id and name with the handoff prompt, then closes the old one', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'jl-ho-'));
    const sessions = path.join(root, 'sessions');
    const folder = path.join(root, 'side');
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'HANDOFF.md'), 'note');
    const opened: string[] = [];
    const said = await runHandoff('abcd1234-0000', { cwd: folder, sessionsDir: sessions, closeAfterMs: 1, open: (u) => opened.push(u), newId: NEW });
    expect(said).toMatch(/#abcd handed off to #0f1e/);
    expect(opened[0]).toMatch(/\/new\?token=[a-f0-9]{16}&cwd=/);
    expect(opened[1]).toMatch(/close.*abcd1234-0000/);
    const token = new URL(opened[0]!.replace('vscode://', 'https://')).searchParams.get('token')!;
    const args = takeArgs(token, path.join(sessions, 'new'));
    expect(args).toEqual({ sessionId: NEW, name: 'Project · #0f1e' });
    expect(takePrompt(token, path.join(sessions, 'new'))).toBe(handoffPrompt('abcd1234-0000'));
    // A second run does nothing.
    expect(await runHandoff('abcd1234-0000', { cwd: folder, sessionsDir: sessions, closeAfterMs: 1, open: () => {} })).toMatch(/already/);
  });

  it("points a project that shares its folder at its own note, not the other project's", () => {
    const p = handoffPrompt('b0891dca', 'HANDOFF-bike.md');
    expect(p).toMatch(/Read HANDOFF-bike\.md in this folder first/);
    expect(p).toMatch(/Other HANDOFF\*\.md files in this folder belong to other projects/);
    expect(p).not.toMatch(/Read HANDOFF\.md/);
    expect(handoffPrompt('b0891dca')).not.toMatch(/Other HANDOFF/);
  });

  it('refuses without a HANDOFF.md', async () => {
    await expect(runHandoff('abcd1234', { cwd: mkdtempSync(path.join(tmpdir(), 'jl-ho-')), open: () => {} })).rejects.toThrow(/No HANDOFF\.md/);
  });

  it('passes only a real session id and a plain name to claude', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jl-new-'));
    const token = savePrompt('hi', dir, { sessionId: 'not-a-uuid; rm', name: 'Side "x"\nincome' });
    expect(takeArgs(token, dir)).toEqual({ name: 'Side  x  income' });
    expect(claudeArgs('hi', { sessionId: NEW, name: 'P' })).toEqual(['--session-id', NEW, '--name', 'P', 'hi']);
    expect(baseTitle('Side-income handoff · #6c92')).toBe('Side-income handoff');
    const t2 = savePrompt('hi', dir, { name: 'P', model: 'fable' });
    expect(takeArgs(t2, dir)).toEqual({ name: 'P', model: 'fable' });
    expect(claudeArgs('hi', { model: 'fable' })).toEqual(['--model', 'fable', 'hi']);
    expect(takeArgs(savePrompt('hi', dir, { model: 'x; rm -rf' }), dir)).toEqual({});
  });
});
