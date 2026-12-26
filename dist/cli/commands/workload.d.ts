import type { ResolvedProfile } from '../../lib/config.js';
export type WorkloadSample = {
    at: string;
    open: number;
    inProgress: number;
    reviews: number;
};
export declare const workloadFile: () => string;
export declare const FACTOR_MIN = 0.5;
export declare const FACTOR_MAX = 1.5;
/** The load of a sample: each ticket not done counts 1, one in progress 1 more, each review asked of the user 1. */
export declare const loadOf: (s: WorkloadSample) => number;
export declare function readWorkload(file?: string): WorkloadSample[];
/** How busy the day job is today against the usual (1 = as usual), and why; 1 while the history is short. */
export declare function workloadFactor(now?: number, file?: string): {
    factor: number;
    why: string;
};
/** Reads the board and the review requests; appends a sample at most once an hour. Never throws. */
export declare function recordWorkload(profile: ResolvedProfile, now?: number, file?: string): Promise<void>;
//# sourceMappingURL=workload.d.ts.map