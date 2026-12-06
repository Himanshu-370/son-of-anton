import { describe, expect, it } from 'vitest';
import { averageJobCost, presetSummary } from '../../src/core/cost-preview.js';
import type { SpendEntry } from '../../src/core/spend-log.js';

const row = (id: string, jobId: string, usd: number, over: Partial<SpendEntry> = {}): SpendEntry => ({
  id, at: '2026-12-01T00:00:00.000Z', source: 'build', project: 'p', jobId, usd, ...over,
});

describe('presetSummary', () => {
  it('lists each model a preset uses with its roles and price per million tokens', () => {
    const economy = presetSummary('economy');
    const opus = economy.find((m) => m.model === 'claude-opus-5-5');
    expect(opus).toBeUndefined(); // economy moves pm and tech_lead off opus
    const sonnet = economy.find((m) => m.model === 'claude-sonnet-5-5')!;
    expect(sonnet.roles).toContain('pm');
    expect(sonnet).toMatchObject({ inPerM: 2, outPerM: 10 });
  });
  it('balanced keeps opus for the pm and tech lead', () => {
    expect(presetSummary('balanced').find((m) => m.model === 'claude-opus-5-5')!.roles).toEqual(['pm', 'tech_lead']);
  });
});

describe('averageJobCost', () => {
  it('averages settled build spend per job', () => {
    expect(averageJobCost([row('a', 'j1', 1), row('b', 'j1', 2), row('c', 'j2', 3)])).toEqual({ jobs: 2, avgUsd: 3 });
  });
  it('ignores non-build rows and rows without a job', () => {
    expect(averageJobCost([row('a', 'j1', 1, { source: 'chat' }), row('b', 'x', 1, { jobId: undefined })])).toEqual({ jobs: 0, avgUsd: 0 });
  });
  it('keeps jobs of different projects apart', () => {
    expect(averageJobCost([row('a', 'j1', 1), row('b', 'j1', 1, { project: 'q' })]).jobs).toBe(2);
  });
});
