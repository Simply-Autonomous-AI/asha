// `asha --cancel-job id=<id>` (docs/plans/archive/resource-scheduler.md R25) and `asha --resources` (R33): any channel's job stopped as R20 stops one,
// through the running daemon's control route; a job already ended is answered as it is, nothing changed. With no
// daemon there is no job running to stop.

import { JOB_ID_PATTERN } from '../daemon/jobs/record.js';
import { formatResources, type ResourcesView } from '../daemon/resources/scheduler.js';
import { boundedSignal } from '../shared/abort.js';
import { daemonRefusedLine, EXIT } from '../shared/lines.js';
import { Routes } from '../shared/protocol.js';
import { findDaemonAfterStop, type Ctx } from './commands.js';

const CANCEL_USAGE = 'usage: asha --cancel-job id=<job id: 16 lower-case hex characters>\n';
/** The bound on the control request: the daemon answers a cancel at once (R25, R32). */
const REQUEST_MS = 10_000;
const OK = 200;
/** How much of a word that is not a job id the usage line quotes. */
const SHOWN = 64;

/** The cancel's answer: the job's public fields, or a refusal. */
type CancelAnswer =
  | { readonly ok?: undefined; readonly id: string; readonly state: string }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

/** --cancel-job: one `id=`, a job id; the job's state as the stop left it, or the daemon's refusal, one line. */
export async function cancelJobCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const id = argv.length === 1 && argv[0]?.startsWith('id=') === true ? argv[0].slice('id='.length) : undefined;
  if (id === undefined || !JOB_ID_PATTERN.test(id)) {
    const problem = id === undefined ? 'one id= is required' : 'not a job id: ' + id.slice(0, SHOWN);
    ctx.stderr(`${problem}\n${CANCEL_USAGE}`);
    return EXIT.usage;
  }
  const found = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (found.kind === 'failed') return EXIT.failed;
  if (found.kind !== 'running') {
    ctx.stderr(`✗ job ${id}: no daemon is running for this home, so no job is running\n`);
    return EXIT.failed;
  }
  const response = await ctx.fetch(`http://127.0.0.1:${String(found.port)}${Routes.jobs}/${id}/cancel`, {
    method: 'POST',
    headers: { authorization: `Bearer ${found.credential}`, 'content-type': 'application/json' },
    body: '{}',
    signal: boundedSignal(REQUEST_MS),
  });
  const text = await response.text();
  if (response.status !== OK) {
    ctx.stderr(daemonRefusedLine('refused the cancel', response.status, text));
    return EXIT.failed;
  }
  const answer = JSON.parse(text) as CancelAnswer;
  if (answer.ok === false) {
    ctx.stderr(`✗ job ${id}: ${answer.detail}\n`);
    return EXIT.failed;
  }
  ctx.stdout(`job ${id} ${answer.state}\n`);
  return EXIT.ok;
}

/** --resources (R33): no word after it; the daemon's view printed as formatResources prints it. */
export async function resourcesCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  if (argv.length > 0) {
    ctx.stderr('usage: asha --resources\n');
    return EXIT.usage;
  }
  const found = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (found.kind === 'failed') return EXIT.failed;
  if (found.kind !== 'running') {
    ctx.stderr('✗ no daemon is running for this home, so nothing is held\n');
    return EXIT.failed;
  }
  const response = await ctx.fetch(`http://127.0.0.1:${String(found.port)}${Routes.resources}`, {
    headers: { authorization: `Bearer ${found.credential}` },
    signal: boundedSignal(REQUEST_MS),
  });
  const text = await response.text();
  if (response.status !== OK) {
    ctx.stderr(daemonRefusedLine('refused the resources', response.status, text));
    return EXIT.failed;
  }
  ctx.stdout(formatResources(JSON.parse(text) as ResourcesView));
  return EXIT.ok;
}
