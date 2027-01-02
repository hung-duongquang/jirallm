// Stop hook of the jirallm Claude Code plugin. When the turn that just ended did something that
// usually settles ticket facts (submitted a PR review, merged, pushed, opened a PR, moved or
// commented on a ticket) and did not write a ticket note, Claude is asked once to save what is worth
// keeping with `jirallm note`. Stateless: it reads only the current turn (from the last user prompt)
// out of the transcript, and stays quiet while Claude is already continuing for a stop hook.
// It also writes the read receipt for jirallm change deliveries (receipt.mjs), with Claude's reply line.
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { jirallmDetached, outputDir } from './changes.mjs';
import { shownTitle } from './ownership.mjs';
import { ackDeliveries } from './receipt.mjs';

const TAIL_BYTES = 4 * 1024 * 1024;
const ISSUE_KEY = /\b[A-Z][A-Z0-9]+-\d+\b/g;
const TRIGGERS = [
  [/\bgh pr review\b|\bgh api\b[^\n]*\/reviews\b[^\n]*(-X|--method)\s*POST|\bgh api\b[^\n]*(-X|--method)\s*POST[^\n]*\/reviews\b/, 'submitted a PR review'],
  [/\bgh (pr|stack) merge\b/, 'merged a PR'],
  [/\bgh pr create\b/, 'opened a PR'],
  [/\bgit push\b/, 'pushed'],
  [/\bjirallm (transition|comment|start)\b/, 'changed a ticket'],
];
const NOTE = /\bjirallm note\b/;

// A headless run (`claude -p`, entrypoint sdk-*) has no terminal: a side project's own script searched job
// posts that way, got pinned as the project, and its answer became a question in the Slack To-do that
// pointed at no session the user could find (2026-12-28). It is not pinned, not reopened, asks nothing.
const HEADLESS = /^sdk/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '');
let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {
  process.exit(0);
}

/** The last `TAIL_BYTES` of the transcript as parsed JSONL entries (a cut first line is dropped). */
function tailEntries(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.flatMap((l) => {
      try {
        return l.trim() ? [JSON.parse(l)] : [];
      } catch {
        return [];
      }
    });
  } finally {
    closeSync(fd);
  }
}

/** The text of a transcript entry's message ('' when none). */
const textOf = (e) => {
  const c = e?.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.map((x) => (x.type === 'text' ? x.text : x.type === 'tool_result' ? (typeof x.content === 'string' ? x.content : Array.isArray(x.content) ? x.content.map((y) => y.text ?? '').join(' ') : '') : '')).join(' ');
};

/**
 * Background work the session started (an async agent, a background command) that has not reported back,
 * counted from the user's last own prompt (a task from an earlier request, or a process since gone, never holds it):
 * the turn ended to wait for it, so the session is not done. Monitors run for good and do not count.
 */
export function backgroundPending(entries) {
  const monitors = new Set();
  const started = new Set();
  const ended = new Set();
  for (const e of entries) {
    for (const c of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (c.type === 'tool_use' && c.name === 'Monitor') monitors.add(c.id);
      if (c.type === 'tool_use' && c.name === 'TaskStop' && typeof (c.input?.task_id ?? c.input?.shell_id) === 'string') ended.add(c.input.task_id ?? c.input.shell_id);
      if (c.type === 'tool_result' && !monitors.has(c.tool_use_id)) {
        const text = textOf({ message: { content: [c] } });
        const id = /Command running in background with ID: (\w+)/.exec(text)?.[1] ?? (/Async agent launched/.test(text) ? /agentId: (\w+)/.exec(text)?.[1] : undefined);
        if (id) started.add(id);
      }
    }
    if (e.toolUseResult?.isAsync && typeof e.toolUseResult.agentId === 'string') started.add(e.toolUseResult.agentId);
    // A report arrives as a user message, or, absorbed mid-turn, as a queue-operation or queued_command
    // attachment (2026-12-16: those were missed, four long-finished commands held every notice back).
    for (const m of JSON.stringify(e).matchAll(/<task-id>(\w+)<\/task-id>(?:(?!<task-id>)[\s\S])*?<status>(\w+)<\/status>/g)) if (m[2] !== 'running') ended.add(m[1]);
  }
  return [...started].filter((id) => !ended.has(id));
}

/** A prompt the user typed (not a tool result handed back as a user message). */
const isUserPrompt = (e) =>
  e.type === 'user' &&
  (typeof e.message?.content === 'string' ||
    (Array.isArray(e.message?.content) && e.message.content.some((c) => c.type === 'text') && !e.message.content.some((c) => c.type === 'tool_result')));

/** "<someone> asked (about …):" / "wants to know …:" / "hỏi …:" before the question: a reported question. */
const BACKGROUND = /\b(?:running in the background|(?:I'll|I will) (?:report|come back|get back to you|let you know|tell you)(?: back)? (?:when|once|as soon as))\b/i;
const REPORTED = /\b(?:asked|asks|wants to know|wondered|vroeg|hỏi)\b[^:?]*:/i;
// A question left for a colleague by name ("Only the booking period is left for Trung: is it OK …?") is theirs, not
// the user's (2026-12-24, #c917).
const FOR_OTHER = /\b(?:for|to|ask|asks|asked)\s+(?!You\b|Me\b)\p{Lu}\p{Ll}+\b[^:?]*:/u;
/** A reply that says there is nothing for the user: a question still pending from before is settled. */
// "You don't need to do anything for now", "I'd drop my proposed reply": the session withdrew its ask itself, and
// the To-do reminder stayed (2026-12-16, the regressie session).
// "Nothing else needs you" is no such reply: something still does (2026-12-18, #122e: the Slack draft notice was
// cleared six seconds after it came by an answer to Claude Code's "no visible output" nudge).
// "Nothing needs doing from you now", "nothing is needed from you", "Nothing to do until she pushes" (2026-12-28, a review
// prep session relaying a colleague's question to the BA: the To-do kept it as a question to the user).
export const NOTHING_FOR_YOU = /\bnothing (?:for you to do|needs you|for you here)\b|\bnothing (?:is |else )?(?:needs? doing|needed|required) (?:from|by|of) you\b|\bnothing (?:for you )?to do (?:until|till|before)\b|\bno action (?:needed|for you)\b|\byou (?:don't|do not) (?:need|have) to do anything\b|\bno need for you to (?:do|reply|answer|send)\b|\bI'd (?:drop|skip) (?:my|the) (?:proposed|draft)|\bwhen (?!you\b|it\b|they\b|that\b|this\b)[a-z]\w+ (?:answers|replies|responds|gets back)\b/i;

/** A reply that still leaves something with the user, though it says nothing (new) needs them. */
export const STILL_YOURS = /\b(?:still )?waiting (?:on|for) your\b|\bstill (?:in|waiting in) your (?:\w+ )?drafts\b|\bsaved in your (?:\w+ )?drafts\b|\bas an? (?:Slack|Gmail|Outlook|e-?mail|mail|LinkedIn) drafts?\b/i;

/** A reply that tells the user the session is finished and can be closed. */
export const FINISHED = /\byou can (?:now |safely )?close (?:this|the) session\b|\b(?:this|the) session (?:can be closed|is (?:safe to close|done))\b|\bsafe to close (?:this|the) session\b/i;

/** The question a reply ends on ("Shall I …?", "… waiting for your go"), '' when it asks nothing. */
export function questionOf(reply) {
  // A Markdown quote block ("> Hi, … could you …?") is a draft or someone's message shown to the user,
  // not a question to them: a session's quoted Slack draft became "asks you" in the To-do and the ui, and stayed
  // after the user sent it, as the question did not say "draft" (2026-12-28).
  const text = String(reply ?? '').replace(/^[ \t]*>.*$/gm, '').trim();
  if (!text) return '';
  // Quoted text and code are not asking anything: a tip to ask "which session has this?" read as a
  // question to the user (2026-12-10).
  const tail = text
    .split(/\n\s*\n/)
    .slice(-2)
    .join(' ')
    // A one-word quote ("go", "yes") is the word to answer with, not quoted speech: it stays.
    .replace(/```[\s\S]*?```|`[^`]*`|\*"[^"\n]*"\*|"[^"\n]*\s[^"\n]*"|“[^”\n]*\s[^”\n]*”/g, ' ')
    // A list item is its own line: "Still waiting for you:" above it is not part of its question.
    .replace(/[ \t]*\n[ \t]*(?=[-*•]\s|\d+[.)]\s)/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n(?![-*•]\s|\d+[.)]\s) ?/g, ' ');
  // A dot inside a word (Next.js, v1.2, e.g.) does not end the sentence: "Have you built … Next.js App
  // Router?" reached the phone as "js App Router?" (2026-12-23).
  // A question someone else asked, reported ("Phuong asked about …: has the care program …?"), is not
  // one to the user (2026-12-11, a false alarm in the ZOD-4455 session).
  // A reply that starts background work and says it will report back is not waiting on the user: its
  // question marks name what the work looks into ("- **Upwork:** do the prices … match the market?",
  // 2026-12-22, the side-income ramp cycle); only an explicit ask below still counts.
  const background = BACKGROUND.test(text);
  const asked = background ? [] : tail.match(/(?:[^.!?\n]|[.!](?=\S))*\?/g)?.filter((q) => !REPORTED.test(q) && !FOR_OTHER.test(q));
  // Several questions at the end ("- **Film 42:** is the voice ok? - **Story 47:** good or boring?"): all of them, as
  // the notice named only the last and the first was never seen (2027-01-01, side-income's voice question).
  if (asked?.length) return asked.slice(-3).map((q) => q.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(Boolean).join(' · ');
  const waits = /[^.!\n]*\b(?:waiting (?:for|on) your (?:go|answer|ok|decision)|shall I|should I|want me to|your call|say ["“']?(?:go|yes|ok)["”']? (?:and I|to (?:start|go ahead|proceed))|give me (?:the|a) go|(?:waiting|wait) for you to (?:press|click|send|review|approve|sign|confirm|run|check|answer|reply|merge)|(?:you still need|it's up to you|only you can) to (?:press|click|send|review|approve|sign|confirm|run|check|answer|reply|merge))\b[^.!\n]*/i.exec(tail);
  if (waits) return waits[0].trim();
  // A request the user has to act on before Claude can go on, anywhere in the reply (a summary often
  // follows it): "Please sign in there … and tell me when you're in.", "If you run `! ./keyhub-login.ps1`,
  // I'll check the pods." (2026-12-14: no question mark, so no notice, and the user did not know it waited).
  // A `! command` for the user to type stands in as RUNCMD<n> (its "!" and dots would split the sentence).
  const commands = [];
  // Quoted text is someone else's words: a reply quoting another session's "If you run `! …`" is not
  // asking (2026-12-14, a false alarm in the session that fixed this very check).
  const all = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/"[^"\n]*"|“[^”\n]*”/g, ' ')
    .replace(/`(![^`]*)`/g, (_, c) => `RUNCMD${commands.push(c) - 1}`)
    .replace(/`[^`]*`/g, ' ')
    .replace(/\s+/g, ' ');
  const request = /[^.!?\n]*\b(?:tell me (?:when|once|if)|let me know (?:when|once|if)|please (?:sign in|log in|confirm|approve|run|type|enter|check|scan|click|answer|reply)|if you (?:run|sign in|log in|confirm|approve)|(?<!\b(?:I'll|I will|I|we|to)\s)(?:type|run) RUNCMD\d+|once you(?:'ve| have)? (?:run|signed in|logged in)|in your (?:\w+ )?drafts\b|\bas an? (?:Slack|Gmail|Outlook|e-?mail|mail|LinkedIn) drafts?\b|\bdrafts?\b[^.!?\n]*\b(?:unsent|not (?:yet )?sent)\b|(?:for|waiting for) you to (?:send|post|paste)\b|(?<!\b(?:I'll|I will|I|we|I'd|to)\s)(?:open|start|unlock|connect|reconnect|turn on|enable|launch|plug in) [^.!?\n]{1,60}? and I'(?:ll|m going to)\b)\b[^.!?\n]*/gi;
  // A draft left in the user's Drafts ("the reply … is still in your Slack Drafts, unsent") waits for them to
  // send it (2026-12-17, the PR #3447 session: no notice).
  // "…; open Chrome and I'll check for replies" is the user's step before Claude can go on (2026-12-16: a
  // project session waited on it, no notice).
  // A draft Claude is still to write ("After that I'll put a short message for Trung and Trang in your Drafts") is
  // nothing for the user yet (2026-12-24, #c917).
  const found = all.match(request)?.filter((r) => !/\b(?:said|says|wrote|asked|asks|told)\b/i.test(r) && !/\b(?:I'll|I will|I'm going to|I am going to|I'd)\s+(?:\w+\s+)?(?:put|save|add|leave|write|draft|place|drop)\b/i.test(r)
      // Another session's draft, reported ("#c917 has since put a reply to Trang in your Slack Drafts, unsent"): that
      // session waits on it, this one does not (2026-12-24, the jirallm session).
      && !/(?:^|\s)#(?=[0-9]*[a-f])[0-9a-f]{4}\b|\b(?:the|that|another|other) session\b/i.test(r));
  return found ? found.at(-1).replace(/RUNCMD(\d+)/g, (_, i) => commands[Number(i)]).trim() : '';
}

/**
 * A pinned project session (`jirallm pin`) works step by step: a turn ending on a "**Next:**" plan waits
 * for the user's "next", even without a question mark (2026-12-15, the "Claude income strategies"
 * session's plans went unnoticed). "Next: <first item>", '' when the reply has no such plan.
 */
export function nextPlanOf(reply) {
  const text = String(reply ?? '').replace(/```[\s\S]*?```/g, ' ');
  // A heading line only ("**Next:**", "## Next steps", "Next: …"), not "Next week I'll …".
  const head = /^[ \t]*(?:#+[ \t]*)?\*{0,2}(?:next(?: up| steps?)?|up next)(?:\*{0,2}[ \t]*:\*{0,2}|\*{0,2}[ \t]*$)[ \t]*(.*)$/gim;
  let last;
  for (let m = head.exec(text); m; m = head.exec(text)) last = m;
  if (!last) return '';
  const rest = `${last[1]}\n${text.slice(last.index + last[0].length)}`;
  const first = rest.split('\n').map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/\*\*/g, '').trim()).find(Boolean);
  return first ? `Next: ${first}` : '';
}

/**
 * A heading that hands the user a step ("**What you need to do:** start a new session …", "Your turn:",
 * "Action needed from you:"), in any session: no question mark and no "please", yet it waits on the user
 * (2026-12-16, the side-income handoff went unnoticed). Its first item or sentence, '' when there is none.
 */
export function userStepOf(reply) {
  const text = String(reply ?? '').replace(/```[\s\S]*?```/g, ' ');
  const head =
    /^[ \t]*(?:#+[ \t]*)?\*{0,2}(?:what you (?:need|have) to do|what (?:I|we) need (?:from you|you to do)|(?:I|we) need from you|over to you|(?:things |steps? )?(?:for you|you need) to do|your (?:turn|part|steps?|to-?dos?|action)|action (?:needed|required)(?: from you)?|needs you)(?: (?:now|next|first|today))?(?:\*{0,2}[ \t]*:\*{0,2}|\*{0,2}[ \t]*$)[ \t]*(.*)$/gim;
  let last;
  for (let m = head.exec(text); m; m = head.exec(text)) last = m;
  if (!last) return '';
  const rest = `${last[1]}\n${text.slice(last.index + last[0].length)}`;
  const first = rest.split('\n').map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').replace(/\*\*/g, '').replace(/`/g, '').trim()).find(Boolean);
  return first ? first.split(/(?<=[.!])\s/)[0].slice(0, 200) : '';
}

/** An exported ticket whose status is not finished (resolved, done, closed, released, ready for release). */
function openTicket(key) {
  try {
    const status = /^status:\s*["']?([^"'\r\n]*)/m.exec(readFileSync(path.join(outputDir, key.toLowerCase(), 'task.md'), 'utf8'))?.[1]?.trim() ?? '';
    return !!status && !/^(?:resolved|done|closed|released|ready for release|cancell?ed)$/i.test(status);
  } catch {
    return false;
  }
}

const sessionsDir = path.join(os.tmpdir(), 'jirallm-sessions');
const SESSION_ID = /^[\w-]{1,100}$/;

/**
 * A session that ends its turn on a question to the user: its `<id>.asks` (for `jirallm asks`, `jirallm ui`,
 * `jirallm resume`, every session's status line) and a toast "#2c22 <title>: asks …" whose "Go to session"
 * brings its terminal up. With many sessions open, the user could not tell which one was waiting for them
 * (2026-12-10). The prompt hook removes `.asks` when the user writes in the session.
 */
function noteQuestion(started = '', pending = []) {
  const id = typeof input.session_id === 'string' && SESSION_ID.test(input.session_id) ? input.session_id : '';
  if (!id || HEADLESS) return;
  const file = path.join(sessionsDir, `${id}.asks`);
  // "You can close this session": triage calls it done (not "in progress"), so Get back to work leaves it
  // out and auto-close closes it; news brings it back. The next answer that does not say so clears it.
  const finished = path.join(sessionsDir, `${id}.finished`);
  try {
    if (FINISHED.test(String(input.last_assistant_message ?? ''))) writeFileSync(finished, new Date().toISOString());
    else rmSync(finished, { force: true });
  } catch {
    // Best effort.
  }
  // A reply that says nothing is needed from the user: a question in it is someone else's, relayed.
  const relayed = NOTHING_FOR_YOU.test(String(input.last_assistant_message ?? '')) && !STILL_YOURS.test(String(input.last_assistant_message ?? ''));
  const question = relayed ? '' :
    questionOf(input.last_assistant_message) || userStepOf(input.last_assistant_message) || (existsSync(path.join(sessionsDir, `${id}.project`)) ? nextPlanOf(input.last_assistant_message) : '');
  // No question this turn: a pending one stays. A turn a change delivery started does not answer it;
  // only the user's own prompt in the session does (the prompt hook removes the file), or a reply that
  // says itself there is nothing for the user (then the banner and the phone reminder go too).
  if (!question) {
    noteQuestion.asked = '';
    // `jirallm pin --every-stop`: a turn the user or a timer started (not a change report) notifies when it
    // ends, a plain toast with its first sentence; nothing waits, so no .asks (2026-12-16, the side-income work).
    // A turn that ends to wait for its own background agent or command is not done: the notice comes once the
    // last of them reported back (that report starts a turn) and the session stops again.
    if (started && !/<summary>Monitor event|\[jirallm delivery/.test(started) && !pending.length && existsSync(path.join(sessionsDir, `${id}.everystop`))) {
      const reply = String(input.last_assistant_message ?? '').replace(/```[\s\S]*?```/g, ' ').replace(/[*_#>`]/g, '').replace(/\s+/g, ' ').trim();
      const first = reply.split(/(?<=[.!?])\s/)[0].slice(0, 160);
      if (first) {
        const title = (shownTitle(sessionsDir, id) || id.slice(0, 8)).replace(/\s+·\s+(#[0-9a-f]{2,4})$/i, '');
        const clean = (s) => s.replace(/["%^&|<>`]/g, '').slice(0, 220);
        jirallmDetached(['notify', clean(`✅ #${id.slice(0, 4)} ${title.slice(0, 50)}: done, ${first}`), '--session', id, '--phone']);
      }
    }
    // The user's own Slack reply came in (a change report "N new replies (all by me)"): a pending "send the
    // draft" step is done. The session said "still in your Slack Drafts, unsent" seconds before the user
    // sent it (2026-12-17, PR #3447), and only a prompt typed in the session cleared such a notice.
    let sent = false;
    try {
      sent = / \(all by me\) in /.test(started) && /\bdrafts?\b|\b(?:send|post|paste)\b/i.test(JSON.parse(readFileSync(file, 'utf8')).text ?? '');
    } catch {
      // Nothing pending.
    }
    const said = String(input.last_assistant_message ?? '');
    // A turn the user's own prompt started and that ends on no question: whatever was pending is answered.
    // A change-report turn ending the same second the user typed "ok" re-wrote its question after the prompt
    // hook had cleared it, and it stayed after the session acted on the "ok" (2026-12-22, #7f15).
    const byUser = !!started.trim() && !/^\s*\[|<task-notification>|<summary>Monitor event|\[jirallm delivery|<cross-session-message|\[SYSTEM NOTIFICATION/.test(started);
    if (!sent && !byUser && (!NOTHING_FOR_YOU.test(said) || STILL_YOURS.test(said))) return;
    try {
      const old = JSON.parse(readFileSync(file, 'utf8'));
      unlinkSync(file);
      const done = (Array.isArray(old.phone) ? old.phone : []).filter((p) => /^\w{1,40}$/.test(p));
      if (done.length) jirallmDetached(['asks', '--done', ...done]);
    } catch {
      // Nothing pending.
    }
    return;
  }
  let before = '';
  let phone = [];
  let open = [];
  try {
    const old = JSON.parse(readFileSync(file, 'utf8'));
    before = old.text ?? '';
    phone = Array.isArray(old.phone) ? old.phone : [];
    open = Array.isArray(old.open) ? old.open : before ? [before] : [];
  } catch {
    // No question pending before.
  }
  // A new question does not settle an older one the user has not answered yet (their prompt removes the file):
  // side-income asked about film 42's voice, then about two other films within minutes, and each notice replaced
  // the one before, so the voice question was gone from the To-do list before the user looked (2027-01-01).
  // The older ones stay listed after the new ones (at most four in all); one asked again is listed once.
  const key = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, 40);
  const asked = question.split(' · ');
  const still = open.filter((q) => key(q) && !asked.some((a) => key(a) === key(q)));
  const items = [...asked, ...still].slice(0, 4);
  const joined = items.join(' · ');
  const short = joined.length > 300 ? `${joined.slice(0, 299)}…` : joined;
  // Claude is blocked here: always a toast (the user may have moved to another terminal right after
  // prompting), once per question; the same question again keeps its time.
  if (before === short) return;
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), text: short, open: items }));
  // A new question replaces the old one: so does its phone reminder in Slack's To-do (Later) list.
  const done = phone.filter((p) => /^\w{1,40}$/.test(p));
  if (done.length) jirallmDetached(['asks', '--done', ...done]);
  const title = (shownTitle(sessionsDir, id) || id.slice(0, 8)).replace(/\s+·\s+(#[0-9a-f]{2,4})$/i, '');
  const tag = `#${id.slice(0, 4)}`;
  const clean = (s) => s.replace(/["%^&|<>`]/g, '').slice(0, 220);
  // --phone: also a Slackbot reminder, so the phone's Slack app shows the question away from the desk.
  jirallmDetached(['notify', clean(`❓ ${tag} ${title.slice(0, 50)}: asks ${short}`), '--session', id, '--phone']);
}

/**
 * A pinned project in its own folder (`jirallm pin --folder`) whose conversation grew past HANDOFF_TOKENS
 * hands off to a fresh session (handoff.ts): every step re-reads the whole conversation, ~977M tokens in two
 * days for the side-income session (2026-12-17). At the end of a turn that waits on nobody, Claude is asked
 * once to bring HANDOFF.md up to date; the stop after that, with HANDOFF.md newer than the ask, runs
 * `jirallm handoff`. JIRALLM_HANDOFF_TOKENS sets the size (0: never).
 */
const HANDOFF_TOKENS = Number(process.env.JIRALLM_HANDOFF_TOKENS ?? 110_000);
/**
 * Past this size `jirallm handoff:keep` no longer holds the ask (2027-01-02 audit): the side project chose to
 * stay eight times in one day and ran 658 of 764 turns above 150k tokens, up to 367k, each re-reading all of it.
 * 63% of its main turns in 16 Dec-2 Jan were above 150k; a fresh session costs ~0.3M units to start.
 */
export const KEEP_MAX_TOKENS = Math.max(HANDOFF_TOKENS, 180_000);
const HANDOFF_RETRY_MS = 2 * 3600_000;

/**
 * Whether overdrive (`jirallm pin --overdrive`) is on for this folder: then saving tokens is not the aim, and a
 * handoff only costs a quiet gap and the session's timers; Claude Code's own compaction carries the session on
 * (2026-12-24 night: side-income handed off every 15-25 minutes while the user wanted the week used up).
 */
export function overdriveOn(cwd, file = path.join(os.homedir(), '.config', 'jirallm', 'budgets.json'), now = Date.now()) {
  try {
    const o = JSON.parse(readFileSync(file, 'utf8')).overdrive;
    if (!o || !(now < Date.parse(o.until))) return false;
    if (!Array.isArray(o.folders)) return true;
    const key = path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-').toLowerCase();
    return o.folders.includes(key);
  } catch {
    return false;
  }
}

/** The context of the last model call: what the next one re-reads. */
export function contextTokens(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const u = entries[i]?.type === 'assistant' ? entries[i].message?.usage : undefined;
    if (u) return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  }
  return 0;
}

/** The project folder the session runs in, or '' (a pinned session in the workspace has no HANDOFF.md of its own). */
function projectCwd() {
  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  return cwd && existsSync(path.join(cwd, '.jirallm-project')) ? cwd : '';
}

const HANDOFF_NOTE = /^HANDOFF[\w.-]*\.md$/;

/**
 * The project's handoff note: HANDOFF.md, unless the session keeps its own (HANDOFF-bike.md). Two projects
 * pinned in one folder each have one; the bike sale's new session was told to read HANDOFF.md, the other
 * project's, and took over both (2026-12-21). Kept in <id>.note once known; else the note this session last
 * wrote (Write/Edit/a shell command naming it), else the one it named most.
 */
function noteOf(id, entries) {
  try {
    const saved = readFileSync(path.join(sessionsDir, `${id}.note`), 'utf8').trim();
    if (HANDOFF_NOTE.test(saved)) return saved;
  } catch {
    // Not known yet.
  }
  let written = '';
  const named = new Map();
  for (const e of entries ?? []) {
    for (const c of e?.type === 'assistant' && Array.isArray(e.message?.content) ? e.message.content : []) {
      if (c?.type !== 'tool_use') continue;
      const text = JSON.stringify(c.input ?? {});
      for (const m of text.matchAll(/HANDOFF[\w.-]*\.md/g)) named.set(m[0], (named.get(m[0]) ?? 0) + 1);
      const file = typeof c.input?.file_path === 'string' ? path.basename(c.input.file_path) : '';
      if ((c.name === 'Write' || c.name === 'Edit') && HANDOFF_NOTE.test(file)) written = file;
      else if (/sed -i|>\s*HANDOFF|writeFileSync/.test(text)) written = [...text.matchAll(/HANDOFF[\w.-]*\.md/g)].at(-1)?.[0] ?? written;
    }
  }
  const most = [...named.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const note = written || most || 'HANDOFF.md';
  return HANDOFF_NOTE.test(note) ? note : 'HANDOFF.md';
}

/**
 * The session chose to stay and let Claude Code's compaction carry it on (`jirallm handoff:keep` writes
 * `<id>.keep` with an end time): no handoff ask until then. The user wanted the session to pick its mode
 * itself (2026-12-30): a fresh session suits a long project, compaction a task close to done.
 */
export function keptUntil(id, dir = sessionsDir, now = Date.now()) {
  try {
    return now < Date.parse(readFileSync(path.join(dir, `${id}.keep`), 'utf8').trim());
  } catch {
    return false;
  }
}

/** Second stop: the handoff note written since the ask → the new session starts. True when it did. */
function handoffDue(id) {
  const ask = path.join(sessionsDir, `${id}.handoff`);
  const cwd = projectCwd();
  if (!id || !cwd || !existsSync(ask)) return false;
  if (keptUntil(id)) {
    rmSync(ask, { force: true });
    return false;
  }
  try {
    const asked = Date.parse(readFileSync(ask, 'utf8'));
    const note = noteOf(id);
    if (!(statSync(path.join(cwd, note)).mtimeMs > asked)) return false;
    // Kept until the new session is started: the detached command can be lost (2026-12-29: it ran in the second
    // `jirallm upgrade` replaced the CLI, and the project stood still, its timers deleted). The watch retries.
    writeFileSync(path.join(sessionsDir, `${id}.handoffdue`), JSON.stringify({ at: new Date().toISOString(), cwd, note }));
    rmSync(ask, { force: true });
    jirallmDetached(['handoff', id, '--cwd', cwd, '--note', note]);
    return true;
  } catch {
    return false;
  }
}

/** First stop: the ask, as a stop-hook block (Claude goes on to write the note). True when it asked. */
function askHandoff(id, entries, pending) {
  if (!id || !(HANDOFF_TOKENS > 0) || noteQuestion.asked !== '' || pending.length) return false;
  if (!existsSync(path.join(sessionsDir, `${id}.project`)) || existsSync(path.join(sessionsDir, `${id}.handedoff`))) return false;
  const cwd = projectCwd();
  const tokens = contextTokens(entries);
  const tooBig = tokens >= KEEP_MAX_TOKENS;
  if (!cwd || tokens < HANDOFF_TOKENS || overdriveOn(cwd) || (!tooBig && keptUntil(id))) return false;
  // Too big to stay: the keep ends here, so handoffDue does not drop the ask again.
  if (tooBig) rmSync(path.join(sessionsDir, `${id}.keep`), { force: true });
  const ask = path.join(sessionsDir, `${id}.handoff`);
  try {
    if (Date.now() - Date.parse(readFileSync(ask, 'utf8')) < HANDOFF_RETRY_MS) return false;
  } catch {
    // Not asked yet.
  }
  writeFileSync(ask, new Date().toISOString());
  const note = noteOf(id, entries);
  writeFileSync(path.join(sessionsDir, `${id}.note`), note);
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        (tooBig
          ? `jirallm: this conversation is ~${Math.round(tokens / 1000)}k tokens, past the ${Math.round(KEEP_MAX_TOKENS / 1000)}k where staying is still offered, and every step re-reads all of it: hand off now (A). `
          : `jirallm: this conversation is ~${Math.round(tokens / 1000)}k tokens and every step re-reads all of it. Choose how to go on, yourself (do not ask the user): ` +
            'A) a fresh session, best for work that goes on for hours or days: a written note carries state without the drift of compacting again and again. ' +
            `B) stay here only to finish the task at hand, when it depends on live context a note would lose (a half-done edit, a browser page you are driving, a running process you watch): run \`jirallm handoff:keep\` (\`--for <hours>\`, default 1), say in one line why, and carry on; past ~${Math.round(KEEP_MAX_TOKENS / 1000)}k tokens the keep ends and the handoff is asked regardless. `) +
        `For A: bring ${note} in ${cwd} up to date (this project's handoff note; another HANDOFF*.md there belongs to another project: leave it alone) so a new session can carry on without this conversation: the goal, the user's rules and decisions (their words where it matters), ` +
        'the current state, what is in flight or waiting on someone, and the next steps. Drop history the next session does not need; keep it under ~3,000 words. ' +
        'List in it every timer this session runs (CronCreate jobs, /loop, ScheduleWakeup): prompt and schedule, so the new session sets them up again. ' +
        'Write it with one Write or Edit, then delete those timers here (CronDelete each job; stop a /loop), so they do not run twice should this session stay open. ' +
        'End your turn with one line saying the handoff note is ready. jirallm then starts the new session and closes this one. ' +
        'For A, do not start new work in this turn.',
    })
  );
  return true;
}

try {
  if (!existsSync(outputDir) || typeof input.transcript_path !== 'string' || !existsSync(input.transcript_path)) process.exit(0);
  ackDeliveries(input.session_id, input.transcript_path, input.last_assistant_message);
  const sid = typeof input.session_id === 'string' && SESSION_ID.test(input.session_id) ? input.session_id : '';
  if (handoffDue(sid)) process.exit(0);
  if (input.stop_hook_active) process.exit(0);
  const entries = tailEntries(input.transcript_path);
  let from = entries.length - 1;
  while (from >= 0 && !isUserPrompt(entries[from])) from--;
  try {
    const start = entries[from]?.message?.content;
    const pending = backgroundPending(entries.slice(Math.max(0, entries.findLastIndex((e) => isUserPrompt(e) && !/^\s*<task-notification>/.test(textOf(e))))));
    noteQuestion.asked = undefined;
    noteQuestion(from < 0 ? '' : typeof start === 'string' ? start : (start ?? []).filter((c) => c.type === 'text').map((c) => c.text).join(' ') || ' ', pending);
    if (askHandoff(sid, entries, pending)) process.exit(0);
  } catch {
    // A notice is a bonus.
  }
  const commands = entries
    .slice(from + 1)
    .filter((e) => e.type === 'assistant' && Array.isArray(e.message?.content))
    .flatMap((e) => e.message.content)
    .filter((c) => c.type === 'tool_use' && typeof c.input?.command === 'string')
    .map((c) => c.input.command);
  if (!commands.length || commands.some((c) => NOTE.test(c))) process.exit(0);
  const did = [...new Set(TRIGGERS.filter(([re]) => commands.some((c) => re.test(c))).map(([, what]) => what))];
  if (!did.length) process.exit(0);

  const id = typeof input.session_id === 'string' && /^[\w-]{1,100}$/.test(input.session_id) ? input.session_id : '';
  const keysFile = path.join(os.tmpdir(), 'jirallm-sessions', `${id}.keys`);
  // The tickets the turn's commands worked on, not every key its answer names: a jirallm session that listed
  // other sessions' tickets was asked to note them after each release push (2026-12-16).
  const text = commands.join('\n');
  let keys = [...new Set(text.match(ISSUE_KEY) ?? [])].filter((k) => existsSync(path.join(outputDir, k.toLowerCase())));
  // The session's own tickets only stand in while they are exported and not finished: a session that once
  // worked on a ticket long resolved was asked about it after every unrelated push (2026-12-15, ZOD-2999 in
  // the jirallm-tooling session).
  if (!keys.length && id && existsSync(keysFile)) keys = readFileSync(keysFile, 'utf8').split('\n').filter((k) => k && openTicket(k));
  if (!keys.length) process.exit(0);
  const target = keys.length ? keys.slice(0, 3).join(', ') : 'the ticket';

  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'Stop',
        additionalContext:
          `jirallm: this turn ${did.join(', ')}. If it settled anything worth keeping about ${target} that is not in Jira, git or its notes ` +
          '(review points settled or not to re-raise, decisions and who made them, deploy env, what it waits on), save one line per fact with ' +
          '`jirallm note <KEY> "<text>"` from the workspace root. If there is nothing to keep, end with no further reply.',
      },
    })
  );
} catch {
  // A reminder is a bonus; never block the stop on an error.
}
