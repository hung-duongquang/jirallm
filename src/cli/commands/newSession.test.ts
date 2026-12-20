import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NEW_TOKEN, newSessionUri, runNew, savePrompt, takePrompt } from './newSession.js';

describe('jirallm new', () => {
  let dir = '';
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the prompt in a file under a random token, read once', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'new-'));
    const token = savePrompt('/jirallm:implement ZOD-1 "quoted" & more', dir);
    expect(token).toMatch(NEW_TOKEN);
    expect(takePrompt(token, dir)).toBe('/jirallm:implement ZOD-1 "quoted" & more');
    expect(takePrompt(token, dir)).toBe('');
  });
  it('refuses a token that is not one of its own', () => {
    expect(() => takePrompt('../../x')).toThrow(/Not a jirallm new token/);
  });
  it('puts only the token and workspace in the link', () => {
    expect(newSessionUri('0123456789abcdef', 'C:\\ws')).toBe('vscode://jirallm.jirallm-sessions/new?token=0123456789abcdef&cwd=C%3A%5Cws');
  });

  it("refuses a --folder that does not exist before opening anything", () => {
    expect(() => runNew(["hi"], { folder: path.join(os.tmpdir(), "jirallm-no-such-folder-" + Date.now()) })).toThrow(/No such folder/);
  });
});
