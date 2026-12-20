// One writer of the licence agreement as a process of its own, for tests/unit/licence-agreement-lock.test.ts: it asks the
// refusal a launch of one model gets from the home's agreement (`check`), says it is ready, waits for the go file, then
// makes its yes through `LicenceAgreements.agree` — the one path the daemon's route and the CLI both use, with its own pid in
// the lock — and prints `{"ok": <whether the yes was written>}`. Run by the test as `node --experimental-transform-types
// --import ./tools/demos/register.mjs <this file> <agreement file> <tree> <model> <ready file> <go file>`, never imported.

import { existsSync, writeFileSync } from 'node:fs';

import { LicenceAgreements } from '../../src/daemon/licences/index.js';

const [file, root, model, ready, go] = process.argv.slice(2);
if (file === undefined || root === undefined || model === undefined || ready === undefined || go === undefined)
  throw new Error('usage: licence-writer-child.ts <file> <tree> <model> <ready file> <go file>');

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const gate = new LicenceAgreements({ file, root, installed: new Map(), clock: () => new Date(), logger: silent });
const refusal = await gate.check(`writer ${model}`, { recipes: [], team: null, models: [model] });
if (refusal === undefined) throw new Error(`${model} is already agreed: the test's setup is wrong`);
writeFileSync(ready, String(process.pid));
while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 2));
const outcome = await gate.agree({ how: 'flag', agreement: refusal.agreement }, 'child');
process.stdout.write(`${JSON.stringify({ ok: outcome.ok })}\n`);
