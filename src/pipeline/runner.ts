import { loadAntonConfig } from '../core/anton-config.js';
import { publishJobMilestone } from '../core/milestones.js';
import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { AllowanceExceeded, BudgetExceeded, MonthlyCapReached, type StageCtx } from '../agent/host-runner.js';
import { readRegularFile, writeFileAtomic } from '../core/atomic.js';
import { allowanceShareText, seedStageSpend } from '../core/budget.js';
import { defaultExec, type ExecFn } from '../core/exec.js';
import { assertOnJobBranch, currentJobId } from '../core/job.js';
import { acquireLock as defaultAcquireLock, readRunLock, RUN_NONCE } from '../core/lock.js';
import { notify as defaultNotify } from '../core/notify.js';
import { antonHome, jobDir as jobDirOf } from '../core/paths.js';
import { getProject } from '../core/registry.js';
import { loadSecrets, redact, secretsEnvFile } from '../core/secrets.js';
import { loadState, pause, saveState, transition, type JobState, type PauseReason } from '../core/state.js';
import {
  assertSlackDataOutsideMount,
  ensureImage,
  findRunContainer,
  type RunContainerBinding,
  MOUNTS_VERSION,
  startContainer as dockerStartContainer,
  stopContainer as dockerStopContainer,
} from '../docker/container.js';
import { kitByName } from '../kits/index.js';
import { LESSON_FILES, readLessons } from '../lessons/store.js';
import { pluginsForJob } from '../plugins/session.js';
import type { LockEntry } from '../plugins/store.js';
import type { Kit } from '../kits/types.js';
import { runBaseline as defaultRunBaseline } from '../stages/baseline.js';
import { runBuild as defaultRunBuild } from '../stages/build.js';
import { runDeliver as defaultRunDeliver, type DeliverInput } from '../stages/deliver.js';
import { startStageProgress } from './progress.js';
import { failuresPath } from '../stages/qa.js';
import { PlanSchema, runPlan as defaultRunPlan, type Plan } from '../stages/plan.js';
import { SpecDocBaseSchema, type SpecDoc } from '../core/spec-doc.js';
import { assertJobDir, runVerify as defaultRunVerify, type VerifyDeps, type VerifyResult } from '../stages/verify.js';

export const containerName = (slug: string) => `anton-${slug}`;

import { ACTIVE_STAGES } from '../core/state.js';

export { ACTIVE_STAGES };

/** The stage functions the runner drives. Tests replace them; real runs use the defaults. */
export type StageDeps = {
  runPlan?: (ctx: StageCtx, spec: SpecDoc) => Promise<{ plan: Plan; state: JobState }>;
  runBaseline?: (ctx: StageCtx, kit: Kit, plan: Plan) => Promise<JobState>;
  runBuild?: (ctx: StageCtx, spec: SpecDoc, plan: Plan) => Promise<JobState>;
  runVerify?: (ctx: StageCtx, kit: Kit, spec: SpecDoc, plan: Plan, deps?: VerifyDeps) => Promise<VerifyResult>;
  /** Injectable reviewers and git lookups, forwarded to runVerify. */
  verifyDeps?: VerifyDeps;
  runDeliver?: (ctx: StageCtx, spec: SpecDoc, plan: Plan, input: DeliverInput) => Promise<JobState>;
};

/** The machine the runner works on: lock, container, notifications, git, logging. */
export type HostDeps = {
  acquireLock?: (repo: string) => Promise<() => Promise<void>>;
  /** Inject the job container for tests; returns its name. */
  startContainer?: (slug: string, repo: string, kit: Kit) => Promise<string>;
  stopContainer?: (name: string) => Promise<void>;
  notify?: (title: string, message: string) => Promise<void>;
  /** Overrides the approved spec's kit (tests). */
  kit?: Kit;
  log?: (line: string) => void;
  currentBranch?: (repo: string) => Promise<string>;
};

/** Optional outward reporting; never part of the job's result. */
export type ObserverDeps = {
  /** Reports "still running" while build and verify run; injected by tests. */
  startProgress?: typeof startStageProgress;
  publishMilestone?: Parameters<typeof publishJobMilestone>[2];
};

export type RunnerDeps = StageDeps & HostDeps & ObserverDeps;

/**
 * A bound runner creates a fresh container so Docker records the acquisition on it.
 * Unbound callers may reuse a container with the requested image and current mount layout.
 */
export async function startOrReuseContainer(
  slug: string,
  repo: string,
  kit: Kit,
  exec: ExecFn = defaultExec,
  ensure: (kit: Kit, exec: ExecFn) => Promise<string> = ensureImage,
  runner?: RunContainerBinding,
): Promise<string> {
  // Validate secrets before any docker call or API spend.
  const envFile = await secretsEnvFile(slug);
  await Promise.all([assertSlackDataOutsideMount(repo), assertSlackDataOutsideMount(join(antonHome(), 'plugins'))]);
  const name = containerName(slug);
  const image = await ensure(kit, exec);
  // Only creation can establish ownership for a new acquisition.
  if (runner) return dockerStartContainer(slug, repo, image, exec, { envFile, runner });
  const r = await exec('docker', ['inspect', '-f', '{{.State.Running}}', name]);
  if (r.exitCode === 0 && r.stdout.trim() === 'true') {
    const img = await exec('docker', ['inspect', '-f', '{{.Config.Image}}', name]);
    // A container from before the plugin-store mount lacks the label and is replaced.
    const mounts = await exec('docker', ['inspect', '-f', '{{index .Config.Labels "anton.mounts"}}', name]);
    if (img.exitCode === 0 && img.stdout.trim() === image && mounts.exitCode === 0 && mounts.stdout.trim() === MOUNTS_VERSION) {
      return name;
    }
  }
  return dockerStartContainer(slug, repo, image, exec, { envFile });
}

/** Merge the plugin pins this job can load into `<jobDir>/run-record.json`, keeping other keys. */
async function writeRunRecord(repo: string, jobDir: string, used: LockEntry[], lessons: string[]): Promise<void> {
  // The container can write the job folder: never follow a planted symlink to a host file.
  await assertJobDir(repo, jobDir);
  const path = join(jobDir, 'run-record.json');
  const raw = await readRegularFile(path);
  const parsed: unknown = raw === undefined ? {} : JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('run-record.json is not a JSON object — fix or delete it');
  }
  const record = parsed as Record<string, unknown>;
  record.plugins = used.map(({ name, version, commit, sha256 }) => ({ name, version, commit, sha256 }));
  record.lessons = lessons;
  await writeFileAtomic(path, `${JSON.stringify(record, null, 2)}\n`);
}

/** Ids of every lesson that can load for this job: all roles' files plus the kit's. */
async function activeLessonIds(kit: 'fallback' | 'web'): Promise<string[]> {
  const files = [...Object.values(LESSON_FILES), kit];
  return (await Promise.all(files.map((f) => readLessons(f)))).flat().map((l) => l.id);
}

export const allowanceHint = (project: string, group: string, spentUsd: number, limitUsd: number) =>
  `${project}: paused, ${allowanceShareText(group, spentUsd, limitUsd)}. Resume with: anton resume ${project} --budget <usd>`;

/** Jobs from before stage allowances: fill stageSpentUsd from cost.json (the runner and resume call this). */
export async function seededState(repo: string, jobDir: string, s: JobState): Promise<JobState> {
  if (s.stageSpentUsd) return s;
  // cost.json lives in the container-writable job folder: never follow a planted symlink.
  await assertJobDir(repo, jobDir);
  const raw = await readRegularFile(join(jobDir, 'cost.json'));
  let cost: unknown;
  try {
    cost = raw === undefined ? undefined : JSON.parse(raw);
  } catch {
    // Corrupt: seed nothing; spentUsd still holds the job total and the cap still applies.
  }
  return seedStageSpend(s, cost);
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await fsp.readFile(path, 'utf8'));
}

/** Which kinds of blockers the latest failures.json holds. Missing or corrupt means none. */
async function failureKinds(jobDir: string): Promise<{ security: boolean; other: boolean }> {
  try {
    const items: unknown = JSON.parse(await fsp.readFile(failuresPath(jobDir), 'utf8'));
    if (!Array.isArray(items)) return { security: false, other: false };
    const kinds = items.map((i) => (i as { kind?: unknown } | null)?.kind);
    return { security: kinds.includes('security'), other: kinds.some((k) => k !== 'security') };
  } catch {
    return { security: false, other: false };
  }
}

function pauseMessage(
  project: string,
  reason: PauseReason | undefined,
  kinds: { security: boolean; other: boolean } = { security: false, other: false },
): string {
  const risk = kinds.security
    ? ` Security findings can be accepted with: anton accept-risk ${project} <id> --reason "<text>", then: anton resume ${project} (re-verifies; the reviewers run again).` +
      ` Or: anton resume ${project} --accept-as-is delivers now and ships any other blockers too.` +
      (kinds.other ? ' Other blockers remain, so accepting risks alone will not pass verify.' : '')
    : '';
  switch (reason) {
    case 'budget_cap':
      return `${project}: paused, budget cap reached. Resume with: anton resume ${project} --budget <usd>`;
    case 'monthly_cap':
      return `${project}: paused, the overall monthly spending cap is reached. Raise budget.monthlyUsd in ~/anton/config.yaml, then: anton resume ${project}`;
    case 'round_cap':
      return `${project}: paused, round cap reached. Run: anton resume ${project} --accept-as-is (or abandon).${risk}`;
    case 'no_progress':
      return `${project}: paused, no progress between rounds. See the failure report.${risk}`;
    case 'error':
      return `${project}: paused on an error. See logs/error.log, then: anton resume ${project}`;
    default:
      return `${project}: paused (${reason ?? 'unknown'})`;
  }
}

/**
 * Background pipeline: loops on state.stage through plan → (baseline →) build ⇄ verify → deliver until a
 * waiting/paused stage. Stages persist and transition themselves (build→verify, verify→…,
 * deliver→awaiting_final_review); the runner only transitions plan→build (round 1, R1) or plan→baseline (change jobs; baseline then goes to build).
 * Build fix rounds read the persisted evidence/failure-report.md (R11); no report is passed in.
 */
export async function runUnattended(project: string, deps: RunnerDeps = {}): Promise<void> {
  let secrets: Record<string, string> = {};
  const rawLog = deps.log ?? ((l: string) => console.log(`[${new Date().toISOString()}] ${l}`));
  /** Every runner log line (it lands in logs/runner.log) is redacted with the secrets loaded so far. */
  const log = (l: string): void => rawLog(redact(l, secrets));
  const rawNotify = deps.notify ?? ((t: string, m: string) => defaultNotify(t, m));
  /** Notifications are best-effort: a failure must never turn into a run error. */
  const notify = async (t: string, m: string): Promise<void> => {
    try {
      await rawNotify(t, m);
    } catch (e) {
      log(`notify failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const stopContainer = deps.stopContainer ?? ((n: string) => dockerStopContainer(n));
  const runPlan = deps.runPlan ?? defaultRunPlan;
  const runBaseline = deps.runBaseline ?? defaultRunBaseline;
  const runBuild = deps.runBuild ?? defaultRunBuild;
  const runVerify = deps.runVerify ?? defaultRunVerify;
  const runDeliver = deps.runDeliver ?? defaultRunDeliver;

  const { repoPath: repo } = await getProject(project);
  const release = await (deps.acquireLock ?? defaultAcquireLock)(repo);
  let startedContainer = false;
  let containerBinding: RunContainerBinding | undefined;
  /**
   * The end-of-run notification is sent only after the container is stopped and the lock released,
   * so a user acting on it (reject/resume) doesn't race this runner's shutdown.
   */
  let final: string | undefined;
  try {
    const jobId = await currentJobId(repo);
    const jobDir = jobDirOf(repo, jobId);
    if (!deps.startContainer) {
      const holder = await readRunLock(repo);
      if (!holder?.nonce || holder.stopping || holder.pid !== process.pid || !RUN_NONCE.test(holder.nonce)
        || !holder.nonce.startsWith(`${process.pid}.`)) throw new Error('The runner could not identify its run lock acquisition.');
      containerBinding = { project, jobId, runNonce: holder.nonce };
    }
    let state = await loadState(jobDir);
    if (!state.startedAt) {
      // First time the runner touches this job: the clock for time-to-deliver starts here and survives pauses and resumes.
      state = { ...state, startedAt: new Date().toISOString() };
      await saveState(jobDir, state);
    }
    const bench = state.bench !== undefined;
    if (!ACTIVE_STAGES.includes(state.stage)) {
      log(`nothing to run (stage: ${state.stage})`);
      return;
    }
    try {
      await assertOnJobBranch(repo, state, deps.currentBranch);
      state = await seededState(repo, jobDir, state);
      let spec: SpecDoc | undefined;
      let plan: Plan | undefined;
      const getSpec = async () => (spec ??= SpecDocBaseSchema.parse(await readJson(join(jobDir, 'spec.approved.json'))));
      const kitName = (await getSpec()).kit;
      const kit = deps.kit ?? kitByName(kitName);
      // Before any container or spend: a listed plugin that is not installed fails here, not mid-stage.
      await writeRunRecord(repo, jobDir, await pluginsForJob(kitName), await activeLessonIds(kitName));
      startedContainer = true;
      const container = deps.startContainer
        ? await deps.startContainer(project, repo, kit)
        : await startOrReuseContainer(project, repo, kit, defaultExec, ensureImage, containerBinding);
      secrets = await loadSecrets(project);
      const getPlan = async () => (plan ??= PlanSchema.parse(await readJson(join(jobDir, 'plan.json'))));
      const config = await loadAntonConfig();
      const ctx = (stage: string): StageCtx => ({ project, repo, container, jobDir, state, stage, secrets, kit: kitName, config });
      let lastVerify: DeliverInput;
      const progress = (stage: 'build' | 'verify') => (deps.startProgress ?? startStageProgress)({
        stage, loadState: () => loadState(jobDir), publish: (s, m) => publishJobMilestone(s, m, deps.publishMilestone),
      });

      while (ACTIVE_STAGES.includes(state.stage)) {
        log(`stage: ${state.stage} (round ${state.round})`);
        // Fire and forget: a slow or missing Slack must never delay the stage. Build is announced by
        // each area as it starts (stages/build.ts), so the Tech Lead stays quiet there.
        if (state.stage !== 'build') {
          void publishJobMilestone(state, {
            kind: 'stage-started', occurrence: `${state.stage}-r${state.round}-p${state.pauses ?? 0}`,
            stage: state.stage as 'plan' | 'baseline' | 'verify' | 'deliver', round: state.round,
          }, deps.publishMilestone);
        }
        switch (state.stage) {
          case 'plan': {
            const r = await runPlan(ctx('plan'), await getSpec());
            plan = r.plan;
            // Change jobs record a baseline first; it moves the job to build (round 1).
            state = r.state.kind === 'change' ? transition(r.state, 'baseline') : transition(r.state, 'build', { round: 1 });
            await saveState(jobDir, state);
            await publishJobMilestone(state, { kind: 'plan-ready', occurrence: 'plan', count: plan.tasks.length }, deps.publishMilestone);
            break;
          }
          case 'baseline':
            state = await runBaseline(ctx('baseline'), kit, await getPlan());
            break;
          case 'build': {
            const stopProgress = progress('build');
            try {
              state = await runBuild(ctx('build'), await getSpec(), await getPlan());
            } finally {
              stopProgress();
            }
            break;
          }
          case 'verify': {
            const stopProgress = progress('verify');
            try {
              const r = await runVerify(ctx('verify'), kit, await getSpec(), await getPlan(), deps.verifyDeps);
              lastVerify = { results: r.results, runOk: r.runOk };
              state = r.state;
            } finally {
              stopProgress();
            }
            break;
          }
          case 'deliver':
            state = await runDeliver(ctx('deliver'), await getSpec(), await getPlan(), lastVerify);
            break;
        }
      }
      log(`stopped at stage: ${state.stage}`);
      if (state.stage === 'paused' && state.pauseReason) {
        await publishJobMilestone(state, { kind: 'paused', occurrence: `paused-${state.pauses ?? 0}`, reason: state.pauseReason }, deps.publishMilestone);
      }
      if (!bench) {
        if (state.stage === 'paused') final = pauseMessage(project, state.pauseReason, await failureKinds(jobDir));
        else if (state.stage === 'awaiting_final_review') {
          final = `${project}: ready for review. See REPORT.md, then: anton approve ${project}`;
        }
      }
    } catch (e) {
      // AllowanceExceeded and MonthlyCapReached subclass BudgetExceeded, so they are tested first.
      const reason: PauseReason = e instanceof MonthlyCapReached ? 'monthly_cap'
        : e instanceof AllowanceExceeded ? 'allowance' : e instanceof BudgetExceeded ? 'budget_cap' : 'error';
      const msg = e instanceof Error ? (e.stack ?? e.message) : String(e);
      log(`${reason}: ${e instanceof Error ? e.message : String(e)}`);
      if (reason === 'error') {
        await fsp.mkdir(join(jobDir, 'logs'), { recursive: true });
        await fsp.appendFile(join(jobDir, 'logs', 'error.log'), redact(`[${new Date().toISOString()}] ${msg}\n`, secrets));
      }
      // Stages persist cost as they go; pause from the latest saved state.
      const latest = await loadState(jobDir);
      if (ACTIVE_STAGES.includes(latest.stage)) {
        const paused = pause(latest, reason);
        await saveState(jobDir, paused);
        await publishJobMilestone(paused, { kind: 'paused', occurrence: `paused-${paused.pauses ?? 0}`, reason }, deps.publishMilestone);
        if (!bench) final = e instanceof AllowanceExceeded ? allowanceHint(project, e.group, e.spentUsd, e.limitUsd) : pauseMessage(project, reason);
      }
    }
  } finally {
    try {
      if (startedContainer) {
        const id = containerBinding
          ? await findRunContainer(containerBinding).catch(() => undefined)
          : containerName(project);
        if (id) await stopContainer(id);
      }
    } finally {
      try {
        await release();
      } finally {
        if (final) await notify('Son of Anton', final);
      }
    }
  }
}
