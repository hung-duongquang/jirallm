import { describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  applyWorktreePlan,
  defaultRepos,
  findBuildOutput,
  keyOfBranch,
  parseWorktreeList,
  planWorktrees,
} from './pruneWorktrees.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

function write(file: string, content = 'x') {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** A repo with linked worktrees and a standalone clone beside them. */
function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'jirallm-wt-'));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(path.join(repo, '.gitignore'), 'bin/\nobj/\nnode_modules/\n');
  write(path.join(repo, 'src/App/App.csproj'), '<Project/>');
  // A bin folder next to a project that git tracks: source, not build output.
  write(path.join(repo, 'tools/Tool.csproj'), '<Project/>');
  write(path.join(repo, 'tools/bin/run.sh'), 'tracked bin folder');
  git(repo, 'add', '-A');
  git(repo, 'add', '-f', 'tools/bin/run.sh');
  git(repo, 'commit', '-qm', 'init');
  const w = path.join(root, 'w');
  const add = (name: string, branch: string) => {
    git(repo, 'worktree', 'add', '-q', '-b', branch, path.join(w, name));
    const dir = path.join(w, name);
    write(path.join(dir, 'src/App/bin/Debug/app.dll'), 'b'.repeat(500));
    write(path.join(dir, 'src/App/obj/x.json'), 'o'.repeat(500));
    write(path.join(dir, 'web/node_modules/pkg/index.js'), 'n'.repeat(500));
    write(path.join(dir, 'web/node_modules/pkg/node_modules/inner/i.js'), 'n');
    return dir;
  };
  const done = add('100', 'feature/ZOD-100-done');
  const doneDirty = add('101', 'bugfix/ZOD-101-dirty');
  write(path.join(doneDirty, 'notes.txt'), 'unsaved');
  const open = add('200', 'zod-200-open');
  // A standalone clone next to the worktrees: must never be touched.
  const clone = path.join(w, 'clone');
  git(root, 'clone', '-q', repo, clone);
  write(path.join(clone, 'src/App/bin/a.dll'), 'c');
  return { root, repo, w, done, doneDirty, open, clone };
}

describe('parseWorktreeList / keyOfBranch', () => {
  it('reads entries and marks the first as main', () => {
    const list = parseWorktreeList('worktree C:/r\nHEAD abc\nbranch refs/heads/main\n\nworktree C:/w/1\nHEAD def\ndetached\nlocked\n\n');
    expect(list).toHaveLength(2);
    expect(list[0].main).toBe(true);
    expect(list[1]).toMatchObject({ main: false, branch: undefined, locked: true, head: 'def' });
  });

  it('takes the ticket key from a branch name', () => {
    expect(keyOfBranch('feature/ZOD-3165-hca-export-gli')).toBe('ZOD-3165');
    expect(keyOfBranch('zod-3827-credit-recalculated')).toBe('ZOD-3827');
    expect(keyOfBranch('deploy/ZOD-4218-main')).toBe('ZOD-4218');
    expect(keyOfBranch('fix/gli-p')).toBeUndefined();
    expect(keyOfBranch(undefined)).toBeUndefined();
  });
});

describe('findBuildOutput', { timeout: 30_000 }, () => {
  it('finds bin/obj only next to a project file, and the outer node_modules only', () => {
    const { done } = setup();
    const found = findBuildOutput(done).map((f) => path.relative(done, f).replace(/\\/g, '/'));
    // tools/bin is a candidate here; the plan drops it because git tracks files in it.
    expect(found).toEqual(['src/App/bin', 'src/App/obj', 'tools/bin', 'web/node_modules']);
  });
});

describe('planWorktrees / applyWorktreePlan', { timeout: 60_000 }, () => {
  it('removes clean worktrees of finished tickets and keeps the rest, never the clone', () => {
    const { repo, w, done, doneDirty, open, clone } = setup();
    const plan = planWorktrees({
      repos: defaultRepos(path.dirname(repo)).concat(defaultRepos(w)),
      doneKeys: new Set(['ZOD-100', 'ZOD-101']),
      worktrees: true,
      buildOutput: false,
      idleDays: 0,
      now: Date.now(),
    });
    const byDir = Object.fromEntries(plan.worktrees.map((x) => [path.basename(x.dir), x]));
    expect(byDir['100']).toMatchObject({ action: 'remove', key: 'ZOD-100' });
    expect(byDir['101']).toMatchObject({ action: 'keep', reason: '1 uncommitted file' });
    expect(byDir['200']).toBeUndefined();
    expect(byDir['clone']).toBeUndefined();

    const result = applyWorktreePlan(plan);
    expect(result.failed).toEqual([]);
    expect(existsSync(done)).toBe(false);
    expect(git(repo, 'branch', '--list', 'feature/ZOD-100-done').trim()).not.toBe('');
    expect(existsSync(doneDirty)).toBe(true);
    expect(existsSync(open)).toBe(true);
    expect(existsSync(path.join(clone, 'src/App/bin/a.dll'))).toBe(true);
  });

  it.runIf(process.platform === 'win32')('counts a worktree as removed when only its folder is held open', async () => {
    const { repo, done } = setup();
    const plan = planWorktrees({ repos: [repo], doneKeys: new Set(['ZOD-100']), worktrees: true, buildOutput: false, idleDays: 0, now: Date.now() });
    // A process whose working folder is the worktree keeps Windows from deleting that folder.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd: done, stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 500));
      const result = applyWorktreePlan(plan);
      expect(result.failed).toEqual([]);
      const long = realpathSync.native(done);
      expect(result.removed).toEqual([long]);
      expect(result.leftovers).toEqual([long]);
      expect(git(repo, 'worktree', 'list')).not.toContain('100');
    } finally {
      holder.kill();
    }
  });

  it('clears build output in idle worktrees only, keeping tracked folders and sources', () => {
    const { repo, open, clone } = setup();
    const idle = planWorktrees({ repos: [repo], worktrees: false, buildOutput: true, idleDays: 0, now: Date.now() });
    expect(idle.buildOutput.map((b) => path.basename(b.dir)).sort()).toEqual(['100', '101', '200']);
    expect(idle.bytes).toBeGreaterThan(0);

    const recent = planWorktrees({ repos: [repo], worktrees: false, buildOutput: true, idleDays: 7, now: Date.now() });
    expect(recent.buildOutput).toEqual([]);

    const protectedPlan = planWorktrees({ repos: [repo], worktrees: false, buildOutput: true, idleDays: 0, now: Date.now(), protect: [path.join(open, 'web')] });
    expect(protectedPlan.buildOutput.map((b) => path.basename(b.dir))).not.toContain('200');

    applyWorktreePlan(idle);
    expect(existsSync(path.join(open, 'src/App/bin'))).toBe(false);
    expect(existsSync(path.join(open, 'web/node_modules'))).toBe(false);
    expect(existsSync(path.join(open, 'src/App/App.csproj'))).toBe(true);
    expect(existsSync(path.join(open, 'tools/bin/run.sh'))).toBe(true);
    expect(existsSync(path.join(clone, 'src/App/bin/a.dll'))).toBe(true);
  });
});
