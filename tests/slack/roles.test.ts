import { describe, it, expect } from 'vitest';
import { currentSlackRole, migrateRoleRecord, slackRoleFor, slackRoleSchema, SLACK_ROLES } from '../../src/slack/config.js';
import { ROLE_MODELS } from '../../src/core/config.js';

describe('four Slack bots', () => {
  it('has PM, Builder, QA and Reviewer', () => {
    expect([...SLACK_ROLES]).toEqual(['pm', 'builder', 'qa', 'reviewer']);
  });

  it('every pipeline role speaks through one of them', () => {
    for (const role of Object.keys(ROLE_MODELS) as (keyof typeof ROLE_MODELS)[]) {
      expect(SLACK_ROLES).toContain(slackRoleFor(role));
    }
    expect(['tech_lead', 'infra', 'backend', 'frontend'].map((r) => slackRoleFor(r as never))).toEqual(Array(4).fill('builder'));
    expect(['code_reviewer', 'security_reviewer'].map((r) => slackRoleFor(r as never))).toEqual(['reviewer', 'reviewer']);
    expect(slackRoleFor('qa')).toBe('qa');
    expect(slackRoleFor('coach')).toBe('pm');
  });

  it('old saved role names still read: the file stays loadable', () => {
    expect(['tech_lead', 'code_reviewer', 'security_reviewer', 'coach', 'infra', 'qa', 'pm'].map((r) => slackRoleSchema.parse(r)))
      .toEqual(['builder', 'reviewer', 'pm', 'pm', 'pm', 'qa', 'pm']);
    expect(currentSlackRole('nonsense')).toBeUndefined();
    expect(slackRoleSchema.safeParse('nonsense').success).toBe(false);
  });

  it('migrates a nine-bot record to the four current ones, a current name winning over an old one', () => {
    expect(migrateRoleRecord({ pm: 1, tech_lead: 2, frontend: 3, qa: 4, code_reviewer: 5, coach: 6 })).toEqual({ pm: 1, builder: 2, qa: 4, reviewer: 5 });
    expect(migrateRoleRecord({ builder: 9, tech_lead: 2 })).toEqual({ builder: 9 });
  });
});
