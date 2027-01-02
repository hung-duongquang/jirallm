import { type Gh } from './prStatus.js';
type Change = {
    line: string;
    url?: string;
    error?: boolean;
};
/** Open PRs in the org that involve me (author, commenter, mentioned, assignee) or that I reviewed; `mine` are my own. */
export declare function searchInvolved(gh: Gh, cwd: string, owner: string): {
    items: string[];
    mine: string[];
};
/** PRs (any repo) that GitHub notified me about since the last look, with the notification's reason. */
export declare function notifiedItems(gh: Gh, cwd: string, lastModified: string | undefined, since: string | undefined): {
    items?: Map<string, string>;
    lastModified?: string;
};
/**
 * Changes on the open PRs that involve me and that nothing else in this run checks (`skip`: my PRs and
 * the followed PRs of the repo `watch --prs` reads, and the PRs sessions follow by link).
 */
export declare function involvedPrChanges(outputDir: string, dryRun: boolean | undefined, owner: string, skip: Set<string>, gh?: Gh, now?: number): Change[];
export {};
//# sourceMappingURL=involvedPrs.d.ts.map