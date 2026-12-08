/**
 * Disk cleanup for the worktrees `jirallm start` creates: remove the worktrees of finished tickets,
 * and clear build output (bin/obj next to a project file, node_modules) in worktrees left idle.
 *
 * Worktrees are found only through `git worktree list` of the given repos, never by walking folders:
 * a standalone clone that sits next to the worktrees is not a linked worktree and is never touched.
 * A worktree is removed only with `git worktree remove`, which keeps its branch; when that fails the
 * folder stays.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';

export type Worktree = { dir: string; branch?: string; head?: string; locked: boolean; main: boolean };

/** Parses `git worktree list --porcelain`. The first entry is the repo's main worktree. */
export function parseWorktreeList(out: string): Worktree[] {
  return out
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block, i) => ({
      dir: path.resolve(/^worktree (.+)$/m.exec(block)?.[1] ?? ''),
      branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1],
      head: /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1],
      locked: /^locked\b/m.test(block),
      main: i === 0 || /^bare$/m.test(block),
    }))
    .filter((w) => w.dir.length > 0);
}

/** The ticket key a branch is named after (feature/ZOD-3165-…, zod-3827-…), upper-cased. */
export function keyOfBranch(branch: string | undefined): string | undefined {
  const m = branch ? /(?:^|[/_-])([A-Za-z][A-Za-z0-9]+-\d+)(?=$|[/_-])/.exec(branch) : null;
  return m ? m[1].toUpperCase() : undefined;
}

/** Bytes under a path, not following links (pnpm's node_modules is full of them). */
export function diskSize(p: string): number {
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let sum = 0;
  for (const name of safeReaddir(p)) sum += diskSize(path.join(p, name));
  return sum;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

const PROJECT_FILE = /\.(cs|fs|vb|sql)proj$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'bin', 'obj']);

/**
 * Build output folders in a worktree: bin and obj next to a .NET project file, and every
 * node_modules that is not inside another one. Nothing inside them is searched.
 */
export function findBuildOutput(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const isProject = entries.some((e) => e.isFile() && PROJECT_FILE.test(e.name));
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.name === 'node_modules' || (isProject && (e.name === 'bin' || e.name === 'obj'))) found.push(full);
      else if (!SKIP_DIRS.has(e.name)) walk(full);
    }
  };
  walk(root);
  return found.sort();
}

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 });
}

/** Changed or untracked files (ignored files such as build output do not count). */
function dirtyCount(dir: string): number {
  return git(['status', '--porcelain'], dir).split(/\r?\n/).filter(Boolean).length;
}

/** When the worktree was last used: its last commit, checkout or index write. */
function lastUsed(dir: string): number {
  const times = [Number(git(['log', '-1', '--format=%ct'], dir).trim()) * 1000];
  const gitDir = path.resolve(dir, git(['rev-parse', '--git-dir'], dir).trim());
  for (const f of ['index', 'HEAD']) {
    try {
      times.push(statSync(path.join(gitDir, f)).mtimeMs);
    } catch {
      // not there
    }
  }
  return Math.max(...times.filter(Number.isFinite));
}

/** A folder is only build output when git tracks nothing in it. */
function tracksNothing(worktree: string, dir: string): boolean {
  return git(['ls-files', '--', path.relative(worktree, dir)], worktree).trim() === '';
}

export type WorktreeEntry = {
  repo: string;
  dir: string;
  branch?: string;
  key?: string;
  action: 'remove' | 'keep';
  reason: string;
  bytes: number;
};
export type BuildOutputEntry = { dir: string; branch?: string; folders: string[]; bytes: number };
export type WorktreePlan = { worktrees: WorktreeEntry[]; buildOutput: BuildOutputEntry[]; bytes: number };

export type WorktreePlanOptions = {
  repos: string[];
  /** Ticket keys that are finished; worktrees of those tickets are removed (when --worktrees). */
  doneKeys?: Set<string>;
  keep?: Set<string>;
  worktrees: boolean;
  buildOutput: boolean;
  /** Clear build output only in worktrees not used for this many days. */
  idleDays: number;
  now: number;
  /** Worktrees never touched (the current one). */
  protect?: string[];
};

/** Linked worktrees of the repos, each once. A repo that is itself a linked worktree is skipped. */
export function linkedWorktrees(repos: string[]): { repo: string; tree: Worktree }[] {
  const seen = new Set<string>();
  const out: { repo: string; tree: Worktree }[] = [];
  for (const repo of repos) {
    let list: Worktree[];
    try {
      list = parseWorktreeList(git(['worktree', 'list', '--porcelain'], repo));
    } catch {
      continue;
    }
    for (const tree of list) {
      const id = tree.dir.toLowerCase();
      if (tree.main || seen.has(id) || !existsSync(tree.dir)) continue;
      seen.add(id);
      out.push({ repo, tree });
    }
  }
  return out;
}

/** Long, real path (git prints long names; a temp dir may come as an 8.3 short name). */
const real = (p: string) => {
  try {
    return realpathSync.native(p).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase();
  }
};

const inside = (child: string, parent: string) => {
  const rel = path.relative(real(parent), real(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export function planWorktrees(opts: WorktreePlanOptions): WorktreePlan {
  const worktrees: WorktreeEntry[] = [];
  const buildOutput: BuildOutputEntry[] = [];
  for (const { repo, tree } of linkedWorktrees(opts.repos)) {
    const key = keyOfBranch(tree.branch);
    const entry = (action: WorktreeEntry['action'], reason: string, bytes = 0): WorktreeEntry => ({
      repo,
      dir: tree.dir,
      branch: tree.branch,
      key,
      action,
      reason,
      bytes,
    });
    if ((opts.protect ?? []).some((p) => inside(p, tree.dir))) {
      if (opts.worktrees) worktrees.push(entry('keep', 'current folder'));
      continue;
    }
    let dirty: number;
    let used: number;
    try {
      // Before `git status`, which refreshes the index and so would look like use.
      used = lastUsed(tree.dir);
      dirty = dirtyCount(tree.dir);
    } catch {
      if (opts.worktrees) worktrees.push(entry('keep', 'git cannot read it'));
      continue;
    }

    if (opts.worktrees) {
      const done = key !== undefined && opts.doneKeys?.has(key) && !opts.keep?.has(key);
      if (!done) {
        // Only finished tickets' worktrees are listed as kept with a reason worth reading.
      } else if (tree.locked) worktrees.push(entry('keep', 'locked'));
      else if (dirty > 0) worktrees.push(entry('keep', `${dirty} uncommitted file${dirty === 1 ? '' : 's'}`));
      else if (!tree.branch) worktrees.push(entry('keep', 'no branch checked out'));
      else {
        worktrees.push(entry('remove', `${key} finished`, diskSize(tree.dir)));
        continue;
      }
    }

    if (opts.buildOutput && opts.now - used >= opts.idleDays * 86_400_000) {
      const folders = findBuildOutput(tree.dir).filter((f) => {
        try {
          return tracksNothing(tree.dir, f);
        } catch {
          return false;
        }
      });
      const bytes = folders.reduce((sum, f) => sum + diskSize(f), 0);
      if (folders.length > 0 && bytes > 0) buildOutput.push({ dir: tree.dir, branch: tree.branch, folders, bytes });
    }
  }
  const removed = worktrees.filter((w) => w.action === 'remove').reduce((s, w) => s + w.bytes, 0);
  const bytes = removed + buildOutput.reduce((s, b) => s + b.bytes, 0);
  return { worktrees, buildOutput, bytes };
}

export type WorktreeApplyResult = {
  removed: string[];
  /** Removed worktrees whose folder stayed behind (held open by another program). */
  leftovers: string[];
  failed: { dir: string; error: string }[];
  cleared: number;
};

function stillRegistered(repo: string, dir: string): boolean {
  try {
    return parseWorktreeList(git(['worktree', 'list', '--porcelain'], repo)).some((t) => real(t.dir) === real(dir));
  } catch {
    return true;
  }
}

/** Removes the planned worktrees (branches stay) and clears the build output folders. */
export function applyWorktreePlan(plan: WorktreePlan): WorktreeApplyResult {
  const result: WorktreeApplyResult = { removed: [], leftovers: [], failed: [], cleared: 0 };
  for (const w of plan.worktrees.filter((x) => x.action === 'remove')) {
    try {
      // Checked clean above; --force only lets git delete the ignored build output with it.
      if (dirtyCount(w.dir) > 0) throw new Error('changed since the plan');
      git(['worktree', 'remove', '--force', w.dir], w.repo);
      result.removed.push(w.dir);
    } catch (err) {
      // git may delete the files and unregister the worktree, then fail on a folder another
      // program holds open. Then the worktree is gone: clear the empty folder if it lets go.
      if (!stillRegistered(w.repo, w.dir)) {
        if (existsSync(w.dir) && safeReaddir(w.dir).length === 0) {
          try {
            rmdirSync(w.dir);
          } catch {
            // still held open: an empty folder is harmless
          }
        }
        result.removed.push(w.dir);
        if (existsSync(w.dir)) result.leftovers.push(w.dir);
        continue;
      }
      result.failed.push({ dir: w.dir, error: (err as Error).message.split('\n')[0] });
    }
  }
  for (const b of plan.buildOutput) {
    for (const f of b.folders) {
      try {
        rmSync(f, { recursive: true, force: true, maxRetries: 2 });
        result.cleared++;
      } catch (err) {
        result.failed.push({ dir: f, error: (err as Error).message.split('\n')[0] });
      }
    }
  }
  return result;
}

/** Repos to look in by default: the folder itself and its direct children that are main clones (a .git folder). */
export function defaultRepos(cwd: string): string[] {
  const isMainClone = (d: string) => {
    try {
      return statSync(path.join(d, '.git')).isDirectory();
    } catch {
      return false;
    }
  };
  const children = safeReaddir(cwd)
    .map((n) => path.join(cwd, n))
    .filter(isMainClone);
  return [...(isMainClone(cwd) ? [cwd] : []), ...children];
}

export function formatGb(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${(n / 1024 ** 2).toFixed(0)} MB`;
}
