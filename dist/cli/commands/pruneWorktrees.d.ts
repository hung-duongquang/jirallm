export type Worktree = {
    dir: string;
    branch?: string;
    head?: string;
    locked: boolean;
    main: boolean;
};
/** Parses `git worktree list --porcelain`. The first entry is the repo's main worktree. */
export declare function parseWorktreeList(out: string): Worktree[];
/** The ticket key a branch is named after (feature/ZOD-3165-…, zod-3827-…), upper-cased. */
export declare function keyOfBranch(branch: string | undefined): string | undefined;
/** Bytes under a path, not following links (pnpm's node_modules is full of them). */
export declare function diskSize(p: string): number;
/**
 * Build output folders in a worktree: bin and obj next to a .NET project file, and every
 * node_modules that is not inside another one. Nothing inside them is searched.
 */
export declare function findBuildOutput(root: string): string[];
export type WorktreeEntry = {
    repo: string;
    dir: string;
    branch?: string;
    key?: string;
    action: 'remove' | 'keep';
    reason: string;
    bytes: number;
};
export type BuildOutputEntry = {
    dir: string;
    branch?: string;
    folders: string[];
    bytes: number;
};
export type WorktreePlan = {
    worktrees: WorktreeEntry[];
    buildOutput: BuildOutputEntry[];
    bytes: number;
};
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
export declare function linkedWorktrees(repos: string[]): {
    repo: string;
    tree: Worktree;
}[];
export declare function planWorktrees(opts: WorktreePlanOptions): WorktreePlan;
export type WorktreeApplyResult = {
    removed: string[];
    /** Removed worktrees whose folder stayed behind (held open by another program). */
    leftovers: string[];
    failed: {
        dir: string;
        error: string;
    }[];
    cleared: number;
};
/** Removes the planned worktrees (branches stay) and clears the build output folders. */
export declare function applyWorktreePlan(plan: WorktreePlan): WorktreeApplyResult;
/** Repos to look in by default: the folder itself and its direct children that are main clones (a .git folder). */
export declare function defaultRepos(cwd: string): string[];
export declare function formatGb(n: number): string;
//# sourceMappingURL=pruneWorktrees.d.ts.map