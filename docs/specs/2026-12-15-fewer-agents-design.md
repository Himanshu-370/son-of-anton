# Fewer agents: four, not nine

## Why
Jobs are slow and the thread is noisy: nine bots, two reviewer sessions that read the same diff, and a coach step nobody reviews. The owner wants four agents.

## Goal
PM, Builder (planning plus Infra, Backend, Frontend), Reviewer (code and security together, read-only), QA (tests and browser checks). Non-goals: changing the pipeline stages, merging the reviewers into the Builder (a builder must not review its own code), removing per-area fix routing.

## Approaches considered
- A (chosen): three small PRs, lowest risk first.
- B: one big PR. One review, but a Slack bug could stop all delivery (it did once).
- C: Slack bots first. Most visible, riskiest, no speed gain.

## Design
1. Retro off by default (`retro.enabled`, config.yaml). No model call, no `retro.json`, no Slack line unless enabled. Coach bot stays until step 3.
2. One Reviewer session: code and security findings from one read-only session. Same finding types, same evidence, security keeps high effort. Saves one diff read.
3. Slack 9 bots to 4: events map to the new bots (Tech Lead, Infra, Backend, Frontend post as Builder; code and security reviewers as Reviewer; coach retired). Old config keeps loading; unused bots are ignored.

## Kept on purpose
The Builder switches model by phase (planning on the stronger model, building on the cheaper one) and keeps areas inside it so failures still route to the one area at fault.
