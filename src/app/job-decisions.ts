import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { readRegularFile, writeFileAtomic } from '../core/atomic.js';
import { budgetSettings, loadAntonConfig } from '../core/anton-config.js';
import { monthlyCapRefusal } from '../core/spend-log.js';
import { completeTrialJob } from '../core/trial.js';
import { allowanceUsage, stageGroup, usd } from '../core/budget.js';
import { AREA_ORDER } from '../core/config.js';
import { commitAll, tagHead } from '../core/git.js';
import { assertOnJobBranch } from '../core/job.js';
import { AlreadyRunning, isRunning } from '../core/lock.js';
import { loadSecrets } from '../core/secrets.js';
import { transition, unpause, type JobState } from '../core/state.js';
import { ACTIVE_STAGES, allowanceHint, containerName, seededState } from '../pipeline/runner.js';
import { submitRetro } from '../retro/run.js';
import type { SecurityFinding } from '../security/review.js';
import { acceptRisk } from '../security/risks.js';
import { PlanSchema, type Plan } from '../stages/plan.js';
import { CONFLICTS_FILE } from '../stages/conflicts.js';
import { failuresPath, type FailureItem } from '../stages/qa.js';
import { readApprovedSpec } from '../core/spec-doc.js';
import { failureReportPath } from '../stages/verify.js';
import { decide, done, refuseIfRunning, spawnClaimed, switchBackFromJob, type ActionOutcome, type ActionTarget, type JobActionDeps, type LoadedJob } from './job-core.js';

export async function approveJob(target: ActionTarget, d: JobActionDeps): Promise<ActionOutcome> {
  const nothing = 'Nothing to approve';
  if (target.stage === 'awaiting_spec_approval') {
    return decide(target, {
      nothing,
      startsRun: {},
      check: async (job) => {
        await assertOnJobBranch(job.repo, job.state);
        return true;
      },
      apply: async (job) => {
        await readApprovedSpec(job.jobDir);
        await commitAll(job.repo, 'chore: spec approved', await loadSecrets(target.project), { emptyIfNoHead: true });
        await tagHead(job.repo, `anton/${job.jobId}/spec-approved`);
        return { state: transition(job.state, 'plan'), result: undefined };
      },
      after: async (job) => {
        d.spawnRun(target.project, job.jobDir);
        d.out(`Spec approved. ${target.project} is now running in the background.`);
        d.out(`Follow it with: anton logs -f ${target.project}`);
      },
    }, d);
  }
  if (target.stage === 'awaiting_final_review') {
    return decide(target, {
      nothing,
      apply: async (job) => ({ state: transition(job.state, 'done'), result: undefined }),
      after: async (job) => {
        d.out(`${target.project}: delivery approved. Done.`);
        // Switch back first: Retro may wait on the API, and Ctrl-C then must not strand the repo on anton/<id>.
        try {
          await switchBackFromJob(d, job.repo, job.state);
        } finally {
          await submitRetro(job, 'approved', { ...d.retro, out: d.out });
        await completeTrialJob({ project: job.name, jobId: job.state.jobId }).then((line) => line && d.out(line), () => undefined);
        }
      },
    }, d);
  }
  return decide(target, {
    nothing,
    check: async (job) => {
      d.err(`${nothing} (stage: ${job.state.stage})`);
      return false;
    },
    apply: async () => undefined,
  }, d);
}

/**
 * Send the delivery back to build. The notes become the persisted failure report (R11), which runBuild
 * picks up in fix mode since every task is done. Notes are the owner's review text; callers clean them.
 */
export async function rejectJob(target: ActionTarget, notes: string, d: JobActionDeps): Promise<ActionOutcome> {
  const nothing = 'Nothing to reject';
  return decide(target, {
    nothing,
    // The runner that reached awaiting_final_review may still be stopping its container and
    // releasing the lock; a run spawned now would die with AlreadyRunning in runner.log.
    startsRun: { busyMessage: (pid) => `${target.project}'s previous run (pid ${pid}) is still finishing — try again in a moment.` },
    check: async (job) => {
      if (job.state.stage === 'awaiting_final_review') return true;
      d.err(`${nothing} (stage: ${job.state.stage})`);
      return false;
    },
    apply: async (job) => {
      const n = (await fsp.readdir(job.jobDir)).filter((f) => /^notes-round-\d+\.md$/.test(f)).length + 1;
      await writeFileAtomic(join(job.jobDir, `notes-round-${n}.md`), `${notes}\n`);
      // Each reject starts clean: the list shows only what the latest notes could not change.
      await fsp.rm(join(job.jobDir, CONFLICTS_FILE), { force: true });
      await writeFileAtomic(
        failureReportPath(job.jobDir),
        `### Rejected at final review\n\nThe reviewer rejected the delivery. Address these notes:\n\n${notes}\n`,
      );
      // Fan the notes out to every area in the plan (one review item each); without a readable plan the
      // markdown report above is all there is, and build routes it to every area (P2-R1).
      let plan: Plan | undefined;
      try {
        plan = PlanSchema.parse(JSON.parse(await fsp.readFile(join(job.jobDir, 'plan.json'), 'utf8')));
      } catch {
        plan = undefined;
      }
      if (plan) {
        const p = plan;
        const items: FailureItem[] = AREA_ORDER.filter((a) => p.tasks.some((t) => t.area === a)).map((area) => ({
          area,
          kind: 'review',
          id: `NOTES-${n}`,
          text: notes,
        }));
        await writeFileAtomic(failuresPath(job.jobDir), JSON.stringify(items, null, 2) + '\n');
      }
      const next = transition(job.state, 'build', { round: 1, completedFixAreas: [], rejects: (job.state.rejects ?? 0) + 1 });
      // A fresh review cycle: an old signature must not trigger a false no_progress.
      delete next.lastFailureSignature;
      return { state: next, result: n };
    },
    after: async (job, n) => {
      d.spawnRun(target.project, job.jobDir);
      d.out(`Rejected (notes-round-${n}.md). ${target.project} is back in build, running in the background.`);
    },
  }, d);
}

export type ResumeOptions = { budget?: number; acceptAsIs?: boolean };

/** The resumed state, or an error line. Shared by the fast pre-lock check and the recheck under the lock. */
async function planResume(job: LoadedJob, opts: ResumeOptions, d: Pick<JobActionDeps, 'err'>): Promise<JobState | undefined> {
  const project = job.name;
  let state = job.state;
  const paused = state.stage === 'paused';
  if (!paused && !ACTIVE_STAGES.includes(state.stage)) {
    d.err(`Nothing to resume (stage: ${state.stage})`);
    return undefined;
  }
  await assertOnJobBranch(job.repo, job.state);
  state = await seededState(job.repo, job.jobDir, state);
  if (opts.acceptAsIs && !(paused && (state.pausedFrom === 'verify' || state.pausedFrom === 'build'))) {
    d.err(`--accept-as-is only works when paused during build or verify (stage: ${state.stage}${paused ? `, paused from: ${state.pausedFrom}` : ''})`);
    return undefined;
  }
  const { budget } = opts;
  const capRefusal = opts.acceptAsIs ? undefined : await monthlyCapRefusal();
  if (capRefusal) return void d.err(capRefusal);
  // Delivering costs nothing, so accept-as-is needs no extra budget.
  if (paused && state.pauseReason === 'budget_cap' && budget === undefined && !opts.acceptAsIs) {
    d.err(`Budget cap reached (${usd(state.spentUsd)} of ${usd(state.budgetUsd)} spent). Resume with: anton resume ${project} --budget <usd>`);
    return undefined;
  }
  const group = paused && state.pauseReason === 'allowance' ? stageGroup(state.pausedFrom ?? '') : undefined;
  if (group && budget === undefined && !opts.acceptAsIs) {
    const a = allowanceUsage(state, group, budgetSettings(await loadAntonConfig()).allowances);
    d.err(allowanceHint(project, group, a.spentUsd, a.limitUsd));
    return undefined;
  }
  // A new cap raises every allowance with it: they are shares of budgetUsd.
  if (budget !== undefined) {
    if (budget <= state.spentUsd) {
      d.err(`--budget must be more than the ${usd(state.spentUsd)} already spent`);
      return undefined;
    }
    // A raised cap restarts the 80% warning.
    state = { ...state, budgetUsd: budget, warned80: false };
  }
  if (paused) state = opts.acceptAsIs ? transition(state, 'deliver') : unpause(state);
  return state;
}

/** A preview can reject a resume that has no available runner slot. Execution checks again. */
export async function resumeRunnerAvailable(job: LoadedJob): Promise<boolean> {
  return !(await isRunning(job.repo)).running && !(ACTIVE_STAGES.includes(job.state.stage) && await spawnClaimed(job));
}

/** Continue a paused job, or an interrupted one (active stage, no live run). `budget` sets a new total cap. */
export async function resumeJob(target: ActionTarget, opts: ResumeOptions, d: JobActionDeps): Promise<ActionOutcome> {
  return decide(target, {
    nothing: `${target.project} changed before the resume`,
    startsRun: {},
    check: async (job) => (await planResume(job, opts, d)) !== undefined,
    apply: async (job) => {
      const state = await planResume(job, opts, d);
      return state && { state, result: state.stage };
    },
    after: async (job, stage) => {
      d.spawnRun(target.project, job.jobDir);
      d.out(`${target.project}: resumed at ${stage}, running in the background. Follow with: anton logs -f ${target.project}`);
    },
  }, d);
}

/** Give up on the current job and stop its container. */
export async function abandonJob(target: ActionTarget, d: JobActionDeps): Promise<ActionOutcome> {
  return decide(target, {
    nothing: `${target.project} changed before the abandon`,
    check: async (job) => (await refuseIfRunning(d, job.repo, target.project)) === 0,
    apply: async (job) => ({ state: transition(job.state, 'abandoned'), result: undefined }),
    after: async (job) => {
      await d.stopContainer(containerName(target.project));
      d.out(`${target.project}: abandoned.`);
      // Change jobs leave the repo on anton/<id>; go back to where the user was, before Retro waits on the API.
      try {
        await switchBackFromJob(d, job.repo, job.state);
      } finally {
        await submitRetro(job, 'abandoned', { ...d.retro, out: d.out });
        await completeTrialJob({ project: job.name, jobId: job.state.jobId }).then((line) => line && d.out(line), () => undefined);
      }
    },
  }, d);
}

export async function readJobFinding(jobDir: string, findingId: string): Promise<SecurityFinding | undefined> {
  if (!findingId.startsWith('SEC-')) return undefined;
  const raw = await readRegularFile(join(jobDir, 'evidence', 'results.json'));
  if (raw === undefined) return undefined;
  const evidence = JSON.parse(raw) as { security?: { findings?: SecurityFinding[] } };
  return evidence.security?.findings?.find((finding) => finding.id === findingId);
}

/** Record an accepted security risk. Allowed while paused or awaiting final review. */
export async function acceptJobRisk(target: ActionTarget, findingId: string, reason: string, d: JobActionDeps): Promise<ActionOutcome> {
  return decide(target, {
    nothing: 'Nothing to accept',
    allowBench: true,
    // The CLI's target carries no revision, so only the job must match; a Slack card also pins its revision.
    matchStage: false,
    check: async (job) => {
      const { stage } = job.state;
      if (stage === 'paused' || stage === 'awaiting_final_review') return true;
      d.err(`Can't accept a risk now (stage: ${stage}). Wait until the job is paused or awaiting final review.`);
      return false;
    },
    apply: async (job) => {
      const finding = await readJobFinding(job.jobDir, findingId);
      if (!finding) {
        d.err(`Unknown security finding ${findingId}`);
        return undefined;
      }
      await acceptRisk(job.jobDir, finding.id, reason);
      return { result: { finding, stage: job.state.stage } };
    },
    after: async (_job, res) => {
      d.out(`${res.finding.id}: ${res.finding.title} — accepted`);
      if (res.stage === 'awaiting_final_review') {
        d.out('Note: REPORT.md was written before this acceptance; it will show it after the next delivery.');
      }
    },
  }, d);
}

