import Anthropic from '@anthropic-ai/sdk';
import type { Message, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/messages';
import { estimateUsd, type ModelPrice } from '../agent/pricing.js';
import { budgetSettings, loadAntonConfig } from './anton-config.js';
import type { Role } from './config.js';
import { activeMonthlyCap, reserveSpend, settleSpend, type SpendEntry } from './spend-log.js';

/*
 * A paid call is one request to a model that costs money. It is held in the spend log before it is sent, so the
 * overall monthly cap can refuse it, and settled afterwards at its real cost. A call whose outcome is unknown keeps
 * its hold, and counts against the month, until it is settled. A hold is never given back unless the provider
 * confirmed nothing ran.
 *
 * Interface: `paidClaudeCall` for a one-shot Claude request (reserve, send, settle), and `reservePaid` underneath
 * it for callers that settle later. An optional `Pool` is a second limit the call must also fit under, such as the
 * Slack chat pool; it is an adapter, so this module knows nothing about Slack.
 */

/** One request to the Messages API. The real one never retries (see anthropicChatClient). */
export interface ClaudeClient {
  send(params: MessageCreateParamsNonStreaming): Promise<Message>;
}

/** A second limit a call must fit under, with its own hold. */
export interface Pool {
  /** Whether this request already holds or has settled spend (a redelivery). */
  known(): Promise<boolean>;
  /** Undefined when the pool cannot cover the amount or the request is already known. */
  reserve(boundUsd: number): Promise<{ settle(actualUsd: number | undefined): Promise<void> } | undefined>;
}

export type PaidSpec = {
  /** The spend-log id. A second hold with the same id is a duplicate. */
  id: string;
  source: SpendEntry['source'];
  model: string;
  effort?: 'low' | 'medium' | 'high';
  role?: Role;
  project?: string;
  vendor?: SpendEntry['vendor'];
  /** When the call starts, in epoch milliseconds. */
  at: number;
  home: string;
  pool?: Pool;
};

export type PaidRefusal = 'duplicate' | 'pool_empty' | 'cap_reached' | 'log_damaged';
export type Actual = { usd: number; tokens?: NonNullable<SpendEntry['tokens']> };
export type PaidHold = {
  /** Book the real cost. Undefined keeps the hold: the outcome is unknown. */
  settle(actual: Actual | undefined): Promise<void>;
  /** The provider confirmed nothing ran: book $0. */
  void(): Promise<void>;
};

const FRAME_TOKENS = 4_000;
/** Statuses where the API answered and rejected the request before any work: nothing was billed. */
export const UNBILLED_STATUSES = new Set([400, 401, 403, 404, 422]);

/**
 * Tokens never outnumber UTF-8 bytes (every token covers at least one byte). The margin covers the message
 * framing the API adds around the system prompt and the user turn.
 */
export function chatUpperBoundUsd(price: ModelPrice, inputBytes: number, maxTokens: number): number {
  return ((inputBytes + FRAME_TOKENS) * price.inPerM + maxTokens * price.outPerM) / 1_000_000;
}

export const validUsage = (u: Message['usage'] | undefined): u is Message['usage'] =>
  !!u && [u.input_tokens, u.output_tokens].every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0)
  && [u.cache_creation_input_tokens, u.cache_read_input_tokens].every((x) => x == null || (typeof x === 'number' && Number.isFinite(x) && x >= 0));

/**
 * The overall monthly cap that applies now: undefined when none is set or this month is not reconciled yet.
 * An unreadable config or marker gives 0, so nothing is spent past a cap that could not be read.
 */
export async function overallCapUsd(home: string): Promise<number | undefined> {
  return loadAntonConfig(home)
    .then((cfg) => activeMonthlyCap(budgetSettings(cfg).monthlyUsd, home))
    .catch(() => 0);
}

const tokensOf = (u: Message['usage']): NonNullable<Actual['tokens']> => ({
  input: u.input_tokens, output: u.output_tokens,
  cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
});

/**
 * Hold `boundUsd` for a call: first in the pool (if any), then in the spend log under the overall cap.
 * The pool's hold is given back when the spend log refuses.
 */
export async function reservePaid(
  spec: PaidSpec, boundUsd: number, deps: { log?: (line: string) => void } = {},
): Promise<{ ok: true; hold: PaidHold } | { ok: false; reason: PaidRefusal }> {
  const poolHold = spec.pool ? await spec.pool.reserve(boundUsd) : undefined;
  if (spec.pool && !poolHold) return { ok: false, reason: (await spec.pool.known()) ? 'duplicate' : 'pool_empty' };

  const held = await reserveSpend({
    id: spec.id, at: new Date(spec.at).toISOString(), source: spec.source, project: spec.project, role: spec.role,
    model: spec.model, effort: spec.effort, vendor: spec.vendor ?? 'anthropic', usd: boundUsd,
  }, await overallCapUsd(spec.home), spec.home).catch(() => 'unavailable' as const);
  if (held !== 'reserved') {
    await poolHold?.settle(0).catch(() => undefined);
    return { ok: false, reason: held === 'cap' ? 'cap_reached' : held === 'duplicate' ? 'duplicate' : 'log_damaged' };
  }

  const settleOverall = async (actual: Actual) => {
    try {
      await settleSpend(spec.id, actual, spec.home);
    } catch {
      (deps.log ?? console.error)('Could not settle a paid call in the overall spend log. Its hold remains counted.');
    }
  };
  return {
    ok: true,
    hold: {
      async settle(actual) {
        if (actual) await settleOverall(actual);
        await poolHold?.settle(actual?.usd);
      },
      async void() {
        await settleOverall({ usd: 0 });
        await poolHold?.settle(0).catch(() => undefined);
      },
    },
  };
}

/** Settle a hold by id, for a call whose result is collected later (a batch). False when no such hold exists. */
export const settlePaidById = (id: string, actual: Actual, home: string): Promise<boolean> => settleSpend(id, actual, home);

export type PaidClaudeResult =
  | { ok: true; message: Message; costUsd?: number }
  | { ok: false; reason: PaidRefusal | 'over_per_call_cap' }
  | { ok: false; reason: 'provider_error'; unbilled: boolean; error: unknown };

/**
 * One non-streaming Claude request, held, sent and settled. The caller says what it may cost at most (the input
 * size and `params.max_tokens`) and phrases its own messages from the result. The request is sent at most once: a
 * failure with an unknown outcome keeps its hold, and a definite rejection (a response arrived, nothing ran) books $0.
 */
export async function paidClaudeCall(input: {
  spec: PaidSpec;
  client: ClaudeClient;
  params: MessageCreateParamsNonStreaming;
  /** UTF-8 bytes of everything sent as input. */
  inputBytes: number;
  price: ModelPrice;
  /** The most one call may cost; a call whose upper bound is higher is refused before any hold. */
  perCallUsd?: number;
  log?: (line: string) => void;
}): Promise<PaidClaudeResult> {
  const { spec, client, params, price } = input;
  const bound = chatUpperBoundUsd(price, input.inputBytes, params.max_tokens);
  if (input.perCallUsd !== undefined && bound > input.perCallUsd) return { ok: false, reason: 'over_per_call_cap' };

  const reserved = await reservePaid(spec, bound, { log: input.log });
  if (!reserved.ok) return reserved;
  const { hold } = reserved;

  let message: Message;
  try {
    message = await client.send(params);
  } catch (error) {
    const unbilled = error instanceof Anthropic.APIError && typeof error.status === 'number' && UNBILLED_STATUSES.has(error.status);
    // Unknown outcome (timeout, connection, 429, 5xx): the hold stays counted and the call is never repeated.
    if (unbilled) await hold.void();
    else await hold.settle(undefined).catch(() => undefined);
    return { ok: false, reason: 'provider_error', unbilled, error };
  }
  const usage = validUsage(message?.usage) ? message.usage : undefined;
  const costUsd = usage ? estimateUsd(spec.model, usage) : undefined;
  await hold.settle(usage && costUsd !== undefined ? { usd: costUsd, tokens: tokensOf(usage) } : undefined);
  return { ok: true, message, ...(costUsd === undefined ? {} : { costUsd }) };
}
