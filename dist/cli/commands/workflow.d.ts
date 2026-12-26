export type Workflow = {
    implement_skill?: string;
    test_skill?: string;
    review_skill?: string;
    ai_test_status?: string;
    after_ai_test_status?: string;
    after_ai_test_assignee?: string;
    workspace?: string;
};
export declare const WORKFLOW_KEYS: readonly ["implement_skill", "test_skill", "review_skill", "ai_test_status", "after_ai_test_status", "after_ai_test_assignee", "workspace"];
/** What the agent does with it: one line per configured key. */
export declare function describeWorkflow(org: string, w: Workflow): string;
/** `key=value` pairs (empty value: remove) applied to a workflow, validated. */
export declare function applyWorkflowSettings(current: Workflow, pairs: string[]): Workflow;
export type WorkflowOptions = {
    org?: string;
    set?: string[];
    json?: boolean;
    configPath?: string;
};
export declare function runWorkflow(opts: WorkflowOptions): void;
//# sourceMappingURL=workflow.d.ts.map