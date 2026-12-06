import { readOpenHolds, releaseSpendReservation } from './spend-log.js';
import { isRunning } from './lock.js';
import { antonHome } from './paths.js';
import { getProject } from './registry.js';

const MIN_AGE_MS = 5 * 60_000;

/**
 * Release build holds that no running job owns. A session that was killed with its whole process (crash, SIGKILL)
 * never released its hold, and the monthly cap keeps counting it. Holds under 5 minutes old are left alone: a job
 * may be taking its lock right now. Only `source: 'build'` holds with a project are considered.
 */
export async function sweepStaleBuildHolds(opts: {
  isProjectRunning: (project: string) => Promise<boolean>;
  now?: Date;
  home?: string;
}): Promise<{ released: string[]; usd: number }> {
  const { now = new Date(), home = antonHome() } = opts;
  const released: string[] = [];
  let usd = 0;
  for (const h of await readOpenHolds(home)) {
    if (h.source !== 'build' || !h.project || h.usd <= 0) continue;
    if (now.getTime() - Date.parse(h.at) < MIN_AGE_MS) continue;
    if (await opts.isProjectRunning(h.project)) continue;
    if (await releaseSpendReservation(h.id, home)) {
      released.push(h.id);
      usd += h.usd;
    }
  }
  return { released, usd };
}

/** True when the named project has a live job lock. An unknown or unreadable project counts as not running. */
export async function projectIsRunning(name: string): Promise<boolean> {
  try {
    return (await isRunning((await getProject(name)).repoPath)).running;
  } catch {
    return false;
  }
}
