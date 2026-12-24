---
description: Test a Jira ticket and produce its test report (cases from the acceptance criteria)
argument-hint: <ISSUE-KEY> [--env <url>]
---

Test ticket $ARGUMENTS with the jirallm skill. Load the skill, read its `references/test.md`, and follow it:

0. Run `jirallm workflow`. When it names a test skill, load it from the team's AI toolkit yourself (a listed skill such as `hc-ai:<name>`, else its `get_skill` tool) (unasked) and follow it instead of the steps below; jirallm still exports the ticket.
1. Export the ticket and run `jirallm qa init` with the template that fits (default, api or matrix); fill in steps, preconditions and expected results.
   Write every non-happy path as its own case (validation, permissions, empty and boundary values, external errors, resubmit, back after an error).
2. Run each case and record it with `jirallm qa result` (evidence attached: no evidence, no pass), or import Playwright results with `jirallm qa import`.
3. Show the report and ask before `jirallm qa publish` (run it with `--dry-run` first).
4. Report what does not work as findings; do not fix it. Status moves only as `jirallm workflow` says, and ask first.
