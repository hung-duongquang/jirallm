/**
 * When the laptop is on (user, 2026-12-26): day work in working hours, the laptop left on round the clock for the
 * side project, except while travelling between office and home, and Windows Update restarts. Each watch round
 * leaves a mark; an hour without one was off. The overdrive plan counts the hours the laptop is expected to be on
 * instead of a flat share of the time left.
 */
export declare const presenceFile: () => string;
export declare const PRESENCE_EVERY_MS: number;
export declare const PRESENCE_DAYS = 28;
/** Hours of the week seen fewer times than this fall back to "on" (the laptop stays on 24/7 by default). */
export declare const PRESENCE_MIN_SEEN = 2;
/** A mark for this watch round, at most one per 4 minutes. */
export declare function recordPresence(now?: number, file?: string): boolean;
export declare function readPresence(file?: string, since?: number): number[];
/** Hour of the week in local time: 0 = Monday 00:00. */
export declare function hourOfWeek(t: number): number;
export type Profile = {
    on: number[];
    seen: number[];
    days: number;
};
/** For each hour of the week: the hours (since the log started, within 28 days) the laptop was seen on, of those seen. */
export declare function presenceProfile(marks: number[], now?: number, days?: number): Profile;
export declare function onChance(p: Profile, bin: number): number;
/** The hours between two times the laptop is expected to be on. */
export declare function expectedOnHours(from: number, to: number, p: Profile): number;
/** One row per weekday: █ on ≥90% of the time, ▓ ≥60%, ▒ ≥30%, ░ sometimes, · never, blank not seen enough. */
export declare function patternLines(p: Profile, burnByHour?: number[]): string[];
//# sourceMappingURL=presence.d.ts.map