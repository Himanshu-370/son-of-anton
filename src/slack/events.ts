import { slackRoleFor, type SlackConfig, type SlackRole } from './config.js';
import { antonHome } from '../core/paths.js';
import type { PauseReason } from '../core/state.js';

export { specRevision } from './artifacts.js';

export {
  projectId, jobId, MilestoneSchema, lessonOccurrence, lessonOccurrenceJob, type Milestone,
} from '../core/milestones.js';
import { MilestoneSchema, type Milestone } from '../core/milestones.js';

const milestones = {
  'spec-ready': ['pm', 'Spec was prepared for approval'],
  'spec-questions': ['pm', 'The PM has questions about the spec'],
  'spec-reminder': ['pm', 'Reminder: the PM is still waiting for your answers'],
  'spec-stopped': ['pm', 'The PM turn stopped before it finished. Nothing was repeated'],
  'plan-ready': ['builder', 'Build plan ready'],
  'build-handoff': [null, 'Build handoff complete'],
  'checks-complete': ['qa', 'Verification checks complete'],
  'delivery-ready': ['qa', 'Delivery was prepared for final review'],
  'screenshot-ready': ['qa', 'QA evidence selected for sharing'],
  'code-review-complete': ['reviewer', 'Code review complete'],
  'security-review-complete': ['reviewer', 'Security review complete'],
  'preview-expired': ['qa', 'Sandbox run expired'],
  'budget-warning': ['pm', 'Budget warning'],
  'budget-paused': ['pm', 'Job paused at the budget limit'],
  paused: ['pm', 'Job paused'],
  'lesson-proposed': ['pm', 'Lesson proposed'],
  'bench-summary': ['pm', 'Benchmark summary'],
  'spend-warning': ['pm', 'Spending warning'],
  'spend-summary': ['pm', 'Weekly spend summary'],
  'unusual-burn': ['pm', 'This job is spending faster than usual'],
  'stage-progress': ['pm', 'Stage still running'],
  'stage-started': ['builder', 'Stage started'],
  'agent-started': ['builder', 'Agent started'],
  'plugin-updated': ['pm', 'Plugin configuration updated'],
} as const satisfies Record<Milestone['kind'], readonly [SlackRole | null, string]>;

/** Who does the work in each stage, and the fixed sentence announcing it. */
const STAGE_STARTED = {
  plan: { role: 'builder', text: () => 'Planning started: the builder is breaking the spec into tasks' },
  baseline: { role: 'qa', text: () => 'QA is recording the baseline before any change' },
  // Legacy: read from outbox files saved before agents announced themselves; no longer sent.
  build: { role: 'builder', text: (round: number) => `Build started (round ${round}): the build agents are working on the plan` },
  verify: { role: 'qa', text: (round: number) => `Verification started (round ${round}): QA is running the checks, then the reviewer checks the code and its security` },
  deliver: { role: 'qa', text: () => 'Preparing the delivery for your review' },
} as const satisfies Record<string, { role: SlackRole; text: (round: number) => string }>;

const AGENT_STARTED = {
  infra: 'Infra started: setting up the project, tooling and tests',
  backend: 'Backend started: building the API and data rules',
  frontend: 'Frontend started: building the screens and styling',
  code_reviewer: 'Review started: the reviewer is reading the changes and checking their security',
  security_reviewer: 'Security review started: the security reviewer is checking the changes',
} as const;
const AGENT_NAME = { infra: 'Infra', backend: 'Backend', frontend: 'Frontend', code_reviewer: 'The code reviewer', security_reviewer: 'The security reviewer' } as const;

export function eventRole(event: Milestone): SlackRole {
  if (event.kind === 'build-handoff') return slackRoleFor(event.role);
  if (event.kind === 'stage-started') return STAGE_STARTED[event.stage].role;
  if (event.kind === 'agent-started') return slackRoleFor(event.agent);
  return milestones[event.kind][0];
}

/** Fixed wording per pause reason; nothing from the job's error text reaches Slack. */
export const PAUSE_TEXT: Record<PauseReason, string> = {
  budget_cap: 'Job paused at the budget limit',
  allowance: 'Job paused at the budget limit (stage allowance)',
  error: 'Job paused after an error',
  no_progress: 'Job paused: no progress between verify rounds',
  round_cap: 'Job paused: verify round limit reached',
  interrupted: 'Job paused: the run was stopped',
  monthly_cap: 'Job paused at the overall monthly spending cap',
};

export function eventText(event: Milestone): string {
  if (event.kind === 'preview-expired') return `The sandbox run of ${event.project} stopped after 30 minutes.`;
  if (event.kind === 'stage-started') return STAGE_STARTED[event.stage].text(event.round);
  if (event.kind === 'agent-started') {
    return event.mode === 'fix' ? `${AGENT_NAME[event.agent]} is fixing the reported issues (round ${event.round})` : AGENT_STARTED[event.agent];
  }
  if (event.kind === 'stage-progress') {
    const name = event.stage === 'build' ? 'Build' : 'Verify';
    return `${name} is still running (round ${event.round}, ${event.minutes} min in, $${event.spentUsd.toFixed(2)} spent so far)`;
  }
  const title = event.kind === 'paused' ? PAUSE_TEXT[event.reason] : milestones[event.kind][1];
  const counts = (['count', 'passed', 'failed'] as const).flatMap((name) =>
    event[name] === undefined ? [] : [`${name}: ${event[name]}`]);
  const text = counts.length ? `${title} (${counts.join(', ')})` : title;
  if (event.kind === 'spec-stopped') {
    return `${text}. To run it again, use /anton spec retry in the project channel, or on the Mac: anton spec ${event.project} --retry`;
  }
  // Plain text only when no card could be built (a corrupt file, or a checkpoint queued before cards existed).
  return event.kind === 'spec-ready' || event.kind === 'delivery-ready'
    ? `${text}. Review it on the Mac, then run: anton approve ${event.project}`
    : text;
}

export interface PublishMilestoneDeps {
  /** Anton's data directory, the same argument accepted by configuration loading. */
  home?: string;
  loadConfig?: (home?: string) => Promise<SlackConfig | undefined>;
}

export async function configuredSlack(deps: PublishMilestoneDeps): Promise<SlackConfig | undefined> {
  const load = deps.loadConfig ?? (await import('./config.js')).loadSlackConfig;
  return load(deps.home ?? antonHome());
}

/** Local intake is optional for every caller. A stable checkpoint can be recovered from disk. */
export async function publishMilestone(event: Milestone, deps: PublishMilestoneDeps = {}): Promise<void> {
  try {
    const parsed = MilestoneSchema.safeParse(event);
    if (!parsed.success || (parsed.data.scope === 'job' && parsed.data.source === 'bench')) return;
    const config = await configuredSlack(deps);
    if (!config) return;
    const { enqueueMilestone } = await import('./outbox.js');
    await enqueueMilestone(parsed.data, { config, home: deps.home });
  } catch {
    // The factory continues when Slack is unconfigured or its local queue is unavailable.
  }
}
