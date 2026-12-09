---
description: Test a Jira ticket and produce its test report (cases from the acceptance criteria)
argument-hint: <ISSUE-KEY> [--env <url>]
---

Test ticket $ARGUMENTS with the jirallm skill. Load the skill, read its `references/test.md`, and follow it:

1. Export the ticket and run `jirallm qa init` with the template that fits (default, api or matrix); fill in steps, preconditions and expected results.
   Write every non-happy path as its own case (validation, permissions, empty and boundary values, external errors, resubmit, back after an error); when the session has the healthcare-ai `get_skill` tool, load `test-with-evidence` with it yourself (unasked) and follow it instead (see "The AI test with evidence").
2. Run each case and record it with `jirallm qa result` (evidence attached: no evidence, no pass), or import Playwright results with `jirallm qa import`.
3. Show the report and ask before `jirallm qa publish` (run it with `--dry-run` first).
4. Report what does not work as findings; do not fix it. A ticket in `Waiting for AI test` goes to `Beoordeling` when every case passed: ask first.
