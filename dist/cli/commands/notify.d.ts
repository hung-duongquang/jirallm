import { toast } from './prStatus.js';
import { SlackClient } from '../../lib/slack.js';
/** Where the phone alert sends the user: the Claude app lists the Remote Control sessions there. */
export declare const CLAUDE_SESSIONS_URL = "https://claude.ai/code";
/** The last line of every phone reminder: how the To-do sweep knows jirallm's own items. */
export declare const PHONE_LINE = "Answer in the Claude app: https://claude.ai/code";
/** The Slackbot reminder text for --phone: the notice and where to answer. */
export declare function phoneText(text: string, url?: string): string;
export type PhoneClient = Pick<SlackClient, 'remindSelf' | 'completeLater'>;
/**
 * --phone: the notice as a Slackbot reminder to yourself, so the phone's Slack app shows it wherever
 * the user is. Its item in Slack's To-do ("Later") list then behaves like the jirallm ui's question banner:
 * with a session whose question (`<id>.asks`) is still open, the item ids go into that file and stay
 * until the user answers in the session (the prompt hook completes them, `jirallm asks --done`);
 * otherwise (no session, or already answered) they are completed right away.
 * Skipped, with a line, when Slack is not set up or refuses.
 */
export declare function remindPhone(text: string, opts?: {
    url?: string;
    session?: string;
    sessionsDir?: string;
    client?: PhoneClient;
}): Promise<string>;
/**
 * The safety net for phone reminders: jirallm's items in Slack's To-do list (they end with the Claude app
 * line) that no open question holds any more are completed. The prompt hook's `asks --done` runs detached
 * and can fail unseen: #4e37's question was answered at 09:20 and its To-do stayed (2026-12-22). Items a
 * few minutes old are left alone: their ids reach the question's file only after the reminder fires.
 */
export declare function sweepPhone(client: {
    openLaterReminders(): Promise<{
        id: string;
        created: number;
        text: string;
    }[]>;
    completeLater(id: string): Promise<void>;
}, sessionsDir?: string, now?: number): Promise<string[]>;
/** `jirallm asks --done <item ids>`: the hooks' way to complete phone reminders of answered questions. */
export declare function completePhone(itemIds: string[], client?: PhoneClient): Promise<void>;
export type NotifyOptions = {
    url?: string;
    session?: string;
    show?: typeof toast;
};
/** "ZOD-4455 · Linh: pull main + deploy feature3 → on it" → title "ZOD-4455 · Linh", body the rest. */
export declare function splitNotice(text: string): {
    title: string;
    body: string;
};
/** The folder a session runs in (its `.open` marker, else its handshake), '' when unknown. */
export declare function sessionCwd(id: string, sessionsDir?: string): string;
export declare function runNotify(words: string[], opts?: NotifyOptions): void;
//# sourceMappingURL=notify.d.ts.map