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
 * The model for ramp work: one whose own weekly allowance is spare (well below an even pace), Fable first,
 * else Claude Code's default. `weekResets` comes from the recorded limits (the buckets share the reset).
 */
export declare function modelAdvice(screen: UsageScreen | undefined, weekResets: string | undefined, now?: number): ModelAdvice;
//# sourceMappingURL=modelAdvice.d.ts.map