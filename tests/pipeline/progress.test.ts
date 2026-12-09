import { describe, expect, it, vi } from 'vitest';
import { startStageProgress } from '../../src/pipeline/progress.js';
import { eventText, MilestoneSchema } from '../../src/slack/events.js';
import type { JobState } from '../../src/core/state.js';

const state = (over: Partial<JobState> = {}): JobState => ({
  jobId: '1-init', project: 'p', stage: 'verify', round: 2, maxRounds: 3, budgetUsd: 10, spentUsd: 0.123,
  warned80: false, completedTasks: [], startedAt: '2026-12-09T10:00:00.000Z', updatedAt: 'x', ...over,
});

function harness(over: Partial<Parameters<typeof startStageProgress>[0]> = {}) {
  let tick: (() => void) | undefined;
  let reads = 0;
  const cleared = vi.fn();
  const publish = vi.fn(async () => {});
  const stop = startStageProgress({
    stage: 'verify',
    loadState: async () => state(),
    publish,
    intervalMs: 300_000,
    // The first reading is when the stage starts; every later one is 7.5 minutes after that.
    now: () => Date.parse(reads++ === 0 ? '2026-12-09T10:00:00.000Z' : '2026-12-09T10:07:30.000Z'),
    setInterval: (fn) => { tick = fn; return 1 as never; },
    clearInterval: cleared,
    ...over,
  });
  return { fire: async () => { tick?.(); await new Promise((r) => setTimeout(r, 0)); }, stop, cleared, publish };
}

describe('startStageProgress', () => {
  it('publishes minutes and spend from the saved state on each tick', async () => {
    const h = harness();
    await h.fire();
    expect(h.publish).toHaveBeenCalledWith(expect.objectContaining({ spentUsd: 0.123 }), {
      kind: 'stage-progress', occurrence: 'verify-r2-p0-t1', stage: 'verify', round: 2, minutes: 8, spentUsd: 0.12,
    });
  });
  it('numbers each tick so Slack does not treat them as repeats', async () => {
    const h = harness();
    await h.fire();
    await h.fire();
    expect(h.publish.mock.calls.map((c) => (c[1] as { occurrence: string }).occurrence)).toEqual(['verify-r2-p0-t1', 'verify-r2-p0-t2']);
  });
  it('stop clears the timer and nothing is sent after it', async () => {
    const h = harness();
    h.stop();
    expect(h.cleared).toHaveBeenCalled();
    await h.fire();
    expect(h.publish).not.toHaveBeenCalled();
  });
  it('a failing state read or publish never throws', async () => {
    const h = harness({ loadState: async () => { throw new Error('gone'); } });
    await expect(h.fire()).resolves.toBeUndefined();
    const g = harness({ publish: vi.fn(async () => { throw new Error('slack down'); }) });
    await expect(g.fire()).resolves.toBeUndefined();
  });
});

describe('stage-progress milestone', () => {
  const event = { scope: 'job', source: 'factory', project: 'p', jobId: '1-init', kind: 'stage-progress', occurrence: 'verify-r2-p0-t1', stage: 'verify', round: 2, minutes: 8, spentUsd: 0.12 } as const;
  it('is accepted by the schema', () => {
    expect(MilestoneSchema.safeParse(event).success).toBe(true);
  });
  it('reads as plain, fixed wording with only numbers from the job', () => {
    expect(eventText(event)).toBe('Verify is still running (round 2, 8 min in, $0.12 spent so far)');
  });
  it('rejects an unknown stage', () => {
    expect(MilestoneSchema.safeParse({ ...event, stage: 'deploy to prod' }).success).toBe(false);
  });
});
