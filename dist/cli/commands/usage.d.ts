/** day/week: units, "n%" or "auto" (worked out each day from the history, see autoCaps); pace: hold the project while the account's weekly limit is used ahead of its pace. */
export type Cap = {
    day?: string;
    week?: string;
    pace?: boolean;
    folder?: string;
};
/** Overdrive (2026-12-23): the user's switch to use up the week's spare part before the reset (`pin --overdrive until-reset`). */
export type Overdrive = {
    until: string;
    setAt: string;
    folders?: string[];
};
export type Budgets = {
    caps: Record<string, Cap>;
    unitsPerPercent?: number;
    calibratedAt?: string;
    overdrive?: Overdrive;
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
/**
 * Personal sessions (2026-12-21: voucher hunting and a bike sale run beside the day job and the side project):
 * `<id>.personal` (`jirallm personal`), or a pinned project unless marked work (`<id>.work`). Their tokens are
 * not the day job's, so the day job's expected use (autoCaps, headroom) leaves them out.
 */
export declare function personalSessionIds(sessionsDir?: string): Set<string>;
type FileUsage = {
    bytes: number;
    ids: string[];
    at: number[];
    units: number[];
};
export declare const usageCacheFile: () => string;
/** Adds the stored records of files this process has not read yet; a missing, damaged or older cache is ignored. */
export declare function loadUsageCache(file?: string, into?: Map<string, FileUsage>): void;
/** Stores the records of the transcripts that still exist, in one rename so that a reader never sees half a file. */
export declare function saveUsageCache(file?: string, from?: Map<string, FileUsage>): void;
/** Units per local day in the logs below `dirs` (recursively), from `sinceMs` up to `untilMs`; `skip`: session ids left out. */
export declare function usageByDay(dirs: string[], sinceMs?: number, untilMs?: number, skip?: Set<string>): Record<string, number>;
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
export declare function readLimitSamples(file?: string, resetAt?: string | undefined): LimitSample[];
/**
 * Each open session's status line records the limits from its own last API response, so an idle session
 * writes old, lower numbers: at one second on 2026-12-21 the file held week 23, 24, 26, 28, 32, 36 and 37%,
 * and the burn rate against those made the ramp stop. Within one window use only goes up: each sample
 * keeps the highest reading so far for its week (and its 5-hour) window.
 */
/** The most the week can rise per hour (a 5-hour window is ~6% of a week in the 2x promotion, ~12% outside it). */
export declare const POST_RESET_RISE_PER_HOUR = 6;
/** Appends the status line's rate limits (at most every 5 minutes unless they changed); keeps two weeks. */
export declare function recordRateLimits(rl: RateLimits | undefined, now?: number, file?: string): boolean;
/** The newest sample, when fresh enough to trust. */
export declare function freshSample(now?: number, file?: string): LimitSample | undefined;
/** The % of the 7-day window an even pace allows by now (reserve and headroom applied); undefined without a reset time. */
/**
 * Working hours (2026-12-21): the week's use happens on weekdays between these hours (local time), not
 * evenly over 168 hours; the pace and the ramp count only them. JIRALLM_WORK_HOURS="8-17" (default),
 * "0-24" for an even week.
 */
export declare function workHours(): {
    start: number;
    end: number;
    weekends: boolean;
};
/** Working milliseconds between two times. */
export declare function workMs(from: number, to: number, hours?: {
    start: number;
    end: number;
    weekends: boolean;
}): number;
/** How much of the week's working time has gone (0..1); the wall clock when the week has none. */
export declare function weekElapsed(resets: number, now: number): number;
/** The week's % used per hour over about the last hour of samples (same week window); undefined without one. */
export declare function burnRate(samples: LimitSample[], latest: LimitSample, now?: number, resetAt?: string | undefined): number | undefined;
/** % of the 5-hour window per 1% of the week in the 2x promotion (2026-12-25: week 1 → 5% while the 5-hour went 4 → 30%). */
export declare const FIVE_PER_WEEK_PROMO = 6;
export declare function paceAllowance(s: LimitSample, now?: number): number | undefined;
/** Why the account's limits hold a side project now ('' = go ahead), and one line on where they stand. */
export declare function paceCheck(s: LimitSample, now?: number, overdriveStop?: number, fiveMax?: number, measuredStop?: number): {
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
    personal?: Set<string>;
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
    workload?: string;
    factor?: {
        factor: number;
    };
    freeReset?: FreeReset;
}): Gate;
export declare const PROMOS: {
    x: number;
    from: string;
    until: string;
}[];
/** How many times further usage goes at time t (2 = counts half), 1 outside a promotion. */
export declare function usageMultiplier(t: number, promos?: {
    x: number;
    from: string;
    until: string;
}[]): number;
export declare const freeResetFile: () => string;
export type FreeReset = {
    by?: string;
    usedAt?: string;
    remindedAt?: string;
};
export declare function readFreeReset(file?: string): FreeReset;
export declare function writeFreeReset(r: FreeReset, file?: string): void;
/** Pressing the reset this many minutes before its deadline at the latest. */
export declare const FREE_RESET_MARGIN_MIN = 45;
/** In the free window, ramp while the week stays below this (the day job must not hit the limit before the reset). */
export declare const FREE_WEEK_MAX = 85;
/**
 * The end of the free window, else undefined: an unused free reset whose deadline falls inside the current
 * week. Everything the week uses before it is pressed is cleared, so the best moment is just before the
 * deadline, and until then spare usage costs nothing.
 */
export declare function freeWindowEnd(sample: Pick<LimitSample, 'weekResets'> | undefined, now: number, r?: FreeReset): number | undefined;
/**
 * The /usage screen (fresh, not a stale status line) far below the recorded week: the free reset was pressed.
 * From then on readings start over (monotonic) and the free window ends.
 */
export declare function noteFreeReset(screenWeek: number | undefined, now: number, opts?: {
    file?: string;
    limits?: string;
}): boolean;
/**
 * The reminder to press the free reset, once: in the last hour and a quarter before its deadline, or earlier
 * when a limit is about to block (5-hour or week at 90%). Undefined when there is nothing to say.
 */
export declare function freeResetReminder(now: number, opts?: {
    file?: string;
    limits?: string;
}): string | undefined;
/** The % of the week the day job is expected to use from now to the reset, day by day (the rest of today, then whole days). */
/** The day job's use of the week per weekday when no auto caps exist, before a promotion's multiplier. */
export declare const DAY_JOB_FALLBACK_WEEKDAY_PCT = 8;
/** The fallback reserve: DAY_JOB_FALLBACK_WEEKDAY_PCT for each weekday (part) left, nothing on weekends. */
export declare function fallbackDayJobReserve(now: number, resets: number): number;
export declare function dayJobReserve(a: AutoCaps, now: number, resets: number, factor: number): number;
/**
 * One point kept free for the agents still running when the line is reached, and the stop line's ceiling
 * (user, 2026-12-23: "no need to keep 4% if overdrive"; it was 3 points plus a cap at 97).
 */
export declare const OVERDRIVE_MARGIN = 1;
export declare const OVERDRIVE_WEEK_MAX = 99;
/** Above this share of the CPU in use, no more agents. */
export declare const BUSY_CPU = 0.85;
/**
 * Switches overdrive on until this week's reset, or off. With a folder (user, 2026-12-23: "overdrive specific
 * task type … now i want to overdrive the side income") only that pinned project overdrives and review prep
 * keeps its normal level; without one the whole account does, review prep included.
 */
export declare function setOverdrive(on: boolean, opts?: {
    now?: number;
    file?: string;
    limits?: string;
    folder?: string;
}): Overdrive | undefined;
/** The overdrive in force now: before its reset, in the same week window, and no free reset used since it was switched on. */
export declare function activeOverdrive(now: number, b: Budgets, sample?: LimitSample, freeReset?: FreeReset, folder?: string): Overdrive | undefined;
/** The week % overdrive stops at: what the day job still needs stays free. */
export declare const overdriveStop: (reserve: number) => number;
export declare const normalStop: (reserve: number) => number;
/** The share of the CPU in use over `ms` (0..1); undefined when it cannot be read. Blocks for `ms`. */
export declare function cpuBusy(ms?: number): number | undefined;
/** Free memory below which no new local heavy work should start. */
export declare const LOW_MEMORY_GB = 10;
/**
 * For the gate: what to leave alone while little memory is free, '' otherwise. Agents run remotely; renders and
 * containers do not (2026-12-29: six render containers took a 48 GB laptop to 7 GB free).
 */
export declare function memoryAdvice(free?: number): string;
/** How many agents to run, against the ones running now: more when behind the pace, fewer when ahead or the computer is busy. */
/** Overdrive behind pace: how many agents at once, as a number (a "2x" read as "the six I already run" changed nothing, 2026-12-24). */
export declare const overdriveAgents: (now: number) => 6 | 8;
export declare function agentAdvice(need: number, burn: number | undefined, cpu: number | undefined, max?: number, now?: number): string;
/**
 * When overdrive should have used the week up: the first of the free reset (an unused one, 45 min before it
 * expires: pressing it then clears what was used), the end of a promotion (usage after it counts double),
 * and the weekly reset (2026-12-24 plan: "use all of it").
 */
export declare function overdriveDeadline(now: number, resets: number, free: FreeReset, promos?: {
    x: number;
    from: string;
    until: string;
}[]): {
    at: number;
    why: string;
};
/** The 5-hour window overdrive may fill: the day job's working hours keep the usual 70%, the rest of the day 90%. */
export declare const OVERDRIVE_FIVE_MAX = 90;
/** At night overdrive fills the five-hour window almost up: nobody works then (user, 2026-12-24: "ramp even harder to use all"). */
export declare const OVERDRIVE_NIGHT_FIVE_MAX = 98;
/** The most the agents hint multiplies by in overdrive. */
export declare const OVERDRIVE_AGENTS_MAX = 5;
/**
 * Christmas to New Year (24 Dec – 1 Jan, local): day work is low (user, 2026-12-24: "Day work during christmas
 * is low"), so overdrive's five-hour line is the night one all day.
 */
export declare function isHolidayLull(now: number): boolean;
export declare function overdriveFiveMax(now: number, free?: FreeReset): number;
/**
 * The hours overdrive plans to use the spare week in: with more than a day left, the first 60% of the time (at
 * least a day), so reboots, sleep and stalls eat the buffer and not the week. Spread evenly to the deadline the
 * target read 0.7%/h after a reset, the session felt ahead, and the week ended at 56% (2026-12-25).
 */
export declare const OVERDRIVE_FRONTLOAD = 0.6;
export declare function overdrivePlanHours(left: number, onLeft?: number): number;
export declare const OVERDRIVE_STALL_BUFFER = 0.8;
export declare const RAMP_SPARE = 15;
export declare const RAMP_FIVE_MAX = 50;
export type Headroom = {
    level: 'overdrive' | 'ramp' | 'normal' | 'hold';
    spare?: number;
    reserve?: number;
    line: string;
    burn?: number;
    target?: number;
};
/**
 * The side project and spare-room review prep share the spare part evenly (user, 2026-12-23: "in the long
 * term prioritizing just the side project is not healthy. So divide the work evenly"; until then the side
 * project went first, 1.25 against 0.7): both ramp while the last hour ran below the even rate.
 */
export declare const SIDE_PRIORITY = 1;
export declare const PREP_SHARE = 1;
export declare function headroom(folder: string, opts?: {
    now?: number;
    root?: string;
    file?: string;
    limits?: string;
    cache?: string;
    workload?: string;
    factor?: {
        factor: number;
        why: string;
    };
    freeReset?: FreeReset;
    cpu?: number;
}): Headroom;
/** The account's level now, from the first pinned project with pace on (its folder recorded by `pin --budget…`); normal without one. */
export declare function accountLevel(opts?: {
    now?: number;
    file?: string;
}): Headroom['level'];
/** accountLevel with the numbers behind it. */
export declare function accountHeadroom(opts?: {
    now?: number;
    file?: string;
}): Headroom;
/** The level for spare-room review prep: ramp only while the last hour left the side project its share. */
export declare function prepLevel(opts?: {
    now?: number;
    file?: string;
}): Headroom['level'];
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
    pattern?: boolean;
    plan?: boolean;
}): number;
/** The week's average rise per hour of the day over the last 28 days of samples (consecutive samples up to 2 h apart). */
export declare function burnByHourOfDay(samples: LimitSample[], now?: number, days?: number): number[];
/**
 * The day job's measured use (user, 2026-12-26: "If guess I feel it quite risky"): all Claude use outside the
 * project over the last 14 days, per day, at the units per % the recorded limits give now. A weekday counts at the
 * upper quartile of the weekdays, not the mean, so a busy Monday still fits. The rate is measured in whatever
 * promotion the samples ran in, so it is not divided by the promotion again (dayJobReserve did, and kept half the
 * day job: ~5% for Mon-Wed where the measured use is ~12%).
 */
export type DayJobEstimate = {
    weekdayPct: number;
    weekendPct: number;
    weekdayAvgPct?: number;
    weekdayHighPct?: number;
    weekdays: number;
    source: 'measured' | 'fallback';
    unitsPerPercent?: number;
};
export declare function dayJobEstimate(folder: string, opts?: {
    now?: number;
    root?: string;
    limits?: string;
    file?: string;
}): DayJobEstimate;
/** The % of the week to keep for the day job from now to the reset, day by day (the rest of today, then whole days). */
export declare function reserveFromEstimate(e: DayJobEstimate, now: number, resets: number, factor?: number): number;
/** The reserve overdrive keeps: the measured estimate, or the auto caps' if that is more. */
export declare function overdriveReserve(folder: string, now: number, resets: number, a: AutoCaps | undefined, factor: number, opts?: {
    root?: string;
    limits?: string;
    file?: string;
}): number;
/**
 * `jirallm usage --plan`: the whole calculation behind the overdrive cap and pushes, so the user, a Claude session
 * and jirallm work from the same numbers (user, 2026-12-26: "the cap and push is semi automated with me you and
 * jirallm tooling").
 */
export declare function usagePlan(folder: string, now?: number): string[];
export {};
//# sourceMappingURL=usage.d.ts.map