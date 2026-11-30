import { isCurrent, loadJob, type ActionTarget } from '../../core/job-actions.js';
import { NoJobs } from '../../core/job.js';
import { loadSecrets } from '../../core/secrets.js';
import type { ActionResult, CardInput, DispatchDeps } from '../actions.js';
import type { ActionResultStatus, ConfirmationPayload } from '../card-store.js';
import { scrub } from '../chat.js';
import { sanitizeSlackText } from '../text.js';
import type { ModalKind } from '../views.js';

/*
 * What an Operation family needs from the dispatcher, and the shape of one registry entry. A leaf module: the
 * family files and actions.ts both import it, so it may only import types from actions.ts.
 */

export const result = (status: ActionResultStatus, ...lines: string[]): ActionResult => ({ status, lines });
export const CONFIRM_STALE = result('stale', 'This is out of date. Nothing was changed. Ask again.');
export const EXPIRED = result('stale', 'That confirmation expired. Ask again.');

export const clean = (line: string) => sanitizeSlackText(line, 1000);

export async function currentJob(project: string) {
  try {
    return await loadJob(project, { allowBench: true });
  } catch (e) {
    if (e instanceof NoJobs) return undefined;
    throw e;
  }
}
export type Job = NonNullable<Awaited<ReturnType<typeof currentJob>>>;

export async function previewSecrets(deps: DispatchDeps, project?: string): Promise<Record<string, string>> {
  return {
    ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}),
    ...deps.intentSecrets,
    ...(project ? await loadSecrets(project) : {}),
  };
}

export function safePreviewText(value: unknown, secrets: Record<string, string>, limit: number): string {
  return sanitizeSlackText(scrub(typeof value === 'string' ? value : '', secrets), limit);
}

export type Ctx = { deps: DispatchDeps; home: string };
export type Described = { description: string; effects: string; notes?: string; offerAccept?: boolean; needsBudget?: boolean };
export type DescribeCtx = Ctx & { payload: ConfirmationPayload; target?: ActionTarget; job?: Job; spending: string };
export type EditPrompt = { kind: ModalKind; initial?: string; label?: string };

/** Everything the dispatcher knows about one kind of Operation. */
export interface OperationEntry<O> {
  /** Clean the text the Owner typed (secrets, length) before the Operation is stored on a card. */
  scrub?(op: O, text: (value: unknown, limit: number) => string): void;
  /** Whether a confirmed Operation still matches the job (or setting) it was bound to. */
  current(op: O, payload: ConfirmationPayload, ctx: Ctx): Promise<boolean>;
  /** The Confirm card text, or the result to answer with instead. */
  describe(op: O, ctx: DescribeCtx): Described | ActionResult;
  /** The edit form on the Confirm card, and how its submission changes the Operation. Absent: the card has no Edit. */
  edit?: { prompt(op: O): EditPrompt; apply(op: O, input: CardInput, ctx: Ctx): Promise<O | ActionResult> };
  /** After a crashed attempt: whether the job still looks as it did when the Operation was bound, so it can be retried. */
  pending(op: O, ctx: Ctx): Promise<boolean>;
  /** What to assume when that check itself fails. */
  ifUnknown: boolean;
  run(op: O, ctx: Ctx): Promise<ActionResult>;
  /**
   * Run from a Confirm card, when this kind checks more than `current` (a paid PM turn, a bound budget).
   * Undefined: not handled here, so the dispatcher checks `current` and calls `run`.
   */
  runConfirmed?(op: O, confirmed: { payload: ConfirmationPayload; expiresAt: number; now: () => number }, ctx: Ctx): Promise<ActionResult | undefined>;
}

/** The target is still the job's current checkpoint (or there is none to check). */
export async function targetIsCurrent(payload: ConfirmationPayload, { deps }: Ctx): Promise<boolean> {
  const op = payload.operation;
  const target = 'target' in op ? op.target : payload.startTarget;
  return !target || isCurrent(target, deps.jobs.listTags);
}

const CONFIRM_LABELS = {
  approve: 'Approve', reject: 'Reject the delivery and request changes for', 'spec-revise': 'Request spec changes for',
  'spec-answer': 'Submit spec answers for', 'spec-retry': 'Retry the interrupted PM turn for',
  resume: 'Resume', stop: 'Stop the runner and pause', abandon: 'Permanently abandon', 'accept-risk': 'Accept a risk for',
};

/** The first line of a Confirm card for an Operation on a job checkpoint. */
export function targetDescription(op: { kind: keyof typeof CONFIRM_LABELS; target: ActionTarget }): string {
  const checkpoint = op.target.stage === 'awaiting_spec_approval' ? 'spec review'
    : op.target.stage === 'awaiting_final_review' ? 'final review' : op.target.stage;
  const revision = op.target.revision?.startsWith('delivered-') ? `, ${op.target.revision}` : '';
  const verb = op.kind === 'approve' ? `Approve the ${checkpoint} for` : CONFIRM_LABELS[op.kind];
  return `${verb} ${op.target.project} (job ${op.target.jobId}, ${checkpoint}${revision}).`;
}
