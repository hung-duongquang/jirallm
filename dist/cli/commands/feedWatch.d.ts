import { type Gh } from './prStatus.js';
export declare const CHECK_MS: number;
export declare const TRACTION_MS: number;
export declare const FEED_ITEM: RegExp;
/** The feed items of the links in `text`: dev.to articles, HN items, Reddit posts, and bare GitHub repo links. */
export declare function feedItems(text: string): string[];
/** Feeds that running or pinned sessions follow: a pinned project hears of comments while it is closed. */
export declare function followedFeeds(sessionsDir?: string): string[];
export type FeedComment = {
    id: string;
    author: string;
    text: string;
};
export type FeedLook = {
    title: string;
    author?: string;
    score: number;
    scoreName: string;
    comments: FeedComment[];
    url: string;
};
export type FeedState = {
    title?: string;
    score?: number;
    scoreAt?: number;
    reportedScore?: number;
    seen?: string[];
    checkedAt?: number;
};
/** Fetches JSON from a public API. */
export type GetJson = (url: string) => Promise<unknown>;
export declare const defaultGetJson: GetJson;
/** Plain text of an HTML comment body, on one line. */
export declare function plainText(html: string): string;
/** One look at a feed. */
export declare function lookAt(item: string, get: GetJson, gh: Gh, cwd: string): Promise<FeedLook>;
/** What is new in a look compared to the state, and the next state. The first look records only. */
export declare function describeFeedChange(item: string, old: FeedState | undefined, look: FeedLook, now: number): {
    lines: string[];
    next: FeedState;
};
/** Changes of the followed feeds since the last look (state in .feeds.json). */
export declare function feedChanges(outputDir: string, dryRun: boolean | undefined, opts?: {
    feeds?: string[];
    get?: GetJson;
    gh?: Gh;
    now?: number;
}): Promise<Array<{
    line: string;
    url?: string;
    error?: boolean;
}>>;
//# sourceMappingURL=feedWatch.d.ts.map