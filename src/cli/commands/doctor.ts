import { formatReport, runChecks, type HealthDeps } from '../../health/checks.js';
import { hostHealthDeps } from '../../health/host.js';
import { guard, resolveDeps, type CliDeps } from '../deps.js';

/** `anton doctor`: read-only health report. Exit 1 when a check fails; warnings do not fail. */
export async function doctorCommand(opts: { json?: boolean }, deps: CliDeps = {}, health?: HealthDeps): Promise<number> {
  const d = resolveDeps(deps);
  return guard(d, async () => {
    // A key that lives only in the Keychain is loaded into memory so the credit test can use it.
    await d.ensureApiKey();
    const results = await runChecks(health ?? hostHealthDeps());
    if (opts.json) d.out(JSON.stringify(results, null, 2));
    else for (const line of formatReport(results)) d.out(line);
    return results.some((r) => r.status === 'fail') ? 1 : 0;
  });
}
