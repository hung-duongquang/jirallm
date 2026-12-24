import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyWorkflowSettings, describeWorkflow, runWorkflow } from './workflow.js';

describe('describeWorkflow', () => {
  it('says to use jirallm\'s own steps when nothing is configured', () => {
    expect(describeWorkflow('acme', {})).toMatch(/No team workflow configured for org "acme"/);
  });

  it('names each configured skill, status and the workspace', () => {
    const text = describeWorkflow('acme', {
      test_skill: 'test-with-evidence',
      review_skill: 'ai-review',
      ai_test_status: 'Waiting for AI test',
      after_ai_test_status: 'Beoordeling',
      after_ai_test_assignee: 'the tester',
      workspace: '/nowhere/acme-ai-workspace',
    });
    expect(text).toContain('`test-with-evidence`');
    expect(text).toContain('`ai-review`');
    expect(text).toContain('`Waiting for AI test` = waiting for the AI test');
    expect(text).toContain('`Beoordeling`');
    expect(text).toContain('assigned to the tester');
    expect(text).toContain('not found on this machine');
    expect(text).toContain('get_skill');
  });
});

describe('applyWorkflowSettings', () => {
  it('sets, removes and rejects unknown keys', () => {
    const w = applyWorkflowSettings({ review_skill: 'old' }, ['test_skill=t', 'ai_test_status=Waiting for AI test', 'review_skill=']);
    expect(w).toEqual({ test_skill: 't', ai_test_status: 'Waiting for AI test' });
    expect(applyWorkflowSettings({}, ['workspace=rel']).workspace).toBe(path.resolve('rel'));
    expect(() => applyWorkflowSettings({}, ['colour=blue'])).toThrow(/Unknown workflow setting "colour"/);
  });
});

describe('runWorkflow', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'jirallm-workflow-'));
    file = path.join(dir, 'config.toml');
    writeFileSync(file, '[orgs.acme]\nbase_url = "https://acme.atlassian.net"\nuser_email = "me@acme.test"\n');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('stores the workflow in the org and prints it', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    runWorkflow({ configPath: file, set: ['test_skill=test-with-evidence'] });
    expect(readFileSync(file, 'utf8')).toMatch(/\[orgs\.acme\.workflow\][\s\S]*test_skill = "test-with-evidence"/);
    expect(log.mock.calls.at(-1)?.[0]).toContain('`test-with-evidence`');
    runWorkflow({ configPath: file, set: ['test_skill='] });
    expect(readFileSync(file, 'utf8')).not.toContain('workflow');
  });

  it('names an implement skill alongside jirallm\'s steps', () => {
    expect(describeWorkflow('acme', { implement_skill: 'build-with-evidence' })).toMatch(/Implementing a ticket: also the skill `build-with-evidence`/);
    expect(describeWorkflow('acme', { review_skill: 'ai-review' })).toMatch(/Jira write tools .*never use them/);
  });
});
