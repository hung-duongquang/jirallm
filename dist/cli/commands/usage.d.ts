/** day/week: units, "n%" or "auto" (worked out each day from the history, see autoCaps); pace: hold the project while the account's weekly limit is used ahead of its pace. */
export type Cap = {
    day?: string;
    week?: string;
    pace?: boolean;
};
export type Budgets = {
    caps: Record<string, Cap>;
    unitsPerPercent?: number;
    calibratedAt?: string;
};
export declare const budgetsFile: () => string;
export declare const claudeProjectsDir: () => string;
/** Claude Code's log folder name for a working folder. */
export declare const encodeFolder: (folder: string) => string;
export declare const localDay: (ms: number) => string;
type Usage = {
    input_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    output_tokens?: number;
};
/** Price-weighted units of one usage record. */
export declare function unitsOf(u: Usage, model?: string): number;
/** Units per local day in the logs below `dirs` (recursively), from `sinceMs` up to `untilMs`. */
export declare function usageByDay(dirs: string[], sinceMs?: number, untilMs?: number): Record<string, number>;
/** Log folders of `folder` (case-insensitive: Windows drive letters differ between sessions), or all. */
export declare function logDirs(folder?: string, root?: string): string[];
export type UsageReport = {
    today: number;
    week: number;
    days: Record<string, number>;
};
/** Today and the rolling 7 days (today and the 6 days before it). */
export declare function usageReport(folder: string | undefined, opts?: {
    now?: number;
    days?: number;
    root?: string;
}): UsageReport;
export declare function readBudgets(file?: string): Budgets;
/** "12M", "500k", "3000000" or "5%" → a stored cap value; throws on anything else. */
export declare function parseCap(value: string): string;
/** A cap in units; undefined when unset, a % with no calibration yet, or "auto" (see autoCaps). */
export declare function capUnits(cap: string | undefined, b: Budgets): number | undefined;
/** Sets (or with "off" clears) the day and week caps of a folder. */
export declare function setBudget(folder: string, caps: {
    day?: string;
    week?: string;
    pace?: boolean;
}, file?: string): Cap | undefined;
/** Stores units per % of the weekly limit, from all projects' units over the window /usage counts. */
export declare function calibrate(percent: number, opts?: {
    since?: number;
    now?: number;
    root?: string;
    file?: string;
}): {
    units: number;
    unitsPerPercent: number;
};
export declare const fmtUnits: (u: number) => string;
export type LimitSample = {
    at: string;
    week?: number;
    weekResets?: string;
    five?: number;
    fiveResets?: string;
};
type RateLimits = {
    seven_day?: {
        used_percentage?: number;
        resets_at?: string | number;
    };
    five_hour?: {
        used_percentage?: number;
        resets_at?: string | number;
    };
};
export declare const limitsFile: () => string;
/** A sample older than this (laptop off, no session open) is not trusted: the units caps decide alone. */
export declare const SAMPLE_FRESH_MS: number;
/** Pace: a side project works only while the week is used no faster than RESERVE of an even pace, plus HEADROOM points. */
export declare const PACE_RESERVE = 0.9;
export declare const PACE_HEADROOM = 5;
/** ...and the 5-hour window is below this %, so the day job keeps its window. */
export declare const FIVE_HOUR_MAX = 70;
export declare function readLimitSamples(file?: string): LimitSample[];
/** Appends the status line's rate limits (at most every 5 minutes unless they changed); keeps two weeks. */
export declare function recordRateLimits(rl: RateLimits | undefined, now?: number, file?: string): boolean;
/** The newest sample, when fresh enough to trust. */
export declare function freshSample(now?: number, file?: string): LimitSample | undefined;
/** The % of the 7-day window an even pace allows by now (reserve and headroom applied); undefined without a reset time. */
export declare function paceAllowance(s: LimitSample, now?: number): number | undefined;
/** Why the account's limits hold a side project now ('' = go ahead), and one line on where they stand. */
export declare function paceCheck(s: LimitSample, now?: number): {
    over: string;
    line: string;
};
/** Units per % from the samples: two samples of the same week window, at least 2 points apart. */
export declare function unitsPerPercentFromSamples(samples: LimitSample[], root?: string): number | undefined;
export type AutoCaps = {
    day: number;
    week: number;
    unitsPerPercent: number;
    otherWeekday: number;
    otherWeekend: number;
    hours: number;
};
/** Recorded limits must cover this much time, and at least AUTO_MIN_POINTS of the week, before auto caps count. */
export declare const AUTO_MIN_SPAN_MS: number;
export declare const AUTO_MIN_POINTS = 2;
export declare const autoCapsFile: () => string;
/** Units per % over every week window the samples cover (first to last sample of each), with the hours covered. */
export declare function unitsPerPercentHistory(samples: LimitSample[], root?: string): {
    unitsPerPercent: number;
    hours: number;
    points: number;
} | undefined;
/** The caps "auto" stands for today; undefined while the recorded limits are too few. Cached per local day. */
export declare function autoCaps(folder: string, opts?: {
    now?: number;
    root?: string;
    limits?: string;
    cache?: string;
}): AutoCaps | undefined;
/** One line on how the auto caps came about. */
export declare const autoLine: (a: AutoCaps) => string;
export type Gate = {
    over: boolean;
    capped: boolean;
    line: string;
};
/** Whether `folder` is over its caps (units, and with pace on the account's limits); one line saying so. */
export declare function gate(folder: string, opts?: {
    now?: number;
    root?: string;
    file?: string;
    limits?: string;
    cache?: string;
}): Gate;
/** Why jirallm must not start this pinned project now ('' = go ahead). Never throws. */
export declare function overBudget(folder: string | undefined, opts?: {
    now?: number;
    root?: string;
    file?: string;
    limits?: string;
    cache?: string;
}): string;
/** `jirallm usage` */
export declare function runUsage(opts: {
    project?: string;
    all?: boolean;
    days?: string;
    json?: boolean;
    gate?: boolean;
    calibrate?: string;
    since?: string;
}): number;
export {};
//# sourceMappingURL=usage.d.ts.map