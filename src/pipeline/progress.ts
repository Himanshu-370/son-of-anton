import type { JobState } from '../core/state.js';
import type { JobMilestone } from '../slack/job-milestones.js';

/** A stage that can run long enough for the owner to wonder if it is stuck. */
export type ProgressStage = 'build' | 'verify';

export type ProgressDeps = {
  stage: ProgressStage;
  loadState: () => Promise<JobState>;
  publish: (state: JobState, milestone: JobMilestone) => Promise<void>;
  /** How often to report while the stage runs. */
  intervalMs?: number;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: never) => void;
};

export const PROGRESS_INTERVAL_MS = 5 * 60_000;

/**
 * Posts a "still running" line every few minutes while a stage runs, with the minutes it has taken and the spend so far
 * (both read from the job's saved state, never from agent text). Quick stages finish before the first tick and post nothing.
 * Returns a function that stops it. A failed read or send is ignored: progress is a courtesy, not part of the job.
 */
export function startStageProgress(d: ProgressDeps): () => void {
  const now = d.now ?? Date.now;
  const begun = now();
  let tickNo = 0;
  let stopped = false;
  const handle = (d.setInterval ?? setInterval)(() => {
    if (stopped) return;
    const n = ++tickNo;
    void (async () => {
      try {
        const s = await d.loadState();
        if (stopped) return;
        await d.publish(s, {
          kind: 'stage-progress', occurrence: `${d.stage}-r${s.round}-p${s.pauses ?? 0}-t${n}`,
          stage: d.stage, round: s.round, minutes: Math.round((now() - begun) / 60_000), spentUsd: Math.round(s.spentUsd * 100) / 100,
        });
      } catch {
        // Ignored on purpose.
      }
    })();
  }, d.intervalMs ?? PROGRESS_INTERVAL_MS);
  // Never keep the process alive just for this timer.
  (handle as { unref?: () => void }).unref?.();
  return () => {
    stopped = true;
    (d.clearInterval ?? clearInterval)(handle as never);
  };
}
