// The director's deliveries, wired to its turns (docs/plans/model-training-team.md R4, R24, R25, R29, R33; Answered
// 47, 51 and 53): what a delivery is — a hand-off to the next step, a gather answering a consult, or a user's message
// `messageTurn` reads — and the turns' ports over the SDK's context, the channel's space and the spaces the director
// mounts. Each delivery reads the ledger and does one step (`turns.ts`); a user's `continue` the director accepts is
// a `continued` line, then the step the ledger is at (Answered 47). The files and the run-model routes are injected,
// so that a test holds every call.

import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { AgentContext } from '../../../src/agent-sdk/index.js';
import type { Delivery, GatherAnswer } from '../../../src/shared/protocol.js';
import type { ConsultTry } from './consults.js';
import { messageTurn } from './director.js';
import { endedWith, ledgerLine, parseLedger, type LedgerEvent } from './ledger.js';
import { NEXT, type Turns, type TurnInput, type TurnPorts } from './turns.js';

/** What a delivery is to the director. */
export type Arrival =
  { readonly kind: 'turn'; readonly input: TurnInput } | { readonly kind: 'message'; readonly text: string };

/** A gather's one answer as a consult's try (Answered 51): `timed_out` a try past its bound; any but these a defect. */
function triedOf(answer: GatherAnswer): ConsultTry {
  if (answer.outcome === 'timed_out') return { kind: 'timeout' };
  if (answer.outcome === 'answered' && answer.text !== undefined) return { kind: 'answer', text: answer.text };
  throw new Error(`model-training-director: a consult of ${answer.from} ended ${answer.outcome}, not an answer (R3)`);
}

/**
 * What `delivery` is, to the director whose handle is `self`: a gather of one consult, its tag the ask's first line; its
 * own hand-off `next step`; or a user's message. Anything else is a defect of the channel and throws, naming it.
 */
export function arrivalOf(delivery: Delivery, self: string): Arrival {
  const { message } = delivery;
  const mark = message.call;
  if (mark?.role === 'gather') {
    const [request] = mark.requests;
    const [answer] = mark.answers;
    if (request === undefined || answer === undefined || mark.requests.length !== 1 || mark.answers.length !== 1)
      throw new Error(`model-training-director: the gather of call ${mark.id} is not one consult and its one answer`);
    return {
      kind: 'turn',
      input: { kind: 'gather', tag: request.text.split('\n', 1)[0] ?? '', tried: triedOf(answer) },
    };
  }
  if (message.kind === 'internal' && message.from === self && message.text === NEXT)
    return { kind: 'turn', input: { kind: 'next' } };
  if (message.kind === 'input') return { kind: 'message', text: message.text };
  throw new Error(
    `model-training-director: a ${message.kind} message from ${message.from} is no delivery the director takes`,
  );
}

/** The director across its deliveries: whether it has a run's units in hand, which `messageTurn` reads (Answered 47). */
export class Director {
  #inHand = false;

  /** One delivery, over the turns and their ports built for it. */
  async deliver(arrival: Arrival, turns: Pick<Turns, 'turn'>, ports: TurnPorts): Promise<void> {
    if (arrival.kind === 'turn') {
      this.#inHand = true;
      await turns.turn(arrival.input);
      return;
    }
    const events = await ports.events();
    const said = messageTurn(arrival.text, events, this.#inHand && endedWith(events) === null);
    if (said.turn === 'answer') {
      await ports.say(said.text);
      return;
    }
    this.#inHand = true;
    if (said.turn === 'continue')
      await ports.append({ event: 'continued', at: new Date(ports.clock()).toISOString(), result: said.from });
    await turns.turn({ kind: 'next' });
  }
}

/** R33's routes, as the turns call them (`POST` and `DELETE /agent/v1/run-models`). */
export type RunModelRoutes = TurnPorts['runModels'];

/** Where the director's files lie in its container (agent-files R4, R10; R29's `/spaces/<name>`). */
export interface DirectorPaths {
  readonly channel: string;
  readonly spaces: string;
}

/** The status R33's routes answer every body at (src/daemon/server.ts agentRunModel). */
const OK = 200;
/** The ledger's file in the channel's space (R17). */
const LEDGER = 'ledger.jsonl';

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && (error as { readonly code?: unknown }).code === 'ENOENT';

/** A path read through a file as though it were a folder. */
const isNotFolder = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && (error as { readonly code?: unknown }).code === 'ENOTDIR';

/** Writes `text` at `path`, its folder made first. */
async function written(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
}

/**
 * The turns' ports for `delivery` over `context`: the ledger and every file the director writes in the channel's space
 * or its spaces, its consults by each member's recipe on the roster, its outputs in the delivery's conversation, the
 * specification read from its `inspect` job's collected files, R33's routes and R20's.
 */
export function turnPorts(props: {
  readonly delivery: Delivery;
  readonly context: AgentContext;
  readonly paths: DirectorPaths;
  readonly runModels: RunModelRoutes;
  /** R20's routes, `HarnessClient.datasets`. */
  readonly datasets: TurnPorts['datasets'];
  readonly clock: () => number;
}): TurnPorts {
  const { context, paths } = props;
  const conversation = props.delivery.message.conversation;
  const inChannel = (name: string): string => join(paths.channel, name);
  const measure = (name: string): string => join(paths.spaces, 'measure', name);
  // A collect answers each write path it copied (resource-scheduler R29): a file, or a folder such as the
  // specification's copy or the listing's (Answered 83), whose file `path` is read inside it.
  const collected = async (job: string, path: string): Promise<string> => {
    const got = await context.jobs.collect(job);
    if (!got.ok) throw new Error(`the inspect job ${job} could not be collected: ${got.reason}: ${got.detail}`);
    for (const copied of got.paths) {
      const file = copied === path || copied.endsWith(`/${path}`) ? copied : join(copied, path);
      try {
        return await readFile(file, 'utf8');
      } catch (error) {
        if (!isMissing(error) && !isNotFolder(error)) throw error;
      }
    }
    throw new Error(`the inspect job ${job} collected no ${path}`);
  };
  const say = async (text: string): Promise<void> => {
    await context.post({ conversation, kind: 'output', text });
  };
  return {
    jobs: {
      start: async (body) => {
        const answer = await context.jobs.start(body);
        return answer.ok ? { ok: true, job: answer.job, state: 'starting' } : answer;
      },
      status: (job) => context.jobs.status(job),
      wait: (job, waitMs) => context.jobs.wait(job, waitMs),
      cancel: (job) => context.jobs.cancel(job),
      collect: (job) => context.jobs.collect(job),
      discard: (job) => context.jobs.discard(job),
    },
    clock: props.clock,
    events: async () => {
      try {
        return parseLedger(await readFile(inChannel(LEDGER), 'utf8'));
      } catch (error) {
        if (isMissing(error)) return [] as readonly LedgerEvent[];
        throw error;
      }
    },
    append: async (event) => {
      await mkdir(paths.channel, { recursive: true });
      await appendFile(inChannel(LEDGER), ledgerLine(event));
    },
    writeText: async (name, text) => {
      await written(inChannel(name), text);
      return inChannel(name);
    },
    readText: (name) => readFile(inChannel(name), 'utf8'),
    report: (html) => written(inChannel('report.html'), html),
    writeRecipe: async (iteration, trained, arm) => {
      const of = arm === undefined ? '' : `-arm-${String(arm)}`;
      const path = inChannel(`recipes/iteration-${String(iteration)}${of}.json`);
      await written(path, `${JSON.stringify(trained)}\n`);
      return path;
    },
    consult: async (member, text) => {
      const handle = (await context.roster()).find((a) => a.recipe === member)?.handle;
      if (handle === undefined) throw new Error(`model-training-director: no member ${member} is on the channel`);
      const opened = await context.consult({ delivery: props.delivery.deliveryId, requests: [{ to: handle, text }] });
      return opened.ok ? { ok: true } : { ok: false, reason: opened.reason };
    },
    continueWith: async (text) => {
      await context.continueWith(text);
    },
    resume: (on) => context.resume(on),
    size: async (units) => {
      await context.size({ units });
    },
    readSpec: async (job) => JSON.parse(await collected(job, 'spec.json')) as unknown,
    specFile: (job, path) => collected(job, path),
    writeSpace: (space, name, text) => written(join(paths.spaces, space, name), text),
    readSpace: async (space, name) => {
      try {
        return await readFile(join(paths.spaces, space, name), 'utf8');
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    runModels: props.runModels,
    datasets: props.datasets,
    gateway: context.model,
    measure: {
      read: async (name) => new Uint8Array(await readFile(measure(name))),
      readText: (name) => readFile(measure(name), 'utf8'),
      write: (name, text) => written(measure(name), text),
      remove: (name) => rm(measure(name)),
    },
    say,
    post: async (text, files) => {
      const answer = await context.replyWithFiles({ conversation, text, files });
      if (!answer.ok) throw new Error(`the card's files were refused: ${answer.reason}`);
    },
  };
}

/** R33's routes over the harness's fetch, each bounded (R11): the POST by the serve's start, the DELETE by its stop. */
export function runModelRoutes(props: {
  readonly harnessUrl: string;
  readonly agentToken: string;
  readonly fetch: typeof fetch;
  readonly postTimeoutMs: number;
  readonly deleteTimeoutMs: number;
}): RunModelRoutes {
  const call = async (method: 'POST' | 'DELETE', body: unknown, timeoutMs: number) => {
    const url = new URL('/agent/v1/run-models', props.harnessUrl);
    const response = await props.fetch(url, {
      method,
      headers: { authorization: `Bearer ${props.agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    if (response.status !== OK)
      throw new Error(`harness rejected ${method} ${url.pathname}: HTTP ${String(response.status)}: ${text}`);
    return JSON.parse(text) as unknown;
  };
  return {
    post: async (body) =>
      (await call('POST', body, props.postTimeoutMs)) as Awaited<ReturnType<RunModelRoutes['post']>>,
    delete: async (model) =>
      (await call('DELETE', { model }, props.deleteTimeoutMs)) as Awaited<ReturnType<RunModelRoutes['delete']>>,
  };
}
