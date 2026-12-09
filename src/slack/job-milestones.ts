// The engine reports milestones through core/milestones.ts; this re-export keeps Slack-side imports short.
export { publishJobMilestone, type JobMilestone } from '../core/milestones.js';
