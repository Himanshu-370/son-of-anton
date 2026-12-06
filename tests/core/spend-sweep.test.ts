import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readMonthlySpend, reserveSpend, type SpendEntry } from '../../src/core/spend-log.js';
import { sweepStaleBuildHolds } from '../../src/core/spend-sweep.js';

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'sweep-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const now = new Date('2026-12-07T12:00:00.000Z');
const hold = (id: string, over: Partial<SpendEntry> = {}): SpendEntry => ({
  id, at: '2026-12-07T10:00:00.000Z', source: 'build', project: 'p1', usd: 5, ...over,
});
const month = '2026-12';

describe('sweepStaleBuildHolds', () => {
  it('releases a build hold whose project is not running', async () => {
    await reserveSpend(hold('build:a'), undefined, home);
    const r = await sweepStaleBuildHolds({ isProjectRunning: async () => false, now, home });
    expect(r).toEqual({ released: ['build:a'], usd: 5 });
    expect((await readMonthlySpend(month, home)).reservedUsd).toBe(0);
  });
  it('keeps a hold whose project is running', async () => {
    await reserveSpend(hold('build:a'), undefined, home);
    const r = await sweepStaleBuildHolds({ isProjectRunning: async () => true, now, home });
    expect(r.released).toEqual([]);
    expect((await readMonthlySpend(month, home)).reservedUsd).toBe(5);
  });
  it('keeps a hold made in the last 5 minutes (a job may be starting)', async () => {
    await reserveSpend(hold('build:a', { at: '2026-12-07T11:57:00.000Z' }), undefined, home);
    expect((await sweepStaleBuildHolds({ isProjectRunning: async () => false, now, home })).released).toEqual([]);
  });
  it('leaves non-build holds and holds with no project alone', async () => {
    await reserveSpend(hold('router:x', { source: 'router' }), undefined, home);
    await reserveSpend(hold('build:noproj', { project: undefined }), undefined, home);
    expect((await sweepStaleBuildHolds({ isProjectRunning: async () => false, now, home })).released).toEqual([]);
  });
});
