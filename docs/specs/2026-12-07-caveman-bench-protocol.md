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
