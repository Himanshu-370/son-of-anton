# Agent start notices

## Why
After the owner approves a spec, Slack only showed what had finished. Stage-start lines (PR 36) said the Tech Lead was building, but Infra, Backend and Frontend do the building and the two reviewers do the checking, so the thread did not show who holds the work right now.

## Goal
At any moment the job thread shows which agent is working. Non-goals: editing a pinned status message, per-task lines, a new status system. Anti-goal: noise. A clean run adds about five lines.

## Approaches considered
1. One line per area (chosen by the owner): Infra, Backend and Frontend each announce once when they begin; reviewers announce once each.
2. One line per task: five lines in the sample job, more in big ones. Too noisy.
3. A single pinned status message edited in place: needs message editing and handling for edit failures. Fragile, more code.

## Design
- New milestone `agent-started` (`core/milestones.ts`): `agent` is one of infra, backend, frontend, code_reviewer, security_reviewer; plus `round` and `mode` (build or fix). Fixed wording per agent in `slack/events.ts`; posted by that agent's own bot.
- Build: before the first not-yet-done task of an area with no finished tasks, post the area's start line. In a fix round, post "<Area> is fixing the reported issues (round N)" before each area that has fixes. A resume mid-area does not post again.
- Verify: post a line right before the code review and again before the security review (they only run when the checks pass).
- The Tech Lead's general "Build started" line is removed (the area lines replace it). Plan, baseline, verify and deliver stage lines stay.
- Fire and forget through `publishJobMilestone`; bench jobs stay silent.
- Left out: the coach has no job-time step (lessons are proposed after delivery by their own milestone).
