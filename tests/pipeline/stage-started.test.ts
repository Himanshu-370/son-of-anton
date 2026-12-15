import { describe, expect, it } from 'vitest';
import { eventRole, eventText, MilestoneSchema } from '../../src/slack/events.js';

const base = { scope: 'job', source: 'factory', project: 'p', jobId: '1-init', kind: 'stage-started', round: 1 } as const;
const event = (stage: string, extra = {}) => ({ ...base, stage, occurrence: `${stage}-r1-p0`, ...extra });

describe('stage-started milestone', () => {
  it('is accepted for every active stage', () => {
    for (const stage of ['plan', 'baseline', 'build', 'verify', 'deliver']) {
      expect(MilestoneSchema.safeParse(event(stage)).success, stage).toBe(true);
    }
  });
  it('rejects an unknown stage, a stage-mismatched occurrence and extra fields', () => {
    expect(MilestoneSchema.safeParse(event('deploy to prod')).success).toBe(false);
    expect(MilestoneSchema.safeParse({ ...event('build'), occurrence: 'x y' }).success).toBe(false);
    expect(MilestoneSchema.safeParse({ ...event('build'), text: 'from the agent' }).success).toBe(false);
  });
  it('says who is working, in fixed words with only the round from the job', () => {
    expect(eventText(MilestoneSchema.parse(event('plan')))).toBe('Planning started: the tech lead is breaking the spec into tasks');
    expect(eventText(MilestoneSchema.parse(event('baseline')))).toBe('QA is recording the baseline before any change');
    expect(eventText(MilestoneSchema.parse(event('build', { round: 2, occurrence: 'build-r2-p0' })))).toBe('Build started (round 2): the build agents are working on the plan');
    expect(eventText(MilestoneSchema.parse(event('verify')))).toBe('Verification started (round 1): QA is running the checks, then the code and security reviewers look at it');
    expect(eventText(MilestoneSchema.parse(event('deliver')))).toBe('Preparing the delivery for your review');
  });
  it('is posted by the role that does the work', () => {
    expect(eventRole(MilestoneSchema.parse(event('plan')))).toBe('tech_lead');
    expect(eventRole(MilestoneSchema.parse(event('build')))).toBe('tech_lead');
    expect(eventRole(MilestoneSchema.parse(event('verify')))).toBe('qa');
  });
});
