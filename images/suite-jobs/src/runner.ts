// The jobs suite's scripted member, its turns (docs/plans/archive/resource-scheduler.md A21 and its build notes' "The suite,
// turn by turn"), with what it touches injected so the unit tests drive it: no model call. Each message is one of
//   run the job        start the pack's 20-second `count` job, as attempt 1
//   run the long job   start the 120-second `checkpointed` job, as attempt 1 (the restart scenario)
//   continue           the daemon's resume after a restart (film-crew R29a): the job the ledger names, resumed (R27)
//   wait               the member's own next unit (`context.continueWith`, film-crew R3a): the ledger's job finished
//   run the gpu job for <n> seconds
//                      step 6's GPU half: start the pack's `gpu` job for n seconds and reply {job, command, seconds} at
//                      once, with no ledger, no wait and no resume: the test reads the job's record and log itself
//   start the sandbox server
//                      step 6's R17 rule: call the pack's host command `where` (its tool suite_jobs__where), which
//                      starts the `sandbox` environment's server, and reply the call's tool result whole
//   run the inside job step 6's R17 rule: start the `sandbox` environment's `inside` job, beside that server, and reply
//                      {job, command} at once
//   run the intruder   step 6's R36 rule: start the `jobs` environment's `count` job, then the `sandbox` environment's
//                      `intrude` job with count's id as its target while count runs, and reply {count, intrude} at once
//   run the laddered call
//                      step 6's last rule (Answered 28): call the pack's laddered host command `rung` (its tool
//                      suite_jobs__rung) on its small rung, beside the gpu job, and reply the call's tool result whole
// None of these writes a ledger, waits or resumes: the test reads each job's record itself.
// A start writes the ledger /channel/jobs.json ({job, command, attempt}) and hands the waiting to its own next unit,
// so the delivery that wrote the ledger is acked first and the channel's checkpoint after that ack saves it (a
// persisted channel's files are saved after every ack, channel.md#persisted): a daemon killed during the wait leaves a
// ledger its relaunch restores. The wait is two long-polls (FIRST_WAIT_MS, then WAIT_MS: at most 240,000 ms, R24), the
// collect of the job's `out` folder into /channel/out (R29), the collected count.txt hashed, the discard (R30), the
// ledger written again with the state and the digest, the production said done (`context.resume(false)`) and a reply
// with the JSON of what it saw. Any refusal is replied as `refused <step> <reason>: <detail>`, the production ended;
// anything else is answered `noted`.

import { createHash } from 'node:crypto';

import type { AgentJobs, JobView } from '../../../src/agent-sdk/jobs.js';

/** The pack (modules/suite_jobs/module.json). */
const PACK = 'suite_jobs';
/** The ledger a restarted turn reads its job from: the channel's files, kept by the team's `persist: ["files"]`. */
export const LEDGER = '/channel/jobs.json';
/** The job's `out` argument, the folder its collect writes into. */
const OUT = '/channel/out';
/** The file the job writes into `out`, read back once collected. */
export const COLLECTED = `${OUT}/count.txt`;
/** The first long-poll: shorter than the job, so it answers with the job still running. */
const FIRST_WAIT_MS = 10_000;
/** The second long-poll: R24's longest, which the SDK bounds at 255,000 ms, under the recipe's 330,000. */
const WAIT_MS = 240_000;
/** The text of the member's own next unit, the wait. */
const WAIT = 'wait';

/** What a turn touches. */
export interface RunnerTurn {
  readonly jobs: AgentJobs;
  /** `context.resume`: whether a relaunch resumes this production (film-crew R29a). */
  readonly resume: (on: boolean) => Promise<void>;
  /** `context.continueWith`: the member's own next unit, given it once this delivery is acked (film-crew R3a). */
  readonly continueWith: (text: string) => Promise<void>;
  /** One output to the message's conversation. */
  readonly reply: (text: string) => Promise<void>;
  /** A channel file's text, or null when there is none. */
  readonly readText: (path: string) => Promise<string | null>;
  /** Writes a channel file whole. */
  readonly writeText: (path: string, text: string) => Promise<void>;
  /** Runs one granted module tool (`context.tools.run`): the tool message's content, its result or `{"error": …}`. */
  readonly callTool: (name: string, args: Readonly<Record<string, unknown>>) => Promise<string>;
}

/** The ledger's contents. */
interface Ledger {
  readonly job: string;
  readonly command: 'count' | 'checkpointed';
  readonly attempt: number;
  /** Set when the turn has seen the job end: its last state, and the collected file's sha256 when it succeeded. */
  readonly state?: JobView['state'];
  readonly sha256?: string;
}

/** What a turn replies once its job has ended. */
interface Finished {
  readonly job: string;
  readonly command: Ledger['command'];
  readonly attempt: number;
  /** The state each long-poll answered, in order. */
  readonly waits: readonly JobView['state'][];
  readonly collected: readonly string[];
  readonly sha256: string;
}

const COMMANDS: Readonly<Record<string, Ledger['command']>> = {
  'run the job': 'count',
  'run the long job': 'checkpointed',
};

const ARGUMENTS = { out: OUT } as const;

/** Writes the ledger, one JSON line. */
const writeLedger = (turn: RunnerTurn, ledger: Ledger): Promise<void> =>
  turn.writeText(LEDGER, `${JSON.stringify(ledger)}\n`);

/** Ends the production with a refusal's words. */
async function refused(turn: RunnerTurn, step: string, answer: { reason: string; detail: string }): Promise<void> {
  await turn.resume(false);
  await turn.reply(`refused ${step} ${answer.reason}: ${answer.detail}`);
}

/** The ledger, checked: null when there is none; a ledger of another shape throws, naming it. */
async function readLedger(turn: RunnerTurn): Promise<Ledger | null> {
  const text = await turn.readText(LEDGER);
  if (text === null) return null;
  const value = JSON.parse(text) as Partial<Ledger>;
  if (
    typeof value.job !== 'string' ||
    (value.command !== 'count' && value.command !== 'checkpointed') ||
    typeof value.attempt !== 'number'
  )
    throw new Error(`${LEDGER} is not a ledger: ${text.trim()}`);
  return { job: value.job, command: value.command, attempt: value.attempt };
}

/** The two long-polls, the collect, the digest, the discard, the ledger and the reply, for the ledger's job. */
async function finish(turn: RunnerTurn, started: Ledger): Promise<void> {
  const first = await turn.jobs.wait(started.job, FIRST_WAIT_MS);
  if (!('id' in first)) {
    await refused(turn, 'wait', first);
    return;
  }
  const ended = first.state !== 'starting' && first.state !== 'running';
  const second = ended ? first : await turn.jobs.wait(started.job, WAIT_MS);
  if (!('id' in second)) {
    await refused(turn, 'wait', second);
    return;
  }
  const waits = ended ? [first.state] : [first.state, second.state];
  if (second.state !== 'succeeded') {
    await writeLedger(turn, { ...started, state: second.state });
    await turn.resume(false);
    await turn.reply(`job ${started.job} attempt ${String(started.attempt)} is ${second.state}`);
    return;
  }
  const collected = await turn.jobs.collect(started.job);
  if (!collected.ok) {
    await refused(turn, 'collect', collected);
    return;
  }
  const text = await turn.readText(COLLECTED);
  if (text === null)
    throw new Error(`the collect answered ${collected.paths.join(', ')} and ${COLLECTED} is not there`);
  const sha256 = createHash('sha256').update(text, 'utf8').digest('hex');
  const discarded = await turn.jobs.discard(started.job);
  if (!discarded.ok) {
    await refused(turn, 'discard', discarded);
    return;
  }
  await writeLedger(turn, { ...started, state: 'succeeded', sha256 });
  await turn.resume(false);
  const finished: Finished = { ...started, waits, collected: collected.paths, sha256 };
  await turn.reply(JSON.stringify(finished));
}

/** The daemon's `continue`: the ledger's job resumed as its next attempt when it ended unfinished, then waited for. */
async function continueLedger(turn: RunnerTurn): Promise<void> {
  await turn.resume(true);
  const ledger = await readLedger(turn);
  if (ledger === null) {
    await turn.resume(false);
    await turn.reply(`nothing to continue: ${LEDGER} is not there`);
    return;
  }
  const status = await turn.jobs.status(ledger.job);
  if (!('id' in status)) {
    await refused(turn, 'status', status);
    return;
  }
  if (status.state === 'starting' || status.state === 'running' || status.state === 'succeeded') {
    if (status.attempt !== ledger.attempt) await writeLedger(turn, { ...ledger, attempt: status.attempt });
    await turn.continueWith(WAIT);
    return;
  }
  const resumed = await turn.jobs.start({
    module: PACK,
    command: ledger.command,
    arguments: ARGUMENTS,
    resume: ledger.job,
  });
  if (!resumed.ok) {
    await refused(turn, 'resume', resumed);
    return;
  }
  await writeLedger(turn, { job: resumed.job, command: ledger.command, attempt: status.attempt + 1 });
  await turn.continueWith(WAIT);
}

/**
 * The GPU turn's message: matches "run the gpu job for 60 seconds"; rejects "run the gpu job for 0 seconds" and "run
 * the gpu job". Tester:
 * https://regex101.com/?regex=%5Erun%20the%20gpu%20job%20for%20(%5B1-9%5D%5Cd%7B0%2C3%7D)%20seconds%24&testString=run%20the%20gpu%20job%20for%2060%20seconds%0Arun%20the%20gpu%20job%20for%200%20seconds%0Arun%20the%20gpu%20job
 */
const GPU_MESSAGE = /^run the gpu job for ([1-9]\d{0,3}) seconds$/;

/** Starts the `gpu` job for `seconds` and replies its id at once, or the refusal. */
async function startGpu(turn: RunnerTurn, seconds: number): Promise<void> {
  const started = await turn.jobs.start({ module: PACK, command: 'gpu', arguments: { seconds } });
  if (!started.ok) {
    await turn.reply(`refused start ${started.reason}: ${started.detail}`);
    return;
  }
  await turn.reply(JSON.stringify({ job: started.job, command: 'gpu', seconds }));
}

/** The `sandbox` environment's host command, as the model would be offered it (`<pack>__<command>`). */
const WHERE_TOOL = `${PACK}__where`;
/** The `ladder` environment's laddered command (step 6's last rule, Answered 28), and the rung the turn calls. */
const RUNG_TOOL = `${PACK}__rung`;
const RUNG = { size: 'small' } as const;

/** Starts `command` with `args` and answers its id, or replies the refusal and answers undefined. */
async function startOrRefuse(
  turn: RunnerTurn,
  command: string,
  args: Readonly<Record<string, unknown>>,
): Promise<string | undefined> {
  const started = await turn.jobs.start({ module: PACK, command, arguments: args });
  if (started.ok) return started.job;
  await turn.reply(`refused start ${command} ${started.reason}: ${started.detail}`);
  return undefined;
}

/** The sandbox rules' three turns (step 6: R17, R36) and the laddered call's, or false when `message` is none of them. */
async function sandboxTurn(turn: RunnerTurn, message: string): Promise<boolean> {
  if (message === 'start the sandbox server') {
    await turn.reply(await turn.callTool(WHERE_TOOL, {}));
    return true;
  }
  if (message === 'run the laddered call') {
    await turn.reply(await turn.callTool(RUNG_TOOL, RUNG));
    return true;
  }
  if (message === 'run the inside job') {
    const job = await startOrRefuse(turn, 'inside', {});
    if (job !== undefined) await turn.reply(JSON.stringify({ job, command: 'inside' }));
    return true;
  }
  if (message === 'run the intruder') {
    const count = await startOrRefuse(turn, 'count', ARGUMENTS);
    if (count === undefined) return true;
    const intrude = await startOrRefuse(turn, 'intrude', { target: count });
    if (intrude !== undefined) await turn.reply(JSON.stringify({ count, intrude }));
    return true;
  }
  return false;
}

/** One message's turn. */
export async function runnerTurn(turn: RunnerTurn, text: string): Promise<void> {
  const message = text.trim();
  if (await sandboxTurn(turn, message)) return;
  const gpu = GPU_MESSAGE.exec(message);
  if (gpu?.[1] !== undefined) {
    await startGpu(turn, Number(gpu[1]));
    return;
  }
  const command = COMMANDS[message];
  if (command !== undefined) {
    await turn.resume(true);
    const started = await turn.jobs.start({ module: PACK, command, arguments: ARGUMENTS });
    if (!started.ok) {
      await refused(turn, 'start', started);
      return;
    }
    await writeLedger(turn, { job: started.job, command, attempt: 1 });
    await turn.continueWith(WAIT);
    return;
  }
  if (message === 'continue') {
    await continueLedger(turn);
    return;
  }
  if (message === WAIT) {
    const ledger = await readLedger(turn);
    if (ledger === null) throw new Error(`wait: ${LEDGER} is not there, though this member's start wrote it`);
    await finish(turn, ledger);
    return;
  }
  await turn.reply('noted');
}
