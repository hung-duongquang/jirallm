/** How long the user's own prompts keep a project's timers quiet. */
export declare const USER_ACTIVE_MS: number;
/**
 * When the user last typed a prompt in the session (ms, 0 when unknown), from the transcript's tail: timer
 * prompts (CronCreate, /loop) are meta entries, task and delivery notices are not the user either. A timer's
 * round that started while the user was working with the session pushed its question down and took it onto
 * other work (2027-01-02, side-income: a TikTok question answered only 25 minutes and two rounds later).
 */
export declare function lastUserPrompt(transcript: string, tailBytes?: number): number;
/** The gate's hold line while the user works with this session, '' otherwise. */
export declare function userActiveLine(session: string | undefined, now?: number, transcript?: string): string;
//# sourceMappingURL=userActive.d.ts.map