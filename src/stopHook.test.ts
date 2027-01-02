import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/** Runs hooks/stop.mjs in a scratch workspace (no real CLI on PATH: the toast call fails quietly). */
function run(reply: string, opener: string, pending?: string, pinned = false, entrypoint = 'cli') {
  const root = mkdtempSync(path.join(tmpdir(), 'jl-stop-'));
  const project = path.join(root, 'project');
  const temp = path.join(root, 'temp');
  const sessions = path.join(temp, 'jirallm-sessions');
  mkdirSync(path.join(project, 'jira-export'), { recursive: true });
  mkdirSync(sessions, { recursive: true });
  if (pending) writeFileSync(path.join(sessions, 's1.asks'), JSON.stringify({ at: '2026-12-11T09:35:03Z', text: pending }));
  if (pinned) writeFileSync(path.join(sessions, 's1.project'), 'x');
  const transcript = path.join(root, 't.jsonl');
  writeFileSync(transcript, [{ type: 'user', message: { content: opener } }, { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }].map((e) => JSON.stringify(e)).join('\n') + '\n');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), TEMP: temp, TMP: temp, TMPDIR: temp, CLAUDE_PROJECT_DIR: project, PATH: temp, CLAUDE_CODE_ENTRYPOINT: entrypoint };
  spawnSync(process.execPath, ['hooks/stop.mjs'], { env, input: JSON.stringify({ session_id: 's1', transcript_path: transcript, last_assistant_message: reply }), encoding: 'utf8', timeout: 20000 });
  const asks = path.join(sessions, 's1.asks');
  return existsSync(asks) ? (JSON.parse(readFileSync(asks, 'utf8')) as { text: string }).text : undefined;
}

describe('stop hook: a session waiting on the user', () => {
  it('a question relayed in a reply that says nothing is needed from the user is not theirs; such a reply settles a pending one', () => {
    const relay = 'Sam answered: she will fix it.\n\n- **New question from Sam to Alex:** does the unclaimed phase get coach B, or is B dropped?\n\nNothing needs doing from you now.';
    expect(run(relay, 'go')).toBeUndefined();
    expect(run('Alex answered, so nothing is needed from you.', '<task-notification> x', 'Does the phase get coach B?')).toBeUndefined();
    expect(run('Sam agreed. Nothing to do until she pushes the fix.', '<task-notification> x', 'Does the phase get coach B?')).toBeUndefined();
  });

  it('a headless run (claude -p) asks nothing: no terminal to answer in', () => {
    const reply = 'No job passed your filters. Shall I widen the price range?';
    expect(run(reply, 'go', undefined, true)).toMatch(/Shall I/);
    expect(run(reply, 'go', undefined, true, 'sdk-cli')).toBeUndefined();
  });

  it('a quoted draft is not a question to the user; the draft waiting in Drafts is', () => {
    const reply = 'The message is in your Slack Drafts, in your direct message with Sam. **Nothing has been sent**.\n\n> Hi Sam, I think the check can never fire. Could you keep the last real timestamp separately and use that instead? The rest can wait.\n\nTry to send it before the other change merges.';
    const asks = run(reply, 'go');
    expect(asks).toMatch(/in your Slack Drafts/);
    expect(asks).not.toMatch(/Could you keep/);
  });

  it('names every question a reply ends on, and keeps an unanswered older one', () => {
    const two = 'Round 2 is rendering.\n\nStill waiting for you:\n- **Film 42:** are the voice and music ok?\n- **Story 47:** good or boring?';
    expect(run(two, 'go')).toBe('**Film 42:** are the voice and music ok? · **Story 47:** good or boring?');
    expect(run('Which opening do you want: 1, 2 or 3?', '<task-notification> x', 'Are the voice and music in film 42 ok?')).toBe('Which opening do you want: 1, 2 or 3? · Are the voice and music in film 42 ok?');
    // Asked again: listed once.
    expect(run('Are the voice and music in film 42 ok?', 'go', 'Are the voice and music in film 42 ok?')).toBe('Are the voice and music in film 42 ok?');
  });

  it('keeps a question whole across a dot inside a word', () => {
    expect(run('No Next.js on your CV.\n\nHave you built a real project with the Next.js App Router?', 'go')).toBe('Have you built a real project with the Next.js App Router?');
  });

  it('background research that will report back is not a question, an explicit ask still is', () => {
    const reply = 'Two research checks are running in the background, both read-only:\n\n- **Fiverr:** can a seller in Vietnam get paid out?\n- **Upwork:** do the prices in the three small listing drafts match the market?\n\nI\'ll report when they\'re done.';
    expect(run(reply, 'Read the ramp-cycle skill and follow it.')).toBeUndefined();
    expect(run('The check is running in the background. Shall I also draft the Fiverr gig?', 'go')).toMatch(/Shall I/);
  });

  it("a turn the user's own prompt started that ends without a question clears the pending one", () => {
    expect(run('The re-review is posted on PR #3663 as a comment review.', 'ok', 'Shall I post the re-review?')).toBeUndefined();
    // A change report turn does not answer it.
    expect(run('CI is green.', '<task-notification> <summary>Monitor event: "jirallm changes"</summary>', 'Shall I post the re-review?')).toBe('Shall I post the re-review?');
  });

  it('a reply saying the session can be closed marks it finished', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'jl-stop-'));
    const temp = path.join(root, 'temp');
    const sessions = path.join(temp, 'jirallm-sessions');
    mkdirSync(path.join(root, 'project', 'jira-export'), { recursive: true });
    mkdirSync(sessions, { recursive: true });
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), TEMP: temp, TMP: temp, TMPDIR: temp, CLAUDE_PROJECT_DIR: path.join(root, 'project'), PATH: temp };
    const transcript = path.join(root, 't.jsonl');
    writeFileSync(transcript, JSON.stringify({ type: 'user', message: { content: 'x' } }) + '\n');
    const stop = (reply: string) => spawnSync(process.execPath, ['hooks/stop.mjs'], { env, input: JSON.stringify({ session_id: 's1', transcript_path: transcript, last_assistant_message: reply }), encoding: 'utf8', timeout: 20000 });
    stop("Your reply already lends Feature8 to Linh.\n\nYou can close this session. If Linh writes in the thread again, it will open again.");
    expect(existsSync(path.join(sessions, 's1.finished'))).toBe(true);
    stop('Deployed to Feature8; CI is running.');
    expect(existsSync(path.join(sessions, 's1.finished'))).toBe(false);
  });

  it('after a push, reminds to note only an open ticket of the session', () => {
    const remind = (status: string, reply = 'Released.', ownKeys = true) => {
      const root = mkdtempSync(path.join(tmpdir(), 'jl-stop-'));
      const project = path.join(root, 'project');
      const temp = path.join(root, 'temp');
      const sessions = path.join(temp, 'jirallm-sessions');
      mkdirSync(path.join(project, 'jira-export', 'zod-1'), { recursive: true });
      writeFileSync(path.join(project, 'jira-export', 'zod-1', 'task.md'), `---\nkey: ZOD-1\nstatus: "${status}"\n---\n`);
      mkdirSync(sessions, { recursive: true });
      if (ownKeys) writeFileSync(path.join(sessions, 's1.keys'), 'ZOD-1\n');
      const transcript = path.join(root, 't.jsonl');
      writeFileSync(
        transcript,
        [{ type: 'user', message: { content: 'release it' } }, { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git push origin main' } }] } }]
          .map((e) => JSON.stringify(e))
          .join('\n') + '\n'
      );
      const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), TEMP: temp, TMP: temp, TMPDIR: temp, CLAUDE_PROJECT_DIR: project, PATH: temp };
      return spawnSync(process.execPath, ['hooks/stop.mjs'], { env, input: JSON.stringify({ session_id: 's1', transcript_path: transcript, last_assistant_message: reply }), encoding: 'utf8', timeout: 20000 }).stdout;
    };
    expect(remind('In Progress')).toContain('about ZOD-1');
    expect(remind('Resolved')).toBe('');
    // A key the answer only names (another session's ticket) is not what the push worked on.
    expect(remind('In Progress', 'Released. ZOD-1 (#5b79) is the one that needs you.', false)).toBe('');
  });

  it('a step for the user before Claude goes on ("open Chrome and I\'ll check") waits for them', () => {
    expect(run("Nothing here needs you. I couldn't do this morning's Gmail check because the Chrome extension isn't connected; open Chrome and I'll check for replies and bounces.", 'go'))
      .toBe("I couldn't do this morning's Gmail check because the Chrome extension isn't connected; open Chrome and I'll check for replies and bounces");
    expect(run("Done. I'll open Chrome and I'll check the replies tomorrow.", 'go')).toBeUndefined();
  });

  it('a draft left in the user\'s Drafts waits for them to send it', () => {
    // 2026-12-17, the PR #3447 session: no notice.
    expect(run('CI on PR #3447 has passed on the rebuilt commit. The branch is live on Feature5, and the reply to Trang and Linh is still in your Slack Drafts, unsent.', 'x'))
      .toBe('The branch is live on Feature5, and the reply to Trang and Linh is still in your Slack Drafts, unsent');
    // 2026-12-18, #122e: "saved … as a Slack draft" is the same step for the user; a draft PR is not.
    expect(run("I reverted the bot's commit on #3447, answered its point on the PR, and saved the reply to Linh as a Slack draft.\n\n- **Slack:** the draft is \"x\". Nothing was sent.", 'x'))
      .toBe("I reverted the bot's commit on #3447, answered its point on the PR, and saved the reply to Linh as a Slack draft");
    expect(run('I opened it as a draft PR, CI is running.', 'x')).toBeUndefined();
    expect(run('Deployed. The Gmail draft is ready for you to send.', 'x')).toBe('The Gmail draft is ready for you to send');
    expect(run('Posted the reply in the thread; nothing is left in drafts.', 'x')).toBeUndefined();
  });

  it('in a pinned project, a turn ending on a Next plan waits for the go', () => {
    const reply = 'The simulator is live.\n\n**Next:**\n- Interactive simulators for the duplicate-message article.\n- Vietnamese versions for Viblo.';
    expect(run(reply, 'next', undefined, true)).toBe('Next: Interactive simulators for the duplicate-message article.');
    expect(run(reply, 'next')).toBeUndefined();
    expect(run('Next week I will look at the numbers.', 'next', undefined, true)).toBeUndefined();
  });

  it('a "What you need to do" heading hands the user a step, in any session', () => {
    const reply =
      "I've stopped working in this session and handed the work over.\n\nDone since your last message:\n- **Photo:** in all 10 author boxes.\n\n" +
      '**What you need to do:** start a new Claude Code session in `C:\\side-income` and tell it to read `HANDOFF.md`. Two timers would have run twice, so I cancelled them:\n- today at 15:15: check the emails.';
    expect(run(reply, 'x')).toBe('start a new Claude Code session in C:\\side-income and tell it to read HANDOFF.md.');
    expect(run('Built and pushed.\n\n## Your turn\n1. Send the two drafts in Gmail.\n2. Then say go.', 'x')).toBe('Send the two drafts in Gmail.');
    expect(run('I listed what you need to do in the README, nothing waits on you now.', 'x')).toBeUndefined();
    // 2026-12-16: the regressie session waited on an AWS login, no notice.
    expect(run("The regressie run crashed.\n\nWhat I need from you: refresh the AWS test login. Type `! ./keyhub-login.ps1` here and pick zd-test. After that I'll read the regressie pods.", 'x'))
      .toBe('Type ! ./keyhub-login.ps1 here and pick zd-test');
    expect(run('The regressie run crashed.\n\nWhat I need from you: refresh the AWS test login. After that I\'ll read the pods.', 'x')).toBe('refresh the AWS test login.');
    expect(run('The AWS login expired. Type `! ./keyhub-login.ps1` here and pick zd-test, then I can read the pods.', 'x')).toBe(
      'Type ! ./keyhub-login.ps1 here and pick zd-test, then I can read the pods',
    );
  });

  it('records the question its answer ends on', () => {
    expect(run('CI is green.\n\nThe F2 fix is ready. Shall I commit, push and open the PR?', '<task-notification>x</task-notification>')).toBe('Shall I commit, push and open the PR?');
    expect(run('Done. Still waiting for your go on the reproduction test.', 'go on')).toBe('Still waiting for your go on the reproduction test');
    expect(run("The sign-in page is open in the Chrome tab. Please sign in there with your Gmail and tell me when you're in.\n\nOnce you're in, I'll upload your CV.", 'yes'))
      .toBe("Please sign in there with your Gmail and tell me when you're in");
    // A request followed by a summary, with the command to run as a `! …` snippet.
    expect(run("The build passed, but the AWS login expired.\n\nIf you run `! ./keyhub-login.ps1` (profile zd-test), I'll check the pods.\n\nStill around:\n- the worktree C:\\w\\wt-1;\n\nI'll leave both until the PR is merged.", 'deploy'))
      .toBe("If you run ! ./keyhub-login.ps1 (profile zd-test), I'll check the pods");
    expect(run('The plan:\n\n1. demo repo\n2. the others\n\nSay "go" and I\'ll start on the demo repo, then the others in that order.', 'plan it'))
      .toContain('Say "go" and I\'ll start on the demo repo, then the others in that order');
    expect(run('Done: 4 drafts.\n\nNext, in the order we agreed: the profile text, the article, then 5 more drafts. Your 4 existing Gmail drafts are still waiting for you to press Send, ideally 14:00–16:00 VN time.', 'go'))
      .toBe('Your 4 existing Gmail drafts are still waiting for you to press Send, ideally 14:00–16:00 VN time');
  });

  it('records nothing for an answer that asks nothing', () => {
    expect(run('Pushed and replied to Trang.', 'push it')).toBeUndefined();
    expect(run("I'd say yes, it is correct: only three had news.", 'is it right')).toBeUndefined();
    expect(run('Fixed.\n\nNext time, ask *"which session has this?"* with a link, or run `jirallm who x?`.', 'fix it')).toBeUndefined();
    // Another session's request, quoted, and a `! command` only mentioned: not asking.
    expect(run('It said: "If you run `! ./keyhub-login.ps1` (profile zd-test), I\'ll check the pods". Run that command in that session and it goes on.\n\nAny `! command` now counts as asking you.', 'why no notice')).toBeUndefined();
    // Someone else's question, reported: not one to the user.
    expect(run('Phuong asked about the second point in the ZOD-4385 thread: has the care program always been sent along to the bundle overview?', '<task-notification>x</task-notification>')).toBeUndefined();
  });

  it('settles a pending question when a later answer says there is nothing for the user', () => {
    expect(run('That is the analysis for Linh, so nothing for you to do.', '<task-notification>x</task-notification>', 'Shall I reply?')).toBeUndefined();
    expect(run('CI is still running.', '<task-notification>x</task-notification>', 'Shall I reply?')).toBe('Shall I reply?');
    expect(run('Thijs pinged Mathijs, the right person. I\'d drop my proposed reply to Mark. I\'ll wait for Mathijs.', '<task-notification>x</task-notification>', 'Shall I reply?')).toBeUndefined();
    expect(run('Mathijs confirmed it. You don\'t need to do anything for now.', '<task-notification>x</task-notification>', 'Shall I reply?')).toBeUndefined();
    // 2026-12-18, #122e: "nothing else" and "still waiting on your answer" leave the pending one in place.
    const draft = 'The comment is fixed and pushed to PR #3447, and the reply to Linh is saved in your Slack Drafts';
    expect(run("I saved the fix to the ticket notes. Nothing else needs you. #3447 stays unmerged.", '[Your previous response had no visible output. Please continue and produce a user-visible response.]', draft)).toBe(draft);
    expect(run('Nothing needs you: Linh only reacted. The comment fix is still waiting on your answer.', '<task-notification>x</task-notification>', 'Shall I fix it?')).toBeTruthy();
  });

  it('settles a pending "send the draft" step when the user\'s own Slack reply comes in', () => {
    const draft = 'the reply to Trang and Linh is still in your Slack Drafts, unsent';
    const own = '<task-notification><event>[jirallm delivery #4 · monitor 14:11] slack/c1-1: 1 new reply (all by me) in "x" — new: Hung: "done"</event></task-notification>';
    const other = '<task-notification><event>[jirallm delivery #5 · monitor 14:12] slack/c1-1: 1 new reply in "x" — new: Linh: "ok"</event></task-notification>';
    expect(run('Your reply is in the thread.', own, draft)).toBeUndefined();
    expect(run('Linh said ok.', other, draft)).toBe(draft);
    // Another kind of step stays: the user's Slack reply does not sign them in.
    expect(run('Your reply is in the thread.', own, 'Type ! ./keyhub-login.ps1 here')).toBe('Type ! ./keyhub-login.ps1 here');
  });
});

describe('stop hook: jirallm pin --every-stop', () => {
  /** The notify call a stop makes, captured by a fake jirallm on PATH; '' when none. */
  function notified(reply: string, opener: string, everyStop: boolean, before: object[] = []): string {
    const root = mkdtempSync(path.join(tmpdir(), 'jl-stop-'));
    const project = path.join(root, 'project');
    const temp = path.join(root, 'temp');
    const sessions = path.join(temp, 'jirallm-sessions');
    const bin = path.join(root, 'bin');
    mkdirSync(path.join(project, 'jira-export'), { recursive: true });
    mkdirSync(sessions, { recursive: true });
    mkdirSync(bin, { recursive: true });
    const out = path.join(root, 'notified.txt');
    if (process.platform === 'win32') writeFileSync(path.join(bin, 'jirallm.cmd'), `@echo %* > "${out}"\r\n`);
    else writeFileSync(path.join(bin, 'jirallm'), `#!/bin/sh\necho "$@" > "${out}"\n`, { mode: 0o755 });
    if (everyStop) writeFileSync(path.join(sessions, 's1.everystop'), 'x');
    const transcript = path.join(root, 't.jsonl');
    writeFileSync(transcript, [{ type: 'user', message: { content: opener } }, ...before, { type: 'assistant', message: { content: [{ type: 'text', text: reply }] } }].map((e) => JSON.stringify(e)).join('\n') + '\n');
    const sys = process.env.SystemRoot ? `${path.join(process.env.SystemRoot, 'System32')}${path.delimiter}` : '/bin:/usr/bin:';
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH')), TEMP: temp, TMP: temp, TMPDIR: temp, CLAUDE_PROJECT_DIR: project, PATH: `${bin}${path.delimiter}${sys}` };
    spawnSync(process.execPath, ['hooks/stop.mjs'], { env, input: JSON.stringify({ session_id: 's1', transcript_path: transcript, last_assistant_message: reply }), encoding: 'utf8', timeout: 20000 });
    for (let i = 0; i < 15 && !existsSync(out); i++) spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},100)']);
    return existsSync(out) ? readFileSync(out, 'utf8') : '';
  }

  it('notifies when a turn the user started ends, even without a question', () => {
    expect(notified('Posted the article. The link is in README.', 'post it', true)).toMatch(/notify .*done, Posted the article\..*--phone/);
  }, 30_000);

  it('stays quiet for a change report turn, and for a session without the mark', () => {
    expect(notified('Nothing new in the feed.', '<task-notification><summary>Monitor event: "jirallm changes"</summary><event>[jirallm delivery #3 · monitor 15:59] x</event></task-notification>', true)).toBe('');
    expect(notified('Posted the article.', 'post it', false)).toBe('');
  }, 60_000);

  // Started this turn: an agent and a background command that have not reported back.
  const launched = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: {} }, { type: 'tool_use', id: 't2', name: 'Bash', input: { run_in_background: true } }, { type: 'tool_use', id: 't3', name: 'Monitor', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: a1b2 (internal ID)' }] }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'Command running in background with ID: bx9. Output is being written to: x' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', content: 'Monitor started with ID: bm1' }] } },
  ];
  const done = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>Background command done</summary>\n</task-notification>`;

  it('waits while a background agent or command it started is still running', () => {
    expect(notified('Two agents are drafting the posts; I will report when they finish.', 'draft the posts', true, launched.slice(0, 3))).toBe('');
  }, 60_000);

  it('notifies once the last background task reported back and the session stopped again', () => {
    const agentDone = { type: 'user', message: { content: done('a1b2') } };
    expect(notified('Both drafts are in drafts/.', done('bx9'), true, [...launched, agentDone])).toMatch(/done, Both drafts are in drafts\//);
    // Reports absorbed mid-turn are written as a queue-operation or a queued_command attachment.
    const absorbed = [
      { type: 'queue-operation', operation: 'remove', content: done('bx9') },
      { type: 'attachment', attachment: { type: 'queued_command', prompt: done('a1b2'), commandMode: 'task-notification' } },
    ];
    expect(notified('Published both posts.', 'publish them', true, [...launched, ...absorbed])).toMatch(/done, Published both posts\./);
  }, 30_000);
});

describe('stop hook: a pinned project hands off to a fresh session', () => {
  function setup() {
    const root = mkdtempSync(path.join(tmpdir(), 'jl-handoff-'));
    const ws = path.join(root, 'ws');
    const folder = path.join(root, 'side');
    const temp = path.join(root, 'temp');
    const sessions = path.join(temp, 'jirallm-sessions');
    const bin = path.join(root, 'bin');
    for (const d of [path.join(ws, 'jira-export'), folder, sessions, bin]) mkdirSync(d, { recursive: true });
    writeFileSync(path.join(folder, '.jirallm-project'), JSON.stringify({ workspace: ws }));
    writeFileSync(path.join(folder, 'HANDOFF.md'), 'old note');
    utimesSync(path.join(folder, 'HANDOFF.md'), new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
    writeFileSync(path.join(sessions, 's1.project'), 'x');
    const out = path.join(root, 'called.txt');
    if (process.platform === 'win32') writeFileSync(path.join(bin, 'jirallm.cmd'), `@echo %* >> "${out}"\r\n`);
    else writeFileSync(path.join(bin, 'jirallm'), `#!/bin/sh\necho "$@" >> "${out}"\n`, { mode: 0o755 });
    const sys = process.env.SystemRoot ? `${path.join(process.env.SystemRoot, 'System32')}${path.delimiter}` : '/bin:/usr/bin:';
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH' && k !== 'JIRALLM_HANDOFF_TOKENS')), TEMP: temp, TMP: temp, TMPDIR: temp, HOME: root, USERPROFILE: root, CLAUDE_PROJECT_DIR: ws, PATH: `${bin}${path.delimiter}${sys}` };
    const stop = (reply: string, tokens: number, active = false) => {
      const transcript = path.join(root, 't.jsonl');
      writeFileSync(transcript, [{ type: 'user', message: { content: 'go on' } }, { type: 'assistant', message: { content: [{ type: 'text', text: reply }], usage: { input_tokens: 2, cache_read_input_tokens: tokens, cache_creation_input_tokens: 0 } } }].map((e) => JSON.stringify(e)).join('\n') + '\n');
      return spawnSync(process.execPath, ['hooks/stop.mjs'], { env, input: JSON.stringify({ session_id: 's1', transcript_path: transcript, cwd: folder, last_assistant_message: reply, stop_hook_active: active }), encoding: 'utf8', timeout: 20000 }).stdout;
    };
    const called = () => {
      for (let i = 0; i < 15 && !existsSync(out); i++) spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},100)']);
      return existsSync(out) ? readFileSync(out, 'utf8') : '';
    };
    return { root, folder, sessions, stop, called };
  }

  it('asks for the handoff note past the size, then starts the new session once HANDOFF.md is written', () => {
    const { folder, sessions, stop, called } = setup();
    const asked = JSON.parse(stop('Published the article.', 180_000));
    expect(asked.decision).toBe('block');
    expect(asked.reason).toMatch(/~180k tokens.*HANDOFF\.md/);
    // Asked once: the next stop does not ask again.
    expect(stop('Published the article.', 181_000)).toBe('');
    // The continuation stop (stop_hook_active) before the note is written: nothing yet.
    expect(stop('Working on it.', 182_000, true)).toBe('');
    writeFileSync(path.join(folder, 'HANDOFF.md'), 'new note');
    stop('The handoff note is ready.', 183_000, true);
    expect(called()).toMatch(/handoff s1 --cwd .*side/);
    expect(existsSync(path.join(sessions, 's1.handoff'))).toBe(false);
    // The request stays until the new session starts: the watch retries a lost one.
    expect(JSON.parse(readFileSync(path.join(sessions, 's1.handoffdue'), 'utf8'))).toMatchObject({ cwd: folder, note: 'HANDOFF.md' });
  }, 90_000);

  it('does not ask below the size, while it asks the user something, or outside a project folder', () => {
    const { sessions, stop } = setup();
    expect(stop('Published the article.', 90_000)).toBe('');
    expect(stop('Shall I post it on Reddit too?', 180_000)).toBe('');
    rmSync(path.join(sessions, 's1.project'));
    expect(stop('Published the article.', 180_000)).toBe('');
  }, 90_000);

  it('lets the session choose: after handoff:keep it is not asked, and a note it writes starts nothing', () => {
    const { folder, sessions, stop, called } = setup();
    expect(stop('Published the article.', 100_000)).toBe('');
    expect(JSON.parse(stop('Published the article.', 150_000)).reason).toMatch(/Choose how to go on.*handoff:keep/);
    writeFileSync(path.join(sessions, 's1.keep'), new Date(Date.now() + 3600_000).toISOString());
    writeFileSync(path.join(folder, 'HANDOFF.md'), 'edited for another reason');
    expect(stop('Kept going.', 160_000, true)).toBe('');
    expect(called()).toBe('');
    expect(existsSync(path.join(sessions, 's1.handoff'))).toBe(false);
    expect(stop('Published another.', 170_000)).toBe('');
    // Past 180k the keep ends: the handoff is asked with no choice left.
    const reason = JSON.parse(stop('Published a third.', 185_000)).reason;
    expect(reason).toMatch(/past the 180k where staying is still offered.*hand off now/);
    expect(reason).not.toMatch(/Choose how to go on/);
    expect(existsSync(path.join(sessions, 's1.keep'))).toBe(false);
  }, 90_000);

  it('does not hand off while overdrive is on: compaction carries the session on', () => {
    const { root, stop } = setup();
    mkdirSync(path.join(root, '.config', 'jirallm'), { recursive: true });
    writeFileSync(path.join(root, '.config', 'jirallm', 'budgets.json'), JSON.stringify({ caps: {}, overdrive: { until: new Date(Date.now() + 3600_000).toISOString(), setAt: new Date().toISOString() } }));
    expect(stop('Published the article.', 180_000)).toBe('');
  }, 90_000);

  it('takes a question left for a colleague by name as theirs, and clears on "when <name> answers"', () => {
    // Started by a change report, as in #c917: the question is Trung's, so nothing is recorded.
    expect(run('Trang answered half of it.\n\nOnly the booking period is left for Trung: is it OK that the merged entry uses the sales journal and its period?\n\nNo new draft is needed.', '<task-notification> x')).toBeUndefined();
    // A pending question is settled by "when Trung answers, I'll tell you" in a change-report turn.
    expect(run("When Trung answers, I'll tell you whether the ticket needs a change.", '<task-notification> x', 'is it OK?')).toBeUndefined();
    expect(run('When you answer, I go on.', '<task-notification> x', 'is it OK?')).toBe('is it OK?');
    // A draft still to be written is nothing for the user yet.
    expect(run("Checking the code first.\n\nAfter that I'll put a short message for Trung and Trang in your Drafts", 'go')).toBeUndefined();
    expect(run('The reply is saved in your Slack Drafts, unsent.', 'go')).toBeDefined();
    // Another session's draft, reported here: that session waits on it.
    expect(run("What's left is real: #c917 has since put a reply to Trang in your Slack Drafts, unsent.", 'go')).toBeUndefined();
  });
});
