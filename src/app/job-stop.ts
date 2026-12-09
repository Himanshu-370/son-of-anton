import { setTimeout as delay } from 'node:timers/promises';
import { acquireStoppedRun, readRunLock, RUN_NONCE, RunLockChanged } from '../core/lock.js';
import { pause, type JobState, type Stage } from '../core/state.js';
import { CONTAINER_ID, findRunContainer, removeRunContainer } from '../docker/container.js';
import { ACTIVE_STAGES } from '../pipeline/runner.js';
import { publishJobMilestone } from '../core/milestones.js';
import { decide, loadJob, mismatch, refused, stale, targetOf, type ActionOutcome, type ActionTarget, type JobActionDeps, type LoadedJob } from './job-core.js';

export type StopProcessDeps = {
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  sleep?: (ms: number) => Promise<void>;
  findRunContainer?: typeof findRunContainer;
  removeRunContainer?: (id: string) => Promise<void>;
};

type StopDeps = Pick<JobActionDeps, 'out' | 'err' | 'lockWaitMs' | 'listTags'> & StopProcessDeps;

/** Bind a stop preview to a single, nonce-bearing acquisition of the project's run lock. */
export async function stopTarget(job: LoadedJob): Promise<(ActionTarget & { runNonce: string }) | undefined> {
  const holder = await readRunLock(job.repo);
  if (!holder?.nonce || holder.stopping || !RUN_NONCE.test(holder.nonce) || !holder.nonce.startsWith(`${holder.pid}.`)) return undefined;
  return { ...targetOf(job), runNonce: holder.nonce };
}

/** Stop only the bound runner. Docker's reusable project name does not identify its container. */
export async function stopJob(target: ActionTarget, d: StopDeps, opts: { allowIdle?: boolean } = {}): Promise<ActionOutcome> {
  const { project } = target;
  const changed = () => {
    d.err(`${project}: the runner or job changed after this stop was requested.`);
    return stale;
  };
  if (target.runNonce === undefined && !opts.allowIdle) return changed();
  if (target.runNonce !== undefined && !RUN_NONCE.test(target.runNonce)) return changed();
  const job = await loadJob(project);
  const { runNonce, ...jobTarget } = target;
  const currentJob = async () => {
    const fresh = await loadJob(project);
    return fresh.repo === job.repo && (await mismatch(fresh, jobTarget, d.listTags, true)) === undefined;
  };
  const currentHolder = async () => {
    const holder = await readRunLock(job.repo);
    if (runNonce === undefined ? holder !== undefined : holder?.nonce !== runNonce || holder.stopping || !runNonce.startsWith(`${holder.pid}.`)) {
      throw new RunLockChanged();
    }
    return holder;
  };
  const kill = d.kill ?? ((pid, signal) => { process.kill(pid, signal); });
  const sleep = d.sleep ?? delay;
  const alive = (pid: number): boolean => {
    try {
      kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM';
    }
  };

  try {
    if (!(await currentJob())) return changed();
    const holder = await currentHolder();
    if (holder && alive(holder.pid)) {
      const { pid } = holder;
      d.out(`Stopping ${project} (pid ${pid})…`);
      await currentHolder();
      try {
        kill(pid, 'SIGTERM');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
      }
      for (let waited = 0; waited < 10_000 && alive(pid); waited += 250) await sleep(250);
      if (alive(pid)) {
        if (!(await currentJob())) return changed();
        d.out('Still running after 10s; sending SIGKILL.');
        await currentHolder();
        try {
          kill(pid, 'SIGKILL');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
        }
        for (let waited = 0; waited < 2_000 && alive(pid); waited += 250) await sleep(250);
      }
      if (alive(pid)) {
        d.err(`pid ${pid} is still alive. The pause was not recorded.`);
        return refused();
      }
    } else {
      d.out(`${project} has no running process.`);
    }

    const release = await acquireStoppedRun(job.repo, holder);
    try {
      if (!(await currentJob())) return changed();
      if (runNonce) {
        try {
          const id = await (d.findRunContainer ?? findRunContainer)({ project, jobId: target.jobId, runNonce });
          if (id && CONTAINER_ID.test(id)) {
            if (!(await currentJob())) return changed();
            await (d.removeRunContainer ?? removeRunContainer)(id);
          } else d.out('No Docker container could be verified for this runner acquisition.');
        } catch {
          d.err('Docker cleanup failed for the stopped runner. Check Docker before resuming.');
        }
      }
      return await interruptJob(jobTarget, d, { matchStage: true, expectedRepo: job.repo });
    } finally {
      await release();
    }
  } catch (e) {
    if (e instanceof RunLockChanged) return changed();
    const why = e instanceof Error ? e.message : String(e);
    d.err(`${project}: the pause was not recorded (${why}). Check its status before retrying.`);
    return refused();
  }
}

/**
 * Record a runner interruption under the decision lock. The same job is paused only if it is in an active stage.
 * A stop request can additionally require the captured stage and repository.
 */
export async function interruptJob(
  target: ActionTarget,
  d: Pick<JobActionDeps, 'out' | 'err' | 'lockWaitMs' | 'listTags'>,
  opts: { matchStage?: boolean; expectedRepo?: string } = {},
): Promise<ActionOutcome> {
  const p = target.project;
  return decide<{ paused: JobState | undefined; stage: Stage }>(target, {
    nothing: `${p} changed before the stop`,
    staleNote: "The run was stopped, but the job's state was not changed.",
    matchStage: opts.matchStage ?? false,
    check: async (job) => {
      if (opts.expectedRepo === undefined || job.repo === opts.expectedRepo) return true;
      d.err(`${p}: the project location changed. The pause was not recorded.`);
      return false;
    },
    apply: async (job) => {
      if (!ACTIVE_STAGES.includes(job.state.stage)) return { result: { paused: undefined, stage: job.state.stage } };
      const paused = pause(job.state, 'interrupted');
      return { state: paused, result: { paused, stage: job.state.stage } };
    },
    after: async (_job, { paused, stage }) => {
      if (!paused) {
        d.out(`${p}: stopped (stage: ${stage}).`);
        return;
      }
      await publishJobMilestone(paused, { kind: 'paused', occurrence: `paused-${paused.pauses ?? 0}`, reason: 'interrupted' });
      d.out(`${p}: paused (interrupted) at ${stage}. Continue with: anton resume ${p}`);
    },
  }, d);
}

