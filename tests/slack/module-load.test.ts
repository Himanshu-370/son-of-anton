import { readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { expect, it } from 'vitest';

// A cycle between two modules loads in a lucky order only, and fails with "Cannot access X before initialization"
// for other entry points. This reads the static import graph of src/slack and refuses any cycle.
// `import type` is erased at build time, so it is not an edge; dynamic `await import()` is not an edge either.
const dir = join(import.meta.dirname, '../../src/slack');
const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => f.slice(0, -3));
const EDGE = /(?:^|\n)(?:import|export)\s+(?!type\s)[^;]*?\sfrom\s+'(\.{1,2}\/[\w./-]+)\.js'/g;

const graph = new Map(files.map((f) => {
  const source = readFileSync(join(dir, `${f}.ts`), 'utf8');
  const to = new Set<string>();
  for (const m of source.matchAll(EDGE)) {
    const target = posix.normalize(posix.join(posix.dirname(f), m[1]!));
    if (files.includes(target)) to.add(target);
  }
  return [f, [...to]];
}));

function findCycle(): string[] | undefined {
  const state = new Map<string, 'open' | 'done'>();
  const walk = (node: string, path: string[]): string[] | undefined => {
    if (state.get(node) === 'done') return undefined;
    if (state.get(node) === 'open') return [...path.slice(path.indexOf(node)), node];
    state.set(node, 'open');
    for (const next of graph.get(node) ?? []) {
      const cycle = walk(next, [...path, node]);
      if (cycle) return cycle;
    }
    state.set(node, 'done');
    return undefined;
  };
  for (const node of graph.keys()) {
    const cycle = walk(node, []);
    if (cycle) return cycle;
  }
  return undefined;
}

it('the Slack modules have no import cycle', () => {
  const cycle = findCycle();
  expect(cycle ? cycle.join(' -> ') : 'none').toBe('none');
});
