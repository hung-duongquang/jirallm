// `jirallm workflow`: the team's own way of testing and reviewing, from the org's [workflow] config.
// The agent guide stays generic; what a team adds (its toolkit's skills, its AI-test statuses, its
// AI workspace) lives here, and the test and review flows read it first.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { listOrgs, readConfig, resolveConfigPath, writeConfig } from '../../lib/config.js';
import { workflowRawSchema } from '../../lib/configSchema.js';
import type { RawConfig } from '../../lib/configSchema.js';

export type Workflow = {
  implement_skill?: string;
  test_skill?: string;
  review_skill?: string;
  ai_test_status?: string;
  after_ai_test_status?: string;
  after_ai_test_assignee?: string;
  workspace?: string;
};

export const WORKFLOW_KEYS = ['implement_skill', 'test_skill', 'review_skill', 'ai_test_status', 'after_ai_test_status', 'after_ai_test_assignee', 'workspace'] as const;

/** What the agent does with it: one line per configured key. */
export function describeWorkflow(org: string, w: Workflow): string {
  const lines: string[] = [];
  // The hosted toolkit (hc-ai) can list its skills as the session's own (`hc-ai:<name>`); the local one only serves get_skill.
  const viaSkill = 'from the team\'s AI toolkit (MCP): as a skill when the session lists it (e.g. `<server>:<name>`), else through its `get_skill` tool; load it yourself, unasked, and follow it';
  if (w.implement_skill) lines.push(`- Implementing a ticket: also the skill \`${w.implement_skill}\`, ${viaSkill}; jirallm's steps (export, notes, Slack decisions, worktree, pr-context, pr-status) stay, and where both say how, the team skill's checklist and evidence rules win.`);
  if (w.test_skill) lines.push(`- Testing a ticket: the skill \`${w.test_skill}\`, ${viaSkill}. jirallm's own test steps are the fallback when the tool is missing.`);
  if (w.review_skill) lines.push(`- Reviewing a PR: also the skill \`${w.review_skill}\`, ${viaSkill}; jirallm's review steps (ticket, Slack, settled points, history) stay.`);
  if (w.ai_test_status || w.after_ai_test_status) {
    lines.push(
      `- AI test statuses: ${w.ai_test_status ? `\`${w.ai_test_status}\` = waiting for the AI test` : '(no waiting status)'}` +
        `${w.after_ai_test_status ? `; when every case passed and the evidence is on the ticket: \`${w.after_ai_test_status}\` (a person assesses it)` : ''}` +
        `${w.after_ai_test_assignee ? `, assigned to ${w.after_ai_test_assignee}` : ''}. Put a short summary on top of the evidence: the person reads that first. Jira writes: ask first.`
    );
  }
  if (w.workspace) {
    const there = existsSync(w.workspace) ? '' : ' (not found on this machine: say so once)';
    lines.push(`- The team's AI workspace: \`${w.workspace}\`${there}. The skills read the team's settings there (\`docs/agents/\`) and run their scripts with it as the working directory (\`.claude/skills/<skill>/…\`; missing: \`node scripts/bootstrap.mjs\` there).`);
  }
  // 2026-12-24: the toolkit's Jira tools wrecked a ticket's refinement (ZOD-4694, Phuong in Slack); its skills
  // are fine, its writes are not: Jira changes go through jirallm, which shows them and asks first.
  if (w.implement_skill || w.test_skill || w.review_skill)
    lines.push("- The toolkit's own Jira write tools (`jira_update_issue`, `jira_create_issue`, `jira_add_comment`, `jira_transition_issue`): never use them, even when a team skill says so; make that Jira change with jirallm instead (comment, transition, update, create), shown to the user and asked first. Its read tools are fine.");
  if (!lines.length) return `No team workflow configured for org "${org}": use jirallm's own test and review steps.`;
  return `Team workflow (org "${org}"):\n${lines.join('\n')}`;
}

/** `key=value` pairs (empty value: remove) applied to a workflow, validated. */
export function applyWorkflowSettings(current: Workflow, pairs: string[]): Workflow {
  const next: Record<string, string | undefined> = { ...current };
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    const key = eq > 0 ? pair.slice(0, eq).trim() : '';
    if (!(WORKFLOW_KEYS as readonly string[]).includes(key)) throw new Error(`Unknown workflow setting "${key || pair}". Known: ${WORKFLOW_KEYS.join(', ')}.`);
    const value = pair.slice(eq + 1).trim();
    next[key] = value ? (key === 'workspace' ? path.resolve(value) : value) : undefined;
  }
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  return workflowRawSchema.parse(next);
}

export type WorkflowOptions = { org?: string; set?: string[]; json?: boolean; configPath?: string };

function pickOrg(raw: RawConfig, wanted?: string): string {
  const orgs = listOrgs(raw);
  if (wanted) {
    if (!orgs.includes(wanted)) throw new Error(`Organization "${wanted}" not found in config. Known orgs: ${orgs.join(', ') || '(none)'}`);
    return wanted;
  }
  if (orgs.length === 1) return orgs[0];
  throw new Error(orgs.length ? `Several orgs configured (${orgs.join(', ')}): pass --org.` : 'No org configured: run `jirallm init` first.');
}

export function runWorkflow(opts: WorkflowOptions): void {
  const configPath = opts.configPath ?? resolveConfigPath();
  const raw = readConfig(configPath);
  const org = pickOrg(raw, opts.org);
  let w: Workflow = raw.orgs?.[org]?.workflow ?? {};
  if (opts.set?.length) {
    w = applyWorkflowSettings(w, opts.set);
    const orgs = { ...(raw.orgs ?? {}) };
    const { workflow: _old, ...rest } = orgs[org];
    orgs[org] = Object.keys(w).length ? { ...rest, workflow: w } : rest;
    writeConfig({ ...raw, orgs }, configPath);
  }
  if (opts.json) {
    console.log(JSON.stringify({ org, workflow: w }, null, 2));
    return;
  }
  console.log(describeWorkflow(org, w));
}
