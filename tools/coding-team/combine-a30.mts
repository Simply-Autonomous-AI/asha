// A30's combiner (docs/plans/archive/coding-team.md Answered 68; the owner, 2026-11-29): writes the rung's R14 record,
// evals/coding-team/results/<model>.json, from its five unit records under evals/coding-team/results/units/<model>/,
// only when each is 3 of 3 at one commit, one llama.cpp, entry and machine, the same two image tags, and listings equal
// to this tree's; any difference is refused, naming it (evals/coding-team/units.ts). Loads no model: run on the Mac.
// Run: node --experimental-strip-types --disable-warning=ExperimentalWarning tools/coding-team/combine-a30.mts <model>

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { registerTsHooks } from '../demos/ts-hooks-register.mjs';

// units.ts is imported by its .ts source, whose relative imports name .js files: the repo's resolve hook maps them.
await registerTsHooks('../demos/ts-hooks.mjs', import.meta.url);

type Units = typeof import('../../evals/coding-team/units.js');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const model = process.argv[2];
if (model === undefined || model === '') {
  process.stderr.write('usage: combine-a30.mts <model>\n');
  process.exit(2);
}
const units = (await import(pathToFileURL(join(ROOT, 'evals', 'coding-team', 'units.ts')).href)) as Units;
try {
  process.stdout.write(`${await units.combineAndWrite(ROOT, model)}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
