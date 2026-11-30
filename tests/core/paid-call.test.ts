import Anthropic from '@anthropic-ai/sdk';
import type { Message, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/messages';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PRICES } from '../../src/agent/pricing.js';
import { paidClaudeCall, reservePaid, settlePaidById, type PaidSpec } from '../../src/core/paid-call.js';
import { markSpendReconciled, readMonthlySpend, readSpendLog, recordSpend } from '../../src/core/spend-log.js';
import { chatSpentUsd, slackChatPool } from '../../src/slack/chat-budget.js';

// No real model calls: a fake client, and the real ledgers in a temporary home.
const MODEL = 'claude-haiku-5-5';
const price = PRICES[MODEL]!;
const TEAM = 'T0FAKE';
const NOW = Date.UTC(2026, 10, 15, 12);
const MONTH = '2026-11';
const params = { model: MODEL, max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] } as MessageCreateParamsNonStreaming;
const reply = (usage: unknown = { input_tokens: 1000, output_tokens: 50 }) =>
  ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }], usage }) as Message;
const cost = (1000 * price.inPerM + 50 * price.outPerM) / 1e6;

let home: string;
let n = 0;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), 'anton-paid-call-')); });

const spec = (over: Partial<PaidSpec> & { monthlyUsd?: number } = {}): PaidSpec => {
  const { monthlyUsd, ...rest } = over;
  const requestId = (++n).toString(16).padStart(32, '0');
  return {
    id: `chat:${TEAM}:${requestId}`, source: 'chat', model: MODEL, at: NOW, home,
    pool: slackChatPool({ teamId: TEAM, requestId, now: NOW, home, monthlyUsd: monthlyUsd ?? 5 }), ...rest,
  };
};
const call = (s: PaidSpec, send: () => Promise<Message>, extra: { perCallUsd?: number } = {}) =>
  paidClaudeCall({ spec: s, client: { send: vi.fn(send) }, params, inputBytes: 2000, price, ...extra });
const month = () => readMonthlySpend(MONTH, home);
const capAt = async (usd: number, spent = 0) => {
  await writeFile(join(home, 'config.yaml'), `budget:\n  monthlyUsd: ${usd}\n`);
  await markSpendReconciled(new Date(NOW), home);
  if (spent) await recordSpend({ id: 'earlier', at: new Date(NOW).toISOString(), source: 'build', usd: spent }, home);
};

describe('paid call: settling', () => {
  it('books the real cost in the spend log and the pool, with tokens, and returns it', async () => {
    const s = spec();
    const r = await call(s, async () => reply());
    expect(r).toMatchObject({ ok: true, costUsd: expect.closeTo(cost, 10) });
    expect(await month()).toEqual({ settledUsd: expect.closeTo(cost, 10), reservedUsd: 0 });
    expect((await readSpendLog(home)).entries[0]).toMatchObject({ id: s.id, source: 'chat', model: MODEL, vendor: 'anthropic', tokens: { input: 1000, output: 50 } });
    expect(await chatSpentUsd(TEAM, NOW, { home })).toBeCloseTo(cost, 10);
  });

  it('keeps the full hold when the outcome is unknown, and never sends the same request twice', async () => {
    const s = spec();
    const send = vi.fn(async () => { throw new Error('socket hang up'); });
    const r = await paidClaudeCall({ spec: s, client: { send }, params, inputBytes: 2000, price });
    expect(r).toMatchObject({ ok: false, reason: 'provider_error', unbilled: false });
    const held = (await month()).reservedUsd;
    expect(held).toBeGreaterThan(cost);
    expect(await chatSpentUsd(TEAM, NOW, { home })).toBeGreaterThan(cost);
    expect(await reservePaid(s, 0.01)).toEqual({ ok: false, reason: 'duplicate' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('books $0 in both ledgers when the API rejected the request before any work', async () => {
    const r = await call(spec(), async () => { throw new Anthropic.APIError(400, { type: 'error' }, 'rejected', new Headers()); });
    expect(r).toMatchObject({ ok: false, reason: 'provider_error', unbilled: true });
    expect(await month()).toEqual({ settledUsd: 0, reservedUsd: 0 });
    expect(await chatSpentUsd(TEAM, NOW, { home })).toBe(0);
  });

  it('treats a 5xx or a 429 as an unknown outcome, not as unbilled', async () => {
    for (const status of [429, 500, 529]) {
      const r = await call(spec(), async () => { throw new Anthropic.APIError(status, { type: 'error' }, 'busy', new Headers()); });
      expect(r).toMatchObject({ ok: false, reason: 'provider_error', unbilled: false });
    }
  });

  it('keeps the hold, and returns no cost, when the usage is not valid', async () => {
    const r = await call(spec(), async () => reply({ input_tokens: -5, output_tokens: 1 }));
    expect(r).toMatchObject({ ok: true });
    expect((r as { costUsd?: number }).costUsd).toBeUndefined();
    expect((await month()).reservedUsd).toBeGreaterThan(0);
    expect((await month()).settledUsd).toBe(0);
  });

  it('works without a pool: only the spend log is held and settled', async () => {
    const s = spec({ pool: undefined });
    expect(await call(s, async () => reply())).toMatchObject({ ok: true });
    expect((await readMonthlySpend(MONTH, home)).settledUsd).toBeCloseTo(cost, 10);
    expect(await chatSpentUsd(TEAM, NOW, { home })).toBe(0);
  });
});

describe('paid call: refusals', () => {
  it('refuses a call whose upper bound is over the per-call cap, before any hold', async () => {
    const send = vi.fn(async () => reply());
    const r = await paidClaudeCall({ spec: spec(), client: { send }, params, inputBytes: 2000, price, perCallUsd: 0.000001 });
    expect(r).toEqual({ ok: false, reason: 'over_per_call_cap' });
    expect(send).not.toHaveBeenCalled();
    expect(await month()).toEqual({ settledUsd: 0, reservedUsd: 0 });
  });

  it('refuses when the pool cannot cover it, or already knows the request', async () => {
    const empty = spec({ monthlyUsd: 0 });
    expect(await call(empty, async () => reply())).toEqual({ ok: false, reason: 'pool_empty' });
    const s = spec();
    await call(s, async () => reply());
    expect(await reservePaid(s, 0.01)).toEqual({ ok: false, reason: 'duplicate' });
  });

  it('refuses at the reconciled overall cap, and gives the pool its hold back', async () => {
    await capAt(1, 1);
    const send = vi.fn(async () => reply());
    const r = await paidClaudeCall({ spec: spec(), client: { send }, params, inputBytes: 2000, price });
    expect(r).toEqual({ ok: false, reason: 'cap_reached' });
    expect(send).not.toHaveBeenCalled();
    expect(await chatSpentUsd(TEAM, NOW, { home })).toBe(0);
  });

  it('does not enforce the overall cap until this month is reconciled', async () => {
    await writeFile(join(home, 'config.yaml'), 'budget:\n  monthlyUsd: 1\n');
    await recordSpend({ id: 'earlier', at: new Date(NOW).toISOString(), source: 'build', usd: 5 }, home);
    expect(await call(spec(), async () => reply())).toMatchObject({ ok: true });
  });

  it('refuses when the spend log has unreadable lines while a cap is set', async () => {
    await capAt(100);
    await writeFile(join(home, 'spend.jsonl'), 'not json\n');
    expect(await call(spec(), async () => reply())).toEqual({ ok: false, reason: 'log_damaged' });
  });
});

describe('paid call: a hold settled later', () => {
  it('reservePaid returns a hold, and settlePaidById settles it from another place', async () => {
    const s = spec({ pool: undefined, source: 'build' });
    const r = await reservePaid(s, 0.5);
    expect(r.ok).toBe(true);
    expect((await month()).reservedUsd).toBeCloseTo(0.5, 10);
    expect(await settlePaidById(s.id, { usd: 0.2 }, home)).toBe(true);
    expect(await month()).toEqual({ settledUsd: 0.2, reservedUsd: 0 });
    expect(await settlePaidById(s.id, { usd: 0.2 }, home)).toBe(false);
  });
});
