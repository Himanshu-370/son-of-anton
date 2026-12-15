import { z } from 'zod';
import { runAgent as defaultRunAgent, type StageCtx } from '../agent/host-runner.js';
import type { AgentRequest } from '../agent/protocol.js';
import { loadAntonConfig } from '../core/anton-config.js';
import { remainingUsd } from '../core/budget.js';
import { diffSince as defaultDiffSince } from '../core/git.js';
import { resolveModel } from '../core/model-settings.js';
import type { JobState } from '../core/state.js';
import type { SpecDoc } from '../core/spec-doc.js';
import {
  RawSecurityFindingSchema, renderSecurityInputs, scannerRef, toSecurityFindings,
  type SecurityFinding, type SecurityReviewContext,
} from '../security/review.js';
import { runScanners as defaultRunScanners } from '../security/scanners.js';
import type { Plan } from '../stages/plan.js';
import { loadPrompt } from '../stages/prompts.js';
import { RawCodeFindingSchema, renderCodePrompt, toCodeFindings, type ReviewFinding } from './code-review.js';

const OutputSchema = z.object({
  codeFindings: z.array(RawCodeFindingSchema),
  securityFindings: z.array(RawSecurityFindingSchema),
});
const OUTPUT_JSON_SCHEMA = z.toJSONSchema(OutputSchema) as Record<string, unknown>;

export type ReviewsDeps = {
  runAgent?: typeof defaultRunAgent;
  runScanners?: typeof defaultRunScanners;
  diffSince?: typeof defaultDiffSince;
};

export type ReviewsResult = {
  code: { findings: ReviewFinding[] };
  security: { findings: SecurityFinding[]; unavailable: string[] };
  state: JobState;
};

/**
 * Code review and security review in one read-only session: the scanners run once, the diff is read once,
 * and each list gets the same host-side ids, severity floors and de-duplication as the separate reviews.
 * It runs as the security reviewer (the stricter effort) so the security part never gets less than before.
 */
export async function runReviews(
  ctx: StageCtx,
  spec: SpecDoc,
  plan: Plan,
  baseSha: string,
  deps: ReviewsDeps = {},
  prior: SecurityReviewContext = {},
): Promise<ReviewsResult> {
  const run = deps.runAgent ?? defaultRunAgent;
  const { findings: scanned, unavailable } = await (deps.runScanners ?? defaultRunScanners)(ctx.container);
  const diff = await (deps.diffSince ?? defaultDiffSince)(ctx.repo, baseSha);
  const withRefs = scanned.map((f) => ({ ref: scannerRef(f), ...f }));
  const byRef = new Map(withRefs.map((f) => [f.ref, f]));
  const { model, effort } = resolveModel(ctx.config ?? await loadAntonConfig(), 'security_reviewer');
  const req: AgentRequest = {
    role: 'security_reviewer',
    model,
    effort,
    systemPrompt: await loadPrompt('review.md'),
    prompt: [
      renderCodePrompt(spec, plan, diff),
      '',
      '# Security review inputs',
      '',
      ...renderSecurityInputs(withRefs, unavailable, prior),
    ].join('\n'),
    outputSchema: OUTPUT_JSON_SCHEMA,
    tools: ['Read', 'Grep', 'Glob'],
    maxTurns: 80,
    budgetUsd: remainingUsd(ctx.state),
  };
  const res = await run(ctx, req);
  const out = OutputSchema.parse(res.output);
  return {
    code: { findings: toCodeFindings(out.codeFindings) },
    security: { findings: toSecurityFindings(out.securityFindings, byRef, prior), unavailable },
    state: res.state,
  };
}
