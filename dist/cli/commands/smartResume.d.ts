import type { SessionOverview } from './sessions.js';
export declare const SMART_MAX = 8;
export type WorkItem = {
    id: string;
    title: string;
    score: number;
    why: string[];
    wake: boolean;
};
/** The closed sessions to open to get back to work, best first. */
export declare function workQueue(outputDir: string, sessions: SessionOverview[], max?: number, now?: number, over?: (cwd: string) => string): WorkItem[];
//# sourceMappingURL=smartResume.d.ts.map