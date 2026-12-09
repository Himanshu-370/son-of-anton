import { createHash } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { readRegularFile, writeFileAtomic } from '../core/atomic.js';
import { currentBranch, isClean, listTags as defaultListTags, switchBranch } from '../core/git.js';
import { assertOnJobBranch, currentJobId } from '../core/job.js';
import { AlreadyRunning, isRunning, readRunLock, waitForLockFile } from '../core/lock.js';
import { jobDir as jobDirOf } from '../core/paths.js';
import { getProject } from '../core/registry.js';
import { loadState, pause, saveState, transition, type JobState, type Stage } from '../core/state.js';
import { PreflightError } from '../docker/container.js';
import { ACTIVE_STAGES } from '../pipeline/runner.js';
import { type RetroDeps } from '../retro/run.js';

/**
 * The Owner actions shared by the CLI and Slack. Each one rechecks its target under the repo's decision
 * lock, makes only the local transition (or durable claim) there, and does long work after release.
 */

/** What an Owner action acts on. `revision` binds a review action to the exact spec or delivery the owner saw. */
export type ActionTarget = { project: string; jobId: string; stage: Stage; revision?: string; runNonce?: string };

export type ActionStatus = 'done' | 'stale' | 'refused';
/** `code` is the CLI exit code: 0 done, 1 refused or stale, 2 Docker preflight failed. */
export type ActionOutcome = { code: number; status: ActionStatus };

export type JobActionDeps = {
  out: (line: string) => void;
  err: (line: string) => void;
  preflight: () => Promise<void>;
  spawnRun: (name: string, jobDir: string) => void;
  stopContainer: (name: string) => Promise<void>;
  retro: Omit<RetroDeps, 'out'>;
  listTags?: (repo: string, pattern: string) => Promise<string[]>;
  /** How long to wait for another decision on the same repo (default 10 s). */
  lockWaitMs?: number;
};

export type LoadedJob = { name: string; repo: string; jobId: string; jobDir: string; state: JobState };

export const done: ActionOutcome = { code: 0, status: 'done' };
export const refused = (code = 1): ActionOutcome => ({ code, status: 'refused' });
export const stale: ActionOutcome = { code: 1, status: 'stale' };

/** A project's current job and its state. Bench jobs are refused unless `allowBench`. */
export async function loadJob(name: string, opts: { allowBench?: boolean } = {}): Promise<LoadedJob> {
  const { repoPath: repo } = await getProject(name);
  const jobId = await currentJobId(repo);
  const jobDir = jobDirOf(repo, jobId);
  const job = { name, repo, jobId, jobDir, state: await loadState(jobDir) };
  if (!opts.allowBench && job.state.bench !== undefined) throw new Error('Bench jobs are managed by anton bench.');
  return job;
}

/** The CLI acts on whatever the current job is right now. */
export function targetOf(job: LoadedJob): ActionTarget {
  return { project: job.name, jobId: job.jobId, stage: job.state.stage };
}

export const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

/**
 * The review revision: the spec.json digest at spec approval (the spec-ready milestone occurrence) and the
 * newest numbered delivery tag (`delivered-<n>`, the delivery-ready occurrence) at final review.
 */
export async function checkpointRevision(
  job: LoadedJob,
  listTags: (repo: string, pattern: string) => Promise<string[]> = defaultListTags,
): Promise<string | undefined> {
  if (job.state.stage === 'awaiting_spec_approval') {
    try {
      const raw = await readRegularFile(join(job.jobDir, 'spec.json'));
      return raw === undefined ? undefined : sha256(raw);
    } catch {
      return undefined;
    }
  }
  // Every pause has its own number, whatever its reason, so a card for an earlier pause is stale.
  if (job.state.stage === 'paused') return `paused-${job.state.pauses ?? 0}`;
  if (job.state.stage === 'awaiting_final_review') {
    const prefix = `anton/${job.jobId}/`;
    return (await listTags(job.repo, `${prefix}delivered-*`))
      .filter((t) => t.startsWith(prefix))
      .map((t) => t.slice(prefix.length))
      .filter((t) => /^delivered-[1-9]\d{0,14}$/.test(t))
      .sort((a, b) => Number(b.slice(10)) - Number(a.slice(10)))[0];
  }
  return undefined;
}

/** A Slack card target: the current job with its review revision. */
export async function reviewTarget(project: string, listTags?: (repo: string, pattern: string) => Promise<string[]>): Promise<ActionTarget> {
  const job = await loadJob(project);
  return { ...targetOf(job), revision: await checkpointRevision(job, listTags) };
}

/** True when the target still names the project's current job, stage and (if set) review revision. */
export async function isCurrent(target: ActionTarget, listTags?: (repo: string, pattern: string) => Promise<string[]>): Promise<boolean> {
  return (await mismatch(await loadJob(target.project), target, listTags, true)) === undefined;
}

/** Run `body` under the repo's cross-process decision lock with freshly loaded state. Keep `body` short and local. */
export async function underDecisionLock<T>(
  project: string, opts: { allowBench?: boolean }, body: (fresh: LoadedJob) => Promise<T>, lockWaitMs?: number,
): Promise<T> {
  const { repoPath } = await getProject(project);
  await fsp.mkdir(join(repoPath, '.anton'), { recursive: true });
  const release = await waitForLockFile(join(repoPath, '.anton', 'decision.lock'), lockWaitMs).catch((e: unknown) => {
    if (e instanceof AlreadyRunning) throw new Error(`Another decision on ${project} is in progress. Try again in a moment.`);
    throw e;
  });
  try {
    return await body(await loadJob(project, opts));
  } finally {
    await release();
  }
}

/** Why the fresh job no longer matches the target, or undefined when it still does. */
export async function mismatch(
  fresh: LoadedJob,
  target: ActionTarget,
  listTags: ((repo: string, pattern: string) => Promise<string[]>) | undefined,
  matchStage: boolean,
): Promise<'job' | 'stage' | 'revision' | 'runner' | undefined> {
  if (fresh.jobId !== target.jobId) return 'job';
  if (matchStage && fresh.state.stage !== target.stage) return 'stage';
  if (target.revision !== undefined && (await checkpointRevision(fresh, listTags)) !== target.revision) return 'revision';
  if (target.runNonce !== undefined && (await readRunLock(fresh.repo))?.nonce !== target.runNonce) return 'runner';
  return undefined;
}

/** Run `body` under the project's decision lock (the spec session's own transitions). */
export async function withDecisionLock<T>(project: string, body: (fresh: LoadedJob) => Promise<T>, lockWaitMs?: number): Promise<T> {
  return underDecisionLock(project, {}, body, lockWaitMs);
}

export function staleMessage(
  fresh: LoadedJob, target: ActionTarget, why: 'job' | 'stage' | 'revision' | 'runner', nothing: string, note = 'Nothing was changed.',
): string {
  if (why === 'job') return `${target.project}: job ${target.jobId} is no longer the current job (now ${fresh.jobId}). ${note}`;
  if (why === 'runner') return `${target.project}: the runner changed after this stop was requested. ${note}`;
  if (why === 'revision') return `${target.project}: this review is out of date; a newer version is waiting. ${note}`;
  return `${nothing} (stage: ${fresh.state.stage})`;
}

/** Runs preflight; prints the message and returns 2 on a PreflightError, 0 when ready. */
export async function preflightOr2(d: Pick<JobActionDeps, 'preflight' | 'err'>): Promise<number> {
  try {
    await d.preflight();
    return 0;
  } catch (e) {
    if (!(e instanceof PreflightError)) throw e;
    d.err(e.message);
    return 2;
  }
}

/**
 * Prints an error and returns 1 when a background run already holds the project's lock.
 * `message` overrides the default text (e.g. when the run is known to be shutting down).
 */
export async function refuseIfRunning(
  d: Pick<JobActionDeps, 'err'>,
  repo: string,
  project: string,
  message?: (pid: number | undefined) => string,
): Promise<number> {
  const r = await isRunning(repo);
  if (!r.running) return 0;
  d.err(message ? message(r.pid) : `${project} is already running (pid ${r.pid}). Stop it first with: anton stop ${project}`);
  return 1;
}

/**
 * After a change job ends, return the repo to the branch it started from. Only when HEAD is still on the
 * job branch (never move the user off a branch anton does not own) and the tree is clean; otherwise
 * print the `git switch` command. The job branch is kept.
 */
export async function switchBackFromJob(d: Pick<JobActionDeps, 'out'>, repo: string, state: JobState): Promise<void> {
  const from = state.fromBranch;
  if (state.kind !== 'change' || !from || (await currentBranch(repo).catch(() => '')) !== state.branch) return;
  const back = await isClean(repo)
    .then((clean) => clean && switchBranch(repo, from).then(() => true))
    .catch(() => false);
  d.out(back ? `Switched back to ${from}. Branch ${state.branch} is kept.` : `Repo not switched back. To return: git switch ${from}`);
}

/*
 * Spawn claim. A decision that starts a background run writes the claim and then the new state while still
 * holding the decision lock; the spawn itself happens after release. Until the runner takes its run lock,
 * the claim stops a second decision from starting another run. A crash after the state write leaves an
 * "interrupted" job that `resume` recovers once the claim expires.
 */
export const SPAWN_CLAIM_MS = 30_000;
export const claimPath = (repo: string) => join(repo, '.anton', 'spawn-claim.json');
export const ClaimSchema = z.object({ jobId: z.string(), pid: z.number().int(), at: z.number() });

export async function writeSpawnClaim(job: LoadedJob): Promise<void> {
  await writeFileAtomic(claimPath(job.repo), JSON.stringify({ jobId: job.jobId, pid: process.pid, at: Date.now() }) + '\n');
}

/** True while a recent decision has claimed the spawn of this job's runner. */
export async function spawnClaimed(job: LoadedJob, now = Date.now()): Promise<boolean> {
  try {
    const raw = await readRegularFile(claimPath(job.repo));
    if (raw === undefined) return false;
    const c = ClaimSchema.parse(JSON.parse(raw));
    return c.jobId === job.jobId && now - c.at >= 0 && now - c.at < SPAWN_CLAIM_MS;
  } catch {
    return false;
  }
}

/** One Owner action, as `decide` runs it. */
export type OwnerAction<R> = {
  /** Prefix for "<nothing> (stage: x)" refusals and stale messages, e.g. 'Nothing to approve'. */
  nothing: string;
  /** Replaces the closing "Nothing was changed." in the job and revision stale messages (e.g. when work already happened). */
  staleNote?: string;
  allowBench?: boolean;
  /** Compare stage with the target (default true). */
  matchStage?: boolean;
  /** D8 busy rule + Docker preflight before the lock + spawn claim with the state write. */
  startsRun?: { busyMessage?: (pid: number | undefined) => string };
  /** Runs before the lock and again under it. Prints its own refusal via d.err; returns false to refuse. */
  check?: (job: LoadedJob) => Promise<boolean>;
  /** Under the lock, after the re-check: local writes only. Returns the new state (saved by decide) and a result, or undefined to refuse. */
  apply: (job: LoadedJob) => Promise<{ state?: JobState; result: R } | undefined>;
  /** After release: spawn, stop container, Retro, messages. Optional (reopenSpec has none). */
  after?: (job: LoadedJob, result: R) => Promise<void>;
};

export type DecideDeps = Pick<JobActionDeps, 'err' | 'listTags' | 'lockWaitMs'> & Partial<Pick<JobActionDeps, 'preflight'>>;

/**
 * Every Owner action: a fast stale check and `check` before the lock (and, for an action that starts a run,
 * the busy rule and Docker preflight), then the same checks again under the decision lock, the local writes,
 * and the slow work in `after` once the lock is released.
 */
export async function decide<R>(target: ActionTarget, action: OwnerAction<R>, d: DecideDeps): Promise<ActionOutcome> {
  const { project } = target;
  const opts = { allowBench: action.allowBench };
  const isStale = async (job: LoadedJob) => {
    const why = await mismatch(job, target, d.listTags, action.matchStage ?? true);
    if (why) d.err(staleMessage(job, target, why, action.nothing, action.staleNote));
    return why !== undefined;
  };
  const passes = async (job: LoadedJob) => !action.check || (await action.check(job));
  // D8: a live run, or a run another decision is about to spawn, blocks starting another one. The claim is written
  // with the move to an active stage, so at a Checkpoint a live claim is a leftover and only the run lock counts.
  const busy = async (job: LoadedJob) => {
    if ((await refuseIfRunning(d, job.repo, project, action.startsRun?.busyMessage)) !== 0) return true;
    if (!ACTIVE_STAGES.includes(job.state.stage) || !(await spawnClaimed(job))) return false;
    d.err(`${project} is starting in the background. Check it with: anton status ${project}`);
    return true;
  };

  const pre = await loadJob(project, opts);
  if (await isStale(pre)) return stale;
  if (!(await passes(pre))) return refused();
  if (action.startsRun) {
    if (await busy(pre)) return refused();
    if (!d.preflight) throw new Error('An action that starts a run needs a Docker preflight.');
    const code = await preflightOr2({ err: d.err, preflight: d.preflight });
    if (code !== 0) return refused(code);
  }

  const decided = await underDecisionLock(project, opts, async (job): Promise<{ outcome: ActionOutcome } | { job: LoadedJob; result: R }> => {
    if (await isStale(job)) return { outcome: stale };
    if (!(await passes(job))) return { outcome: refused() };
    if (action.startsRun && (await busy(job))) return { outcome: refused() };
    const applied = await action.apply(job);
    if (!applied) return { outcome: refused() };
    if (action.startsRun) await writeSpawnClaim(job);
    if (applied.state) await saveState(job.jobDir, applied.state);
    return { job, result: applied.result };
  }, d.lockWaitMs);
  if ('outcome' in decided) return decided.outcome;
  await action.after?.(decided.job, decided.result);
  return done;
}

/**
 * Request changes at spec approval: under the lock, check the exact spec the owner saw and move the job back to
 * `spec`. `claim` runs inside the lock too (the spec continuation's round claim); its refusal leaves the job as it was.
 */
export async function reopenSpec<T>(
  target: ActionTarget,
  d: Pick<JobActionDeps, 'err' | 'listTags' | 'lockWaitMs'>,
  /** Returns undefined to refuse (it reports why itself); the job then stays at checkpoint 1. */
  claim: (job: LoadedJob) => Promise<T | undefined>,
): Promise<{ outcome: ActionOutcome; claimed?: T; job?: LoadedJob }> {
  const nothing = 'Nothing to revise';
  let opened: { claimed: T; job: LoadedJob } | undefined;
  const outcome = await decide(target, {
    nothing,
    check: async (job) => {
      if (job.state.stage === 'awaiting_spec_approval') return true;
      d.err(`${nothing} (stage: ${job.state.stage})`);
      return false;
    },
    apply: async (job) => {
      await assertOnJobBranch(job.repo, job.state);
      const claimed = await claim(job);
      if (claimed === undefined) return undefined;
      opened = { claimed, job };
      return { state: transition(job.state, 'spec'), result: undefined };
    },
  }, d);
  return { outcome, ...opened };
}

/** Approve the spec (start the background run) or the final delivery. */
