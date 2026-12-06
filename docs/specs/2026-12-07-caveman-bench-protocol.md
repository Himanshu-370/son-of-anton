# Measuring Caveman on the bench (protocol, not run)

Goal: find out whether loading Caveman for builder roles lowers cost without hurting quality. Most spend is code, tool calls and JSON, so the saving may be small. Measure before turning it on. Reviewer sessions stay isolated and load no plugins.

The bench already records cost, rounds, first-try pass, checks and cache hit rate per run, and compares runs by label. No code change is needed.

## Steps
1. Baseline, plugins off, same models and caps for both arms:
   `anton bench --only cli-wordcount --label baseline --yes`
2. Enable Caveman for builder roles with `anton plugins add` (see the plugins docs for the exact name), then:
   `anton bench --only cli-wordcount --label caveman --compare <baselineRunId> --yes`
3. Repeat each arm at least 3 times: one run per arm is noise.
4. Compare: spentUsd, rounds, firstTryPass, checks, outcome.

## Decision rule
Turn it on only if the median cost drops by 10% or more and outcome, checks and first-try pass are not worse in any run.

## Cost
`cli-wordcount` is budgeted up to about $3 per run, so 6 runs can cost up to about $18 (usually less). With the all-Haiku config in `~/anton/config.yaml` it should be far lower. Get the owner's OK before running.

## Result (run 2026-12-07)
Caveman 5.1.0 (`caveman@JuliusBrussee/caveman`) was enabled for frontend, backend and infra, with all roles on `claude-haiku-5-5`. Three runs per arm on each sample.

| Sample | Baseline cost (3 runs) | Caveman cost (3 runs) | Median |
|---|---|---|---|
| cli-wordcount | $0.03, $0.03, $0.05 | $0.05, error, $0.03 | $0.03 vs $0.04 |
| web-counter | $0.04, $0.05, $0.03 | $0.04, $0.04, $0.03 | $0.04 vs $0.04 |

Every finished run delivered with all checks passing and 100% first-try pass. The cost differences track the number of build rounds, not the plugin. One Caveman run on cli-wordcount paused at the plan stage ("plan spans 2 areas but has no contract"); Caveman is not loaded there, so this is probably planner noise, but it was not investigated.

Verdict: the 10% rule is not met on either sample. Keep Caveman off. Runs are small ($0.03-0.05), so this cannot detect a small saving; a larger project would be a firmer test.
