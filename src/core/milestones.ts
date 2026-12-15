import { z } from 'zod';
import { PAUSE_REASONS, type JobState } from './state.js';

/**
 * The job milestone vocabulary and the one way the engine reports one. The engine only knows this file: whoever
 * wants milestones (today the Slack outbox) registers a sink at startup, so stages and the pipeline never import Slack.
 */

export const projectId = z.string().max(72).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const jobId = z.string().max(72).regex(/^[1-9]\d*-[a-z0-9]+(?:-[a-z0-9]+)*$/);
const occurrence = z.string().max(96).regex(/^[A-Za-z0-9]+(?:[-_:.][A-Za-z0-9]+)*$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const checkId = z.string().regex(/^AC-[1-9]\d{0,5}$/);
const deliveryId = z.string().regex(/^delivered-[1-9]\d{0,14}$/);
const count = z.number().int().min(0).max(1_000_000).optional();
const counts = { count, passed: count, failed: count };
const job = { scope: z.literal('job'), source: z.enum(['factory', 'bench']), project: projectId, jobId, ...counts };
const workspace = { scope: z.literal('workspace'), occurrence, ...counts };

export const MilestoneSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...job, kind: z.literal('spec-ready'), occurrence: digest }),
  z.strictObject({ ...job, kind: z.literal('delivery-ready'), occurrence: deliveryId }),
  z.strictObject({
    ...job, kind: z.literal('screenshot-ready'),
    occurrence: z.string().regex(/^AC-[1-9]\d{0,5}:[a-f0-9]{64}$/),
    checkId, sha256: digest,
  }).refine(({ occurrence, checkId, sha256 }) => occurrence === `${checkId}:${sha256}`),
  z.strictObject({ ...job, kind: z.literal('build-handoff'), occurrence, role: z.enum(['frontend', 'backend', 'infra']) }),
  z.strictObject({ ...job, kind: z.enum(['spec-questions', 'spec-reminder']), occurrence: z.string().regex(/^round-[1-9]\d{0,5}$/) }),
  z.strictObject({ ...job, kind: z.literal('spec-stopped'), occurrence: z.string().uuid() }),
  // One per pause, whatever its reason: the occurrence is the pause number the card is bound to.
  z.strictObject({ ...job, kind: z.literal('paused'), occurrence: z.string().regex(/^paused-\d{1,15}$/), reason: z.enum(PAUSE_REASONS) }),
  z.strictObject({
    ...job, occurrence,
    kind: z.enum(['plan-ready', 'checks-complete', 'code-review-complete', 'security-review-complete', 'budget-warning', 'budget-paused', 'unusual-burn', 'preview-expired']),
  }),
  // Posted when a stage begins, so the owner knows which agent is working. Fixed words; the round comes from saved state.
  z.strictObject({
    ...job, kind: z.literal('stage-started'), occurrence: z.string().regex(/^(plan|baseline|build|verify|deliver)-r\d{1,6}-p\d{1,6}$/),
    // 'build' is no longer sent (each area announces itself) but old outbox files hold it, and one unreadable entry stops all delivery.
    stage: z.enum(['plan', 'baseline', 'build', 'verify', 'deliver']), round: z.number().int().min(0).max(1_000),
  }),
  // Posted when one agent starts its part of a stage (an area building, a reviewer reading), so the owner sees who holds the work.
  z.strictObject({
    ...job, kind: z.literal('agent-started'), occurrence: z.string().regex(/^[a-z_]{1,30}-r\d{1,6}-x\d{1,6}-(build|fix)$/),
    agent: z.enum(['infra', 'backend', 'frontend', 'code_reviewer', 'security_reviewer']),
    round: z.number().int().min(0).max(1_000), mode: z.enum(['build', 'fix']),
  }),
  // A "still running" line while a long stage runs: fixed words plus numbers the host computed from saved state.
  z.strictObject({
    ...job, kind: z.literal('stage-progress'), occurrence: z.string().regex(/^(build|verify)-r\d{1,6}-p\d{1,6}-t\d{1,6}$/),
    stage: z.enum(['build', 'verify']), round: z.number().int().min(0).max(1_000),
    minutes: z.number().int().min(0).max(100_000), spentUsd: z.number().min(0).max(100_000),
  }),
  z.strictObject({ ...workspace, kind: z.enum(['lesson-proposed', 'bench-summary', 'plugin-updated', 'spend-warning', 'spend-summary']) }),
]);

export type Milestone = z.infer<typeof MilestoneSchema>;

type WithoutJobIdentity<T> = T extends unknown ? Omit<T, 'scope' | 'source' | 'project' | 'jobId'> : never;
export type JobMilestone = WithoutJobIdentity<Extract<Milestone, { scope: 'job' }>>;

/** `home` is Anton's data directory when a caller works in a non-default one (tests). */
export type MilestoneSink = (event: Milestone, ctx?: { home?: string }) => Promise<void>;

let sink: MilestoneSink | undefined;

/** Called once at startup by whoever delivers milestones. With no sink, milestones are dropped. */
export function registerMilestoneSink(next: MilestoneSink | undefined): void {
  sink = next;
}

/** Report any milestone through the registered sink; never throws. */
export async function emitMilestone(event: Milestone, ctx?: { home?: string }): Promise<void> {
  try {
    await sink?.(event, ctx);
  } catch {
    // The factory continues when delivery is unavailable.
  }
}

/** A Retro's lesson-proposed occurrence names its job; the coach card lists that job's queued proposals. */
export const lessonOccurrence = (project: string, jobId: string) => `${project}:${jobId}`;
export function lessonOccurrenceJob(occurrence: string): { project: string; jobId: string } | undefined {
  const [project, jobId, ...rest] = occurrence.split(':');
  return project && jobId && !rest.length && projectId.safeParse(project).success && jobId.length <= 72 ? { project, jobId } : undefined;
}

export async function publishJobMilestone(
  state: JobState, milestone: JobMilestone, publish: MilestoneSink = emitMilestone,
): Promise<void> {
  if (state.bench !== undefined) return;
  try {
    await publish({ ...milestone, scope: 'job', source: 'factory', project: state.project, jobId: state.jobId });
  } catch {
    // Milestone delivery is optional. Local state remains authoritative.
  }
}
