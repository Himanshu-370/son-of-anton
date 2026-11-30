import { isCurrent } from '../../core/job-actions.js';
import { readSpecContinuation, specContinuationDigest, specStatus } from '../../core/spec-continuation.js';
import type { Operation } from '../actions.js';
import { ANSWER_LIMIT, DESCRIPTION_LIMIT, NOTES_LIMIT } from '../limits.js';
import { reviseSlackSpec, retrySlackSpec, startSlackJob, submitSpecAnswers } from '../spec-session.js';
import { usd } from '../../core/budget.js';
import {
  CONFIRM_STALE, currentJob, previewSecrets, result, safePreviewText, targetDescription, targetIsCurrent,
  type Ctx, type OperationEntry,
} from './support.js';

/** The Operations that talk to the PM about a spec: start, answer, revise, retry. They need `deps.spec`. */
type Of<K extends Operation['kind']> = Extract<Operation, { kind: K }>;

const UNSUPPORTED = result('unsupported', 'Spec sessions run in anton serve.');

async function specTurnDigest(project: string, jobId: string, home: string): Promise<string | undefined> {
  const turn = await readSpecContinuation(project, jobId, home);
  return turn && specContinuationDigest(turn);
}

/** The PM turn on the card is still the one waiting for an answer. */
const turnIsCurrent = async (op: { target: { project: string; jobId: string } }, specTurn: string | undefined, home: string) =>
  !!specTurn && specTurn === await specTurnDigest(op.target.project, op.target.jobId, home);

export const specOperations: {
  start: OperationEntry<Of<'start'>>; 'spec-answer': OperationEntry<Of<'spec-answer'>>;
  'spec-revise': OperationEntry<Of<'spec-revise'>>; 'spec-retry': OperationEntry<Of<'spec-retry'>>;
} = {
  start: {
    scrub: (op, text) => { op.description = text(op.description, DESCRIPTION_LIMIT); },
    current: async (op, payload, ctx) => {
      if (!await targetIsCurrent(payload, ctx)) return false;
      if (op.mode === 'change' && !payload.startTarget && await currentJob(op.project!)) return false;
      return payload.startBudget !== undefined;
    },
    describe: (op, { payload, target }) => ({
      description: op.mode === 'new' ? 'Start a new project.' : `Start a change for ${op.project}${target ? ` after job ${target.jobId}` : ''}.`,
      effects: `The PM starts the spec with a ${usd(payload.startBudget!)} job budget.`,
      notes: op.description,
    }),
    // A paid PM turn whose outcome is unknown is never repeated automatically.
    pending: async () => false,
    ifUnknown: false,
    run: async (op, { deps }) => (deps.spec ? startSlackJob(op, deps.spec) : UNSUPPORTED),
    runConfirmed: async (op, { payload, expiresAt, now }, { deps }) => {
      if (!deps.spec) return undefined;
      if (payload.startBudget === undefined) return CONFIRM_STALE;
      return startSlackJob(op, deps.spec, { budgetUsd: payload.startBudget, target: payload.startTarget, expiresAt, now });
    },
  },
  'spec-answer': {
    scrub: (op, text) => { op.answers = op.answers.map((answer) => text(answer, ANSWER_LIMIT)); },
    current: (op, payload, ctx) => turnIsCurrentOnCard(op, payload, ctx),
    describe: (op, { spending }) => ({
      description: targetDescription(op), effects: spending, notes: op.answers.map((answer, i) => `${i + 1}. ${answer}`).join('\n'),
    }),
    pending: async (op, { home }) => {
      const c = await readSpecContinuation(op.target.project, op.target.jobId, home);
      return c !== undefined && specStatus(c) === 'awaiting' && c.round === op.round;
    },
    ifUnknown: false,
    run: async (op, { deps }) => (deps.spec ? submitSpecAnswers({ ...op.target, round: op.round }, op.answers, deps.spec) : UNSUPPORTED),
    runConfirmed: async (op, { payload, expiresAt, now }, { deps }) => {
      if (!deps.spec) return undefined;
      if (!payload.specTurn) return CONFIRM_STALE;
      return submitSpecAnswers({ ...op.target, round: op.round }, op.answers, { ...deps.spec, now }, { digest: payload.specTurn, expiresAt });
    },
  },
  'spec-revise': {
    scrub: (op, text) => { op.notes = text(op.notes, NOTES_LIMIT); },
    current: (_op, payload, ctx) => targetIsCurrent(payload, ctx),
    describe: (op, { spending }) => ({ description: targetDescription(op), effects: `Ask the PM to revise the spec. ${spending}`, notes: op.notes }),
    edit: {
      prompt: (op) => ({ kind: op.kind, initial: op.notes }),
      apply: async (op, input, { deps }) => {
        const text = safePreviewText(input.notes, await previewSecrets(deps, op.target.project), NOTES_LIMIT);
        return text ? { ...op, notes: text } : result('refused', 'Add the requested text.');
      },
    },
    pending: (op, { deps }) => isCurrent(op.target, deps.jobs.listTags),
    ifUnknown: false,
    run: async (op, { deps }) => (deps.spec ? reviseSlackSpec(op.target, op.notes, deps.spec, deps.jobs.listTags) : UNSUPPORTED),
  },
  'spec-retry': {
    current: (op, payload, ctx) => turnIsCurrentOnCard(op, payload, ctx),
    describe: (op, { spending }) => ({ description: targetDescription(op), effects: spending }),
    pending: async () => false,
    ifUnknown: false,
    run: async (op, { deps }) => (deps.spec ? retrySlackSpec(op.target, deps.spec) : UNSUPPORTED),
    runConfirmed: async (op, { payload, expiresAt, now }, { deps }) => {
      if (!deps.spec) return undefined;
      if (!payload.specTurn) return CONFIRM_STALE;
      return retrySlackSpec(op.target, { ...deps.spec, now }, { digest: payload.specTurn, expiresAt });
    },
  },
};

async function turnIsCurrentOnCard(
  op: { target: { project: string; jobId: string } }, payload: Parameters<typeof targetIsCurrent>[0], ctx: Ctx,
): Promise<boolean> {
  return await targetIsCurrent(payload, ctx) && turnIsCurrent(op, payload.specTurn, ctx.home);
}
