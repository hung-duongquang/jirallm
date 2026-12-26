import { z } from 'zod';
export declare const VIDEO_FRAME_LIMITS: {
    readonly fps: {
        readonly min: 1;
        readonly max: 30;
    };
    readonly maxFrames: {
        readonly min: 1;
        readonly max: 200;
    };
};
export type IntegerRange = (typeof VIDEO_FRAME_LIMITS)[keyof typeof VIDEO_FRAME_LIMITS];
export declare function integerInRangeProblem(raw: string, range: IntegerRange): string | undefined;
export declare function clampToRange(value: number, range: IntegerRange): number;
declare const projectRawSchema: z.ZodObject<{
    output_dir: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
/**
 * The team's own way of testing and reviewing, when it has one (`jirallm workflow`): skills its AI
 * toolkit serves over MCP (`get_skill`), the Jira statuses around an AI test, and the team's AI workspace.
 */
export declare const workflowRawSchema: z.ZodObject<{
    implement_skill: z.ZodOptional<z.ZodString>;
    test_skill: z.ZodOptional<z.ZodString>;
    review_skill: z.ZodOptional<z.ZodString>;
    ai_test_status: z.ZodOptional<z.ZodString>;
    after_ai_test_status: z.ZodOptional<z.ZodString>;
    after_ai_test_assignee: z.ZodOptional<z.ZodString>;
    workspace: z.ZodOptional<z.ZodString>;
}, z.core.$strict>;
declare const orgRawSchema: z.ZodObject<{
    base_url: z.ZodString;
    user_email: z.ZodEmail;
    include_subtasks: z.ZodOptional<z.ZodBoolean>;
    confluence_urls: z.ZodOptional<z.ZodArray<z.ZodURL>>;
    video_frames: z.ZodOptional<z.ZodObject<{
        enabled: z.ZodOptional<z.ZodBoolean>;
        fps: z.ZodOptional<z.ZodPipe<z.ZodNumber, z.ZodTransform<number, number>>>;
        quality: z.ZodOptional<z.ZodNumber>;
        max_frames: z.ZodOptional<z.ZodPipe<z.ZodNumber, z.ZodTransform<number, number>>>;
    }, z.core.$strict>>;
    export: z.ZodOptional<z.ZodObject<{
        fields: z.ZodOptional<z.ZodObject<{
            preset: z.ZodOptional<z.ZodEnum<{
                minimal: "minimal";
                default: "default";
                all: "all";
            }>>;
            include: z.ZodOptional<z.ZodArray<z.ZodString>>;
            exclude: z.ZodOptional<z.ZodArray<z.ZodString>>;
        }, z.core.$strict>>;
        custom_fields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
            id: z.ZodString;
            type: z.ZodEnum<{
                number: "number";
                sprint: "sprint";
                scalar: "scalar";
                select: "select";
                user: "user";
                array: "array";
            }>;
        }, z.core.$strict>>>;
    }, z.core.$strict>>;
    workflow: z.ZodOptional<z.ZodObject<{
        implement_skill: z.ZodOptional<z.ZodString>;
        test_skill: z.ZodOptional<z.ZodString>;
        review_skill: z.ZodOptional<z.ZodString>;
        ai_test_status: z.ZodOptional<z.ZodString>;
        after_ai_test_status: z.ZodOptional<z.ZodString>;
        after_ai_test_assignee: z.ZodOptional<z.ZodString>;
        workspace: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>>;
    projects: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
        output_dir: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>>>;
}, z.core.$strict>;
declare const configRawSchema: z.ZodObject<{
    orgs: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
        base_url: z.ZodString;
        user_email: z.ZodEmail;
        include_subtasks: z.ZodOptional<z.ZodBoolean>;
        confluence_urls: z.ZodOptional<z.ZodArray<z.ZodURL>>;
        video_frames: z.ZodOptional<z.ZodObject<{
            enabled: z.ZodOptional<z.ZodBoolean>;
            fps: z.ZodOptional<z.ZodPipe<z.ZodNumber, z.ZodTransform<number, number>>>;
            quality: z.ZodOptional<z.ZodNumber>;
            max_frames: z.ZodOptional<z.ZodPipe<z.ZodNumber, z.ZodTransform<number, number>>>;
        }, z.core.$strict>>;
        export: z.ZodOptional<z.ZodObject<{
            fields: z.ZodOptional<z.ZodObject<{
                preset: z.ZodOptional<z.ZodEnum<{
                    minimal: "minimal";
                    default: "default";
                    all: "all";
                }>>;
                include: z.ZodOptional<z.ZodArray<z.ZodString>>;
                exclude: z.ZodOptional<z.ZodArray<z.ZodString>>;
            }, z.core.$strict>>;
            custom_fields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
                id: z.ZodString;
                type: z.ZodEnum<{
                    number: "number";
                    sprint: "sprint";
                    scalar: "scalar";
                    select: "select";
                    user: "user";
                    array: "array";
                }>;
            }, z.core.$strict>>>;
        }, z.core.$strict>>;
        workflow: z.ZodOptional<z.ZodObject<{
            implement_skill: z.ZodOptional<z.ZodString>;
            test_skill: z.ZodOptional<z.ZodString>;
            review_skill: z.ZodOptional<z.ZodString>;
            ai_test_status: z.ZodOptional<z.ZodString>;
            after_ai_test_status: z.ZodOptional<z.ZodString>;
            after_ai_test_assignee: z.ZodOptional<z.ZodString>;
            workspace: z.ZodOptional<z.ZodString>;
        }, z.core.$strict>>;
        projects: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodObject<{
            output_dir: z.ZodOptional<z.ZodString>;
        }, z.core.$strict>>>;
    }, z.core.$strict>>>;
}, z.core.$strict>;
export type RawProject = z.infer<typeof projectRawSchema>;
export type RawOrg = z.infer<typeof orgRawSchema>;
export type RawConfig = z.infer<typeof configRawSchema>;
export declare function parseConfig(input: unknown, sourcePath?: string): RawConfig;
export {};
//# sourceMappingURL=configSchema.d.ts.map