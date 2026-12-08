import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { confirm, isCancel } from '@clack/prompts';
import { listOrgs, loadProfile } from '../../lib/config.js';
import { JiraClient, jiraMillis, type JqlIssue } from '../../lib/jiraClient.js';
import { frontmatter } from './watch.js';
import {
  applyWorktreePlan,
  defaultRepos,
  formatGb,
  keyOfBranch,
  linkedWorktrees,
  planWorktrees,
  type WorktreePlan,
} from './pruneWorktrees.js';

export type PruneOptions = {
  org?: string;
  outputDir?: string;
  doneFor?: string;
  keep?: string[];
  dryRun?: boolean;
  yes?: boolean;
  json?: boolean;
  /** Also remove the worktrees of finished tickets (branches stay). */
  worktrees?: boolean;
  /** Also clear bin/obj/node_modules in worktrees idle for --idle days. */
  buildOutput?: boolean;
  idle?: string;
  /** Repos whose worktrees to look at (default: the cwd and its main clones). */
  repo?: string[];
};

/** Files and folders an export writes; anything else in a ticket or page folder is the user's own and is kept. */
const TICKET_ARTIFACTS = ['task.md', '.task.previous.md', 'attachments'];
const PAGE_ARTIFACTS = ['page.md', '.page.previous.md', 'attachments'];

export type PruneTicket = { key: string; dir: string; status: string; kept: string[]; bytes: number };
export type PrunePage = { dir: string; title: string; kept: string[]; bytes: number };
export type PrunePlan = { tickets: PruneTicket[]; pages: PrunePage[]; bytes: number };

export function sizeOf(p: string): number {
  if (!existsSync(p)) return 0;
  const st = statSync(p);
  if (!st.isDirectory()) return st.size;
  return readdirSync(p).reduce((sum, name) => sum + sizeOf(path.join(p, name)), 0);
}

/** Exported tickets: folders with a task.md that names its key. */
export function exportedTickets(outputDir: string): { key: string; dir: string; status: string }[] {
  if (!existsSync(outputDir)) return [];
  return readdirSync(outputDir, { withFileTypes: true }).flatMap((d) => {
    const file = path.join(outputDir, d.name, 'task.md');
    if (!d.isDirectory() || !existsSync(file)) return [];
    const fm = frontmatter(readFileSync(file, 'utf-8'));
    return fm.key ? [{ key: fm.key.toUpperCase(), dir: d.name, status: fm.status ?? '' }] : [];
  });
}

const CONFLUENCE_LINK = /confluence\/([^/)\s]+)\/page\.md/g;
const PAGE_TO_PAGE_LINK = /\.\.\/([^/)\s]+)\/page\.md/g;

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.md'))
    .map((d) => path.join(dir, d.name));
}

function linkedPages(files: string[], pattern: RegExp): Set<string> {
  const out = new Set<string>();
  for (const f of files) for (const m of readFileSync(f, 'utf-8').matchAll(pattern)) out.add(m[1]);
  return out;
}

/**
 * Plans what to remove: the export files of the given finished tickets, and the Confluence pages
 * they reach (directly or through other pages) that no remaining ticket reaches. Pages no ticket
 * reaches at all were exported on their own and stay.
 * The user's own files in those folders (context.md, test reports, notes) are always kept.
 */
export function planPrune(outputDir: string, pruneKeys: Set<string>): PrunePlan {
  const tickets = exportedTickets(outputDir);
  const pruned = tickets.filter((t) => pruneKeys.has(t.key));
  const remaining = tickets.filter((t) => !pruneKeys.has(t.key));
  const confluenceRoot = path.join(outputDir, 'confluence');

  // Pages a set of tickets links to, directly or through other pages.
  const reach = (from: typeof tickets): Set<string> => {
    const seen = linkedPages(from.flatMap((t) => markdownFiles(path.join(outputDir, t.dir))), CONFLUENCE_LINK);
    const queue = [...seen];
    while (queue.length > 0) {
      const file = path.join(confluenceRoot, queue.pop()!, 'page.md');
      if (!existsSync(file)) continue;
      for (const next of linkedPages([file], PAGE_TO_PAGE_LINK)) {
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    return seen;
  };
  const candidates = reach(pruned);
  const reachable = reach(remaining);

  const ownFiles = (dir: string, artifacts: string[]): string[] =>
    readdirSync(dir).filter((name) => !artifacts.includes(name));

  const ticketPlans: PruneTicket[] = pruned.map((t) => {
    const dir = path.join(outputDir, t.dir);
    const bytes = TICKET_ARTIFACTS.reduce((sum, a) => sum + sizeOf(path.join(dir, a)), 0);
    return { ...t, kept: ownFiles(dir, TICKET_ARTIFACTS), bytes };
  });
  const pagePlans: PrunePage[] = [...candidates]
    .filter((p) => !reachable.has(p) && existsSync(path.join(confluenceRoot, p, 'page.md')))
    .sort()
    .map((p) => {
      const dir = path.join(confluenceRoot, p);
      const title = frontmatter(readFileSync(path.join(dir, 'page.md'), 'utf-8')).title ?? p;
      const bytes = PAGE_ARTIFACTS.reduce((sum, a) => sum + sizeOf(path.join(dir, a)), 0);
      return { dir: p, title, kept: ownFiles(dir, PAGE_ARTIFACTS), bytes };
    });
  const bytes = [...ticketPlans, ...pagePlans].reduce((sum, x) => sum + x.bytes, 0);
  return { tickets: ticketPlans, pages: pagePlans, bytes };
}

/** Removes the export files the plan names; a folder left empty is removed too. */
export function applyPrune(outputDir: string, plan: PrunePlan): void {
  const clear = (dir: string, artifacts: string[]) => {
    for (const a of artifacts) rmSync(path.join(dir, a), { recursive: true, force: true });
    if (existsSync(dir) && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
  };
  for (const t of plan.tickets) clear(path.join(outputDir, t.dir), TICKET_ARTIFACTS);
  for (const p of plan.pages) clear(path.join(outputDir, 'confluence', p.dir), PAGE_ARTIFACTS);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Keys in Done status category, done for at least `doneForDays`. Deleted or inaccessible keys are left alone. */
async function doneKeys(client: JiraClient, keys: string[], doneForDays: number, now: number): Promise<Set<string>> {
  const done = new Set<string>();
  for (let i = 0; i < keys.length; i += 100) {
    let batch = keys.slice(i, i + 100);
    let issues: JqlIssue[] = [];
    for (;;) {
      if (batch.length === 0) break;
      try {
        issues = await client.searchByJql(`key in (${batch.join(',')}) AND statusCategory = Done`, [
          'statuscategorychangedate',
          'updated',
        ]);
        break;
      } catch (err) {
        const bad = [...(err as Error).message.matchAll(/'([A-Z][A-Z0-9_]*-\d+)'/g)].map((m) => m[1].toUpperCase());
        const next = batch.filter((k) => !bad.includes(k));
        if (next.length === batch.length) throw err;
        batch = next;
      }
    }
    for (const issue of issues) {
      const since = (issue.fields.statuscategorychangedate ?? issue.fields.updated) as string | undefined;
      const at = jiraMillis(since);
      if (doneForDays > 0 && Number.isFinite(at) && now - at < doneForDays * 86_400_000) continue;
      done.add(issue.key.toUpperCase());
    }
  }
  return done;
}

export async function runPrune(opts: PruneOptions): Promise<void> {
  const orgs = listOrgs();
  const org = opts.org ?? (orgs.length === 1 ? orgs[0] : undefined);
  if (!org) throw new Error('Several organizations configured; pass --org.');
  const profile = await loadProfile({ org });
  const outputDir = opts.outputDir ?? profile.project.outputDir ?? './jira-export';
  const doneFor = Number(opts.doneFor ?? 0);
  if (!Number.isFinite(doneFor) || doneFor < 0) throw new Error('--done-for takes a number of days.');
  const keep = new Set((opts.keep ?? []).flatMap((k) => k.split(',')).map((k) => k.trim().toUpperCase()).filter(Boolean));

  const idle = Number(opts.idle ?? 7);
  if (!Number.isFinite(idle) || idle < 0) throw new Error('--idle takes a number of days.');
  const repos = (opts.repo?.length ? opts.repo.map((r) => path.resolve(r)) : defaultRepos(process.cwd()));
  const withTrees = Boolean(opts.worktrees || opts.buildOutput);

  const tickets = exportedTickets(outputDir);
  const treeKeys = opts.worktrees
    ? linkedWorktrees(repos).flatMap(({ tree }) => keyOfBranch(tree.branch) ?? [])
    : [];
  const client = new JiraClient(profile.config, profile.apiToken);
  const done = await doneKeys(client, [...new Set([...tickets.map((t) => t.key), ...treeKeys])], doneFor, Date.now());
  for (const k of keep) done.delete(k);
  const plan = planPrune(outputDir, done);
  const trees: WorktreePlan = withTrees
    ? planWorktrees({
        repos,
        doneKeys: done,
        keep,
        worktrees: Boolean(opts.worktrees),
        buildOutput: Boolean(opts.buildOutput),
        idleDays: idle,
        now: Date.now(),
        protect: [process.cwd()],
      })
    : { worktrees: [], buildOutput: [], bytes: 0 };
  const treeWork = trees.worktrees.some((w) => w.action === 'remove') || trees.buildOutput.length > 0;
  const exportWork = plan.tickets.length > 0 || plan.pages.length > 0;

  if (opts.json) {
    let applied;
    if (!opts.dryRun && (exportWork || treeWork)) {
      if (!opts.yes) throw new Error('--json removes nothing without --yes (or use --dry-run).');
      applyPrune(outputDir, plan);
      applied = applyWorktreePlan(trees);
    }
    console.log(JSON.stringify({ outputDir, dryRun: Boolean(opts.dryRun), ...plan, repos, worktreePlan: trees, applied }, null, 2));
    return;
  }

  if (!exportWork && !treeWork) {
    console.log(`Nothing to prune in ${outputDir} (${tickets.length} exported tickets, none finished${doneFor ? ` ${doneFor}+ days ago` : ''}).`);
    if (withTrees) printTreePlan(trees, repos, idle);
    return;
  }
  if (!exportWork) console.log(`No exports to prune in ${outputDir}.`);
  else printExportPlan(plan, tickets.length);
  if (withTrees) printTreePlan(trees, repos, idle);
  if (opts.dryRun) return;

  const total = plan.bytes + trees.bytes;
  if (!opts.yes) {
    if (!process.stdin.isTTY) throw new Error('Pass --yes to remove (or --dry-run to only list).');
    const ok = await confirm({ message: `Remove ${withTrees ? formatGb(total) : formatBytes(total)}?`, initialValue: false });
    if (isCancel(ok) || ok !== true) {
      console.log('Nothing removed.');
      return;
    }
  }
  if (exportWork) {
    applyPrune(outputDir, plan);
    console.log(`Removed ${plan.tickets.length} ticket exports and ${plan.pages.length} pages (${formatBytes(plan.bytes)}).`);
  }
  if (treeWork) {
    const r = applyWorktreePlan(trees);
    console.log(`Removed ${r.removed.length} worktrees (their branches stay) and cleared ${r.cleared} build output folders (${formatGb(trees.bytes)}).`);
    for (const d of r.leftovers) console.log(`  removed, but its empty folder is held open by another program: ${d}`);
    for (const f of r.failed) console.log(`  not removed: ${f.dir}: ${f.error}`);
  }
}

function printTreePlan(trees: WorktreePlan, repos: string[], idle: number): void {
  const remove = trees.worktrees.filter((w) => w.action === 'remove');
  const kept = trees.worktrees.filter((w) => w.action === 'keep');
  if (remove.length > 0) {
    console.log(`Worktrees of finished tickets (${remove.length}); their branches stay:`);
    for (const w of remove) console.log(`  ${w.dir}  ${w.branch}  ${formatGb(w.bytes)}`);
  }
  if (kept.length > 0) {
    console.log(`Worktrees of finished tickets kept (${kept.length}):`);
    for (const w of kept) console.log(`  ${w.dir}  ${w.branch ?? '(no branch)'}  ${w.reason}`);
  }
  if (trees.buildOutput.length > 0) {
    console.log(`Build output in worktrees idle ${idle}+ days (${trees.buildOutput.length}); a rebuild or install brings it back:`);
    for (const b of trees.buildOutput) console.log(`  ${b.dir}  ${b.folders.length} folders  ${formatGb(b.bytes)}`);
  }
  if (remove.length === 0 && kept.length === 0 && trees.buildOutput.length === 0) {
    console.log(`No worktrees to prune in ${repos.join(', ') || '(no repos found)'}.`);
  } else if (trees.bytes > 0) console.log(`Worktrees total: ${formatGb(trees.bytes)}.`);
}

function printExportPlan(plan: PrunePlan, exported: number): void {
  console.log(`Finished tickets (${plan.tickets.length} of ${exported}):`);
  for (const t of plan.tickets) {
    console.log(`  ${t.key}  ${t.status}  ${formatBytes(t.bytes)}${t.kept.length ? `  keeps ${t.kept.join(', ')}` : ''}`);
  }
  if (plan.pages.length > 0) {
    console.log(`Confluence pages only those tickets link to (${plan.pages.length}):`);
    for (const p of plan.pages) {
      console.log(`  ${p.title}  ${formatBytes(p.bytes)}${p.kept.length ? `  keeps ${p.kept.join(', ')}` : ''}`);
    }
  }
  console.log(`Total: ${formatBytes(plan.bytes)}. Exports come back with \`jirallm <KEY>\`; your own files are kept.`);
}
