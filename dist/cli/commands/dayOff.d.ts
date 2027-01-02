/** JIRALLM_DAYS_OFF_FILE: another file ('' = no days off, for tests). */
export declare const daysOffFile: () => string;
/** A time's local date, YYYY-MM-DD. */
export declare const localDate: (t: number) => string;
export declare function readDaysOff(file?: string): string[];
/** Whether the local day of `t` is a day off. */
export declare const isDayOff: (t?: number, days?: string[]) => boolean;
/** "today", "tomorrow" or YYYY-MM-DD (a real date, not past) as YYYY-MM-DD. */
export declare function parseDay(text: string, now?: number): string;
/** Adds or removes days; past ones are dropped. Returns the days kept. */
export declare function setDaysOff(days: string[], on: boolean, opts?: {
    now?: number;
    file?: string;
}): string[];
/** `jirallm dayoff [days...]`: today without arguments. */
export declare function runDayOff(days: string[], opts?: {
    cancel?: boolean;
    list?: boolean;
    now?: number;
    file?: string;
}): string;
//# sourceMappingURL=dayOff.d.ts.map