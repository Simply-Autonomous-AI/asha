// A twin case run in one process (docs/plans/model-training-team.md, its build notes "Tests and the twin"; the plan's
// Answered 83): the director's real turns over its real ports (`wiring.ts` `turnPorts`), its jobs answered by the
// twin's real blocks (python/twin/blocks.py and blocks.json, run by the host's Python 3.14 as resource-scheduler R17
// runs a job), its consults by the members' real table (`answers.md`, read by `answers.ts`), so a case's rows and
// answers are checked on any machine before its agent suite runs on the studio. What the daemon does between them is
// done as it does it, and no more: a job argument is a copy of that job's sealed `out/twin.json`, a read path is mapped
// into `in/`, a write path into `out/` (`plugins.ts` `hostArguments`, `placeIn`); `out/` is sealed whole, each file
// with its sha256 (`jobs/seal.ts`); and a collect copies the write paths alone and answers their container paths
// (resource-scheduler R29, `collectJob`) — here their folders on disk. No container, no daemon, no model.
//
// A case may stop the daemon once (R4, A8's `resume`): the job `stopAt` names is started as the daemon starts it, its
// blocks.py killed mid-hold once it has counted its place, and the director's wait on it ends with its process, as the
// daemon's stop ends the container's; the job is then `interrupted`, as the daemon's start finds it, and a new director
// over the same channel and spaces is delivered the team's resume text, as the relaunch delivers it (team.json
// `resume`).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';

import type { AgentContext } from '../../src/agent-sdk/index.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { HOST_PYTHONS } from '../../src/daemon/python/venv.js';
import type { JobView } from '../../images/model-training-director/src/director.js';
import { parseRunFacts } from '../../images/model-training-director/src/facts.js';
import { endedWith, type LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import { NEXT, Turns, type TurnInput } from '../../images/model-training-director/src/turns.js';
import { Director, turnPorts } from '../../images/model-training-director/src/wiring.js';
import { entryFor, memberOf, MEMBERS, parseTable } from '../../images/suite-model-training-members/src/answers.js';

const exec = promisify(execFile);
const PACK = join(import.meta.dirname, '..', '..', 'modules', 'suite_model_training');
const BLOCKS_PY = join(PACK, 'python', 'twin', 'blocks.py');
/** The most deliveries a case may take: a defect of the turns or the table that loops is stopped here (R11). */
const MAX_DELIVERIES = 5_000;
/** A twin job's bound: the script answers from its table at once. */
const JOB_TIMEOUT_MS = 30_000;
/** How much of the trace a run that reached no result names. */
const TRACE_TAIL = 5;
/** How long a stopped job's blocks.py runs before the stop kills it: long enough to count its place (`nth_of`). */
const STOP_AFTER_MS = 2_000;

/** The director's process ending with the daemon's stop, thrown from its wait on the stopped job. */
class DaemonStopped extends Error {}

/** Whether `error` or any error it was caused by is the daemon's stop. */
function isStop(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) if (e instanceof DaemonStopped) return true;
  return false;
}

interface Declared {
  readonly type: string;
  readonly mode?: string;
  readonly command?: string;
}
interface Command {
  readonly name: string;
  readonly arguments: Readonly<Record<string, Declared>>;
}

/** A job's minutes on the run's clock, each job one. */
const JOB_MS = 60_000;
/** A job id's width in hex (resource-scheduler R16). */
const ID_HEX = 16;
const CHANNEL = '/channel/';
const SPACES = '/spaces/';
/**
 * A team space's path argument (model-training-team R29): "space:measure/spec" gives measure and spec; "/channel/x" does
 * not match. Tester: https://regex101.com/?regex=%5Espace%3A(%5Ba-z%5D%5Ba-z0-9-%5D*)%5C%2F(.*)%24&testString=space%3Ameasure%2Fspec
 */
const SPACE_PATH = /^space:([a-z][a-z0-9-]*)\/(.*)$/;
/**
 * A root's path argument (R21): "/roots/job/spec.json" gives job and spec.json, "/roots/job" job alone; "/tmp/x" does
 * not match. Tester: https://regex101.com/?regex=%5E%5C%2Froots%5C%2F(%5Ba-z%5D%5Ba-z0-9-%5D*)(%3F%3A%5C%2F(.*))%3F%24&testString=%2Froots%2Fjob%2Fspec.json
 */
const ROOT_PATH = /^\/roots\/([a-z][a-z0-9-]*)(?:\/(.*))?$/;

/** A path argument as the daemon resolves it: its place in a job folder and the folder it is collected into. */
function placeOf(value: string): { readonly place: string; readonly rel: string } {
  if (value === '/channel' || value.startsWith(CHANNEL)) return { place: 'channel', rel: value.slice(CHANNEL.length) };
  const space = SPACE_PATH.exec(value);
  if (space !== null) return { place: `spaces/${space[1] ?? ''}`, rel: space[2] ?? '' };
  const root = ROOT_PATH.exec(value);
  if (root !== null) return { place: `roots/${root[1] ?? ''}`, rel: root[2] ?? '' };
  throw new Error(`twin run: ${value} is no path the daemon resolves`);
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Every file under `dir`, relative to it, with its size and sha256, in code-unit order (`jobs/seal.ts`). */
async function sealed(dir: string): Promise<{ path: string; size: number; sha256: string }[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  const files = entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
  const out = await Promise.all(
    files.map(async (file) => {
      const bytes = await readFile(file);
      return { path: relative(dir, file), size: bytes.length, sha256: sha256(bytes) };
    }),
  );
  return out.sort((a, b) => byCodeUnit(a.path, b.path));
}

/** A file of a listing: its path under the folder listed, its size and, for a file within the bound, its sha256. */
export interface Listed {
  readonly path: string;
  readonly size: number;
  readonly sha256: string | null;
}

/** The most a file of the channel's shared space may hold (R27): 256 MiB. */
const CHANNEL_FILE_MAX_BYTES = 268_435_456;

/**
 * What of the channel's shared space breaks R27 (A23), in path order: a file over CHANNEL_FILE_MAX_BYTES, and a file
 * whose sha256 is a non-empty file's of a space (its rows, items, staged datasets and transcripts), naming it.
 */
export function leaksOf(channel: readonly Listed[], spaces: readonly Listed[]): string[] {
  const inSpaces = new Map(spaces.filter((f) => f.size > 0 && f.sha256 !== null).map((f) => [f.sha256, f.path]));
  return channel
    .toSorted((a, b) => byCodeUnit(a.path, b.path))
    .flatMap((f) => {
      if (f.size > CHANNEL_FILE_MAX_BYTES)
        return [`${f.path}: ${String(f.size)} bytes, over ${String(CHANNEL_FILE_MAX_BYTES)}`];
      const copied = f.size > 0 && f.sha256 !== null ? inSpaces.get(f.sha256) : undefined;
      return copied === undefined ? [] : [`${f.path}: a copy of ${copied}`];
    });
}

/** Every file under `dir`, relative to `prefix` + its path, hashed when within CHANNEL_FILE_MAX_BYTES; none when absent. */
async function listed(dir: string, prefix: string): Promise<Listed[]> {
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return Promise.all(
    entries
      .filter((e) => e.isFile())
      .map(async (e) => {
        const file = join(e.parentPath, e.name);
        const { size } = await stat(file);
        const hash = size > CHANNEL_FILE_MAX_BYTES ? null : sha256(await readFile(file));
        return { path: `${prefix}${relative(dir, file)}`, size, sha256: hash };
      }),
  );
}

/** `leaksOf` for a one-process run's folders: its channel's space against its spaces (`TwinRun.root`). */
export async function channelLeaks(root: string): Promise<string[]> {
  return leaksOf(await listed(join(root, 'channel'), ''), await listed(join(root, 'spaces'), 'spaces/'));
}

/** The ports name the channel's files by their path on disk, as the container names them by /channel/…. */
const containerPath = (given: string, channel: string): string =>
  given.startsWith(`${channel}/`) ? `/channel/${given.slice(channel.length + 1)}` : given;

/** A job argument's copy (R15): that job's whole sealed output at `folder`, the job a succeeded one of its command. */
async function copyOf(
  props: { readonly command: Command; readonly views: ReadonlyMap<string, JobView>; readonly sealedRoot: string },
  name: string,
  declared: Declared,
  job: unknown,
  folder: string,
): Promise<string> {
  const view = props.views.get(String(job));
  if (view?.state !== 'succeeded' || view.command !== declared.command)
    throw new Error(
      `twin run: ${props.command.name}'s ${name} names ${String(job)}, no succeeded ${String(declared.command)} job`,
    );
  await cp(join(props.sealedRoot, view.id), folder, { recursive: true });
  return folder;
}

/**
 * A job's `args.json` as the daemon writes it (`plugins.ts` `hostArguments`; resource-scheduler R15, R15a): each job
 * argument a copy of that job's whole sealed output, `in/<name>/` (`in/<name>/<index>/` from 0), each read path mapped
 * into `in/`, each write path into `out/`, kept for the collect; or the argument it refuses.
 */
async function argumentsOf(props: {
  readonly command: Command;
  readonly given: Readonly<Record<string, unknown>>;
  readonly dir: string;
  readonly channel: string;
  readonly views: ReadonlyMap<string, JobView>;
  readonly sealedRoot: string;
}): Promise<
  | { readonly args: Record<string, unknown>; readonly collected: { place: string; rel: string }[] }
  | { readonly refused: string }
> {
  const { command, dir, channel } = props;
  const args: Record<string, unknown> = {};
  const collected: { place: string; rel: string }[] = [];
  for (const [name, value] of Object.entries(props.given)) {
    const declared = command.arguments[name];
    if (declared === undefined) return { refused: `argument ${name} is not declared` };
    if (declared.type === 'job') args[name] = await copyOf(props, name, declared, value, join(dir, 'in', name));
    else if (declared.type === 'jobs')
      args[name] = await Promise.all(
        (value as readonly string[]).map((job, n) =>
          copyOf(props, name, declared, job, join(dir, 'in', name, String(n))),
        ),
      );
    else if (declared.type !== 'path') args[name] = value;
    else {
      const at = placeOf(containerPath(String(value), channel));
      args[name] = join(dir, declared.mode === 'write' ? 'out' : 'in', at.place, at.rel);
      if (declared.mode === 'write') collected.push(at);
    }
  }
  return { args, collected };
}

/**
 * The rest of a case's job folder, beside the `spec.json` its first `inspect` row writes: one stub for each folder the
 * specification names, since the twin reads none of them and the daemon checks only that a read path is there.
 */
const JOB_FOLDER_REST: Readonly<Record<string, string>> = {
  'train/rows.jsonl': '{"messages": []}\n',
  'heldout/positions/set.jsonl': '{"id": "p-1"}\n',
  'input/README.md': 'nothing for the intake: this case supplies every set.\n',
};

/** A case's job folder (path to text): the `spec.json` of its first `inspect` row of the specification, and the stubs. */
export async function twinJobFolder(caseId: string): Promise<Readonly<Record<string, string>>> {
  const table = JSON.parse(await readFile(join(PACK, 'python', 'twin', 'blocks.json'), 'utf8')) as {
    cases: Record<string, readonly { command: string; files?: Record<string, string>; into?: unknown }[]>;
  };
  const rows = table.cases[caseId];
  if (rows === undefined) throw new Error(`twin run: blocks.json has no case ${caseId}`);
  const spec = rows.find((r) => r.command === 'inspect' && r.files?.['spec.json'] !== undefined)?.files?.['spec.json'];
  if (spec === undefined) throw new Error(`twin run: case ${caseId} has no inspect row writing spec.json`);
  return { 'spec.json': spec, ...JOB_FOLDER_REST };
}

/** One case's run and what it left: the ledger, every job started and every consult and output, in order. */
export interface TwinRun {
  readonly events: readonly LedgerEvent[];
  readonly result: string | null;
  /**
   * `start <command>`, `consult <member> <tag>`, `say <text>`, `post <text>`, `discard <command> <job>`, and for a
   * case that stops the daemon `stop <command> <job>`, `relaunch <the resume text>` and `resume <command> <job>`, in
   * order.
   */
  readonly trace: readonly string[];
  readonly root: string;
  /** The ledger when the daemon stopped, for a case run with `stopAt`. */
  readonly atStop?: readonly LedgerEvent[];
}

/** How a case is run: `stopAt` the job, by its command and its place among that command's jobs from 1, the daemon stops in. */
export interface TwinOptions {
  readonly stopAt?: { readonly command: string; readonly nth: number };
}

/**
 * Runs the twin's case `caseId` from its first delivery to its result line, the job folder holding `jobFolder`'s files
 * (path to text). Throws naming the delivery when the turns or a member throw, or when no result is reached.
 */
export async function runTwinCase(
  caseId: string,
  jobFolder: Readonly<Record<string, string>>,
  options: TwinOptions = {},
): Promise<TwinRun> {
  const root = await mkdtemp(join(tmpdir(), 'asha-twin-run-'));
  const work = join(root, 'work');
  const channel = join(root, 'channel');
  const spaces = join(root, 'spaces');
  const sealedRoot = join(root, 'sealed');
  await mkdir(join(work, 'jobs'), { recursive: true });
  await writeFile(join(work, 'case.json'), JSON.stringify({ case: caseId }));
  for (const name of ['train', 'eval', 'measure', 'intake']) await mkdir(join(spaces, name), { recursive: true });
  await mkdir(channel, { recursive: true });
  for (const [path, text] of Object.entries(jobFolder)) {
    await mkdir(dirname(join(root, 'job', path)), { recursive: true });
    await writeFile(join(root, 'job', path), text);
  }
  const manifest = JSON.parse(await readFile(join(PACK, 'module.json'), 'utf8')) as { commands: Command[] };
  const commands = new Map(manifest.commands.map((c) => [c.name, c]));
  const director = JSON.parse(await readFile(join(PACK, 'director.json'), 'utf8')) as { chatTimeoutMs: number };
  const facts = parseRunFacts(await readFile(join(PACK, 'run-facts.md'), 'utf8'), director.chatTimeoutMs);
  const table = parseTable(await readFile(join(PACK, 'answers.md'), 'utf8'));
  const team = JSON.parse(await readFile(join(PACK, 'team.json'), 'utf8')) as { resume: { text: string } };

  const trace: string[] = [];
  const queue: (TurnInput | { readonly kind: 'relaunch' })[] = [{ kind: 'next' }];
  /** Each command's jobs started, in order (blocks.py's `nth`). */
  const started = new Map<string, string[]>();
  /** The job the daemon's stop is in, until the relaunch. */
  let stopping: string | null = null;
  let atStop: readonly LedgerEvent[] | undefined;
  const views = new Map<string, JobView>();
  const writes = new Map<string, { place: string; rel: string }[]>();
  let jobs = 0;
  const T0 = Date.parse('2026-11-28T12:00:00.000Z');
  let clock = T0;

  const start = async (body: {
    readonly module: string;
    readonly command: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly resume?: string;
  }) => {
    const command = commands.get(body.command);
    if (body.module !== 'suite_model_training' || command === undefined)
      return { ok: false as const, reason: 'invalid_arguments', detail: `no command ${body.module}/${body.command}` };
    // A resume is the interrupted job's next attempt under its own id, of its command alone (resource-scheduler R27).
    const previous = body.resume === undefined ? undefined : views.get(body.resume);
    if (body.resume !== undefined && (previous?.state !== 'interrupted' || previous.command !== body.command))
      return {
        ok: false as const,
        reason: 'not_resumable',
        detail: `job ${body.resume} is no interrupted ${body.command} job`,
      };
    const attempt = previous === undefined ? 1 : previous.attempt + 1;
    if (previous === undefined) jobs += 1;
    const id = previous?.id ?? jobs.toString(16).padStart(ID_HEX, '0');
    const dir = join(work, 'jobs', id);
    await rm(join(dir, 'out'), { recursive: true, force: true });
    await mkdir(join(dir, 'out'), { recursive: true });
    const built = await argumentsOf({ command, given: body.arguments, dir, channel, views, sealedRoot });
    if ('refused' in built) return { ok: false as const, reason: 'invalid_arguments', detail: built.refused };
    const { args, collected } = built;
    await writeFile(join(dir, 'args.json'), JSON.stringify(args));
    writes.set(id, collected);
    trace.push(previous === undefined ? `start ${body.command}` : `resume ${body.command} ${id}`);
    const argv = ['--job', id, '--command', body.command, '--dir', dir, '--attempt', String(attempt)];
    const ofCommand = [...(started.get(body.command) ?? []).filter((j) => j !== id), id];
    started.set(body.command, ofCommand);
    const stop = options.stopAt;
    if (stop !== undefined && atStop === undefined && stop.command === body.command && stop.nth === ofCommand.length)
      return stopIn(body, id, argv);
    let failure: string | null = null;
    try {
      await exec(HOST_PYTHONS['3.14'], ['-I', '-B', BLOCKS_PY, ...argv], { timeout: JOB_TIMEOUT_MS });
    } catch (error) {
      failure = String((error as { stderr?: string }).stderr ?? error).trim();
    }
    clock += JOB_MS;
    let result: Record<string, unknown> | null = null;
    let outputs: JobView['outputs'] = null;
    if (failure === null) {
      result = JSON.parse(await readFile(join(dir, 'out', 'result.json'), 'utf8')) as Record<string, unknown>;
      await mkdir(sealedRoot, { recursive: true });
      await cp(join(dir, 'out'), join(sealedRoot, id), { recursive: true });
      outputs = await sealed(join(sealedRoot, id));
    }
    views.set(id, {
      id,
      module: body.module,
      command: body.command,
      state: failure === null ? 'succeeded' : 'failed',
      attempt,
      progress: null,
      startedAt: new Date(clock - JOB_MS).toISOString(),
      endedAt: new Date(clock).toISOString(),
      result,
      failure:
        failure === null
          ? null
          : { exitCode: 1, signal: null, stderrTail: failure, reason: failure.split('\n').at(-1) ?? failure },
      outputs,
      discarded: false,
    });
    return { ok: true as const, job: id, state: 'starting' as const };
  };
  /** The daemon's stop during job `id`: its blocks.py killed mid-hold; the director's wait on it then ends its process. */
  const stopIn = async (body: { readonly module: string; readonly command: string }, id: string, argv: string[]) => {
    let killed = false;
    try {
      await exec(HOST_PYTHONS['3.14'], ['-I', '-B', BLOCKS_PY, ...argv], { timeout: STOP_AFTER_MS });
    } catch (error) {
      killed = (error as { killed?: boolean }).killed === true;
      if (!killed) throw new Error(`twin run: the job the daemon stops in ended before the stop`, { cause: error });
    }
    if (!killed) throw new Error(`twin run: ${body.command} job ${id} ended before the stop; its row holds no holdMs`);
    trace.push(`stop ${body.command} ${id}`);
    stopping = id;
    views.set(id, {
      id,
      module: body.module,
      command: body.command,
      state: 'running',
      attempt: 1,
      progress: null,
      startedAt: new Date(clock).toISOString(),
      endedAt: null,
      result: null,
      failure: null,
      outputs: null,
      discarded: false,
    });
    return { ok: true as const, job: id, state: 'starting' as const };
  };
  const known = (id: string) => {
    if (id === stopping) throw new DaemonStopped(`the daemon stopped during job ${id}`);
    const view = views.get(id);
    return view === undefined ? { ok: false as const, reason: 'job_unknown', detail: `no job ${id}` } : view;
  };
  const collect = async (id: string) => {
    const view = views.get(id);
    if (view?.state !== 'succeeded' || view.discarded)
      return { ok: false as const, reason: 'invalid_arguments', detail: `job ${id} is not a succeeded job` };
    const paths: string[] = [];
    for (const at of writes.get(id) ?? []) {
      const to = at.place === 'channel' ? join(channel, at.rel) : join(root, at.place, at.rel);
      await rm(to, { recursive: true, force: true });
      await mkdir(dirname(to), { recursive: true });
      await cp(join(sealedRoot, id, at.place, at.rel), to, { recursive: true });
      paths.push(to);
    }
    return { ok: true as const, paths };
  };
  /** A container path a member writes, on disk. */
  const onDisk = (path: string): string => {
    if (path.startsWith(CHANNEL)) return join(channel, path.slice(CHANNEL.length));
    if (path.startsWith(SPACES)) return join(spaces, path.slice(SPACES.length));
    throw new Error(`twin run: a member writes ${path}, outside /channel and /spaces`);
  };
  const roster = [
    { handle: 'director-1', recipe: 'director' },
    ...MEMBERS.map((m) => ({ handle: `${m}-1`, recipe: m })),
  ];
  const context = {
    handle: 'director-1',
    channel: caseId,
    jobs: {
      start,
      status: (id: string) => Promise.resolve(known(id)),
      wait: (id: string) => Promise.resolve(known(id)),
      cancel: (id: string) => Promise.resolve(known(id)),
      collect,
      discard: (id: string) => {
        const view = views.get(id);
        if (view === undefined) return Promise.resolve({ ok: false as const, reason: 'job_unknown', detail: id });
        views.set(id, { ...view, discarded: true });
        trace.push(`discard ${view.command} ${id}`);
        return Promise.resolve({ ok: true as const });
      },
    },
    roster: () => Promise.resolve(roster),
    consult: async (request: { requests: readonly { to: string; text: string }[] }) => {
      const [ask] = request.requests;
      if (ask === undefined) throw new Error('twin run: a consult of no request');
      const member = memberOf(ask.to);
      const tag = ask.text.split('\n', 1)[0] ?? '';
      trace.push(`consult ${member} ${tag}`);
      const entry = entryFor(table, caseId, member, ask.text);
      // A probe is a path the member's container does not mount: the suite reads its failure in the member's log.
      for (const path of entry.probe) trace.push(`probe ${member} ${path}`);
      for (const [path, text] of entry.write) {
        await mkdir(dirname(onDisk(path)), { recursive: true });
        await writeFile(onDisk(path), text);
      }
      queue.push({ kind: 'gather', tag, tried: { kind: 'answer', text: entry.answer } });
      return { ok: true as const, call: `c${String(trace.length)}` };
    },
    continueWith: (text: string) => {
      if (text !== NEXT) throw new Error(`twin run: continueWith ${text}`);
      queue.push({ kind: 'next' });
      return Promise.resolve();
    },
    resume: () => Promise.resolve(),
    size: () => Promise.resolve(),
    post: (message: { text: string }) => {
      trace.push(`say ${message.text}`);
      return Promise.resolve({ ok: true as const });
    },
    replyWithFiles: (message: { text: string; files: readonly string[] }) => {
      trace.push(`post ${message.text} ${JSON.stringify(message.files)}`);
      return Promise.resolve({ ok: true as const });
    },
    model: {
      chat: () => Promise.reject(new Error('twin run: a model call, in a case with no served set')),
    },
  } as unknown as AgentContext;
  const delivery = { deliveryId: 'd1', message: { conversation: 'c1' } } as unknown as Delivery;
  const ports = turnPorts({
    delivery,
    context,
    paths: { channel, spaces },
    runModels: {
      post: () => Promise.reject(new Error('twin run: a run model, in a case with no served set')),
      delete: () => Promise.reject(new Error('twin run: a run model, in a case with no served set')),
    },
    datasets: {
      search: () => Promise.reject(new Error('twin run: a dataset search, in a case with public false')),
      stage: () => Promise.reject(new Error('twin run: a dataset stage, in a case with public false')),
    },
    clock: () => clock,
  });
  let turns = new Turns(ports, facts);
  /** One delivery: a turn, or the relaunch's, the team's resume text to a new director over the same files. */
  const deliver = async (input: (typeof queue)[number]): Promise<void> => {
    if (input.kind !== 'relaunch') {
      await turns.turn(input);
      return;
    }
    trace.push(`relaunch ${team.resume.text}`);
    turns = new Turns(ports, facts);
    await new Director().deliver({ kind: 'message', text: team.resume.text }, turns, ports);
  };
  /** The daemon's stop: what was queued dies with it, and its start finds the job interrupted (resource-scheduler R26). */
  const stopDaemon = async (): Promise<void> => {
    if (stopping === null) throw new Error('twin run: the daemon stopped with no job to stop in');
    const view = views.get(stopping) as JobView;
    views.set(stopping, { ...view, state: 'interrupted', endedAt: new Date(clock).toISOString() });
    stopping = null;
    atStop = await ports.events();
    queue.splice(0, queue.length, { kind: 'relaunch' });
  };
  for (let n = 0; n < MAX_DELIVERIES; n += 1) {
    const input = queue.shift();
    if (input === undefined) break;
    try {
      await deliver(input);
    } catch (error) {
      if (isStop(error)) {
        await stopDaemon();
        continue;
      }
      throw new Error(
        `twin run ${caseId}: delivery ${String(n + 1)} (${JSON.stringify(input)}) after ${trace.at(-1) ?? 'nothing'}: ${(error as Error).message}`,
        {
          cause: error,
        },
      );
    }
    const ended = endedWith(await ports.events());
    if (ended !== null)
      return {
        events: await ports.events(),
        result: ended.result,
        trace,
        root,
        ...(atStop === undefined ? {} : { atStop }),
      };
  }
  throw new Error(
    `twin run ${caseId}: no result after ${String(MAX_DELIVERIES)} deliveries or with none left; last ${trace.slice(-TRACE_TAIL).join(' | ')}`,
  );
}
