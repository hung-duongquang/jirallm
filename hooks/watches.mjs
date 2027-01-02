// Background watches a session started itself (a background Bash/PowerShell command such as
// `gh run watch …` or a polling loop, or a Monitor) die with its Claude Code process: a reboot, VS Code
// closing or `jirallm resume` brings the conversation back, not them. On resume the session-start hook
// reads the transcript for the ones still running when the process ended and asks Claude to restart
// those that still matter. Only reads files.
import { existsSync, readFileSync } from 'node:fs';

const MONITOR_DEFAULT_MS = 30 * 60_000;
/** Without a known start of the last run (a session from before this hook), the last day counts. */
const FALLBACK_MS = 24 * 3600_000;

/** jirallm's own monitor: the plugin starts it again itself. */
const OWN = /hooks[\\/]+monitor\.mjs|jirallm(?:\.cmd)? changes --follow/;

const textOf = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((c) => (typeof c === 'string' ? c : (c?.text ?? (typeof c?.content === 'string' ? c.content : '')))).join('\n') : '';

/**
 * The background watches started in the session's last run (from `since`, ms) that had not ended when
 * the transcript stops: no completion notification, not stopped with TaskStop, a Monitor not expired.
 * Newest last: [{ tool, description, command, startedAt }].
 */
export function interruptedWatches(transcriptPath, since) {
  if (typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) return [];
  const started = new Map(); // tool_use id → watch
  const byTask = new Map(); // task id → watch
  const ended = new Set();
  let lastAt = 0;
  for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('tool_result') && !line.includes('task-notification')) {
      const at = /"timestamp":"([^"]+)"/.exec(line)?.[1];
      if (at) lastAt = Math.max(lastAt, Date.parse(at) || 0);
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const at = Date.parse(entry.timestamp ?? '') || 0;
    lastAt = Math.max(lastAt, at);
    const content = entry.message?.content;
    const text = textOf(content);
    if (text.includes('<task-notification>')) {
      // A notification with a status (completed, failed, killed, stopped) ends every task it names.
      for (const block of text.split('<task-notification>').slice(1)) {
        if (!/<status>\w+/.test(block)) continue;
        for (const m of block.matchAll(/<task-id>([\w-]+)<\/task-id>/g)) ended.add(m[1]);
      }
    }
    if (!Array.isArray(content)) continue;
    for (const c of content) {
      if (c?.type === 'tool_use') {
        const input = c.input ?? {};
        if (c.name === 'TaskStop' || c.name === 'KillShell') {
          const id = input.task_id ?? input.shell_id;
          if (typeof id === 'string') ended.add(id);
          continue;
        }
        const background = (c.name === 'Bash' || c.name === 'PowerShell') && input.run_in_background === true;
        if (!background && c.name !== 'Monitor') continue;
        if (typeof input.command !== 'string' || OWN.test(input.command)) continue;
        started.set(c.id, {
          tool: c.name,
          description: typeof input.description === 'string' ? input.description : '',
          command: input.command,
          startedAt: at,
          expiresAt: c.name === 'Monitor' && input.persistent !== true ? at + (Number(input.timeout_ms) || MONITOR_DEFAULT_MS) : Infinity,
        });
      } else if (c?.type === 'tool_result' && started.has(c.tool_use_id)) {
        const watch = started.get(c.tool_use_id);
        started.delete(c.tool_use_id);
        if (c.is_error) continue;
        const result = textOf(c.content);
        const id = entry.toolUseResult?.backgroundTaskId ?? entry.toolUseResult?.taskId ?? /\b(?:with ID:|task) ([\w-]+)/.exec(result)?.[1];
        if (id) byTask.set(id, watch);
      }
    }
  }
  const from = Number.isFinite(since) && since > 0 ? since : lastAt - FALLBACK_MS;
  return [...byTask.entries()]
    .filter(([id, w]) => !ended.has(id) && w.startedAt >= from && w.expiresAt > lastAt)
    .map(([, w]) => ({ tool: w.tool, description: w.description, command: w.command, startedAt: w.startedAt }));
}

const MAX_LISTED = 8;
const MAX_COMMAND = 400;

/** The session-start context naming the interrupted watches, or ''. */
export function watchesContext(watches) {
  if (!watches.length) return '';
  const shown = watches.slice(-MAX_LISTED).map((w) => {
    const when = w.startedAt ? new Date(w.startedAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    const cmd = w.command.length > MAX_COMMAND ? `${w.command.slice(0, MAX_COMMAND)}…` : w.command;
    const how = w.tool === 'Monitor' ? 'Monitor' : `${w.tool}, run_in_background`;
    return `- ${w.description || '(no description)'} (${how}${when ? `, started ${when}` : ''}):\n  \`${cmd.replace(/`/g, "'")}\``;
  });
  const more = watches.length > MAX_LISTED ? `\n(${watches.length - MAX_LISTED} older ones not shown.)` : '';
  return (
    'Background watches this session started were still running when its Claude Code process ended; a resume does ' +
    `not restart them:\n${shown.join('\n')}${more}\n` +
    'With your first answer (not before the user writes: do not delay a greeting or a quick answer for it), check each ' +
    'one: what it waited for may have happened meanwhile (look at the state first: `gh run view`, `gh pr view`, the ' +
    'deploy). Restart the ones still needed the same way (same tool and command), drop the rest, and tell the user in ' +
    'one line which you restarted. A GitHub Actions run or a PR\'s CI is better followed with `jirallm follow <run or PR ' +
    'link>` (or `jirallm pr-status --repo <worktree> --wait` in the background): jirallm then delivers its result and ' +
    'survives the next restart.'
  );
}
