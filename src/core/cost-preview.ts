import { PRICES } from '../agent/pricing.js';
import type { AntonConfig } from './anton-config.js';
import { ROLE_MODELS, type Role } from './config.js';
import { resolveModel } from './model-settings.js';
import type { SpendEntry } from './spend-log.js';

export type Preset = 'economy' | 'balanced' | 'best';

/** The models a preset uses, the roles on each, and the price per million tokens (from the verified price table). */
export function presetSummary(preset: Preset): Array<{ model: string; roles: Role[]; inPerM: number; outPerM: number }> {
  const cfg: AntonConfig = { models: { preset } };
  const byModel = new Map<string, Role[]>();
  for (const role of Object.keys(ROLE_MODELS) as Role[]) {
    const { model } = resolveModel(cfg, role);
    byModel.set(model, [...(byModel.get(model) ?? []), role]);
  }
  return [...byModel].map(([model, roles]) => ({ model, roles, inPerM: PRICES[model]?.inPerM ?? NaN, outPerM: PRICES[model]?.outPerM ?? NaN }))
    .sort((a, b) => b.outPerM - a.outPerM);
}

/** Real average cost of a job from the spend ledger. This is history, not a forecast for a new project. */
export function averageJobCost(entries: readonly SpendEntry[]): { jobs: number; avgUsd: number } {
  const perJob = new Map<string, number>();
  for (const e of entries) {
    if (e.source !== 'build' || !e.jobId) continue;
    const key = `${e.project ?? ''}/${e.jobId}`;
    perJob.set(key, (perJob.get(key) ?? 0) + e.usd);
  }
  const total = [...perJob.values()].reduce((a, b) => a + b, 0);
  return { jobs: perJob.size, avgUsd: perJob.size === 0 ? 0 : total / perJob.size };
}
