import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendHistory, estimateCost, readHistory, type HistoryEntry } from '../../src/core/history.js';

const e = (spentUsd: number, over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  jobId: 'j', project: 'p', kind: 'new', kit: 'fallback', checks: 4, spentUsd, stageUsd: {}, at: '2026-01-01T00:00:00.000Z', ...over,
});
const want = { kind: 'new', kit: 'fallback', checks: 4 } as const;

describe('history', () => {
  it('corrupt history lines are skipped', async () => {
    const home = await mkdtemp(join(tmpdir(), 'anton-hist-'));
    expect(await readHistory(home)).toEqual([]);
    await appendHistory(e(1, { jobId: 'j1' }), home);
    await writeFile(join(home, 'history.jsonl'), (await readFile(join(home, 'history.jsonl'), 'utf8')) + 'not json\n{"jobId":1}\n');
    await appendHistory(e(2, { jobId: 'j2' }), home);
    expect((await readHistory(home)).map((x) => x.spentUsd)).toEqual([1, 2]);
  });

  it('fewer than 3 similar jobs: no estimate', () => {
    expect(estimateCost([e(1), e(2)], want)).toBeUndefined();
  });

  it('estimate uses same kind, kit and ±50% checks', () => {
    const h = [e(1), e(2), e(3), e(100, { kind: 'change' }), e(100, { kit: 'web' }), e(100, { checks: 7 }), e(100, { checks: 1 }), e(4, { checks: 6 }), e(5, { checks: 2 })];
    expect(estimateCost(h, want)?.n).toBe(5);
  });

  it('p25–p75 range', () => {
    const r = estimateCost([e(1), e(2), e(3), e(4), e(5)], want)!;
    expect(r).toEqual({ lowUsd: 2, highUsd: 4, n: 5 });
    const r2 = estimateCost([e(1), e(2), e(3), e(10)], want)!;
    expect(r2.lowUsd).toBeCloseTo(1.75);
    expect(r2.highUsd).toBeCloseTo(4.75);
  });

  it('two lines with the same jobId count once, with the later spentUsd', async () => {
    const home = await mkdtemp(join(tmpdir(), 'anton-hist-'));
    await appendHistory(e(1, { jobId: 'a' }), home);
    await appendHistory(e(2, { jobId: 'b' }), home);
    await appendHistory(e(9, { jobId: 'a' }), home);
    const h = await readHistory(home);
    expect(h.map((x) => [x.jobId, x.spentUsd])).toEqual([['a', 9], ['b', 2]]);
  });

  it('the same jobId in two projects gives two entries (C1)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'anton-hist-'));
    await appendHistory(e(1, { jobId: '1-init', project: 'alpha' }), home);
    await appendHistory(e(2, { jobId: '1-init', project: 'beta' }), home);
    await appendHistory(e(5, { jobId: '1-init', project: 'alpha' }), home);
    const h = await readHistory(home);
    expect(h.map((x) => [x.project, x.spentUsd])).toEqual([['alpha', 5], ['beta', 2]]);
  });

  it('a half-written last line does not fuse with the next one', async () => {
    const home = await mkdtemp(join(tmpdir(), 'anton-hist-'));
    await writeFile(join(home, 'history.jsonl'), '{"jobId":"x","proj');
    await appendHistory(e(3, { jobId: 'c' }), home);
    expect((await readHistory(home)).map((x) => x.jobId)).toEqual(['c']);
  });

  it('old history lines without new fields still parse', async () => {
    const home = await mkdtemp(join(tmpdir(), 'anton-hist-'));
    await writeFile(join(home, 'history.jsonl'), JSON.stringify({ jobId: 'o', project: 'p', kind: 'new', kit: 'fallback', checks: 2, spentUsd: 1, stageUsd: {}, at: 'x' }) + '\n');
    expect((await readHistory(home)).map((x) => x.jobId)).toEqual(['o']);
    await appendHistory(e(2, { jobId: 'n', firstTryPass: 0.5, rounds: 2, rejects: 1, lessons: ['L1'], bench: 'b1' }), home);
    expect((await readHistory(home))[1]).toMatchObject({ firstTryPass: 0.5, rounds: 2, rejects: 1, lessons: ['L1'], bench: 'b1' });
  });

  it('bench lines are ignored by the estimate', () => {
    expect(estimateCost([e(1), e(2), e(3, { bench: 'b' }), e(4, { bench: 'b' })], want)).toBeUndefined();
    expect(estimateCost([e(1), e(2), e(3), e(100, { bench: 'b' })], want)?.n).toBe(3);
  });

  it('adds a minutes range once 3 similar jobs have a duration', () => {
    const m = (min: number, usd: number) => e(usd, { durationMs: min * 60_000 });
    const r = estimateCost([m(10, 1), m(20, 2), m(30, 3), m(40, 4), m(50, 5)], want)!;
    expect(r.minutes).toEqual({ low: 20, high: 40 });
  });

  it('leaves minutes out when fewer than 3 jobs have a duration', () => {
    const r = estimateCost([e(1, { durationMs: 60_000 }), e(2), e(3), e(4)], want)!;
    expect(r).not.toHaveProperty('minutes');
  });

  it('keeps durationMs when a line is read back', async () => {
    const home = await mkdtemp(join(tmpdir(), 'anton-hist-'));
    await appendHistory(e(1, { durationMs: 123_000 }), home);
    expect((await readHistory(home))[0]?.durationMs).toBe(123_000);
  });
});
