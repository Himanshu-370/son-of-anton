import {
  abandonJob, acceptJobRisk, approveJob, isCurrent, rejectJob, resumeJob, stopJob,
  type ActionOutcome, type ActionTarget, type JobActionDeps,
} from '../../core/job-actions.js';
import { stageGroup, usd } from '../../core/budget.js';
import type { ActionResult, DispatchDeps, Operation } from '../actions.js';
import { positive } from '../card-store.js';
import { NOTES_LIMIT, REASON_LIMIT } from '../limits.js';
import {
  CONFIRM_STALE, clean, currentJob, previewSecrets, result, safePreviewText, targetDescription, targetIsCurrent,
  type Ctx, type OperationEntry,
} from './support.js';

/** The Operations on a job checkpoint: approve, reject, resume, stop, abandon and accept a risk. */
type Of<K extends Operation['kind']> = Extract<Operation, { kind: K }>;

const RETRO = 'The Retrospective can spend from the remaining job budget and may be skipped if funds are insufficient.';

/** Run a shared job action, collecting its output lines. */
const runJobAction = <O extends { target: ActionTarget }>(act: (op: O, d: JobActionDeps, deps: DispatchDeps) => Promise<ActionOutcome>) =>
  async (op: O, { deps }: Ctx): Promise<ActionResult> => {
    const lines: string[] = [];
    const d: JobActionDeps = { ...deps.jobs, out: (l) => lines.push(clean(l)), err: (l) => lines.push(clean(l)) };
    const outcome = await act(op, d, deps);
    return { status: outcome.status, lines };
  };

const common = {
  current: (_op: unknown, payload: Parameters<typeof targetIsCurrent>[0], ctx: Ctx) => targetIsCurrent(payload, ctx),
  pending: (op: { target: ActionTarget }, { deps }: Ctx) => isCurrent(op.target, deps.jobs.listTags),
  ifUnknown: true,
};

/** An edit form that replaces one text field. */
const textEdit = <O extends { kind: 'reject' | 'accept-risk'; target: ActionTarget }>(
  field: 'notes' | 'reason', read: (input: { notes?: string; reason?: string }) => string | undefined, limit: number, initial: (op: O) => string,
) => ({
  prompt: (op: O) => ({ kind: op.kind, initial: initial(op) }),
  apply: async (op: O, input: { notes?: string; reason?: string }, { deps }: Ctx): Promise<O | ActionResult> => {
    const text = safePreviewText(read(input), await previewSecrets(deps, op.target.project), limit);
    return text ? { ...op, [field]: text } : result('refused', 'Add the requested text.');
  },
});

export const jobOperations: {
  approve: OperationEntry<Of<'approve'>>; reject: OperationEntry<Of<'reject'>>; resume: OperationEntry<Of<'resume'>>;
  stop: OperationEntry<Of<'stop'>>; abandon: OperationEntry<Of<'abandon'>>; 'accept-risk': OperationEntry<Of<'accept-risk'>>;
} = {
  approve: {
    ...common,
    describe: (op, { spending }) => ({
      description: targetDescription(op),
      effects: op.target.stage === 'awaiting_spec_approval' ? `Start planning. ${spending}` : `Accept the final delivery and run the Retrospective. ${RETRO}`,
    }),
    run: runJobAction((op, d) => approveJob(op.target, d)),
  },
  reject: {
    ...common,
    scrub: (op, text) => { op.notes = text(op.notes, NOTES_LIMIT); },
    describe: (op, { spending }) => ({
      description: targetDescription(op), effects: `Send the delivery back for rework. ${spending}`, notes: op.notes,
    }),
    edit: textEdit('notes', (i) => i.notes, NOTES_LIMIT, (op: Of<'reject'>) => op.notes),
    run: runJobAction((op, d) => rejectJob(op.target, op.notes, d)),
  },
  resume: {
    ...common,
    describe: (op, { job, spending }) => {
      if (!job) return CONFIRM_STALE;
      if (op.budget !== undefined && op.budget <= job.state.spentUsd) return result('refused', 'The new budget must exceed the amount already spent.');
      const offerAccept = !op.acceptAsIs && job.state.stage === 'paused' && (job.state.pausedFrom === 'build' || job.state.pausedFrom === 'verify');
      const needsBudget = job.state.stage === 'paused' && op.budget === undefined && !op.acceptAsIs
        && (job.state.pauseReason === 'budget_cap'
          || (job.state.pauseReason === 'allowance' && !!stageGroup(job.state.pausedFrom ?? '')));
      let effects = needsBudget ? 'Choose a new total budget to resume.' : op.budget === undefined ? spending : `Set the total job budget to ${usd(op.budget)} (${usd(op.budget - job.state.spentUsd)} left).`;
      if (op.acceptAsIs) effects = [
        'Deliver the current work as-is for review without more build or verification spend.',
        op.budget === undefined ? '' : effects,
      ].filter(Boolean).join(' ');
      return { description: targetDescription(op), effects, offerAccept, needsBudget };
    },
    edit: {
      prompt: (op) => ({ kind: op.kind, initial: op.budget?.toString(), label: 'Change budget' }),
      apply: async (op, input) => {
        const budget = input.budgetUsd;
        if (budget !== undefined && !positive.safeParse(budget).success) return result('refused', 'The budget must be a positive number of USD.');
        if (budget !== undefined) {
          const job = await currentJob(op.target.project);
          if (!job || budget <= job.state.spentUsd) return result('refused', 'The new budget must exceed the amount already spent.');
        }
        return { ...op, budget };
      },
    },
    run: runJobAction((op, d) => resumeJob(op.target, { budget: op.budget, acceptAsIs: op.acceptAsIs }, d)),
  },
  stop: {
    ...common,
    describe: (op) => ({ description: targetDescription(op), effects: 'Stop the active runner. The job budget stays the same.' }),
    run: runJobAction((op, d, deps) => stopJob(op.target, { ...d, kill: deps.jobs.kill, sleep: deps.jobs.sleep })),
  },
  abandon: {
    ...common,
    describe: (op) => ({ description: targetDescription(op), effects: `End this job permanently and run the Retrospective. ${RETRO}` }),
    run: runJobAction((op, d) => abandonJob(op.target, d)),
  },
  'accept-risk': {
    ...common,
    // Recording a risk is idempotent, so a crashed attempt is always safe to repeat.
    pending: async () => true,
    scrub: (op, text) => { op.reason = text(op.reason, REASON_LIMIT); },
    describe: (op) => ({
      description: targetDescription(op), effects: `Record acceptance of ${op.findingId}. Recording the decision has no model cost.`, notes: op.reason,
    }),
    edit: textEdit('reason', (i) => i.reason, REASON_LIMIT, (op: Of<'accept-risk'>) => op.reason),
    run: runJobAction((op, d) => acceptJobRisk(op.target, op.findingId, op.reason, d)),
  },
};
