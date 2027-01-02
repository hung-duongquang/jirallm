export type UsageScreen = {
    at: string;
    session?: number;
    week?: number;
    models: Record<string, number>;
};
export declare const SCREEN_MAX_AGE_MS: number;
/** A model's own week counts as spare while it is this many points below 90% of an even pace. */
export declare const MODEL_SPARE_MARGIN = 10;
export declare const usageScreenFile: () => string;
/** The percentages on the /usage screen: "Current session", "Current week (all models)", "Current week (<model>)". */
export declare function parseUsageScreen(text: string, at?: string): UsageScreen | undefined;
/** The /usage screen, from the cache while it is fresh, else read again. Never throws. */
export declare function readUsageScreen(opts?: {
    now?: number;
    file?: string;
    run?: () => string;
    maxAgeMs?: number;
}): UsageScreen | undefined;
export type ModelAdvice = {
    model?: string;
    line: string;
};
/**
 * With no model's own week spare, subagents used to start on Claude Code's default (Opus): 58% of the side
 * project's 1,937 subagents in 16 Dec-2 Jan never named a model and took 607M of its 802M subagent units, most
 * of it checks, judging and page reading (2027-01-02 audit). The line now names Sonnet and splits by task.
 * `model` stays unset, so callers that run their own work (review prep) keep Claude Code's default.
 */
export declare const ROUTINE_MODEL = "sonnet";
/**
 * The model for ramp work: one whose own weekly allowance is spare (well below an even pace), Fable first,
 * else Sonnet for subagents (ROUTINE_MODEL). `weekResets` comes from the recorded limits (the buckets share the reset).
 */
export declare function modelAdvice(screen: UsageScreen | undefined, weekResets: string | undefined, now?: number): ModelAdvice;
//# sourceMappingURL=modelAdvice.d.ts.map