import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { RUN_NONCE, waitForLockFile } from '../core/lock.js';
import { antonHome } from '../core/paths.js';
import { STAGES } from '../core/state.js';
import {
  appIdSchema, teamIdSchema, userIdSchema, readSlackFile, slackDirectory, SLACK_ROLES, writeSlackFile, type SlackConfig,
} from './config.js';
import { jobId as jobIdSchema, projectId as projectIdSchema } from './events.js';
import { ANSWER_LIMIT, DESCRIPTION_LIMIT, NOTES_LIMIT, REASON_LIMIT } from './limits.js';

/*
 * What Slack buttons act on, and the record of what was claimed: ~/anton/slack/actions.json. A card binds a
 * button token to the job, checkpoint or proposal it was built from, so a click never chooses its own target.
 * A record claims one Slack identity (a command, a click or an event) so it acts at most once. Reads and writes
 * go through `withStore`, which holds a cross-process lock and prunes old entries on every write.
 */

export const CARD_KINDS = [
  'approve', 'reject', 'resume', 'abandon', 'accept-risk', 'spec-revise', 'lesson-accept', 'lesson-edit', 'lesson-reject', 'confirmation',
  'preview-run', 'preview-stop', 'open-folder',
] as const;
export type CardKind = (typeof CARD_KINDS)[number];

export const RESULT_STATUSES = ['done', 'duplicate', 'in-progress', 'denied', 'ignored', 'stale', 'refused', 'unsupported', 'failed'] as const;
export type ActionResultStatus = (typeof RESULT_STATUSES)[number];

const RECORD_TTL_MS = 30 * 24 * 3600_000;
const CARD_TTL_MS = 90 * 24 * 3600_000;
const MAX_RECORDS = 5000;

export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const ts = z.string().regex(/^\d{1,16}\.\d{1,6}$/);
const revision = z.string().regex(/^(?:[a-f0-9]{64}|delivered-[1-9]\d{0,14}|paused-\d{1,15})$/);
export const targetSchema = z.strictObject({ project: projectIdSchema, jobId: jobIdSchema, stage: z.enum(STAGES), revision: revision.optional(), runNonce: z.string().regex(RUN_NONCE).optional() });
export const positive = z.number().positive();
const notesField = z.string().min(1).max(NOTES_LIMIT);
export const operationSchema = z.union([
  z.strictObject({ kind: z.literal('start'), mode: z.literal('new'), description: z.string().min(1).max(DESCRIPTION_LIMIT) }),
  z.strictObject({ kind: z.literal('start'), mode: z.literal('change'), project: projectIdSchema, description: z.string().min(1).max(DESCRIPTION_LIMIT) }),
  z.strictObject({ kind: z.enum(['approve', 'abandon']), target: targetSchema }),
  z.strictObject({ kind: z.literal('spec-retry'), target: targetSchema }),
  z.strictObject({ kind: z.literal('stop'), target: targetSchema.extend({ runNonce: z.string().regex(RUN_NONCE) }) }),
  z.strictObject({ kind: z.enum(['reject', 'spec-revise']), target: targetSchema, notes: notesField }),
  z.strictObject({ kind: z.literal('resume'), target: targetSchema, budget: positive.optional(), acceptAsIs: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('accept-risk'), target: targetSchema, findingId: z.string().regex(/^SEC-[A-Za-z0-9-]{1,40}$/), reason: z.string().min(1).max(REASON_LIMIT) }),
  z.strictObject({ kind: z.literal('spec-answer'), target: targetSchema, round: z.number().int().positive(), answers: z.array(z.string().min(1).max(ANSWER_LIMIT)).min(1).max(20) }),
  z.strictObject({
    kind: z.literal('setting'), intent: z.string().max(40), expectedHash: z.string().max(128), summary: z.string().max(400), effects: z.string().max(900),
    edits: z.array(z.strictObject({ path: z.array(z.string().max(60)).min(1).max(6), value: z.json().optional() })).min(1).max(5),
  }),
  z.strictObject({ kind: z.literal('undo-setting'), undoId: z.string().max(64), expectedHash: z.string().max(128), summary: z.string().max(400), effects: z.string().max(900) }),
]);
const confirmationPayload = z.strictObject({
  operation: operationSchema,
  startTarget: targetSchema.optional(),
  specTurn: digest.optional(),
  startBudget: positive.optional(),
  threadTs: ts,
});
export type ConfirmationPayload = z.infer<typeof confirmationPayload>;
export const cardToken = z.string().regex(/^[a-f0-9]{32}$/);
const proposalRef = z.strictObject({ id: z.string().min(1).max(200), revision: digest });
export const cardSchema = z.strictObject({
  kind: z.enum(CARD_KINDS),
  appId: appIdSchema,
  role: z.enum(SLACK_ROLES),
  channelId: z.string().regex(/^[CDG][A-Z0-9]+$/),
  messageTs: ts.optional(),
  target: targetSchema.optional(),
  findingId: z.string().regex(/^SEC-[A-Za-z0-9-]{1,40}$/).optional(),
  proposal: proposalRef.optional(),
  createdAt: z.number(),
  confirmation: z.strictObject({
    teamId: teamIdSchema, ownerId: userIdSchema, primary: cardToken,
    button: z.enum(['confirm', 'cancel', 'edit', 'accept-as-is']), expiresAt: z.number(),
    payload: confirmationPayload.optional(),
  }).optional(),
  /** Set once an action from this card is done: a card acts at most once. */
  usedAt: z.number().optional(),
});
const resultSchema = z.strictObject({
  status: z.enum(RESULT_STATUSES),
  lines: z.array(z.string().max(1000)).max(40),
});
const recordSchema = z.strictObject({
  status: z.enum(['claimed', 'finished']),
  pid: z.number().int().positive(),
  claim: z.string().uuid(),
  at: z.number(),
  token: z.string().max(64).optional(),
  /** The target bound when the action was claimed; a crashed claim is reconciled against it. */
  target: targetSchema.optional(),
  proposal: proposalRef.optional(),
  result: resultSchema.optional(),
});
export const KEY = /^(?:cmd|card|event):[A-Za-z0-9._:-]{1,200}$/;
export const storeSchema = z.strictObject({
  version: z.literal(1),
  records: z.record(z.string().regex(KEY), recordSchema),
  cards: z.record(z.string().regex(/^[a-f0-9]{32}$/), cardSchema),
});
export type Store = z.infer<typeof storeSchema>;
export type ActionRecord = z.infer<typeof recordSchema>;
export type CardBinding = z.infer<typeof cardSchema>;

export async function withStore<T>(home: string, body: (store: Store) => Promise<{ value: T; write: boolean }>): Promise<T> {
  const root = (await slackDirectory(home, true))!;
  const release = await waitForLockFile(join(root, 'actions.lock'));
  try {
    const store = (await readSlackFile(home, 'actions.json', storeSchema)) ?? { version: 1 as const, records: {}, cards: {} };
    const { value, write } = await body(store);
    if (write) await writeSlackFile(home, 'actions.json', prune(store));
    return value;
  } finally {
    await release();
  }
}

function prune(store: Store, now = Date.now()): Store {
  const records = Object.entries(store.records)
    .filter(([, r]) => r.status === 'claimed' || now - r.at < RECORD_TTL_MS)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, MAX_RECORDS);
  const cards = Object.entries(store.cards).filter(([, c]) => now - c.createdAt < CARD_TTL_MS);
  return { version: 1, records: Object.fromEntries(records), cards: Object.fromEntries(cards) };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export type NewCard = Omit<CardBinding, 'appId' | 'createdAt' | 'messageTs'> & { messageTs?: string };

/** Store what a button acts on before posting it (Task 5 cards). Returns the opaque token for the button value. */
export async function registerActionCard(card: NewCard, opts: { config: SlackConfig; home?: string }): Promise<string> {
  const token = randomBytes(16).toString('hex');
  const binding = cardSchema.parse({ ...card, appId: opts.config.roles[card.role].appId, createdAt: Date.now() });
  const jobKind = !card.kind.startsWith('lesson-');
  if (card.kind === 'confirmation') throw new Error('Confirmations must be registered together.');
  if (jobKind ? !binding.target : !binding.proposal) throw new Error('A card needs its target.');
  if (card.kind === 'accept-risk' && !binding.findingId) throw new Error('A risk card needs its finding.');
  await withStore(opts.home ?? antonHome(), async (store) => {
    store.cards[token] = binding;
    return { value: undefined, write: true };
  });
  return token;
}

/** Record the message a card was posted as; a click from any other message is refused. */
export async function attachCardMessage(token: string, channelId: string, messageTs: string, opts: { home?: string } = {}): Promise<boolean> {
  if (!ts.safeParse(messageTs).success) return false;
  return withStore(opts.home ?? antonHome(), async (store) => {
    const card = store.cards[token];
    if (!card || card.channelId !== channelId || (card.messageTs !== undefined && card.messageTs !== messageTs)) return { value: false, write: false };
    card.messageTs = messageTs;
    return { value: true, write: true };
  });
}

