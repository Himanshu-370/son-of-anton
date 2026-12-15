import { describe, expect, it } from 'vitest';
import { eventRole, eventText, MilestoneSchema } from '../../src/slack/events.js';

const base = { scope: 'job', source: 'factory', project: 'p', jobId: '1-init', kind: 'agent-started', round: 1, mode: 'build' } as const;
const event = (agent: string, extra = {}) => ({ ...base, agent, occurrence: `${agent}-r1-x0-build`, ...extra });

describe('agent-started milestone', () => {
  it('is accepted for every announcing agent', () => {
    for (const agent of ['infra', 'backend', 'frontend', 'code_reviewer', 'security_reviewer']) {
      expect(MilestoneSchema.safeParse(event(agent)).success, agent).toBe(true);
    }
  });
  it('rejects an unknown agent, a bad mode, a bad occurrence and extra fields', () => {
    expect(MilestoneSchema.safeParse(event('hacker')).success).toBe(false);
    expect(MilestoneSchema.safeParse(event('infra', { mode: 'deploy' })).success).toBe(false);
    expect(MilestoneSchema.safeParse(event('infra', { occurrence: 'a b' })).success).toBe(false);
    expect(MilestoneSchema.safeParse(event('infra', { text: 'from the agent' })).success).toBe(false);
  });
  it('says who started what, in fixed words', () => {
    const t = (agent: string, extra = {}) => eventText(MilestoneSchema.parse(event(agent, extra)));
    expect(t('infra')).toBe('Infra started: setting up the project, tooling and tests');
    expect(t('backend')).toBe('Backend started: building the API and data rules');
    expect(t('frontend')).toBe('Frontend started: building the screens and styling');
    expect(t('code_reviewer')).toBe('Review started: the reviewer is reading the changes and checking their security');
    expect(t('security_reviewer')).toBe('Security review started: the security reviewer is checking the changes');
    expect(t('frontend', { mode: 'fix', round: 2 })).toBe('Frontend is fixing the reported issues (round 2)');
  });
  it('is posted by the agent itself', () => {
    for (const agent of ['infra', 'backend', 'frontend', 'code_reviewer', 'security_reviewer'] as const) {
      expect(eventRole(MilestoneSchema.parse(event(agent)))).toBe(agent.endsWith('reviewer') ? 'reviewer' : 'builder');
    }
  });
  it('still reads a stage-started build line saved in the outbox by an earlier version', () => {
    // A queue file written before agents announced themselves holds these; one unreadable entry stops all delivery.
    const legacy = { scope: 'job', source: 'factory', project: 'p', jobId: '1-init', kind: 'stage-started', stage: 'build', round: 1, occurrence: 'build-r1-p0' };
    const parsed = MilestoneSchema.parse(legacy);
    expect(eventText(parsed)).toBe('Build started (round 1): the build agents are working on the plan');
    expect(eventRole(parsed)).toBe('builder');
  });

});
