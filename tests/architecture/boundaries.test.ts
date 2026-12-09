import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Layering rules, enforced on every test run. Arrows point downwards only:
 *
 *   cli (composition root)  and  slack (front end)
 *              \            /
 *                   app            job actions, status, spec continuation
 *                    |
 *   stages, pipeline, agent, retro, security, review, ...   the engine
 *                    |
 *                  core            state, spend, git, schemas, the milestone sink
 *
 * Slack is optional: the engine reports milestones through core/milestones.ts and never imports slack/.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

/** Every module a file imports, re-exports or dynamically imports, as a path relative to src/ (no extension). */
function importsOf(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const specs = [...text.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']*)'/g)].map((m) => m[1]!);
  return specs.map((s) => relative(SRC, resolve(dirname(file), s)).replace(/\.js$/, ''));
}

const layerOf = (rel: string) => rel.split('/')[0]!;

type Rule = { from: string[]; mayNotImport: string[]; except?: string[]; why: string };

const ENGINE = ['stages', 'pipeline', 'agent', 'retro', 'security', 'review', 'plugins', 'lessons', 'kits', 'docker', 'preview', 'verify'];

const RULES: Rule[] = [
  {
    from: ['core'], mayNotImport: [...ENGINE, 'app', 'slack', 'cli', 'bench', 'health'],
    // Leaf contracts shared with the container image: token prices, the agent protocol, kit types.
    except: ['agent/pricing', 'agent/protocol', 'kits/types'],
    why: 'core is the bottom layer',
  },
  { from: ENGINE, mayNotImport: ['slack', 'cli', 'app'], why: 'the engine must work without Slack, the CLI or the app layer' },
  { from: ['app'], mayNotImport: ['slack', 'cli'], why: 'the app layer is shared by both front ends' },
  {
    from: ['slack'], mayNotImport: ['cli', 'pipeline', 'docker', 'retro', 'bench', 'health'],
    // Domain schemas and helpers, not orchestration.
    except: [],
    why: 'Slack asks the app layer to act; it does not drive the engine or reach into the CLI',
  },
  { from: ['slack'], mayNotImport: ['agent'], except: ['agent/pricing'], why: 'Slack may read prices but not run agents' },
];

/** Known, deliberate exceptions. Adding to this list needs a reason in review. */
const ALLOWED_EDGES = new Set<string>([
  // Doctor wiring: reads the Slack configuration to report on it.
  'health/host.ts -> slack/config',
  'health/host.ts -> slack/setup-api',
]);

describe('layering', () => {
  const all = files(SRC).map((f) => ({ file: relative(SRC, f), imports: importsOf(f) }));

  for (const rule of RULES) {
    it(`${rule.from.join(', ')} may not import ${rule.mayNotImport.join(', ')} (${rule.why})`, () => {
      const bad: string[] = [];
      for (const { file, imports } of all) {
        if (!rule.from.includes(layerOf(file))) continue;
        for (const target of imports) {
          if (!rule.mayNotImport.includes(layerOf(target))) continue;
          if (rule.except?.some((e) => target === e || target.startsWith(`${e}/`))) continue;
          const edge = `${file} -> ${target}`;
          if ([...ALLOWED_EDGES].some((a) => edge.startsWith(a))) continue;
          bad.push(edge);
        }
      }
      expect(bad).toEqual([]);
    });
  }

  it('reads process.env directly only in the known places (everything else takes an injectable env)', () => {
    const allowed = new Set(['core/paths.ts', 'cli/deps.ts', 'bench/run.ts', 'slack/launch-agent.ts', 'slack/operations/support.ts']);
    const direct = files(SRC)
      .filter((f) => /process\.env\.[A-Z_]+|process\.env\[/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f));
    expect(direct.filter((f) => !allowed.has(f))).toEqual([]);
  });

  it('scans a real number of files (the rules are not vacuous)', () => {
    expect(all.length).toBeGreaterThan(100);
    expect(all.some((f) => f.file.startsWith('slack/') && f.imports.some((i) => i.startsWith('core/')))).toBe(true);
  });
});
