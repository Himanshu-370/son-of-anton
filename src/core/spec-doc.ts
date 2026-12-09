import * as fsp from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomic.js';
import { redact } from './secrets.js';
import type { AcceptanceCheck } from '../kits/types.js';

/** The spec document: its schema, how it is written to a job folder, and how the approved copy is read back. */

const AcceptanceCheckSchema: z.ZodType<AcceptanceCheck> = z.object({ id: z.string().regex(/^AC-\d+$/), text: z.string().min(1) });

/** What the PM agent writes. The kit is not its choice: the spec session picks it (selectKit). */
const agentSpecShape = {
  title: z.string().min(1),
  summary: z.string(),
  outOfScope: z.array(z.string()),
  tech: z.array(z.string()),
  acceptanceChecks: z.array(AcceptanceCheckSchema).min(1),
  /** Outside services the project calls, with the env var names each needs. Default [] keeps older spec.json files parsing. */
  services: z.array(z.object({ name: z.string().min(1), envVars: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'env var names only, never values')) })).default([]),
};

export const KIT_NAMES = ['fallback', 'web'] as const;

/** Structure without the id-sequence rule; used when reading human-edited specs. Default kit keeps older spec.json files parsing. */
export const SpecDocBaseSchema = z.object({ ...agentSpecShape, kit: z.enum(KIT_NAMES).default('fallback') });

export const AgentSpecSchema = z.object(agentSpecShape).refine(
  (s) => s.acceptanceChecks.every((c, i) => c.id === `AC-${i + 1}`),
  { message: 'acceptance check ids must be sequential AC-1..AC-n' },
);
export type SpecDoc = z.infer<typeof SpecDocBaseSchema>;


export type CostEstimate = { lowUsd: number; highUsd: number; n: number; minutes?: { low: number; high: number } };

function renderSpec(s: SpecDoc, estimate?: CostEstimate): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join('\n') : '- (none)');
  return [
    `# ${s.title}`,
    '',
    `Kit: ${s.kit}`,
    estimate
      ? `Expected cost: $${estimate.lowUsd.toFixed(2)}–$${estimate.highUsd.toFixed(2)} (from ${estimate.n} similar past jobs)`
      : 'Expected cost: no history yet',
    ...(estimate?.minutes ? [`Expected time: about ${estimate.minutes.low}–${estimate.minutes.high} min`] : []),
    '',
    '## Summary',
    '',
    s.summary,
    '',
    '## Out of scope',
    '',
    list(s.outOfScope),
    '',
    '## Tech',
    '',
    list(s.tech),
    '',
    '## Acceptance checks',
    '',
    s.acceptanceChecks.map((c) => `- **${c.id}**: ${c.text.replace(/\s+/g, ' ').trim()}`).join('\n'),
    '',
    '## Outside services',
    '',
    list((s.services ?? []).map((x) => `${x.name} (env: ${x.envVars.join(', ') || 'none'})`)),
    '',
  ].join('\n');
}

export async function writeSpec(jobDir: string, spec: SpecDoc, secrets?: Record<string, string>, estimate?: CostEstimate): Promise<void> {
  const md = redact(renderSpec(spec, estimate), secrets);
  await writeFileAtomic(join(jobDir, 'spec.json'), redact(JSON.stringify(spec, null, 2) + '\n', secrets));
  await writeFileAtomic(join(jobDir, 'spec.generated.md'), md);
  await writeFileAtomic(join(jobDir, 'spec.md'), md);
}

/** Title, kit and acceptance checks come from (possibly human-edited) spec.md; the rest from spec.json. */
export async function readApprovedSpec(jobDir: string): Promise<SpecDoc> {
  const md = await fsp.readFile(join(jobDir, 'spec.md'), 'utf8');
  const base = JSON.parse(await fsp.readFile(join(jobDir, 'spec.json'), 'utf8')) as unknown;

  const title = /^# (.+)$/m.exec(md)?.[1]?.trim();
  if (!title) throw new Error('spec.md has no "# " title heading');

  // An older spec.md has no Kit line: spec.json's value (default fallback) stands. Only the header
  // (before the first `## `) counts, so a "Kit:" line in the body is plain text.
  const header = md.split(/^## /m)[0]!;
  const kit = /^Kit:[ \t]*(.*?)[ \t]*$/m.exec(header)?.[1]?.trim();
  if (kit !== undefined && !(KIT_NAMES as readonly string[]).includes(kit)) {
    throw new Error(`Unknown kit "${kit}" in spec.md (use fallback or web)`);
  }

  const checks: { id: string; text: string }[] = [];
  const seen = new Set<string>();
  for (const line of md.split('\n')) {
    const m = /^\s*- \*\*(AC-\d+)\*\*:\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const id = m[1]!;
    if (seen.has(id)) throw new Error(`spec.md has duplicate acceptance check ${id}`);
    seen.add(id);
    checks.push({ id, text: m[2]! });
  }
  if (checks.length === 0) throw new Error('spec.md has no acceptance checks (expected lines like "- **AC-1**: ...")');

  const spec = SpecDocBaseSchema.parse({ ...(base as object), title, acceptanceChecks: checks, ...(kit ? { kit } : {}) });
  await writeFileAtomic(join(jobDir, 'spec.approved.json'), JSON.stringify(spec, null, 2) + '\n');
  return spec;
}
