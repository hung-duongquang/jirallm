type Client = {
    call: (method: string, params: Record<string, string>) => Promise<unknown>;
};
export declare function findSentMessage(client: Client, channel: string, want: string, oldest: string, norm: (s: string) => string): Promise<string | undefined>;
export {};
//# sourceMappingURL=slackSent.d.ts.map