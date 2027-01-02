#!/usr/bin/env node
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { Command, InvalidArgumentError, Option } from 'commander';
import { checkForUpdates, updateNotice } from './updateCheck.js';
import { JiraExporter } from '../lib/exporter.js';
import { listOrgs, loadProfile } from '../lib/config.js';
import { resolveOrgInteractive } from './resolveOrg.js';
import { parseIssueKeyArgs } from './issueKey.js';
import { DEFAULT_IMAGE_LAYOUT, DEFAULT_IMAGE_WIDTH, IMAGE_LAYOUTS, } from '../lib/adfMedia.js';
import { DEFAULT_DESCRIPTION_FORMAT, DESCRIPTION_FORMATS } from '../lib/descriptionFormat.js';
import { exitOnError } from './errors.js';
import { runInit } from './commands/init.js';
import { runAuthSet, runAuthRm, runAuthList, runAuthStatus } from './commands/auth.js';
import { runOrgsList, runOrgsRemove, runProjectRemove } from './commands/orgs.js';
import { runDoctor } from './commands/doctor.js';
import { runFeedback } from './commands/feedback.js';
import { runFollow, runUnfollow } from './commands/follows.js';
import { runSlackHot } from './commands/slackHot.js';
import { runSetup } from './commands/setup.js';
import { runComment, runCommentList, runDeleteComment, runEditComment, } from './commands/comment.js';
import { runBoardIssues } from './commands/board.js';
import { runTransition } from './commands/transition.js';
import { runWorklog } from './commands/worklog.js';
import { runSearch } from './commands/search.js';
import { runProjects } from './commands/projects.js';
import { runBoards } from './commands/boards.js';
import { runSprints } from './commands/sprints.js';
import { runIssueTypes } from './commands/issuetypes.js';
import { runComponents } from './commands/components.js';
import { runVersions } from './commands/versions.js';
import { runFields } from './commands/fields.js';
import { runLinkTypes } from './commands/linktypes.js';
import { runMe } from './commands/me.js';
import { runUsers } from './commands/users.js';
import { runFetch } from './commands/fetch.js';
import { runCreate } from './commands/create.js';
import { runEdit } from './commands/edit.js';
import { runAssign } from './commands/assign.js';
import { runStart } from './commands/start.js';
import { runAgentGuide } from './commands/agentGuide.js';
import { runPage } from './commands/page.js';
import { runPageSearch } from './commands/pageSearch.js';
import { runSlack, runSlackAuth, runSlackSearch } from './commands/slack.js';
import { runSlackCopy } from './commands/slackCopy.js';
import { runSlackDraft } from './commands/slackDraft.js';
import { runSharePoint, runSharePointAuth, runSharePointEdit, runSharePointSearch } from './commands/sharepoint.js';
import { runChanges, runWatch } from './commands/watch.js';
import { runStatusLine } from './commands/statusLine.js';
import { runResume } from './commands/resume.js';
import { runPrContext } from './commands/prContext.js';
import { runPrStatus } from './commands/prStatus.js';
import { runNote, runState } from './commands/state.js';
import { runWorkflow } from './commands/workflow.js';
import { completePhone, remindPhone, runNotify } from './commands/notify.js';
import { runAsks, runFocus, runWho } from './commands/who.js';
import { runReviewHistory } from './commands/reviewHistory.js';
import { runPageChildren, runPagePublish } from './commands/pagePublish.js';
import { runQaImport, runQaInit, runQaPublish, runQaResult, } from './commands/qa.js';
import { runLink, runLinkRemove } from './commands/link.js';
import { runAttach, runAttachRemove } from './commands/attach.js';
import { runWatchers } from './commands/watchers.js';
import { runPrune } from './commands/prune.js';
import { runUpgrade } from './commands/upgrade.js';
import { deriveSelectorMode, findUnknownFieldNames, formatUnknownFieldNamesError, parseFieldsFlag, resolveFieldSet, } from '../lib/exportFields.js';
import { assertSecureBaseUrl, isSameOrigin } from '../lib/baseUrl.js';
import { VIDEO_FRAME_LIMITS, integerInRangeProblem } from '../lib/configSchema.js';
import { readTokenFromStdin } from './stdin.js';
/** Drops repeated issue keys case-insensitively, keeping each key's first spelling and position. */
export function dedupeIssueKeys(keys) {
    const seen = new Set();
    return keys.filter((key) => {
        const normalized = key.toLowerCase();
        if (seen.has(normalized))
            return false;
        seen.add(normalized);
        return true;
    });
}
async function resolveOrgAndKeys(rawArgs, flags) {
    const parsed = parseIssueKeyArgs(rawArgs);
    const keys = dedupeIssueKeys(parsed.keys);
    if (flags.org && parsed.org && flags.org !== parsed.org) {
        throw new Error(`--org "${flags.org}" conflicts with the org/ prefix "${parsed.org}/" in the issue keys.`);
    }
    const projectKey = flags.project ?? parsed.projectKey;
    const org = await resolveOrgInteractive(parsed.org, flags.org, parsed.projectKey);
    return { org, projectKey, keys };
}
function isAdjustmentSelector(selector) {
    return selector.mode === 'merge' && !selector.preset;
}
function mergeFieldSelectors(base, adjustments) {
    const include = adjustments.include ?? [];
    const exclude = adjustments.exclude ?? [];
    const baseInclude = base.preset ? [] : base.include ?? [];
    const baseExclude = (base.exclude ?? []).filter((name) => !include.includes(name));
    const keepsBaseAsExactSet = !base.preset && baseInclude.length > 0 && deriveSelectorMode(base) === 'replace';
    return {
        preset: base.preset,
        include: [...new Set([...baseInclude, ...include])],
        exclude: [...new Set([...baseExclude, ...exclude])],
        mode: keepsBaseAsExactSet ? 'replace' : 'merge',
    };
}
function reportUnknownFieldNames(names, customFieldDefs, fatal) {
    if (names.length === 0)
        return;
    const message = formatUnknownFieldNamesError(names, customFieldDefs);
    if (!fatal) {
        console.warn(`Warning: ${message}`);
        return;
    }
    console.error(message);
    process.exit(1);
}
const DEFAULT_EXPORT_FPS = 5;
const DEFAULT_EXPORT_MAX_FRAMES = 10;
const EXPORT_TOKEN_EXAMPLE = '`pbpaste | jirallm PROJ-123 --token-stdin`';
const API_TOKEN_REMOVED_MESSAGE = `--api-token was removed: a token on the command line leaks into shell history and process listings. Pipe it instead with --token-stdin, e.g. ${EXPORT_TOKEN_EXAMPLE}.`;
function integerInRange(range) {
    return (raw) => {
        const problem = integerInRangeProblem(raw, range);
        if (problem)
            throw new InvalidArgumentError(`${problem}.`);
        return Number(raw.trim());
    };
}
function readExplicitToken(flags) {
    if (!flags.tokenStdin)
        return undefined;
    return readTokenFromStdin({ example: EXPORT_TOKEN_EXAMPLE, fallback: 'use the stored token' });
}
function assertBaseUrlOverrideAllowed(override, configured, org, tokenFromStdin) {
    if (!override || tokenFromStdin || isSameOrigin(override, configured))
        return;
    throw new Error(`--base-url ${override} does not match the base URL configured for org "${org}" (${configured}). ` +
        'Refusing to send the stored API token to a different host — pipe a token for that host with --token-stdin, or drop --base-url.');
}
async function runExport(rawArgs, flags, program) {
    if (flags.apiToken !== undefined) {
        console.error(API_TOKEN_REMOVED_MESSAGE);
        process.exit(1);
    }
    if (rawArgs.length === 0) {
        if (listOrgs().length > 0) {
            program.outputHelp();
            process.exit(0);
        }
        await runInit();
        process.exit(0);
    }
    let baseUrl = flags.baseUrl;
    let userEmail = flags.userEmail;
    let projectKey = flags.project;
    let outputDir = flags.outputDir ?? './jira-export';
    let includeSubtasks = flags.includeSubtasks ?? true;
    const includeParent = flags.includeParent ?? false;
    let videoEnabled = flags.videoFrames;
    let fps = flags.fps ?? DEFAULT_EXPORT_FPS;
    let maxFrames = flags.maxFrames ?? DEFAULT_EXPORT_MAX_FRAMES;
    const flagSelector = flags.fields ? parseFieldsFlag(flags.fields) : undefined;
    let fieldSelector = flagSelector;
    let customFieldDefs;
    let confluenceSites;
    let keys;
    let org = flags.org;
    try {
        const resolved = await resolveOrgAndKeys(rawArgs, flags);
        org = resolved.org;
        projectKey = resolved.projectKey;
        keys = resolved.keys;
    }
    catch (err) {
        console.error(err.message);
        process.exit(1);
    }
    let apiToken;
    try {
        if (baseUrl !== undefined)
            assertSecureBaseUrl(baseUrl);
        apiToken = readExplicitToken(flags);
    }
    catch (err) {
        exitOnError(err);
    }
    const tokenFromStdin = apiToken !== undefined;
    if (!(baseUrl && userEmail && apiToken)) {
        try {
            const resolved = await loadProfile({ org, project: projectKey });
            assertBaseUrlOverrideAllowed(baseUrl, resolved.config.baseUrl, org, tokenFromStdin);
            baseUrl = baseUrl ?? resolved.config.baseUrl;
            userEmail = userEmail ?? resolved.config.userEmail;
            projectKey = projectKey ?? resolved.project.key;
            apiToken = apiToken ?? resolved.apiToken;
            if (!flags.outputDir && resolved.project.outputDir) {
                outputDir = resolved.project.outputDir;
            }
            confluenceSites = resolved.org.confluenceUrls;
            if (flags.includeSubtasks === undefined && resolved.org.includeSubtasks !== undefined) {
                includeSubtasks = resolved.org.includeSubtasks;
            }
            if (resolved.org.export) {
                const configSelector = resolved.org.export.fieldSelector;
                if (configSelector && !flagSelector) {
                    fieldSelector = configSelector;
                }
                if (configSelector && flagSelector && isAdjustmentSelector(flagSelector)) {
                    fieldSelector = mergeFieldSelectors(configSelector, flagSelector);
                }
                if (resolved.org.export.customFieldDefs) {
                    customFieldDefs = resolved.org.export.customFieldDefs;
                }
            }
            if (resolved.org.videoFrames) {
                if (resolved.org.videoFrames.enabled === false && flags.videoFrames !== false) {
                    videoEnabled = false;
                }
                if (flags.fps === undefined && resolved.org.videoFrames.fps !== undefined) {
                    fps = resolved.org.videoFrames.fps;
                }
                if (flags.maxFrames === undefined && resolved.org.videoFrames.maxFrames !== undefined) {
                    maxFrames = resolved.org.videoFrames.maxFrames;
                }
            }
        }
        catch (err) {
            console.error(err.message);
            process.exit(1);
        }
    }
    const fieldDefs = customFieldDefs ?? {};
    const unknownFromFlag = findUnknownFieldNames(flagSelector, fieldDefs);
    const unknownFromConfig = findUnknownFieldNames(fieldSelector, fieldDefs).filter((name) => !unknownFromFlag.includes(name));
    reportUnknownFieldNames(unknownFromFlag, fieldDefs, true);
    reportUnknownFieldNames(unknownFromConfig, fieldDefs, false);
    if (flags.dryRun) {
        const resolved = resolveFieldSet(fieldSelector, customFieldDefs ?? {});
        console.log('Dry run — no Jira calls or file writes will be performed.');
        console.log(`Org:           ${org}`);
        console.log(`Project:       ${projectKey}`);
        console.log(`Base URL:      ${baseUrl}`);
        console.log(`Output dir:    ${outputDir}`);
        console.log(`Include subtasks: ${includeSubtasks}`);
        console.log(`Include parent:   ${includeParent}`);
        console.log(`With history:  ${flags.withHistory ?? false}`);
        console.log(`With worklog:  ${flags.withWorklog ?? false}`);
        console.log(`Confluence:    ${flags.confluence === false ? 'disabled' : (confluenceSites ?? [baseUrl]).join(', ')}`);
        console.log(`Video frames:  ${videoEnabled ? `enabled (fps=${fps}, maxFrames=${maxFrames})` : 'disabled'}`);
        console.log(`Issues (${keys.length}): ${keys.join(', ')}`);
        console.log(`Field preset:  ${fieldSelector?.preset ?? '(default)'}`);
        if (fieldSelector?.include?.length)
            console.log(`  include:     ${fieldSelector.include.join(', ')}`);
        if (fieldSelector?.exclude?.length)
            console.log(`  exclude:     ${fieldSelector.exclude.join(', ')}`);
        console.log(`Frontmatter fields: ${resolved.friendlyKeys.join(', ')}`);
        console.log(`Jira fields requested: ${resolved.jiraFieldIds.join(', ')}`);
        if (customFieldDefs && Object.keys(customFieldDefs).length > 0) {
            console.log(`Custom fields: ${Object.keys(customFieldDefs).join(', ')}`);
        }
        return;
    }
    const exporter = new JiraExporter({ baseUrl: baseUrl, projectKey: projectKey, userEmail: userEmail }, apiToken);
    const parentsSuffix = includeParent ? ' (plus parents)' : '';
    console.log(`Exporting ${keys.length} issue(s)${parentsSuffix} to ${outputDir}...`);
    const result = await exporter.exportIssues(keys, {
        outputDir,
        includeSubtasks,
        includeParent,
        fieldSelector,
        customFieldDefs,
        videoFrames: { enabled: videoEnabled, fps, maxFrames },
        withHistory: flags.withHistory,
        withStatusChanges: flags.statusChanges,
        withComments: flags.comments,
        localIssueLinks: flags.localLinks,
        includeLinked: flags.includeLinked,
        withConfluence: flags.confluence,
        confluenceSites,
        withWorklog: flags.withWorklog,
    });
    const printItem = (item) => {
        console.log(`    - ${item.key}: ${item.path}`);
        if (item.attachmentCount > 0) {
            console.log(`        attachments: ${item.attachmentCount}`);
        }
    };
    console.log('\nExport summary:');
    if (result.imported.length > 0) {
        console.log(`  Imported (${result.imported.length}):`);
        for (const item of result.imported)
            printItem(item);
    }
    if (result.updated.length > 0) {
        console.log(`  Updated (${result.updated.length}):`);
        for (const item of result.updated)
            printItem(item);
    }
    const confluence = result.confluence ?? [];
    if (confluence.length > 0) {
        console.log(`  Confluence (${confluence.length}):`);
        for (const item of confluence) {
            const name = item.title ?? item.url;
            const where = item.path ? `: ${item.path}` : '';
            const note = item.error ? ` (${item.status}: ${item.error})` : ` (${item.status})`;
            console.log(`    - ${item.kind === 'whiteboard' ? 'Whiteboard: ' : ''}${name}${where}${note}`);
        }
    }
    if (result.failed.length > 0) {
        console.log(`  Failed (${result.failed.length}):`);
        for (const { key, error } of result.failed)
            console.log(`    - ${key}: ${error}`);
        process.exit(1);
    }
}
export function buildProgram() {
    const program = new Command();
    program.enablePositionalOptions();
    const pkg = createRequire(import.meta.url)('../../package.json');
    program.name(pkg.name).description(pkg.description).version(pkg.version);
    checkForUpdates(pkg.version);
    function addExportOptions(cmd) {
        return cmd
            .option('-o, --org <name>', 'Organization name from config (auto-resolved from issue prefix if unique)')
            .option('-P, --project <key>', 'Project key override')
            .option('--output-dir <path>', 'Output directory (default: ./jira-export)')
            .option('--base-url <url>', "Jira base URL (overrides config; https only). A host other than the org's configured one requires --token-stdin")
            .option('--user-email <email>', 'Jira user email (overrides config)')
            .option('--token-stdin', 'Read the API token from piped stdin instead of the keychain — a switch that takes no value (e.g. `pbpaste | jirallm PROJ-123 --token-stdin`)')
            .addOption(new Option('--api-token <token>').hideHelp())
            .option('--no-video-frames', 'Disable video frame extraction')
            .option('--fps <n>', `Frame extraction FPS (${VIDEO_FRAME_LIMITS.fps.min}-${VIDEO_FRAME_LIMITS.fps.max}, default ${DEFAULT_EXPORT_FPS})`, integerInRange(VIDEO_FRAME_LIMITS.fps))
            .option('--max-frames <n>', `Max frames kept per video (${VIDEO_FRAME_LIMITS.maxFrames.min}-${VIDEO_FRAME_LIMITS.maxFrames.max}, default ${DEFAULT_EXPORT_MAX_FRAMES})`, integerInRange(VIDEO_FRAME_LIMITS.maxFrames))
            .option('--include-subtasks', 'List sub-tasks in the frontmatter (default; include_subtasks = false in the org config turns it off)')
            .option('--no-include-subtasks', 'Leave sub-tasks out (saves one request per issue)')
            .option('--include-parent', 'Also export the parent issue as its own bundle, walking the whole ancestor chain (without this, the parent only appears as a `parent:` frontmatter line).')
            .option('--fields <list>', 'Comma-separated friendly field names to include in frontmatter. Use +name to add a field to the current set and -name to remove one, or "all" | "default" | "minimal". Unrecognised names are an error.')
            .option('--with-history', 'Include full field-change history (not just status changes)')
            .option('--no-status-changes', 'Leave status/field changes out of task.md')
            .option('--no-comments', 'Leave issue comments out of task.md')
            .option('--no-local-links', 'Always link other issues to Jira, not to their local copy')
            .option('--include-linked', 'Also try to export the issues each requested issue links to (one level; inaccessible ones are skipped)')
            .option('--no-confluence', 'Do not export the Confluence pages issues link to (sites: the Jira site, or confluence_urls in the org config)')
            .option('--with-worklog', 'Include worklogs')
            .option('--dry-run', 'Resolve config & print plan without calling Jira or writing files');
    }
    addExportOptions(program.argument('[issue-keys...]', 'Jira issue keys, e.g. PROJ-123 or acme/PROJ-123'))
        .action(async (keys, flags) => {
        await runExport(keys, flags, program);
    })
        .addHelpText('after', `
Read-command output auto-switches to JSON when piped (stdout is not a TTY);
pass --json to force it explicitly.

Examples:
  $ jirallm init
  $ jirallm PROJ-123                       # auto-resolves org from PROJ prefix
  $ jirallm acme/PROJ-123                  # disambiguate when multiple orgs have PROJ
  $ jirallm --org acme PROJ-123            # or pass --org when multiple orgs have PROJ
  $ jirallm PROJ-123 PROJ-124 --output-dir ./context
  $ jirallm PROJ-123 --no-video-frames
  $ jirallm PROJ-123 --fps 2 --max-frames 6
  $ jirallm PROJ-123 --include-subtasks
  $ jirallm PROJ-123 --include-parent
  $ pbpaste | jirallm PROJ-123 --token-stdin
  $ jirallm export PROJ-123
  $ jirallm fetch PROJ-123 --with-comments --with-history
  $ jirallm fetch PROJ-123 --full
  $ jirallm doctor --org acme
  $ jirallm setup
  $ jirallm orgs list

Run \`jirallm <command> --help\` for command-specific options.
`);
    addExportOptions(program.command('export [issue-keys...]'))
        .description('Export issues as LLM-ready context bundles (same as the default command).')
        .action(async (keys, flags) => {
        await runExport(keys, flags, program);
    });
    program
        .command('init')
        .description('Interactive setup wizard — creates an org or adds a project, and stores the API token in your OS keychain')
        .option('--org <name>', 'Organization name (skips the wizard)')
        .option('--base-url <url>', 'Jira base URL (skips the wizard)')
        .option('--email <email>', 'Jira user email (skips the wizard; prompted for in a terminal when omitted)')
        .option('--project <key>', 'Project key (skips the wizard)')
        .option('--token-stdin', 'Read the API token from piped stdin — a switch that takes no value (e.g. `pbpaste | jirallm init … --token-stdin`). Without it, the token comes from JIRALLM_API_TOKEN or a masked prompt in a terminal')
        .option('-y, --yes', 'Skip confirmation prompts (skips the wizard)')
        .action(async (opts) => {
        await runInit(opts);
    })
        .addHelpText('after', `
A token stored in your OS keychain is preferred. As a fallback, the API token may be
supplied via the JIRALLM_API_TOKEN environment variable (or JIRALLM_API_TOKEN_<ORG>
for a specific org) when no keychain token is stored.

Examples:
  $ jirallm init
  $ jirallm init --org acme --base-url https://acme.atlassian.net --email me@acme.com --project PROJ
  $ pbpaste | jirallm init --org acme --base-url https://acme.atlassian.net --email me@acme.com --project PROJ --token-stdin --yes
`);
    const auth = program.command('auth').description('Manage stored API tokens (per organization)');
    auth
        .command('set')
        .description('Store/replace the API token for an organization')
        .requiredOption('-o, --org <name>', 'Organization name')
        .action(async (opts) => {
        await runAuthSet(opts.org);
    });
    auth
        .command('rm')
        .description('Remove the stored API token for an organization')
        .requiredOption('-o, --org <name>', 'Organization name')
        .option('-y, --yes', 'Skip confirmation prompt')
        .action(async (opts) => {
        await runAuthRm(opts.org, { yes: opts.yes });
    });
    auth
        .command('list')
        .description('List all orgs and the resolved state of their API tokens')
        .action(async () => {
        await runAuthList();
    });
    auth
        .command('status')
        .description('Show whether a token is resolvable for an org (exits non-zero if missing)')
        .requiredOption('-o, --org <name>', 'Organization name')
        .action(async (opts) => {
        await runAuthStatus(opts.org);
    });
    auth.addHelpText('after', `
Tokens are stored in your OS keychain. As a fallback, an API token may be supplied via
the JIRALLM_API_TOKEN environment variable (or JIRALLM_API_TOKEN_<ORG> for a specific
org) when no keychain token is stored; \`auth status\`/\`auth list\` report which source is used.

Examples:
  $ jirallm auth list
  $ jirallm auth status --org acme
  $ jirallm auth set --org acme
  $ jirallm auth rm --org acme --yes
`);
    const orgs = program.command('orgs').description('Inspect or modify organizations and their projects');
    orgs
        .command('list')
        .description('List all configured organizations and projects')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        await runOrgsList(opts);
    });
    orgs
        .command('rm [org]')
        .description('Remove an organization (and its keychain token) along with all its projects')
        .option('-o, --org <name>', 'Organization name (alias for the positional)')
        .option('--dry-run', 'Show what would be removed without changing config')
        .option('-y, --yes', 'Skip confirmation prompt')
        .action(async (orgArg, opts) => {
        const org = orgArg ?? opts.org;
        if (!org)
            throw new Error('Organization name is required (positional or --org).');
        await runOrgsRemove(org, { yes: opts.yes, dryRun: opts.dryRun });
    });
    const orgProject = orgs.command('project').description('Manage projects within an organization');
    orgProject
        .command('rm')
        .description('Remove a project from an organization')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the project key if unique)')
        .option('-P, --project <key>', 'Project key')
        .addOption(new Option('-k, --key <key>', 'Project key (alias for --project)').hideHelp())
        .option('-y, --yes', 'Skip confirmation prompt')
        .action(async (opts) => {
        const projectKey = opts.project ?? opts.key;
        if (!projectKey)
            throw new Error('Project key is required (-P/--project).');
        await runProjectRemove(opts.org, projectKey, { yes: opts.yes });
    });
    orgs.addHelpText('after', `
Examples:
  $ jirallm orgs list
  $ jirallm orgs rm acme
  $ jirallm orgs rm --org acme --dry-run
  $ jirallm orgs project rm -P PROJ
  $ jirallm orgs project rm --org acme -P PROJ
`);
    program
        .command('doctor')
        .description('Check that everything jirallm needs is installed and reachable')
        .option('-o, --org <name>', 'Organization to use for the Jira reachability check')
        .option('-P, --project <key>', 'Project key to use for the Jira reachability check')
        .option('--strict', 'Exit non-zero on warnings as well as failures')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        await runDoctor({ org: opts.org, project: opts.project, strict: opts.strict, json: opts.json });
    })
        .addHelpText('after', '\nExamples:\n  $ jirallm doctor --org acme\n  $ jirallm doctor --org acme --strict --json\n');
    program
        .command('feedback <text...>')
        .description('Report a jirallm bug or ask for an improvement: files an issue in the private feedback repo with versions, the app, doctor results and the follows and last deliveries of the session (clipboard when gh is missing)')
        .option('--session <id>', 'Claude Code session it is about (default: $CLAUDE_CODE_SESSION_ID)')
        .option('--print', 'Only print the report, file nothing')
        .action(async (text, opts) => {
        await runFeedback(text, opts);
    })
        .addHelpText('after', '\nExamples:\n  $ jirallm feedback "the monitor told me about ZOD-1 in a session about ZOD-2"\n  $ jirallm feedback --print "slack:copy loses the bullet list"\n');
    program
        .command('follow <targets...>')
        .description('Make a Claude Code session follow a Slack thread, a PR or an Actions run itself (new replies, CI and reviews are pushed to it), or for a pinned project a public feed: a dev.to article, a Hacker News item, a Reddit post or a GitHub repo link (new comments, issues, and now and then points or stars). For the one thread below a link that is still on topic: follow it, then `unfollow below/<dir>`')
        .option('--session <id>', 'Claude Code session (default: $CLAUDE_CODE_SESSION_ID)')
        .option('--output-dir <dir>', 'Export folder of the workspace', 'jira-export')
        .action(async (targets, opts) => {
        await runFollow(targets, opts);
    })
        .addHelpText('after', '\nExamples:\n  $ jirallm follow https://ws.slack.com/archives/C1/p1700000000000001\n  $ jirallm follow "PR #3270" https://github.com/o/r/actions/runs/44\n  $ jirallm follow https://news.ycombinator.com/item?id=123 https://github.com/me/sample\n');
    program
        .command('personal [session]')
        .description('Mark a Claude Code session personal (not day-job work: voucher hunting, a sale, a side project), so the day job\'s expected token use (usage --gate LEVEL, auto caps) leaves it out; pinned projects count as personal unless --off. Default: this session')
        .option('--off', 'Mark it work instead')
        .action(async (session, opts) => {
        try {
            const id = session ?? process.env.CLAUDE_CODE_SESSION_ID;
            if (!id)
                throw new Error('Which session? Pass its id, or run it inside the session.');
            const { markPersonal } = await import('./commands/sessions.js');
            const on = markPersonal(id, !opts.off);
            console.log(on ? `Session ${id.slice(0, 8)} is personal: the day job's expected token use leaves it out.` : `Session ${id.slice(0, 8)} counts as day-job work.`);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('pin [session]')
        .description('Pin a Claude Code session as a long-running project (no ticket, worked on over days): watch --auto-close leaves it open, watch --auto-reopen starts it each workday and on news of what it follows (`jirallm follow` a dev.to article, HN or Reddit post, or GitHub repo), and "Get back to work" resumes it for a to-do or news, after the ticket work. With --folder: make a folder outside the workspace a project folder (its own CLAUDE.md and memory, no Jira context); sessions started there are pinned and served by this workspace\'s watch')
        .option('--off', 'Unpin it (with --every-stop: only stop those notices)')
        .option('--every-stop', 'Also notify each time a turn you or a timer started ends, not only when it asks you something (a session you work with around the clock)')
        .option('--folder <dir>', 'Make <dir> a project folder of this workspace instead of pinning a session')
        .option('--workspace <dir>', 'With --folder: the jirallm workspace (default: the current directory)')
        .option('--budget-day <cap>', 'Token cap per day for the project folder (--folder, else the current folder; with a --budget option nothing else is changed): units such as 12M, or 5% of the weekly limit after `usage --calibrate`, or "auto" (worked out each day from the recorded limits and what the other work uses); "off" clears it. Over it, jirallm does not start or resume the project')
        .option('--budget-week <cap>', 'Token cap per rolling 7 days, like --budget-day')
        .option('--budget <auto>', 'Short for --budget-day auto --budget-week auto --budget-pace on: the account\'s limits decide, and caps from the history stand in when no recent reading exists')
        .option('--budget-pace <on|off>', 'Also hold the project while the account\'s weekly limit is used ahead of an even pace (90% of it plus 5 points) or the 5-hour window is at 70%; the status line records the limits')
        .option('--overdrive <until-reset|off>', 'The user\'s switch (never a session\'s own): until this week\'s reset, `usage --gate` says LEVEL: overdrive and paces the pinned projects and review prep to use up the spare part of the week, past the normal pace but keeping what the day job is expected to need; it paces to use the room by the first of: an unused free reset (45 min before it expires), the end of a promotion, the weekly reset, and goes on after the free reset; outside working hours it may fill the 5-hour window to 90%; it ends at the weekly reset. With --folder <dir> only that project overdrives (review prep stays normal); --overdrive off --folder <dir> takes it out again')
        .action(async (session, opts) => {
        if (opts.overdrive !== undefined) {
            const { setOverdrive, accountHeadroom } = await import('./commands/usage.js');
            const off = /^(off|no|false|0)$/i.test(opts.overdrive);
            if (!off && !/^(until-reset|on)$/i.test(opts.overdrive))
                throw new Error('--overdrive takes until-reset or off');
            const folder = opts.folder ? (await import('node:path')).resolve(opts.folder) : undefined;
            const o = setOverdrive(!off, { folder });
            const { headroom } = await import('./commands/usage.js');
            const scope = o?.folders ? `for ${o.folders.length} project(s)${folder ? ` (${folder})` : ''}; review prep stays normal` : 'for the whole account, review prep included';
            console.log(o ? `Overdrive on ${scope} until the weekly reset ${new Date(o.until).toLocaleString()}. ${(folder ? headroom(folder) : accountHeadroom()).line}` : 'Overdrive off.');
            return;
        }
        if (opts.budget !== undefined) {
            if (!/^auto$/i.test(opts.budget))
                throw new Error('--budget takes "auto" (or set --budget-day/--budget-week yourself)');
            opts.budgetDay ??= 'auto';
            opts.budgetWeek ??= 'auto';
            opts.budgetPace ??= 'on';
        }
        try {
            if (opts.budgetDay !== undefined || opts.budgetWeek !== undefined || opts.budgetPace !== undefined) {
                const { setBudget, gate } = await import('./commands/usage.js');
                const folder = opts.folder ?? process.cwd();
                const cap = setBudget(folder, { day: opts.budgetDay, week: opts.budgetWeek, pace: opts.budgetPace === undefined ? undefined : !/^(off|no|false|0)$/i.test(opts.budgetPace) });
                console.log(cap ? `Caps for ${folder}: day ${cap.day ?? '-'}, week ${cap.week ?? '-'}, pace ${cap.pace ? 'on' : 'off'}. ${gate(folder).line}` : `No caps for ${folder}.`);
                return;
            }
            if (opts.folder) {
                const { makeProjectFolder } = await import('./commands/sessions.js');
                const file = makeProjectFolder(opts.folder, opts.workspace ?? process.cwd());
                console.log(`Project folder marker written: ${file}. Start Claude there (cd into it, then claude): the session is pinned and gets jirallm's notifications.`);
                return;
            }
            const id = session ?? process.env.CLAUDE_CODE_SESSION_ID;
            if (!id)
                throw new Error('Which session? Pass its id, or run it inside the session.');
            const { pinSession, setEveryStop } = await import('./commands/sessions.js');
            if (opts.everyStop) {
                if (!opts.off)
                    pinSession(id, true);
                console.log(setEveryStop(id, !opts.off) ? `Pinned ${id}; it notifies you each time it stops.` : `${id} notifies only when it asks you something again.`);
                return;
            }
            if (opts.off)
                setEveryStop(id, false);
            console.log(pinSession(id, !opts.off) ? `Pinned ${id} as a project.` : `Unpinned ${id}.`);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('usage')
        .description('Token use of a project folder (default: the current folder) from Claude Code\'s session logs, subagents included, per local day and over the rolling 7 days, in units weighted by price (an Opus input token = 1). --gate: exit 2 when the folder is over its caps (`pin --budget-day/--budget-week`), for timers to call first')
        .option('--project <folder>', 'The project folder (default: the current folder)')
        .option('--all', 'All projects together')
        .option('--days <n>', 'Days to list (default 7)')
        .option('--json', 'Output JSON')
        .option('--gate', 'One line; exit 0 under the caps (or none set), 2 over them')
        .option('--calibrate <percent|auto>', 'Store units per % of the weekly limit: the % /usage shows as used this week (all projects counted), or auto: from the limits the status line recorded')
        .option('--since <time>', 'With --calibrate: when the /usage week began (default: 7 days ago)')
        .option('--plan', 'The overdrive plan worked out: week used, the measured day-job use and what is kept for it, the stop line, laptop on-hours, the pace needed vs the last hour, Fable, and who does what')
        .option('--pattern', 'When the laptop is on, by weekday and hour (from the watch\'s marks, 28 days), and the week used per hour of the day: what the overdrive plan counts on')
        .action(async (opts) => {
        try {
            const { runUsage } = await import('./commands/usage.js');
            process.exitCode = runUsage(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', '\nExamples:\n  $ jirallm usage --all\n  $ jirallm usage --gate --project ~/side-project\n  $ jirallm usage --calibrate 42\n  $ jirallm pin --budget-day 5% --budget-week 20%\n  $ jirallm pin --folder ~/side-project --budget auto\n');
    program
        .command('dayoff [days...]')
        .description('A day you do not work (default: today; also tomorrow or YYYY-MM-DD): the budget counts no working hours that day, and the watch starts no review prep, Slack triage or work sessions. Pinned projects go on. Ends by itself at midnight')
        .option('--cancel', 'Work after all: remove the day(s)')
        .option('--list', 'Show the days off set')
        .action(async (days, opts) => {
        try {
            const { runDayOff } = await import('./commands/dayOff.js');
            console.log(runDayOff(days, opts));
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('handoff <session>')
        .description('Hand a pinned project session over to a fresh session: it starts in --cwd under the same name, reads HANDOFF.md there first, and takes over the pin, every-stop notice and follows; the old session is closed. The stop hook runs it once a project\'s conversation grows past ~150k tokens and its HANDOFF.md is updated')
        .requiredOption('--cwd <dir>', 'The project folder (holds HANDOFF.md)')
        .option('--note <file>', 'The project\'s handoff note when it is not HANDOFF.md (two projects in one folder: HANDOFF-bike.md)')
        .action(async (session, opts) => {
        try {
            const { runHandoff } = await import('./commands/handoff.js');
            console.log(await runHandoff(session, { cwd: opts.cwd, note: opts.note }));
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('handoff:keep')
        .description('A pinned project session stays and lets Claude Code compact the conversation instead of handing off to a fresh session; the session itself decides when the stop hook asks')
        .option('--for <hours>', 'How long before the stop hook asks again', '1')
        .option('--session <id>', 'The session (default: $CLAUDE_CODE_SESSION_ID)')
        .action(async (opts) => {
        try {
            const { keepSession } = await import('./commands/handoff.js');
            console.log(keepSession(opts.session ?? process.env.CLAUDE_CODE_SESSION_ID, Number(opts.for)));
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('unfollow [targets...]')
        .description('Stop a Claude Code session following a Slack thread (and the channel below it), a PR or an Actions run: a link pasted only to discuss it, or a topic that moved on. Finished PRs, runs and quiet "below" windows are dropped by watch on its own. Without targets: list what the session follows')
        .option('--session <id>', 'Claude Code session (default: $CLAUDE_CODE_SESSION_ID)')
        .option('--list', 'Only list what the session follows')
        .action((targets, opts) => {
        runUnfollow(targets, opts);
    })
        .addHelpText('after', '\nExamples:\n  $ jirallm unfollow https://ws.slack.com/archives/C1/p1700000000000001\n  $ jirallm unfollow "PR #3270" run/o/aws/44\n  $ jirallm unfollow --list\n');
    program
        .command('mcp')
        .description('Run jirallm as an MCP server (stdio) for MCP clients such as the Chat tab of Claude Desktop: Jira, Slack, Confluence and SharePoint tools; Jira changes show an approval card (MCP Apps) and are made only on Approve. --install adds it to Claude Desktop')
        .option('--install', 'Add jirallm to Claude Desktop (claude_desktop_config.json) and print the command for other clients')
        .option('--uninstall', 'Remove jirallm from Claude Desktop')
        .action(async (opts) => {
        if (opts.install || opts.uninstall) {
            const { runMcpInstall } = await import('../mcp/install.js');
            runMcpInstall({ uninstall: opts.uninstall });
            return;
        }
        const { runMcpServer } = await import('../mcp/server.js');
        await runMcpServer(pkg.version);
    })
        .addHelpText('after', '\nExamples:\n  $ jirallm mcp --install     # then restart Claude Desktop\n  $ jirallm mcp --uninstall\n');
    program
        .command('setup')
        .description('Install missing system dependencies (currently: ffmpeg) with cascading consent')
        .option('--bundled', 'Install ffmpeg-static globally instead of system ffmpeg')
        .option('-y, --yes', 'Auto-confirm package-manager install (does NOT auto-confirm Homebrew install)')
        .option('--allow-brew', 'Also auto-confirm the Homebrew install step')
        .option('--dry-run', 'Show what would be installed without running any installer')
        .action(async (opts) => {
        await runSetup({ bundled: opts.bundled, yes: opts.yes, allowBrew: opts.allowBrew, dryRun: opts.dryRun });
    })
        .addHelpText('after', `
Examples:
  $ jirallm setup
  $ jirallm setup --yes
  $ jirallm setup --bundled
  $ jirallm setup --yes --allow-brew
  $ jirallm setup --dry-run
`);
    program
        .command('resume [session-id]')
        .description('Bring back the Claude Code sessions left open (e.g. by a reboot): list them, resume one, or write VS Code tasks that reopen them all')
        .option('--vscode <workspace>', 'Write <workspace>/.vscode/tasks.json tasks: one terminal per open session, run when the folder opens')
        .option('--forget', 'Do not bring this session back')
        .option('--last', 'Resume only the sessions that were open when VS Code closed or the machine went down, each in a VS Code terminal (else a terminal window)')
        .option('--if-last', 'With a session id: resume it only if it was open at the last shutdown (the VS Code folder-open tasks use this)')
        .option('--all', 'With --last / --if-last: also the sessions that are done, idle or only waiting on others')
        .option('--output-dir <path>', 'jira-export folder the verdicts read (default: the one in the session folder)')
        .option('--remote-control <on|off>', 'Start resumed sessions that need you or are in progress with Remote Control (claude --remote-control), so they can be reached from claude.ai/code or the phone; a lasting setting')
        .addHelpText('after', `
The jirallm plugin marks a session open when it starts and unmarks it when you end it (/exit,
/clear, logout); a reboot or a closed window leaves it marked. The plugin keeps the VS Code tasks
of the workspace up to date, so after a reboot opening the folder starts one terminal per session
(VS Code asks once to allow automatic tasks). A session that is still running is not started twice.
Each session's monitor leaves a heartbeat every minute, so the sessions whose heartbeats stopped
together are the ones open at the last shutdown; a terminal closed earlier without /exit is left out.

Each session gets a verdict from its tickets' status, its PRs (CI, threads waiting for your reply,
changes requested), changes not handed to it yet and its last prompt: needs you, in progress,
waiting on others, done, idle. --last and the folder-open tasks reopen only "needs you" and "in
progress" (--all: every one): closing the others loses nothing, and news for them brings them back
(the closed-sessions toast, and a line at your next prompt). The list ends with how many running
sessions can be closed.

Examples:
  $ jirallm resume                                   # the sessions left open
  $ jirallm resume --last                            # reopen what was open at the last shutdown
  $ jirallm resume 70ab4bf2-f36a-44e8-aa11-497a0c125fc3
  $ jirallm resume --vscode .
  $ jirallm resume 70ab4bf2-f36a-44e8-aa11-497a0c125fc3 --forget --vscode .
`)
        .action(async (id, opts) => {
        try {
            await runResume(id, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('ui')
        .description('Start the local web UI (also serves the hosted GitHub Pages copy of the page)')
        .option('--port <n>', 'Port on 127.0.0.1', '4321')
        .option('--output-dir <path>', 'Default export folder (default: ./jira-export)')
        .option('--repo <owner/name>', 'Default GitHub repo for PR stack lookups')
        .option('-o, --org <name>', 'Organization from config (default: the only configured one)')
        .option('--allow-origin <url...>', 'Extra origins allowed to call the server (hosted copies)')
        .option('--open', 'Open the UI in the browser')
        .action(async (opts) => {
        const serverUrl = new URL('../../ui/server.mjs', import.meta.url).href;
        const { startUiServer } = (await import(serverUrl));
        try {
            await startUiServer({
                port: Number(opts.port),
                outputDir: opts.outputDir,
                repo: opts.repo,
                org: opts.org,
                allowOrigins: opts.allowOrigin,
                open: opts.open,
            });
        }
        catch (err) {
            console.error(err.message);
            process.exit(1);
        }
    })
        .addHelpText('after', `
Examples:
  $ jirallm ui
  $ jirallm ui --open --repo acme/app --output-dir ./context
`);
    program
        .command('slack:hot', { hidden: true })
        .description("For the Claude Code plugin's monitor: checks the Slack threads the session follows that had activity in the last 30 minutes now, and logs their new replies")
        .requiredOption('--session <id>', 'Claude Code session')
        .option('--output-dir <dir>', 'Export folder', './jira-export')
        .action(async (opts) => {
        await runSlackHot(opts);
    });
    program
        .command('sessions:news', { hidden: true })
        .description("For the Claude Code plugin's prompt hook after a time away: closed sessions with a review, failed CI, a merge or a new comment waiting (only while `watch --closed-sessions` runs)")
        .option('--exclude <id>', 'The session asking (not listed)')
        .option('--output-dir <dir>', 'Export folder', './jira-export')
        .action(async (opts) => {
        const { sessionsNewsText } = await import('./commands/closedSessions.js');
        const text = sessionsNewsText(opts.outputDir, opts.exclude);
        if (text)
            console.log(text);
    });
    program
        .command('catchup')
        .description('One brief of what happened while you were away: review requests, tickets newly assigned, Slack mentions, DMs and "saved for later", unread mail (Outlook), your open PRs and tickets, unpushed worktrees, closed sessions with news, today\'s meetings and what the watch logged. Read only; written to jira-export/catchup/<date>.md')
        .option('--since <when>', 'Start: "4d", "36h", YYYY-MM-DD or "YYYY-MM-DD HH:MM" (default: your last prompt before the latest 8-hour gap, else 24 hours ago)')
        .option('--repo <dir>', 'Repo for PRs and worktrees (default ./zorgdeclaraties when there, else the current folder)')
        .option('--no-mail', 'Skip Outlook (mail and calendar)')
        .option('--no-slack', 'Skip Slack')
        .option('--no-jira', 'Skip Jira')
        .option('--no-github', 'Skip GitHub')
        .option('--print', 'Print only, write no file')
        .option('--output-dir <dir>', 'Export folder', './jira-export')
        .addHelpText('after', `
Examples:
  $ jirallm catchup                      # since you were last active
  $ jirallm catchup --since 2026-11-20   # since a day
  $ jirallm catchup --since 3d --no-mail`)
        .action(async (opts) => {
        const { runCatchup } = await import('./commands/catchup.js');
        console.log(await runCatchup(opts));
    });
    program
        .command('update-notice', { hidden: true })
        .description("For the Claude Code plugin's session start: this version, then a line naming an update or a plugin/CLI mismatch when there is one")
        .option('--plugin <version>', "The plugin's version")
        .action((opts) => {
        const notice = updateNotice(pkg.version, opts.plugin);
        console.log(notice ? `${pkg.version}\n${notice}` : pkg.version);
    });
    program
        .command('upgrade')
        .description('Upgrade jirallm to the latest release (reinstalls from the GitHub release branch)')
        .option('-y, --yes', 'Skip confirmation prompt')
        .option('--check', 'Print whether an update is available without installing (exits non-zero if outdated)')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runUpgrade(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Examples:
  $ jirallm upgrade
  $ jirallm upgrade --yes
  $ jirallm upgrade --check
`);
    addImageOptions(program
        .command('comment <issue-key>')
        .description('Post a (possibly multi-part) comment on a Jira issue. Markdown converted to Jira wiki by default.')
        .option('-f, --file <path>', 'Read comment body from a file')
        .option('-t, --text <text>', 'Inline comment text (alternative to --file / stdin)')
        .option('-o, --org <name>', 'Organization name override')
        .option('--max-chars <n>', 'Max chars per comment chunk (default 25000)')
        .option('--no-wiki', 'Skip markdown→wiki conversion (post body as-is)')
        .option('--reply-to <commentId>', 'Post as reply to an existing comment (threaded)')
        .option('--no-thread', 'When posting multiple chunks, do not chain them as replies')
        .option('--attach <files...>', 'Upload files and embed them at the end of the comment (images as thumbnails — use --attach-images for full-size images)')
        .option('--dry-run', 'Show what would be posted without calling Jira')
        .option('--json', 'Output JSON instead of human-readable'))
        .action(async (issueKey, opts) => {
        try {
            await runComment(issueKey, {
                file: opts.file,
                text: opts.text,
                org: opts.org,
                maxChars: opts.maxChars,
                noWiki: opts.wiki === false,
                noThread: opts.thread === false,
                replyTo: opts.replyTo,
                attach: opts.attach,
                attachImages: opts.attachImages,
                attachMedia: opts.attachMedia,
                imageLayout: opts.imageLayout,
                imageWidth: opts.imageWidth,
                dryRun: opts.dryRun,
                json: opts.json,
            });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Examples:
  $ jirallm comment PROJ-123 --file ./summary.md
  $ jirallm comment PROJ-123 -t "Quick note"
  $ cat summary.md | jirallm comment PROJ-123
  $ jirallm comment PROJ-123 --file ./summary.md --dry-run
  $ jirallm comment PROJ-123 --reply-to 10001 -t "follow-up"
  $ jirallm comment PROJ-123 --file ./summary.md --attach shot.png verification.md
  $ jirallm comment PROJ-123 --file ./summary.md --attach-images shot.png:"New config field"
  $ jirallm comment PROJ-123 -t "see below" --attach-images a.png b.png --image-layout center --image-width 80
  $ jirallm comment PROJ-123 --file ./repro.md --attach-media demo.webm:"Repro" trace.har
  # place media where you want it: put @@media:demo.webm@@ on its own line in the body
`);
    program
        .command('board:issues')
        .description('List issues in a board column. Output JSON with --json for piping into other tools.')
        .requiredOption('-b, --board <name>', 'Board name (case-insensitive match)')
        .option('-c, --column <name>', 'Column name (case-insensitive match); lists all columns when omitted')
        .requiredOption('-o, --org <name>', 'Organization name from config')
        .option('-P, --project <key>', 'Project key override (auto-selected when the org has a single project)')
        .option('-a, --assignee <accountIdOrMe>', 'Filter by assignee. Use "me" for the current user.')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runBoardIssues(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Examples:
  $ jirallm board:issues -o MyOrg -b "My Board" -c "In Review" -a me --json
  $ jirallm board:issues -o MyOrg -b "My Board" -c "Done"
`);
    program
        .command('transition <issue-key>')
        .description('Transition a Jira issue to a target status (case-insensitive match on transition to.name, then name).')
        .option('-t, --to <status>', 'Target status name (e.g. "In Review")')
        .option('-o, --org <name>', 'Organization name override')
        .option('-l, --list', 'List available transitions (matched case-insensitively by to.name then name) instead of performing one')
        .option('--dry-run', 'Resolve the transition and print it without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (issueKey, opts) => {
        try {
            if (!opts.list && !opts.to) {
                throw new Error('Either --to <status> or --list is required.');
            }
            await runTransition(issueKey, { to: opts.to ?? '', org: opts.org, list: opts.list, dryRun: opts.dryRun, json: opts.json });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Examples:
  $ jirallm transition PROJ-123 --to "In Review"
  $ jirallm transition PROJ-123 --to "In Review" --dry-run
  $ jirallm transition PROJ-123 --list
`);
    program
        .command('worklog [issue-key] [duration]')
        .description('Log work to Jira. Quick form: `worklog PROJ-123 "1h 30m"`. Batch form: JSON array on stdin or --file.')
        .option('-f, --file <path>', 'Read JSON array from a file (default: stdin)')
        .option('-o, --org <name>', 'Default org for entries without an org/ prefix or "org" field')
        .option('--no-wiki', 'Skip markdown→wiki conversion of description')
        .option('--dry-run', 'Validate and print what would be posted, without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (issueKey, duration, opts) => {
        try {
            await runWorklog({
                issueKey,
                duration,
                file: opts.file,
                org: opts.org,
                noWiki: opts.wiki === false,
                dryRun: opts.dryRun,
                json: opts.json,
            });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Quick single-entry form logs against "now": \`jirallm worklog PROJ-123 "1h 30m"\`.
For the batch form, pass a JSON array on stdin or via --file.

JSON entry shape (a duration alone is accepted — startTime defaults to now; or supply any 2 of startTime/endTime/duration):
  {
    "issueKey": "PROJ-123",         // required; supports "org/PROJ-123"
    "startTime": "2026-05-23T09:00:00+02:00",
    "endTime":   "2026-05-23T10:30:00+02:00",
    "duration":  "1h 30m",           // seconds | "1h 30m" | "PT1H30M"
    "description": "**markdown** ok",
    "org": "acme",                   // optional per-entry override
    "visibility": { "type": "role", "value": "Developers" }
  }

Examples:
  $ jirallm worklog -f ./worklogs.json
  $ cat worklogs.json | jirallm worklog --dry-run
  $ echo '[{"issueKey":"PROJ-1","startTime":"2026-05-23T09:00:00+02:00","duration":"1h"}]' | jirallm worklog
`);
    program
        .command('comment:rm <issue-key> <comment-id>')
        .description('Delete a comment from a Jira issue')
        .option('-o, --org <name>', 'Organization name override')
        .option('--dry-run', 'Show what would be deleted without calling Jira')
        .option('-y, --yes', 'Skip confirmation prompt')
        .action(async (issueKey, commentId, opts) => {
        try {
            await runDeleteComment(issueKey, commentId, { org: opts.org, dryRun: opts.dryRun, yes: opts.yes });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Examples:
  $ jirallm comment:rm PROJ-123 26215
  $ jirallm comment:rm acme/PROJ-123 26215 --dry-run
  $ jirallm comment:rm PROJ-123 26215 --yes
`);
    program
        .command('comment:ls <issue-key>')
        .description('List comments on a Jira issue.')
        .option('-o, --org <name>', 'Organization name override')
        .option('--json', 'Output JSON instead of human-readable')
        .option('--rendered', 'Include renderedBody (Jira-rendered HTML) per comment; implies JSON')
        .action(async (issueKey, opts) => {
        try {
            await runCommentList(issueKey, { org: opts.org, json: opts.json, rendered: opts.rendered });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
--rendered includes each comment's Jira-rendered HTML (renderedBody), so you can
confirm a wiki-markup comment rendered correctly. It implies JSON output.

Examples:
  $ jirallm comment:ls PROJ-123
  $ jirallm comment:ls acme/PROJ-123 --json
  $ jirallm comment:ls PROJ-123 --rendered | jq -r '.comments[].renderedBody'
`);
    addImageOptions(program
        .command('comment:edit <issue-key> <comment-id>')
        .description('Edit an existing comment (replaces its body).')
        .option('-o, --org <name>', 'Organization name override')
        .option('-f, --file <path>', 'Read the new comment body (markdown) from a file')
        .option('-t, --text <text>', 'New comment body (markdown) as a string')
        .option('--no-wiki', 'Send the body as-is (skip markdown → wiki conversion)')
        .option('--attach <files...>', 'Upload files and embed them at the end of the comment (images as thumbnails — use --attach-images for full-size images)')
        .option('--dry-run', 'Show the new body without calling Jira')
        .option('--json', 'Output JSON instead of human-readable'))
        .action(async (issueKey, commentId, opts) => {
        try {
            await runEditComment(issueKey, commentId, {
                org: opts.org,
                file: opts.file,
                text: opts.text,
                noWiki: opts.wiki === false,
                attach: opts.attach,
                attachImages: opts.attachImages,
                attachMedia: opts.attachMedia,
                imageLayout: opts.imageLayout,
                imageWidth: opts.imageWidth,
                dryRun: opts.dryRun,
                json: opts.json,
            });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
The new body is read from --file, then --text, then stdin (in that order).
Markdown is converted to Jira wiki markup unless --no-wiki is passed.
--attach uploads new files and appends embeds to the body (existing attachments are kept).

Examples:
  $ jirallm comment:edit PROJ-123 26215 --text "Updated note"
  $ jirallm comment:edit PROJ-123 26215 --file ./fixed.md
  $ jirallm comment:edit PROJ-123 26215 --file ./qa.md --attach after-proof.png
  $ jirallm comment:edit PROJ-123 26215 --file ./qa.md --attach-images after.png:"After the fix"
  $ echo "new body" | jirallm comment:edit acme/PROJ-123 26215
  $ jirallm comment:edit PROJ-123 26215 --text "wip" --dry-run --json
`);
    /** Commander collector for repeatable options (e.g. --field a=1 --field b=2). */
    function collect(value, previous = []) {
        return [...previous, value];
    }
    /** Like `collect`, but rejects a flag swallowed as the value (`--fix-versions --dry-run`). */
    function collectName(value, previous = []) {
        if (value.startsWith('--')) {
            throw new InvalidArgumentError(`"${value}" looks like a flag, not a name. Pass a value (use '' to clear).`);
        }
        return collect(value, previous);
    }
    /** Shared --attach-images / --attach-media / --image-* options (ADF media embedding). */
    function addImageOptions(cmd) {
        return cmd
            .option('--attach-images <spec...>', 'Upload media and embed it inline (images/videos sized as ADF mediaSingle, other files as compact tiles). Format: file.png or file.png:"caption"')
            .option('--attach-media <spec...>', 'Alias for --attach-images; both accept images, videos and any other file')
            .option('--image-layout <layout>', `Layout for sized media: ${IMAGE_LAYOUTS.join('|')} (default: ${DEFAULT_IMAGE_LAYOUT})`)
            .option('--image-width <n>', `Percent of container width for sized media, 1-100 (default: ${DEFAULT_IMAGE_WIDTH})`);
    }
    program
        .command('search <jql>')
        .description('Search issues by JQL (single page; pass --cursor for next page).')
        .option('-o, --org <name>', 'Organization name')
        .option('--limit <n>', 'Page size (default 50)')
        .option('--cursor <token>', 'Next page token from prior search')
        .option('--next-page-token <token>', 'Alias for --cursor')
        .option('--fields <list>', 'Field set to include: preset (all|default|minimal), +add/-drop, or a bare comma list. Unlike fetch/export, search also accepts unmapped raw Jira field IDs (e.g. customfield_10050, environment) — IDs only, not display names; an unrecognised name is verified against this instance once and rejected if no such field exists. `epic` is supported and resolved to this instance\'s Epic Link field id; `subtasks` is not projectable by search — naming it is an error, and it is dropped with a warning when it only arrives from a preset or the configured base')
        .option('--description-format <format>', `How an opt-in \`description\` is rendered in JSON rows: ${DESCRIPTION_FORMATS.join('|')} (default: ${DEFAULT_DESCRIPTION_FORMAT}); \`adf\`/\`both\` expose the raw ADF under \`descriptionAdf\``)
        .option('--json', 'Output JSON instead of human-readable')
        .option('--format <format>', 'json | text | tsv (tsv = header + one line per issue; compact for LLMs). Default: json when piped, text on a TTY')
        .option('--all', 'Follow the cursor and return every page (up to --max)')
        .option('--max <n>', 'Row cap for --all (default 1000)')
        .action(async (jql, opts) => {
        try {
            const { nextPageToken, ...rest } = opts;
            await runSearch({ jql, ...rest, cursor: opts.cursor ?? nextPageToken });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
JQL must be quoted in your shell (it usually contains spaces and shell metacharacters).
Output JSON includes "nextPageToken" — pass it back via --cursor for the next page.

--fields shapes the JSON rows, not just the Jira request: it uses the same
vocabulary as \`fetch\` (presets, +add/-drop, bare list) and raw Jira field IDs
are normalised too (issuetype → issueType, duedate → dueDate). Those names are
matched case-insensitively on both the add and the drop side, so --fields
"+Epic", "+STORYPOINTS" and "minimal,-Subtasks" all resolve. Two things stay
case-sensitive: an unmapped raw Jira field ID is sent exactly as typed (pass
"customfield_10050" and "environment", not "Environment"), and a configured
custom-field key must be spelled as configured (--fields Team against a
configured \`team\` key is reported as unknown). \`search\` is the only command
that also passes unmapped raw Jira field IDs straight through; \`fetch\` and
\`export\` reject names outside their vocabulary. Without it, rows stay
key/summary/status/assignee/issueType/parent.

A name outside jirallm's vocabulary is checked once against this instance's
field catalog (one extra GET /rest/api/3/field) before the search runs, and the
command fails if no such field exists — so a typo reports itself instead of
returning an empty column. Only raw field IDs are accepted, never display names:
pass "customfield_10050", not "Team". Run \`jirallm fields\` for custom-field
IDs. The \`*all\`/\`*navigable\` wildcards are passed through unchecked, and a
selector made only of known names costs no extra request.

\`parent\` is in the default set, with the same normalised
{key, title, status, issueType, priority} shape \`fetch\` returns (omitted when
the issue has none; issueType/priority are omitted when Jira does not supply
them). Drop it with --fields -parent — that is all --fields does to \`parent\`:
the sub-object's own shape is fixed and does not follow the --fields vocabulary.

\`epic\` is projectable here too: the instance's Epic Link custom field id is
resolved at runtime — the org's \`[orgs.X.export.custom_fields] epic\` override
first, else auto-detected from the field catalog (gh-epic-link schema, or a
field named "Epic Link"), else the common epic custom field IDs — and added to
the request, exactly as \`sprint\` and \`storyPoints\` already are. Either shape
Jira returns is read — an epic object or a bare epic key; the title is omitted
when Jira supplies none. \`sprint\`, \`storyPoints\` and \`epic\` each need the
field catalog when no override pins the id; the read is memoised per client —
its outcome included — so one invocation makes at most one
GET /rest/api/3/field, shared with the catalog check above, whether that read
succeeds or fails.

\`subtasks\` is not projectable here. Jira returns no subtasks in a search page,
so it would cost one extra request per row (up to 50). Naming it explicitly
(--fields subtasks, --fields default,+subtasks) is an error; when it only
arrives implicitly — from a preset (\`minimal\`, \`default\` and \`all\` all
contain it) or the configured base — it is dropped with a warning and the search
runs. The name is matched case-insensitively either way. Use
\`jirallm fetch <KEY> --with-subtasks\`.

\`description\` is opt-in: no preset carries it (not even \`all\`), so it only
lands in the rows when you name it — --fields "+description" or a bare list that
includes it. It is rendered to Markdown, so a search row's \`description\` reads
exactly like \`fetch --json\`'s and is always a string. Pass
--description-format adf to get the lossless ADF document under a separate
\`descriptionAdf\` key instead, or \`both\` for both keys — either way from the
same search request, with no second call. ADF is roughly 2.1x the size of the
Markdown on every row of a page, which is why \`markdown\` is the default and
why the field is not in any preset. Passing --description-format without
\`description\` in the resolved field set is an error rather than a no-op.

Examples:
  $ jirallm search 'assignee = currentUser() AND statusCategory != Done' -o acme --json
  $ jirallm search 'project = PROJ AND sprint in openSprints()' -o acme --limit 25
  $ jirallm search 'project = PROJ' -o acme --cursor eyJsYXN0SXNzdWVLZXkiOi4uLn0= --json
  $ jirallm search 'project = PROJ' -o acme --fields default,+priority,+labels --json
  $ jirallm search 'project = PROJ' -o acme --fields default,+epic --json # epic link per instance
  $ jirallm search 'project = PROJ' -o acme --fields all --json
  $ jirallm search 'project = PROJ' -o acme --fields status --json   # narrow the rows
  $ jirallm search 'parent in (PROJ-100, PROJ-200)' -o acme --json   # group children by row.parent.key
  $ jirallm search 'project = PROJ' -o acme --fields default,+description --json # Markdown, like fetch
`);
    program
        .command('projects')
        .description('List projects accessible in an org.')
        .requiredOption('-o, --org <name>', 'Organization name')
        .option('--query <text>', 'Filter by name/key substring')
        .option('--limit <n>', 'Page size')
        .option('--start-at <n>', 'Pagination offset')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runProjects(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Examples:
  $ jirallm projects -o acme
  $ jirallm projects -o acme --query docs --json
  $ jirallm projects -o acme --limit 50 --start-at 100 --json
`);
    program
        .command('boards')
        .description('List agile boards in an org.')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the -P project key when it maps to a unique org)')
        .option('-P, --project <key>', 'Filter by project key')
        .option('-t, --type <type>', 'scrum | kanban | simple')
        .option('-n, --name <name>', 'Name substring filter')
        .option('--limit <n>', 'Page size')
        .option('--start-at <n>', 'Pagination offset')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runBoards(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
When --project is omitted and the org has a single project, that project is used automatically.
The board id printed here is what you pass to \`jirallm sprints <id>\`.

Examples:
  $ jirallm boards -o acme
  $ jirallm boards -o acme -P PROJ -t scrum --json
  $ jirallm boards -o acme -n "Team Alpha" --json
`);
    program
        .command('sprints <board-id>')
        .description('List sprints on a board.')
        .requiredOption('-o, --org <name>', 'Organization name')
        .option('-s, --state <state>', 'active | future | closed')
        .option('--limit <n>', 'Page size')
        .option('--start-at <n>', 'Pagination offset')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (boardId, opts) => {
        try {
            await runSprints({ boardId, ...opts });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Get board ids from \`jirallm boards --org <name>\`.

Examples:
  $ jirallm sprints 42 -o acme --state active --json
  $ jirallm sprints 42 -o acme --state closed --limit 20
`);
    program
        .command('issuetypes')
        .description('List issue types (project-scoped if --project provided).')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the -P project key when it maps to a unique org)')
        .option('-P, --project <key>', 'Project key (auto-selected when the org has a single project)')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runIssueTypes(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Use this before \`jirallm create\` to discover the valid --type values for a project.

Examples:
  $ jirallm issuetypes -o acme --json
  $ jirallm issuetypes -o acme -P PROJ --json
`);
    program
        .command('components')
        .description('List components defined on a project.')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the project key if unique)')
        .option('-P, --project <key>', 'Project key (auto-selected when the org has a single project)')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runComponents(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
The "name" values are what \`jirallm create/edit --components\` expects.

Examples:
  $ jirallm components -o acme -P PROJ
  $ jirallm components -o acme -P PROJ --json
`);
    program
        .command('versions')
        .description('List versions defined on a project.')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the project key if unique)')
        .option('-P, --project <key>', 'Project key (auto-selected when the org has a single project)')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runVersions(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
The "name" values are what \`jirallm create/edit --fix-versions / --affects-versions\` expect.

Examples:
  $ jirallm versions -o acme -P PROJ
  $ jirallm versions -o acme -P PROJ --json
`);
    program
        .command('fields')
        .description('List custom fields (and select options with --type) for use with --field.')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the -P project key when it maps to a unique org)')
        .option('-P, --project <key>', 'Project key (auto-selected when the org has a single project)')
        .option('-t, --type <issueType>', 'Show create-screen fields + allowed values for this issue type')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runFields(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
The [customfield_NNNNN] ids are what \`jirallm create/edit --field\` expects.
Add --type Bug to see valid select options (e.g. for Severity, Environment).

Examples:
  $ jirallm fields -o acme -P PROJ
  $ jirallm fields -o acme -P PROJ --type Bug
  $ jirallm fields -o acme -P PROJ --type Bug --json
`);
    program
        .command('linktypes')
        .description('List issue link types available in an org.')
        .requiredOption('-o, --org <name>', 'Organization name')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runLinkTypes(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
The "name" column is what \`jirallm link\` expects as <type> (e.g. "Blocks", "Relates").

Examples:
  $ jirallm linktypes -o acme
  $ jirallm linktypes -o acme --json
`);
    program
        .command('me')
        .description('Show the currently authenticated Jira user.')
        .requiredOption('-o, --org <name>', 'Organization name')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (opts) => {
        try {
            await runMe(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Returns the accountId — use it as --assignee for \`create\` / \`edit\` / \`assign\`,
or pass "me" as a shorthand in commands that resolve it (\`assign\`, \`watchers\`).

Examples:
  $ jirallm me -o acme
  $ jirallm me -o acme --json | jq -r .accountId
`);
    program
        .command('users <query>')
        .alias('user')
        .description('Look up Jira users by email, display name or accountId prefix.')
        .option('-o, --org <name>', 'Organization name')
        .option('-P, --project <key>', 'Restrict to users assignable in a project')
        .option('--issue <issue-key>', 'Restrict to users assignable on an issue')
        .option('--limit <n>', 'Maximum results (default 50)')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (query, opts) => {
        try {
            await runUsers({ query, ...opts });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Output is an array of users — use the accountId as --assignee for \`create\` / \`edit\` /
\`assign\`, as \`watchers --add\`, or to build an [~accountId:...] mention in a comment.
Pass "me" as the query to get the authenticated user (same as \`jirallm me\`).

Examples:
  $ jirallm users someone@example.com -o acme
  $ jirallm users someone@example.com -o acme --json | jq -r '.[0].accountId'
  $ jirallm users "Jane Doe" -o acme --json
  $ jirallm users Jane --issue PROJ-123        # only users assignable on that issue
  $ jirallm users Jane -o acme -P PROJ --limit 10
`);
    program
        .command('fetch <issue-key>')
        .description('Fetch a single issue as JSON or pretty text (no file output).')
        .option('-o, --org <name>', 'Organization name override')
        .option('--json', 'Output JSON instead of human-readable')
        .option('--with-comments', 'Include comments')
        .option('--with-history', 'Include status + field-change history')
        .option('--with-worklog', 'Include worklogs')
        .option('--with-subtasks', 'Include subtask metadata')
        .option('--with-links', 'Include issue links')
        .option('--with-attachments', 'List attachment metadata (does not download)')
        .option('--full', 'Include everything (comments, history, worklog, subtasks, links, attachments)')
        .option('--fields <list>', 'Field set to include: preset (all|default|minimal), +name to add to the current set, -name to remove from it, or a bare comma list. Unrecognised names are an error. With --raw: a comma list of raw Jira field IDs to return instead of all fields.')
        .option('--raw', 'Output the complete, untransformed Jira field object (all fields; implies JSON)')
        .option('--rendered', 'Include renderedFields (Jira-rendered HTML for description and other fields; implies raw JSON)')
        .option('--expand <list>', 'Comma-separated Jira expand params to pass through on the raw object (implies raw JSON)')
        .action(async (issueKey, opts) => {
        try {
            await runFetch({ issueKey, ...opts });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
For the full export bundle (attachments, video frames, on-disk folder),
use the default \`jirallm <key>\` command instead.

By default \`fetch\` returns the "default" field preset (components, labels,
priority, assignee, ...) plus any custom fields configured for the org. Use
--fields to widen or narrow the set, or --raw to dump the untouched Jira
field object (every field, including unconfigured custom fields) — handy for
verifying what actually landed after a create/edit.

With --fields, +name ADDS that field to the current set and -name REMOVES it,
so \`--fields "+priority"\` keeps the default set and adds priority rather than
narrowing to priority alone. A bare comma list replaces the set outright. Names
that match neither a known field nor a configured custom field are rejected
with an error instead of being silently dropped.

--rendered adds a renderedFields object (Jira-rendered HTML) alongside the raw
fields, so you can confirm a wiki-markup body rendered correctly. --expand lets
you pass arbitrary Jira expand params through on the raw object. Both imply raw
JSON output.

--raw --fields <ids> narrows the raw object to those Jira field IDs (passed
straight to the API, so any customfield_NNNNN works): raw exactness without
the token cost of every field.

Examples:
  $ jirallm fetch PROJ-123 --json
  $ jirallm fetch acme/PROJ-123
  $ jirallm fetch PROJ-123 --with-comments --with-history
  $ jirallm fetch PROJ-123 --full
  $ jirallm fetch PROJ-123 --fields all --json
  $ jirallm fetch PROJ-123 --raw | jq '.fields.labels'
  $ jirallm fetch PROJ-123 --raw --fields issuelinks,customfield_10050
  $ jirallm fetch PROJ-123 --rendered | jq -r '.renderedFields.description'
  $ jirallm fetch PROJ-123 --expand changelog,renderedFields
  $ jirallm fetch PROJ-123 --json | jq .status
`);
    addImageOptions(program
        .command('create')
        .description('Create a new Jira issue.')
        .option('--attach <files...>', 'Upload files and embed them at the end of the description (images as thumbnails)')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the project key if unique)')
        .option('-P, --project <key>', 'Project key (auto-selected when the org has a single project)')
        .requiredOption('-t, --type <type>', 'Issue type name (e.g. Task, Bug, Story)')
        .requiredOption('-s, --summary <text>', 'Issue summary')
        .option('-d, --description <text>', 'Description (markdown)')
        .option('--description-file <path>', 'Read description (markdown) from a file')
        .option('--no-wiki', 'Send the description as-is (skip markdown → wiki conversion)')
        .option('-a, --assignee <user>', 'Assignee: an accountId, email, display name, or "me"')
        .option('-l, --labels <list>', 'Comma-separated labels')
        .option('--priority <name>', 'Priority name (e.g. High)')
        .option('--parent <key>', 'Parent issue key (for subtasks / epic children)')
        .option('--components <name>', 'Component name (repeatable; pass once per component)', collectName)
        .option('--fix-versions <name>', 'Fix version name (repeatable; pass once per version)', collectName)
        .option('--affects-versions <name>', 'Affects version name (repeatable; pass once per version)', collectName)
        .option('-F, --field <pair>', 'Set a custom field: friendlyName=value or customfield_NNNNN[:type]=value (repeatable). Use name= or name=null to clear.', collect)
        .option('--sprint <id>', 'Sprint field: a sprint id, "active" (board\'s active sprint), or "none" to clear')
        .option('--board <name>', 'Board name to disambiguate --sprint active (when the project has several scrum boards)')
        .option('--dry-run', 'Show what would be created without calling Jira')
        .option('--json', 'Output JSON instead of human-readable'))
        .action(async (opts) => {
        try {
            await runCreate({
                org: opts.org,
                projectKey: opts.project,
                type: opts.type,
                summary: opts.summary,
                description: opts.description,
                descriptionFile: opts.descriptionFile,
                noWiki: opts.wiki === false,
                assignee: opts.assignee,
                labels: opts.labels,
                priority: opts.priority,
                parent: opts.parent,
                components: opts.components,
                fixVersions: opts.fixVersions,
                affectsVersions: opts.affectsVersions,
                field: opts.field,
                sprint: opts.sprint,
                board: opts.board,
                attach: opts.attach,
                attachImages: opts.attachImages,
                attachMedia: opts.attachMedia,
                imageLayout: opts.imageLayout,
                imageWidth: opts.imageWidth,
                dryRun: opts.dryRun,
                json: opts.json,
            });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Run \`jirallm issuetypes -o <org>\` to discover valid --type values.
Run \`jirallm components -o <org> -P <project>\` to discover valid --components names.
Run \`jirallm versions -o <org> -P <project>\` to discover valid --fix-versions / --affects-versions names.
Version flags are checked against the issue type's create screen before the issue is created (skipped on --dry-run).
Run \`jirallm fields -o <org> -P <project> --type Bug\` to discover custom field ids and select options.
Get a user's accountId via \`jirallm me -o <org>\` (for the current user).
--description is markdown; it gets converted to Jira wiki on the way in (pass --no-wiki to send it as-is).

Custom fields:
  Friendly names defined under [orgs.<org>.export.custom_fields] resolve automatically
  (e.g. --field severity=High shapes to the right payload from the configured type).
  For ad-hoc fields use the raw id with an optional type: --field customfield_10050:select=High.

Examples:
  $ jirallm create -o acme -t Task -s "Investigate flaky test"
  $ jirallm create -o acme -P PROJ -t Bug -s "Crash on save" --description-file ./repro.md
  $ jirallm create -o acme -t Task -s "Templated" --description-file ./wiki.txt --no-wiki   # send wiki markup as-is
  $ jirallm create -o acme -t Story -s "Spike X" -l backend,p1 --priority High
  $ jirallm create -o acme -t Sub-task -s "Subtask of PROJ-1" --parent PROJ-1
  $ jirallm create -o acme -t Bug -s "Crash" --components Web --components API --field severity=High --field environment=PROD
  $ jirallm create -o acme -t Bug -s "Crash" --components "Frontend, Web & API"   # a single name containing a comma
  $ jirallm create -o acme -t Bug -s "Crash" --fix-versions 2.4.0 --affects-versions 2.3.1
  $ jirallm create -o acme -t Story -s "Spike X" --sprint 42          # add to a sprint by id
  $ jirallm create -o acme -t Story -s "Spike X" --sprint active      # add to the board's active sprint
  $ jirallm create -o acme -t Bug -s "test" --dry-run --json
  $ jirallm create -o acme -t Bug -s "Crash" --description-file ./repro.md --attach-images repro.png:"Stack trace"
`);
    addImageOptions(program
        .command('edit <issue-key>')
        .description('Edit fields on an existing Jira issue.')
        .option('-o, --org <name>', 'Organization name override')
        .option('--attach <files...>', 'Upload files and embed them at the end of the new description (images as thumbnails)')
        .option('-s, --summary <text>', 'New summary')
        .option('-d, --description <text>', 'New description (markdown)')
        .option('--description-file <path>', 'Read description (markdown) from a file')
        .option('--no-wiki', 'Send the description as-is (skip markdown → wiki conversion)')
        .option('-a, --assignee <user>', 'Assignee: an accountId, email, display name, or "me"')
        .option('--unassign', 'Unassign the issue (clears assignee)')
        .option('-l, --labels <list>', 'Comma-separated labels (replaces existing)')
        .option('--priority <name>', 'Priority name')
        .option('--parent <key>', 'Parent issue key (reparent / set epic)')
        .option('--due <date>', 'Due date (YYYY-MM-DD)')
        .option('--components <name>', 'Component name (repeatable; replaces existing set)', collectName)
        .option('--fix-versions <name>', "Fix version name (repeatable; replaces existing set; pass '' to clear)", collectName)
        .option('--affects-versions <name>', "Affects version name (repeatable; replaces existing set; pass '' to clear)", collectName)
        .option('-F, --field <pair>', 'Set a custom field: friendlyName=value or customfield_NNNNN[:type]=value (repeatable). Use name= or name=null to clear.', collect)
        .option('--sprint <id>', 'Sprint field: a sprint id, "active" (board\'s active sprint), or "none" to clear')
        .option('--board <name>', 'Board name to disambiguate --sprint active (when the project has several scrum boards)')
        .option('--dry-run', 'Show what would change without calling Jira')
        .option('--json', 'Output JSON instead of human-readable'))
        .action(async (issueKey, opts) => {
        try {
            const { wiki, ...rest } = opts;
            await runEdit({ issueKey, ...rest, noWiki: wiki === false });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
--labels, --components, --fix-versions and --affects-versions REPLACE the existing sets; there is no
add/remove syntax here. Pass '' to clear a version set (e.g. --fix-versions '').
Run \`jirallm versions -o <org> -P <project>\` to discover valid --fix-versions / --affects-versions names.
Version flags are checked against the issue's edit screen before anything is written (skipped on --dry-run).
--unassign and --assignee are mutually exclusive (use one).
Custom fields work like \`create\`: --field friendlyName=value or --field customfield_NNNNN[:type]=value.
Clear any nullable field with an empty or null value: --field reproductionRate= or --field reproductionRate=null.

Examples:
  $ jirallm edit PROJ-123 --summary "New title"
  $ jirallm edit PROJ-123 --description-file ./updated.md
  $ jirallm edit PROJ-123 --description-file ./wiki.txt --no-wiki   # send wiki markup as-is
  $ jirallm edit PROJ-123 --labels backend,p1 --priority High
  $ jirallm edit PROJ-123 --parent PROJ-1 --due 2026-08-01
  $ jirallm edit PROJ-123 --components Web --components API --field reproductionRate=Always
  $ jirallm edit PROJ-123 --fix-versions 2.4.0 --fix-versions 2.5.0   # move into two releases
  $ jirallm edit PROJ-123 --fix-versions ''      # clear Fix versions
  $ jirallm edit PROJ-123 --sprint 42            # move into sprint 42
  $ jirallm edit PROJ-123 --sprint active        # move into the board's active sprint
  $ jirallm edit PROJ-123 --sprint none          # remove from its sprint
  $ jirallm edit PROJ-123 --field customfield_10020=   # clear any field (e.g. sprint) directly
  $ jirallm edit PROJ-123 --assignee 5ac1234567890abcdef
  $ jirallm edit PROJ-123 --unassign --dry-run --json
  $ jirallm edit PROJ-123 --description-file ./updated.md --attach-images after.png:"After the fix"

--attach / --attach-images only rewrite the description when --description/--description-file
is also given; otherwise the files are uploaded and the description is left alone. With only
attachment flags, the files are uploaded and no field is changed.
`);
    const qa = program
        .command('qa')
        .description('Tester workflow: draft a test report from the acceptance criteria, record pass/fail with evidence, publish it to Confluence');
    qa.command('init <issue-key>')
        .description('Create <output-dir>/<key>/test-report.md with one test case per acceptance-criteria scenario (needs a prior export)')
        .option('-o, --org <name>', 'Organization name override')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--env <url>', 'Environment the tests run against (shown in the header)')
        .option('--template <name>', 'Layout: default | api (shared base message, read-back section, Test Data column) | matrix (situation × action rows, side effects, Also-check list)', 'default')
        .option('--api <endpoint>', 'Endpoint under test (API header row)')
        .option('--force', 'Overwrite an existing report')
        .action(async (issueKey, opts) => {
        try {
            await runQaInit(issueKey, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    qa.command('result <issue-key> <case-id> <verdict>')
        .description('Record pass | fail | blocked for a test case, with optional note and evidence files (copied next to the report)')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--note <text>', 'What was observed')
        .option('--evidence <files...>', 'Screenshots, JSON responses, … for the Evidence cell')
        .action((issueKey, caseId, verdict, opts) => {
        try {
            runQaResult(issueKey, caseId, verdict, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    qa.command('import <issue-key> <playwright-json>')
        .description('Record a Playwright run (JSON reporter output): one case per test, matched on title, with steps, verdict and screenshots')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--grep <regex>', 'Only tests whose describe + title match')
        .option('--layer <text>', 'Automation Layer column, e.g. "API (Playwright)"')
        .option('--report-dir <path>', 'Directory relative attachment paths resolve against (default: the directory of the JSON file)')
        .action((issueKey, json, opts) => {
        try {
            runQaImport(issueKey, json, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    qa.command('publish <issue-key>')
        .description('Create or update the Confluence page from the report, upload evidence, and link it from the issue')
        .option('-o, --org <name>', 'Organization name override')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--space <key>', 'Confluence space for the first publish (e.g. ZOD)')
        .option('--parent <pageId>', 'Parent page for the first publish')
        .option('--site <url>', 'Confluence site (default: first confluence_urls entry)')
        .option('--no-link', 'Do not add the page to the issue\'s links')
        .option('--dry-run', 'Print what would be published')
        .action(async (issueKey, opts) => {
        try {
            await runQaPublish(issueKey, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('page <url>')
        .description('Export one Confluence page by URL to <output-dir>/confluence/<id>-<slug>/page.md')
        .option('-o, --org <name>', 'Organization whose credentials and sites to use')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .action(async (url, opts) => {
        try {
            await runPage(url, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('page:publish <file>')
        .description('Publish a markdown file as a Confluence page (creates it, later runs update it); local images/files become attachments')
        .option('-o, --org <name>', 'Organization whose credentials and sites to use')
        .option('--space <key>', 'Space of a new page, e.g. ZOD')
        .option('--parent <id|url>', 'Parent page of a new page (find one with page:children)')
        .option('--page <id|url>', 'Update this existing page instead')
        .option('--title <title>', 'Page title (default: the first "# " heading, else the file name)')
        .option('--site <url>', 'Confluence site (default: the first confluence_urls entry, else the Jira site)')
        .option('--link <issue-key>', 'Link the page from this issue')
        .option('--dry-run', 'Print what would be created or updated without writing')
        .addHelpText('after', `
The page id is remembered in .<file>.confluence.json next to the file, so publishing again updates
the same page. An existing page with the same title is never overwritten unless named with --page.

Examples:
  $ jirallm page:publish jira-export/zod-1234/context.md --space ZOD --parent 1395982430 --link ZOD-1234 --dry-run
  $ jirallm page:publish jira-export/zod-1234/context.md
`)
        .action(async (file, opts) => {
        try {
            await runPagePublish(file, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('page:children <id|url>')
        .description('List the direct child pages of a Confluence page (to find a parent for page:publish)')
        .option('-o, --org <name>', 'Organization whose credentials and sites to use')
        .option('--format <format>', 'text, tsv or json (default: text, json when piped)')
        .action(async (page, opts) => {
        try {
            await runPageChildren(page, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('slack <url>')
        .description('Read a Slack message link (or an image/file link, resolved to the message that shares it) with its whole thread as Markdown (needs `jirallm slack:auth`)')
        .option('--output-dir <path>', 'Write <dir>/slack/<channel>-<ts>/thread.md and download the thread\'s files instead of printing')
        .option('--no-files', 'With --output-dir: skip downloading files')
        .option('--no-channel', 'Leave out channel messages posted outside the thread')
        .option('--no-frames', 'With --output-dir: download videos but skip extracting their frames (needs ffmpeg)')
        .option('--since <when>', 'Print only replies after this day (YYYY-MM-DD), local time ("YYYY-MM-DD HH:MM") or Slack ts; the first message is always printed')
        .option('--title', 'Print only a one-line title "<first line of the thread> · #channel" (names Claude Code sessions)')
        .addOption(new Option('--link', 'Print only the message link; a file link becomes the link of the message that shares the file (for the prompt hook)').hideHelp())
        .option('--session <id>', 'Claude Code session reading the thread (default: $CLAUDE_CODE_SESSION_ID): it then follows the PRs linked and tickets named in the thread')
        .option('--json', 'Print the raw Slack messages and resolved user names as JSON')
        .addHelpText('after', `
A link to a reply shows the whole thread; the linked message is marked.
People often answer in the channel instead of the thread, so top-level channel messages
posted after the thread started (until 12 h after its last reply, at most 15) follow in
an "In the channel, outside the thread" section; --no-channel leaves them out.
With --output-dir, images are embedded and videos get up to 10 frames (JPEG) in
<file>-frames/ next to them, so an agent can see a screen recording.
Reading a thread that is already exported (watch follows it) also updates that export and
logs its new replies for other sessions; the Claude Code session that read them
(CLAUDE_CODE_SESSION_ID) is not handed them again as a change.

Examples:
  $ jirallm slack https://acme.slack.com/archives/C0123ABCD/p1793370497363139
  $ jirallm slack <url> --output-dir ./jira-export
  $ jirallm slack <url> --since "2026-11-10 13:12"   # only replies since my last review
`)
        .action(async (url, opts) => {
        try {
            await runSlack(url, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('slack:copy [file]')
        .description('Make text copied from Claude Code paste well in Slack: tables become bullets, markdown becomes Slack formatting (clipboard in, clipboard out)')
        .option('--print', 'Only print the Slack version, leave the clipboard alone')
        .addHelpText('after', `
Reads the file, else piped stdin, else the clipboard. Box-drawing and markdown tables become one
bullet per row ("*first cell* — other cells"), **bold**/headings become bold, lists, links and code
are kept, and the "● " marker and indent of a Claude Code reply are dropped. On Windows the result
goes on the clipboard as rich text, which Slack keeps when pasted (Ctrl+V); elsewhere as plain text
in Slack markup.

Examples:
  $ jirallm slack:copy                 # copy from the terminal first, then paste in Slack
  $ jirallm slack:copy reply.md --print
  (in Claude Code)  ! jirallm slack:copy
`)
        .action(async (file, opts) => {
        try {
            await runSlackCopy(file, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('slack:draft <url> [text]')
        .description("Put a reply in the user's own Slack Drafts (nothing is sent): in the thread of the linked message, or with --top-level in its conversation; the user reads it in Slack and sends it there")
        .option('--file <path>', 'Take the text from this file (markdown)')
        .option('--top-level', 'Draft a message in the conversation itself, not a reply in the thread')
        .option('--delete', 'Delete the draft waiting there instead')
        .addHelpText('after', `
Markdown becomes Slack rich text as in slack:copy (tables become one bullet per row, **bold**,
lists, links, code; <@U…> mentions are kept). Slack keeps one draft per thread or conversation:
running it again replaces the text of the draft already there. Uses Slack's drafts API (the one
Slack's own clients use), so it needs the browser token (xoxc- + d cookie) from \`slack:auth\`.
It only calls drafts.* methods: it cannot send, edit or delete a message.

Examples:
  $ jirallm slack:draft https://acme.slack.com/archives/C0123ABCD/p1793370497363139 "Fixed in #3446, deployed to feature3"
  $ jirallm slack:draft <url> --file reply.md
  $ jirallm slack:draft <url> --delete
`)
        .action(async (url, text, opts) => {
        try {
            await runSlackDraft(url, text, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('slack:search <query>')
        .description('Search Slack messages; one TSV row per thread (newest match first), open a hit with `slack <url>`')
        .option('--after <date>', 'Only messages on or after this day (YYYY-MM-DD, inclusive)')
        .option('--max <n>', 'Most matching messages to read (default 20, max 500)')
        .option('--no-threads', 'Skip the replies / last reply columns (one extra Slack call per thread)')
        .option('--json', 'Print the hits as JSON')
        .addHelpText('after', `
The query uses Slack search syntax ("phrases", in:#channel, from:@user, before:/after:). Slack's
API has no OR, so "a OR b" runs one search per alternative and merges them. Bare Jira keys are
quoted for you: Slack splits ZOD-3988 on the hyphen and would match any "ZOD".
Search a PR by its link (pull/3030): "#3030" matches nothing. Matches in the same thread fold into one row; the matches column counts them. Needs a token that
may search (an xoxc- browser token, or xoxp- with search:read).

Examples:
  $ jirallm slack:search "ZOD-3988 OR ZOD-3985 OR pull/3030" --after 2026-10-28
  $ jirallm slack:search "postcode lookup in:#healthcare-claim-invoicing"
`)
        .action(async (query, opts) => {
        try {
            await runSlackSearch(query, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('new [prompt...]')
        .description('Start a new Claude session in a VS Code terminal of the workspace, with this first prompt (e.g. "/jirallm:implement ZOD-1234"); asked from the phone, it shows up in the Claude app once it starts (Remote Control at startup)')
        .option('--output-dir <path>', 'Export directory (the workspace is its parent)', './jira-export')
        .option('--folder <dir>', 'Start it in this folder instead of the workspace (a worktree, or a pinned project such as ~/side-project)')
        .option('--start <token>', 'Internal: run in the new terminal, starts claude with the saved prompt')
        .action(async (words, opts) => {
        try {
            const { runNew, runNewStart } = await import('./commands/newSession.js');
            if (opts.start)
                await runNewStart(opts.start, opts);
            else
                console.log(runNew(words, opts));
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('slack:dismiss <thread>')
        .description('Done with a Slack thread that tags you (answered it in Slack, or it is chat): it leaves the inbox, no session follows it any more, a session that was there only for it is closed, and a later tag in it opens no session (it still shows). The same as Dismiss in jirallm ui or in the tag toast, or a :no_bell: reaction of yours on the tagging message in Slack')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .action(async (thread, opts) => {
        try {
            const { runSlackDismiss } = await import('./commands/slackTags.js');
            console.log(runSlackDismiss(thread, opts));
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', '\nExamples:\n  $ jirallm slack:dismiss https://ws.slack.com/archives/C1/p1700000000000002?thread_ts=1700000000.000001\n  $ jirallm slack:dismiss c1-1700000000000001\n');
    program
        .command('ticket:handle <key>')
        .description('Start a new Claude session on a Jira ticket just assigned to you: it exports and reads the ticket, says what is asked and how it would approach it, and waits (the "Start in Claude" of `watch --for-me`\'s toast)')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .action(async (key, opts) => {
        try {
            const { runTicketHandle } = await import('./commands/forMe.js');
            await runTicketHandle(key.toUpperCase(), opts);
        }
        catch (err) {
            console.error(err instanceof Error ? err.message : String(err));
            process.exitCode = 1;
        }
    });
    program
        .command('slack:triage <folder>')
        .description('Read a tagged Slack thread with a headless Claude (read-only) and handle it: chat stays in the inbox, a ticket goes to its running session, a request opens a session (what watch --auto-handle runs)')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--grace <seconds>', 'Wait this long first, and leave the thread alone if the user dismissed it meanwhile (the tag toast offers Dismiss)')
        .action(async (folder, opts) => {
        try {
            const { runSlackTriage } = await import('./commands/slackTriage.js');
            await runSlackTriage(folder, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('slack:handle <folder>')
        .description('Start a new Claude session on a Slack thread that tagged you (the folder under jira-export/slack/, as `watch` exported it)')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .addHelpText('after', `
Run from the workspace root. Starts \`claude\` with the thread's link and its exported file, asking
for what is asked and how to handle it; Claude asks before anything that writes or touches
production. The toast of a new tag and \`jirallm ui\` (Claude sessions) start this for you.

Example:
  $ jirallm slack:handle c0asdakdk9t-1795140961145419
`)
        .action(async (folder, opts) => {
        try {
            const { runSlackHandle } = await import('./commands/slackTags.js');
            await runSlackHandle(folder, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('slack:auth')
        .description('Store a Slack token in the OS keychain and check it (xoxp- user token, or xoxc- token + d cookie)')
        .option('--check', 'Only check the stored token')
        .option('--remove', 'Remove the stored token')
        .addHelpText('after', `
A user token (xoxp-) comes from a Slack app installed in the workspace with the scopes
channels:history, groups:history, im:history, mpim:history, users:read and search:read (for slack:search). JIRALLM_SLACK_TOKEN
(and JIRALLM_SLACK_COOKIE for xoxc-) work too when nothing is stored.
`)
        .action(async (opts) => {
        try {
            await runSlackAuth(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('sharepoint <url>')
        .description('Read a SharePoint page (…/SitePages/<page>.aspx, needs `jirallm sharepoint:auth`) or an Office document (PowerPoint, Word, Excel; Windows + Office) as Markdown')
        .option('--output-dir <path>', 'Write <dir>/sharepoint/<site>-<page>/page.md (images downloaded) or …/document.md (original file saved) instead of printing')
        .option('--no-images', 'With --output-dir: skip downloading images')
        .option('--no-copy', 'With --output-dir, for an Office document: skip saving the original file')
        .option('--json', 'Print the raw page item (CanvasContent1 and metadata), or the extracted document, as JSON')
        .addHelpText('after', `
Text sections become Markdown (tables included); web parts with stored content (quick links,
people, call-to-action tiles, images, files, embeds) become lists and links. Web parts that fill
themselves when viewed (news feeds, events, FAQ search) are named but have no content to export.
A changed page keeps the previous copy as .page.previous.md.

Office documents (sharing links such as /:p:/s/<site>/<token>, paths ending in .pptx/.docx/.xlsx,
Doc.aspx viewer links) are opened read-only by the local PowerPoint, Word or Excel with your own
Office sign-in, so no SharePoint cookie is needed (Windows with Microsoft 365 only). Slides give
their text, tables and speaker notes; Word gives headings, lists and tables; Excel gives one table
per sheet. With --output-dir the original file is saved next to document.md.

Videos (meeting recordings: /:v:/ sharing links, stream.aspx, .mp4 paths) give their transcript,
one paragraph per speaker turn with its time; Teams writes one only when transcription was on.
A recording in someone's OneDrive lives on <tenant>-my.sharepoint.com, which needs its own
session: \`jirallm sharepoint:auth --site https://<tenant>-my.sharepoint.com\`. With --output-dir:
<dir>/sharepoint/video-<title>/transcript.md.

Examples:
  $ jirallm sharepoint https://contoso.sharepoint.com/sites/Intranet/SitePages/Expenses.aspx
  $ jirallm sharepoint <url> --output-dir ./jira-export
  $ jirallm sharepoint https://contoso.sharepoint.com/:p:/s/Team/IQAMXj9B… --output-dir ./jira-export
`)
        .action(async (url, opts) => {
        try {
            await runSharePoint(url, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('sharepoint:search <query>')
        .description('Search SharePoint pages (all sites you can read); one TSV row per hit, open one with `sharepoint <url>`')
        .option('--site <url>', 'Only this site (and its subsites)')
        .option('--documents', 'Also return documents and other items, not only pages')
        .option('--max <n>', 'Most results (default 20, max 500)')
        .option('--json', 'Print the hits as JSON')
        .addHelpText('after', `
The query uses SharePoint KQL: words, "phrases", AND/OR/NOT, property filters such as
Title:expenses or LastModifiedTime>2026-01-01.

Examples:
  $ jirallm sharepoint:search '"functioneel beheer"'
  $ jirallm sharepoint:search 'lease auto' --site https://contoso.sharepoint.com/sites/IntranetHR
`)
        .action(async (query, opts) => {
        try {
            await runSharePointSearch(query, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('sharepoint:edit <url>')
        .description('Change text in a PowerPoint deck on SharePoint in place (local PowerPoint, your own sign-in; Windows + Office); formatting is kept')
        .option('--slide <n>', 'Slide number (needed for --shape and --notes; limits --find to one slide)')
        .option('--shape <name>', 'Shape to rewrite, by the name `jirallm sharepoint` shows as <!-- name --> (needs --text)')
        .option('--text <text>', 'New text for --shape; one line per paragraph; @file reads it from a file')
        .option('--notes <text>', 'New speaker notes for --slide; @file reads them from a file')
        .option('--find <text>', 'Text to replace (every occurrence, on --slide or on all slides; needs --replace)')
        .option('--replace <text>', 'Replacement for --find (may be empty)')
        .option('--edits <file.json>', 'Several edits at once: [{"slide":10,"shape":"TextBox 18","text":"…"}, {"slide":10,"notes":"…"}, {"find":"…","replace":"…"}]')
        .option('--dry-run', 'Check the targets and show what would change, change nothing')
        .option('--json', 'Print the results (before/after per edit) as JSON')
        .addHelpText('after', `
This changes a shared document (saved straight to SharePoint), so confirm with its owner first
and use --dry-run to check. Every target is checked before anything changes: an unknown slide,
shape or text fails the whole run with nothing changed. Each paragraph keeps its own formatting
(bullet, size, colour); added paragraphs take the format of the last one. Text colour is not
changed, so a grey template placeholder stays grey.

PowerPoint opens the deck in a window and saves. A save through PowerPoint only reaches the
Office cache, so the deck is closed and opened again (that pushes the upload) and left open.
Then SharePoint itself is checked (needs \`jirallm sharepoint:auth\`): its copy must hold every
changed line within 120 s, else the edit is reported "not on SharePoint yet" with exit code 1.
--find/--replace works on slide text only, not on speaker notes (use --notes for those). A deck
you already have open is edited and saved in that window, not closed.

Examples:
  $ jirallm sharepoint <deck-url>          # shape names appear as <!-- TextBox 18 -->
  $ jirallm sharepoint:edit <deck-url> --slide 10 --shape "TextBox 18" --text @coming.txt --dry-run
  $ jirallm sharepoint:edit <deck-url> --slide 10 --notes @notes.md
  $ jirallm sharepoint:edit <deck-url> --slide 10 --find "3 GLI PRs" --replace "2 GLI PRs"
`)
        .action(async (url, opts) => {
        try {
            await runSharePointEdit(url, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('sharepoint:auth')
        .description('Store a SharePoint browser session (FedAuth/rtFa cookies) in the OS keychain and check it')
        .option('--check', 'Only check the stored session')
        .option('--remove', 'Remove the stored session')
        .option('--site <url>', 'The site to store (or --check) a session for: cookies are per host, so OneDrive (<tenant>-my.sharepoint.com, meeting recordings) needs its own')
        .addHelpText('after', `
Paste "Copy as cURL" (or the Cookie header) of any request to the site from your browser's
DevTools; only the FedAuth and rtFa cookies are kept. The session lasts as long as the browser
sign-in does; run this again when commands report an expired session. SHAREPOINT_COOKIE and
SHAREPOINT_URL work too when nothing is stored (per host: SHAREPOINT_COOKIE_<HOST>, e.g.
SHAREPOINT_COOKIE_CONTOSO_MY_SHAREPOINT_COM).
`)
        .action(async (opts) => {
        try {
            await runSharePointAuth(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('page:search <query>')
        .description('Search Confluence by CQL or plain words (Jira site + confluence_urls sites); export a hit with `page <url>`')
        .option('-o, --org <name>', 'Organization whose credentials and sites to use')
        .option('--site <url>', 'Search only this site (the Jira site or a confluence_urls entry)')
        .option('--space <key>', 'Only this space')
        .option('--limit <n>', 'Page size (default 25)')
        .option('--cursor <token>', 'Next-page cursor from a prior search (needs --site)')
        .option('--all', 'Follow the cursor and return every page (up to --max)')
        .option('--max <n>', 'Row cap for --all (default 200)')
        .option('--format <format>', 'json | text | tsv (tsv = header + one line per page; compact for LLMs). Default: json when piped, text on a TTY')
        .option('--json', 'Force JSON output')
        .addHelpText('after', `
Plain words become \`text ~ "<words>" AND type in (page, blogpost, whiteboard)\`; input with
CQL operators (=, ~, AND, ORDER BY, …) is sent as is.

Examples:
  $ jirallm page:search "testrapport declaratie" --format tsv
  $ jirallm page:search 'title ~ "ZOD-3804" ORDER BY lastmodified DESC' --space ZOD --format tsv
  $ jirallm page:search 'label = "release-notes"' --site topicus.atlassian.net --all --format tsv
`)
        .action(async (query, opts) => {
        try {
            await runPageSearch(query, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('watch')
        .description('Re-export exported tickets/pages that changed in Jira or Confluence, plus my open tickets; logs changes to CHANGES.md')
        .option('-o, --org <name>', 'Organization whose credentials and sites to use')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--jql <jql>', 'Also export issues matching this JQL that are not exported yet')
        .option('--no-mine', 'Skip my open issues (assignee = currentUser(), not Done) that are not exported yet')
        .option('--no-pages', 'Skip checking exported Confluence pages')
        .option('--every <minutes>', 'Keep running, checking every N minutes')
        .option('--install [minutes]', 'Run it in the background every N minutes (default 15): Task Scheduler on Windows, a crontab line elsewhere')
        .option('--uninstall', 'Remove the Task Scheduler entry')
        .option('--dry-run', 'List what would be re-exported without writing')
        .option('--prs <repo>', 'Also track my open GitHub PRs in this repo (gh): CI failures, reviews, review threads awaiting me')
        .option('--jira-every <minutes>', 'Check Jira/Confluence at most every N minutes (run every minute for PRs, every 5 for Jira)')
        .option('--no-slack', 'Skip checking exported Slack threads and searching Slack for new messages about the tickets of running Claude sessions (checked only when `slack:auth` is set up)')
        .option('--slack-every <minutes>', 'Check exported Slack threads for new replies at most every N minutes (default 5; threads quiet for 14 days are skipped). Threads a running Claude Code session follows are checked on every run')
        .option('--tags', 'Also search Slack for new messages that tag you (off by default): exported, listed in `jirallm ui`, and a toast with "Handle in Claude"')
        .option('--auto-handle', 'With --tags: a tag no running session takes by its ticket key is read by a headless Claude (read-only) and handled: chat stays in the inbox quietly, a ticket goes to its session, a request opens a Claude session on it')
        .option('--auto-close', 'End running Claude sessions that are done or idle (30 min quiet) or only waiting on others (2 h quiet) by typing /exit in their VS Code terminal; never one in progress, one asking you something, or the terminal in front of you. News brings a closed session back (off by default)')
        .option('--auto-reopen', 'Reopen a closed Claude session by itself when its news needs action (CI failed, review threads, changes requested, a new reply, comment or tag; not merges or approvals), with a first prompt to handle it; at most 2 per round, none while 8 run (off by default)')
        .option('--closed-sessions', 'Toast when a Claude session that is not running gets a review, failed CI, a merge or a new comment ("Resume session" reopens it), and name such sessions in the first prompt after a time away (off by default)')
        .option('--for-me', 'Toast what is addressed to you (off by default): a ticket assigned to you ("Start in Claude" opens a session on it), a mention in a Jira comment, on Confluence or on GitHub (mentions are also logged as changes). Checked with each Jira round')
        .option('--notify', 'Show a Windows toast when there are changes (click opens the PR, ticket or Slack thread)')
        .option('--quiet', 'Print nothing when nothing changed (the scheduled task uses this)')
        .addHelpText('after', `
Change detection compares each local task.md/page.md with Jira's "updated" time and the page
version, so it needs no state. Changed tickets keep their previous copy as .task.previous.md.
Exported Slack threads (slack/*/thread.md) with new replies, edits or deletions are exported again,
the new replies marked "(new)". With --tags, new Slack messages that tag you (outside threads a running Claude
session follows) are exported and shown as a toast: "Handle in Claude" runs \`jirallm slack:handle\`.

Examples:
  $ jirallm watch --dry-run
  $ jirallm watch --jql 'project = ZOD AND sprint in openSprints()'
  $ jirallm watch --install 15
  $ jirallm watch --install 1 --jira-every 5 --prs ./repo --notify
  $ jirallm watch --install 1 --jira-every 5 --prs ./repo --tags
`)
        .action(async (opts) => {
        try {
            await runWatch(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('prune')
        .description('Remove exports of finished (Done/Resolved/Rejected) tickets and the Confluence pages only they link to; your own files stay')
        .option('-o, --org <name>', 'Organization whose credentials to use')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--done-for <days>', 'Only tickets finished at least N days ago (default 0)')
        .option('--keep <keys...>', 'Ticket keys to keep even when finished')
        .option('--dry-run', 'Only list what would be removed')
        .option('-y, --yes', 'Remove without asking')
        .option('--json', 'Print the plan as JSON (removes only with --yes)')
        .option('--worktrees', 'Also remove the git worktrees of finished tickets (their branches stay)')
        .option('--build-output', 'Also clear bin/obj/node_modules in worktrees not used for --idle days')
        .option('--idle <days>', 'With --build-output: days a worktree must be unused (default 7)')
        .option('--repo <dirs...>', 'Repos whose worktrees to prune (default: the current folder and the git clones directly in it)')
        .addHelpText('after', `
Asks Jira which exported tickets are in the Done status category. For those it removes task.md,
.task.previous.md and attachments/; other files in the folder (context.md, test reports, notes)
are kept. Confluence pages are removed only when no remaining ticket links to them, directly or
through another page; pages no ticket links to (exported on their own) are kept. Slack and
SharePoint exports are not touched. Everything removed comes back with \`jirallm <KEY>\`.

Disk space: worktrees are found only through \`git worktree list\` of the repos, so a clone that
sits next to them is never touched. --worktrees removes a worktree whose branch names a finished
ticket, with \`git worktree remove\` (the branch stays; \`git worktree add\` brings it back); one
with uncommitted or untracked files, no branch, or a lock is kept and listed. --build-output
deletes bin and obj next to a .NET project file and node_modules folders that git tracks nothing
in, in worktrees idle for --idle days; a build or install restores them. The current folder's
worktree is never touched.

Examples:
  $ jirallm prune --dry-run
  $ jirallm prune --done-for 14 --keep ZOD-3794 --yes
  $ jirallm prune --dry-run --json
  $ jirallm prune --worktrees --build-output --dry-run
  $ jirallm prune --build-output --idle 3 --repo ./zorgdeclaraties --yes
`)
        .action(async (opts) => {
        try {
            await runPrune(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('changes')
        .description('Print the changes `watch` logged in CHANGES.md, one line per ticket/page (latest state)')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--unseen', 'Only entries not printed by an earlier --unseen call (prints nothing when none; for session-start hooks)')
        .option('--max <n>', 'Line cap (default 20)')
        .option('--follow [seconds]', "Keep running: every N seconds (default 30) print what `watch` logged since, as --unseen does (for an agent's background monitor)")
        .option('--session <id>', 'Claude Code session id: --unseen/--follow keep a marker per session, so every open session hears about every change')
        .option('--keys <keys>', "With --session: the session's tickets (comma-separated, may be empty); their changes print in full, others as one line of names")
        .option('--push-only', "With --session: print only the session's tickets' changes and keep them for the monitor (does not mark others seen)")
        .option('--via <name>', 'With --session: how the report reaches Claude (prompt, start, monitor, …), recorded in the delivery log')
        .option('--log', 'Show what was delivered to a session (--session, else the most recent one), when and how, and whether a Claude turn has read it')
        .addHelpText('after', `
Examples:
  $ jirallm changes --unseen
  $ jirallm changes --follow --session <id>   # Claude Code: run it under the Monitor tool; each change becomes an event
  $ jirallm changes --log                     # did my Claude session get the CI/review/Slack update, and has it read it?
`)
        .action(async (opts) => {
        try {
            await runChanges(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('status-line')
        .description("Claude Code status line: last `watch` run (or how long it has been idle) and the changes this session has not been given yet")
        .option('--output-dir <path>', 'Export directory (default: <project dir from stdin>/jira-export)')
        .addHelpText('after', `
In ~/.claude/settings.json:
  "statusLine": { "type": "command", "command": "jirallm status-line" }
Prints e.g. "jirallm ✓ 11:32 · 📥 #3 11:30 PR #12 → ✓ read 11:31 · +2 other" or "jirallm ⚠ watch idle 25m · Claude up to date".
📥 #N = the last delivery to this session (what, when), then "✓ read" (Claude acted after it reached
its context) or "⏳ not read yet"; "⏳ N waiting" = changes to this session's tickets not delivered yet;
"+N other" = other tickets' changes (only named at the next prompt). Details: jirallm changes --log
`)
        .action((opts) => {
        try {
            runStatusLine(opts);
        }
        catch { /* a status line never fails */ }
    });
    program
        .command('pr-context [issue-key]')
        .description('Before opening a PR: what changed in Jira since work started (field and requirement edits, comments, status) plus the branch commits and diffstat')
        .option('-o, --org <name>', 'Organization name override')
        .option('--repo <path>', 'Git repository / worktree of the branch', '.')
        .option('--base <ref>', 'Base the branch is compared with', 'origin/main')
        .option('--since <date>', 'Start of work (default: first branch commit, else the last move to In Progress)')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--no-export', 'Skip re-exporting the ticket')
        .addHelpText('after', `
The issue key defaults to the one in the current branch name (feature/ZOD-1234-…).

Examples:
  $ jirallm pr-context --repo C:/w/3825
  $ jirallm pr-context ZOD-3825 --since 2026-10-20
`)
        .action(async (issueKey, opts) => {
        try {
            await runPrContext(issueKey, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('pr-status [pr]')
        .description('After opening a PR: CI checks (failed jobs with their relevant log lines), reviews, unresolved review threads awaiting me, new comments (uses gh)')
        .option('--repo <path>', 'Git repository / worktree (the PR defaults to its current branch)', '.')
        .option('--wait', 'Poll until no check is pending, then print; exit code 1 when a check failed')
        .option('--interval <seconds>', 'Poll interval for --wait', '60')
        .option('--timeout <minutes>', 'Give up waiting after this long', '90')
        .option('--log-lines <n>', 'Max log lines per failed job', '25')
        .addHelpText('after', `
Examples:
  $ jirallm pr-status --repo C:/w/3825
  $ jirallm pr-status 2961 --wait
`)
        .action(async (pr, opts) => {
        try {
            await runPrStatus(pr, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('state <issue-keys...>')
        .description('Local card per ticket: exported Jira status, my open PRs (watch state), worktrees, own files and notes. No network calls.')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--repo <path>', 'Git repository whose worktrees to list (default: the one `watch --prs` follows)')
        .option('--notes', 'Only print tickets that have a local folder (used by the prompt hook)')
        .addHelpText('after', `
Examples:
  $ jirallm state ZOD-3943
  $ jirallm state ZOD-3943 ZOD-3966 --repo ./zorgdeclaraties
`)
        .action((keys, opts) => {
        try {
            runState(keys, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('notify <text...>')
        .description('Show a toast on this computer for something a teammate asked you ("<KEY> · <who>: <ask> → <what the session does>"); Claude sends the same to the phone with PushNotification')
        .option('--url <url>', 'Link the toast opens (the Slack thread, the PR)')
        .option('--session <id>', 'This session\'s id: the toast gets "Go to session", which brings its VS Code terminal to the front')
        .option('--phone', "Also send it to the phone as a Slackbot reminder to yourself (Slack's push notification; a message to yourself would not notify)")
        .action(async (words, opts) => {
        try {
            runNotify(words, opts);
            if (opts.phone)
                console.log(await remindPhone(words.join(' '), { url: opts.url, session: opts.session }));
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('who <target>')
        .description('Which Claude session has a Slack thread, PR, run or ticket (a link, "PR #12" or a key), by the title on its terminal tab: running or closed, its verdict and its last words')
        .option('--output-dir <dir>', 'Export folder', './jira-export')
        .action((target, opts) => {
        try {
            runWho(target, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('asks')
        .description('Every running Claude session waiting on a question to you, with its #tag (`jirallm focus <tag>` jumps to it)')
        .option('--output-dir <dir>', 'Export folder', './jira-export')
        .option('--done <itemIds...>', "Complete these phone reminders in Slack's To-do (Later) list (the hooks run it when a question is answered or replaced)")
        .action(async (opts) => {
        try {
            if (opts.done)
                await completePhone(opts.done);
            else
                runAsks(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('focus <session>')
        .description('Bring a Claude session\'s VS Code terminal to the front, to answer it: its resume id (or first characters), words of its tab title, or a link / key it has (as `who`); a closed one is resumed')
        .option('--output-dir <dir>', 'Export folder', './jira-export')
        .action((query, opts) => {
        try {
            runFocus(query, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('workflow')
        .description('The team\'s own way of testing and reviewing (its AI toolkit\'s skills, AI-test statuses, AI workspace): print it, or change it with --set')
        .option('--org <name>', 'Organization (default: the only one)')
        .option('--set <key=value...>', 'Set implement_skill, test_skill, review_skill, ai_test_status, after_ai_test_status, after_ai_test_assignee or workspace; key= removes it')
        .option('--json', 'Print as JSON')
        .addHelpText('after', `
Kept per org in the jirallm config ([orgs.<org>.workflow]). The test and review flows run this first:
with a test_skill or review_skill, the agent loads that skill through the get_skill tool of the team's
AI toolkit (an MCP server) and follows it; without one, jirallm's own steps apply.

Examples:
  $ jirallm workflow
  $ jirallm workflow --set implement_skill=build-with-evidence test_skill=test-with-evidence review_skill=ai-review
  $ jirallm workflow --set "ai_test_status=Waiting for AI test" after_ai_test_status=Beoordeling workspace=../team-ai-workspace
`)
        .action((opts) => {
        try {
            runWorkflow(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('note <issue-key> <text...>')
        .description('Append a dated line to jira-export/<key>/notes.md: facts to keep about a ticket (decisions, settled review points, where it is deployed). Local only.')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .addHelpText('after', `
Examples:
  $ jirallm note ZOD-3943 "PR #3017: retour code on sub's RHO invoice settled with Trang, don't re-raise"
  $ jirallm note ZOD-3966 on Feature4 for testing (3.18.1-prerelease.10)
`)
        .action((key, words, opts) => {
        try {
            runNote(key, words, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('review-history <pr>')
        .description('Before a re-review: my earlier reviews and threads on a PR grouped by outcome (resolved / answered / waiting), commits and files since my last review, and the ticket notes (uses gh)')
        .option('--repo <path>', 'Git repository of the PR', '.')
        .option('--output-dir <path>', 'Export directory (the report is also saved as <key>/review-<pr>.md)', './jira-export')
        .option('--no-write', 'Only print, do not save review-<pr>.md')
        .addHelpText('after', `
Examples:
  $ jirallm review-history 3093 --repo ./zorgdeclaraties
`)
        .action((pr, opts) => {
        try {
            runReviewHistory(pr, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('agent-guide')
        .description('Print a guide for LLM agents (which command answers what, compact outputs, write safety); --install writes it as a Claude Code skill')
        .option('--install [dir]', 'Write it to <dir>/.claude/skills/jirallm/SKILL.md (default: current directory)')
        .action((opts) => {
        try {
            runAgentGuide(opts);
        }
        catch (err) {
            exitOnError(err);
        }
    });
    program
        .command('start <issue-key>')
        .description('Start work on an issue: export it, create a branch + git worktree, assign it to you and move it to In Progress.')
        .option('-o, --org <name>', 'Organization name override')
        .option('--repo <path>', 'Git repository to create the worktree in (omit to only print the branch name)')
        .option('--worktree-root <path>', 'Folder that holds worktrees (default: $JIRALLM_WORKTREE_ROOT, else <repo>-worktrees)')
        .option('--base <ref>', 'Start point of the branch', 'origin/main')
        .option('--type <prefix>', 'Branch prefix, e.g. feature or bugfix', 'feature')
        .option('--slug <slug>', 'Branch slug (default: derived from the summary)')
        .option('--status <name>', 'Status to transition to', 'In Progress')
        .option('--output-dir <path>', 'Export directory', './jira-export')
        .option('--no-export', 'Skip the export')
        .option('--no-assign', 'Do not assign the issue to you')
        .option('--no-transition', 'Do not transition the issue')
        .option('--dry-run', 'Print the plan without changing anything')
        .action(async (issueKey, opts) => {
        try {
            await runStart(issueKey, opts);
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Git runs before the Jira changes, so a failed worktree leaves the issue untouched.

Examples:
  $ jirallm start ZOD-1234 --repo ./zorgdeclaraties --worktree-root C:/w
  $ jirallm start ZOD-1234 --repo ./zorgdeclaraties --type bugfix --dry-run
  $ jirallm start ZOD-1234 --no-export --no-transition`);
    program
        .command('assign <issue-key> <assignee>')
        .description('Assign an issue. Use "me" for the current user, "none" to unassign.')
        .option('-o, --org <name>', 'Organization name override')
        .option('--dry-run', 'Show what would change without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (issueKey, assignee, opts) => {
        try {
            await runAssign({ issueKey, assignee, ...opts });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
<assignee> shortcuts: "me" (current user) or "none"/"-" (unassign).
Any other value is resolved as an email, display name, or accountId.

Examples:
  $ jirallm assign PROJ-123 me
  $ jirallm assign PROJ-123 none
  $ jirallm assign PROJ-123 5ac1234567890abcdef
  $ jirallm assign PROJ-123 me --dry-run --json
`);
    program
        .command('link <inward-key> <type> <outward-key>')
        .description('Create an issue link (e.g. `link FOO-1 "blocks" FOO-2`).')
        .option('-c, --comment <text>', 'Add a comment when linking')
        .option('-o, --org <name>', 'Organization name override')
        .option('--dry-run', 'Show what would be created without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (inwardKey, type, outwardKey, opts) => {
        try {
            await runLink({ inwardKey, type, outwardKey, ...opts });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
<type> is the link-type NAME (e.g. "Blocks", "Relates", "Duplicate"), not the inward/outward label.
Discover the available types with: \`jirallm linktypes -o <org>\`.
--comment is markdown; it gets converted to Jira wiki.

Examples:
  $ jirallm link PROJ-1 "Blocks" PROJ-2
  $ jirallm link PROJ-1 "Relates" PROJ-2 --comment "see also **infra rewrite**"
  $ jirallm link PROJ-1 "Blocks" PROJ-2 --dry-run --json
`);
    program
        .command('link:rm [issue-key] [link-id]')
        .description('Remove an issue link by ID, or by issue key + --to target.')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the issue/project key if unique)')
        .option('--to <key>', 'Remove the link between <issue-key> and this issue key')
        .option('--dry-run', 'Show what would be deleted without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (issueKey, linkId, opts) => {
        try {
            const target = issueKey ?? linkId;
            if (!target)
                throw new Error('Provide a link id, or an issue key with --to.');
            await runLinkRemove({ linkId: target, to: opts.to, org: opts.org, dryRun: opts.dryRun, json: opts.json });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Get link IDs from the issueLinks array in \`jirallm fetch <key> --json\`.
Alternatively, drop the link between two issues with --to.

Examples:
  $ jirallm link:rm 10042 -o acme
  $ jirallm link:rm 10042 -o acme --dry-run --json
  $ jirallm link:rm PROJ-1 --to PROJ-2
`);
    program
        .command('attach <issue-key> [files...]')
        .description('Upload one or more file attachments to an issue. At least one file is required.')
        .option('-o, --org <name>', 'Organization name override')
        .option('--dry-run', 'Show what would be uploaded without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (issueKey, files, opts) => {
        try {
            if (!files || files.length === 0)
                throw new Error('At least one file is required.');
            await runAttach({ issueKey, files, ...opts });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Files are uploaded sequentially; --json returns the aggregated attachments array.
The id from the response is what \`jirallm attach:rm\` takes.

Examples:
  $ jirallm attach PROJ-123 ./screenshot.png
  $ jirallm attach PROJ-123 ./a.png ./b.png ./recording.mp4 --json
  $ jirallm attach PROJ-123 ./screenshot.png --dry-run
`);
    program
        .command('attach:rm [target] [filename]')
        .description('Delete an attachment by ID, or by issue key + filename.')
        .option('-o, --org <name>', 'Organization name (auto-resolved from the issue/project key if unique)')
        .option('--dry-run', 'Show what would be deleted without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (target, filename, opts) => {
        try {
            await runAttachRemove({ target, filename, org: opts.org, dryRun: opts.dryRun, json: opts.json });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
Delete by attachment id (get ids from the attachments array in \`jirallm fetch <key> --json\`);
a bare numeric id needs -o (or an org/KEY) since it cannot infer the org on its own.
Alternatively, delete by issue key + filename — the org is inferred from the key prefix.

Examples:
  $ jirallm attach:rm 99021 -o acme
  $ jirallm attach:rm 99021 -o acme --dry-run --json
  $ jirallm attach:rm PROJ-123 screenshot.png
`);
    program
        .command('watchers <issue-key>')
        .description('List, add, or remove watchers on an issue.')
        .option('-o, --org <name>', 'Organization name override')
        .option('--add <user>', 'Add watcher: an accountId, email, display name, or "me"')
        .option('--rm <user>', 'Remove watcher: an accountId, email, display name, or "me"')
        .option('--dry-run', 'Show what would change without calling Jira')
        .option('--json', 'Output JSON instead of human-readable')
        .action(async (issueKey, opts) => {
        try {
            await runWatchers({ issueKey, ...opts });
        }
        catch (err) {
            exitOnError(err);
        }
    })
        .addHelpText('after', `
With no --add/--rm, just lists current watchers.
You can pass both --add and --rm in one call; both run before the final listing.
Pass "me" to add/remove yourself (resolved via \`/myself\`).

Examples:
  $ jirallm watchers PROJ-123 --json
  $ jirallm watchers PROJ-123 --add me
  $ jirallm watchers PROJ-123 --rm 5ac1234567890abcdef
  $ jirallm watchers PROJ-123 --add me --rm 5acOldUser --json
`);
    return program;
}
function isRunAsEntry() {
    const invoked = process.argv[1];
    if (invoked === undefined)
        return false;
    try {
        return import.meta.url === pathToFileURL(realpathSync(invoked)).href;
    }
    catch {
        return import.meta.url === pathToFileURL(invoked).href;
    }
}
if (isRunAsEntry()) {
    buildProgram()
        .parseAsync(process.argv)
        .catch(exitOnError);
}
//# sourceMappingURL=index.js.map