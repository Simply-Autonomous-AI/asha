// A twin case run in one process (docs/plans/archive/model-training-team.md, its build notes "Tests and the twin"; the plan's
// Answered 83): the director's real turns over its real ports (`wiring.ts` `turnPorts`), its jobs answered by the
// twin's real blocks (python/twin/blocks.py and blocks.json, run by the host's Python 3.14 as resource-scheduler R17
// runs a job), its consults by the members' real table (`answers.md`, read by `answers.ts`), so a case's rows and
// answers are checked on any machine before its agent suite runs on the studio. What the daemon does between them is
// done as it does it, and no more: a job argument is a copy of that job's sealed `out/twin.json`, a read path is mapped
// into `in/`, a write path into `out/` (`plugins.ts` `hostArguments`, `placeIn`); `out/` is sealed whole, each file
// with its sha256 (`jobs/seal.ts`); and a collect copies the write paths alone and answers their container paths
// (resource-scheduler R29, `collectJob`) — here their folders on disk; a write path the job left as a file, or under a
// file, is refused `path_refused`, as the daemon's collect refuses it (`hostCopyOut`, `outChain`: a write path is a
// folder), and one it made nothing under is collected as an empty folder. No container, no daemon, no model.
//
// A case may stop the daemon once (R4, A8's `resume`): the job `stopAt` names is started as the daemon starts it, its
// blocks.py killed mid-hold once it has counted its place (the job held running from then on), and the stop runs in the
// daemon's order (src/daemon/compose.ts stopDaemon): first the director is drained, as serveAgent drains on SIGTERM,
// for the image's own figure (DIRECTOR_DRAIN_MS, imported, never copied), from its first call on that job, the run's
// clock passing as its waits ask; the job's routes answer all the while, and the delivery is abandoned at the bound, its
// wait ending with its process; only then are the jobs interrupted (resource-scheduler R26), so a job the director
// cancelled while draining stays cancelled. A new director over the same channel and spaces is then delivered the
// team's resume text, as the relaunch delivers it (team.json `resume`). The gate at 6a7f76998 failed A8's suite half
// where this runner, its wait ended at once, never let the director decide while it drained.
//
// A case whose quantise row copies a model (the `served` case, A36, A40; Answered 93) is given that model's folder as
// the daemon gives a job its environment's declared models (`--model <id>=<folder>`, a stub GGUF here), and R33's
// routes and the gateway are answered as the daemon answers them (`servedOf`); every other case's model call and
// run model are refused, as no served set should reach them.
//
// A case with a dataset host (`DATASET_HOSTS` in tests/helpers/dataset-host.ts, A31's `preparation`) has R20's search
// and stage answered as the daemon answers them, a stage written into the job folder at `run/datasets/<entry>/files/`;
// every other case's search and stage are refused. The agent suite's `preparation` serves the same table on the
// loopback to its test daemon's real stager (tests/agents/disk-reading-daemon.ts).
//
// The channel's allowance is the daemon's (`TwinAllowance`, A28): every output, reply and self-delivery an agent post
// and every consult two, held to the conversation's budget; `context.size` raising it and the channel's bounds from
// what the channel's space holds; each write-back of a collect into the channel or a team space held to that space's
// bounds, refused `space_full` past them. A refused post throws, as the daemon's refusal ends the conversation; every
// refusal is kept in `refused`, and every size call in `sized`.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

import type { AgentContext } from '../../src/agent-sdk/index.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { datasetEntryId } from '../../src/daemon/datasets/index.js';
import { returnPathRule } from '../../src/daemon/files/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { JobView } from '../../images/model-training-director/src/director.js';
import { parseRunFacts } from '../../images/model-training-director/src/facts.js';
import { endedWith, parseLedger, type LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import { NEXT, Turns, type TurnInput } from '../../images/model-training-director/src/turns.js';
import { Director, DIRECTOR_DRAIN_MS, turnPorts } from '../../images/model-training-director/src/wiring.js';
import { entryFor, memberOf, MEMBERS, parseTable } from '../../images/suite-model-training-members/src/answers.js';
import { DATASET_HOSTS, missingDetail } from './dataset-host.js';
import { hostPython314 } from './host-platform.js';
import {
  TWIN_ALLOWANCE,
  TWIN_SPACES,
  TwinAllowance,
  type Held,
  type WriteAnswer,
} from './model-training-twin-allowance.js';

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

/** The director's process ending at its drain bound in the daemon's stop, thrown from its call on the stopped job. */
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

/** A job's write path: where it is placed and collected (`placeOf`), and the argument as the director gave it. */
interface WritePath {
  readonly place: string;
  readonly rel: string;
  readonly given: string;
}

/**
 * A write path's place under a job's sealed output, as the daemon's collect finds it (`plugins.ts` `outChain`): every
 * folder from the output down to it lstat'ed; `missing` when one is not there, and the refusal, as the daemon words
 * it, when one is a file or a link.
 */
export async function writtenFolder(
  sealedOut: string,
  at: WritePath,
): Promise<{ readonly ok: true; readonly missing: boolean } | { readonly ok: false; readonly detail: string }> {
  const parts = [at.place, ...at.rel.split('/')].filter((p) => p !== '');
  for (let i = 1; i <= parts.length; i += 1) {
    let info;
    try {
      info = await lstat(join(sealedOut, ...parts.slice(0, i)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, missing: true };
      throw error;
    }
    if (!info.isDirectory())
      return {
        ok: false,
        detail:
          i === parts.length
            ? `${at.given} is a symbolic link or not a directory`
            : `${at.given}: a folder above it is a symbolic link or not a directory`,
      };
  }
  return { ok: true, missing: false };
}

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
 * A channel file the director screens a gap's line from (Answered 57, turns.ts `#screenGap`): "gaps/iteration-3.txt"
 * gives 3; "gaps/iteration-3.txt.bak", "gaps/iteration-03.txt" and "lab/pattern-3.txt" do not match. Tester:
 * https://regex101.com/?regex=%5Egaps%5C%2Fiteration-(%5B1-9%5D%5Cd*)%5C.txt%24&testString=gaps%2Fiteration-3.txt%0Agaps%2Fiteration-3.txt.bak%0Agaps%2Fiteration-03.txt%0Alab%2Fpattern-3.txt
 */
const GAP_SCREEN_FILE = /^gaps\/iteration-([1-9]\d*)\.txt$/;
/**
 * A gap set's id, as gaps.ts names it: "gap-1" and "gap-12" match; "gap-0", "gap-01" and "cause" do not. Tester:
 * https://regex101.com/?regex=%5Egap-%5B1-9%5D%5Cd*%24&testString=gap-1%0Agap-12%0Agap-0%0Agap-01%0Acause
 */
const GAP_SET = /^gap-[1-9]\d*$/;

/**
 * Answered 57's one sanctioned copy (the lead's call, accepted 2026-11-30): each channel `gaps/iteration-<n>.txt` the
 * ledger ties, by a `screen` job of iteration n whose `of` is `gap-<k>`, to the space file `spaces/eval/gaps/gap-<k>/
 * gap.txt` (the iteration and the set's number can differ: turns.ts `#screenGap`, gaps.ts `gapStep`). No ledger ties
 * nothing; a ledger that does not parse ties nothing and is named among the leaks, so the check is never skipped.
 */
function sanctionedCopies(ledger: string | null): { readonly copies: Map<string, string>; readonly fault: string[] } {
  const copies = new Map<string, string>();
  if (ledger === null) return { copies, fault: [] };
  let events: readonly LedgerEvent[];
  try {
    events = parseLedger(ledger);
  } catch (error) {
    return {
      copies,
      fault: [`ledger.jsonl: unreadable (${(error as Error).message}), so no gap screen's copy is exempt`],
    };
  }
  for (const e of events)
    if (e.event === 'job' && e.block === 'screen' && e.of !== undefined && GAP_SET.test(e.of))
      copies.set(`gaps/iteration-${String(e.iteration)}.txt`, `spaces/eval/gaps/${e.of}/gap.txt`);
  return { copies, fault: [] };
}

/**
 * What of the channel's shared space breaks R27 (A23), in path order: a file over CHANNEL_FILE_MAX_BYTES, and a file
 * whose sha256 is a non-empty file's of a space (its rows, items, staged datasets and transcripts, and the texts the
 * director places), naming the first such file in path order — but for Answered 57's sanctioned copy of a gap's line
 * (`sanctionedCopies`, from the channel's `ledger`, its text or null when there is none), which is not a copy of the
 * one space file the ledger ties it to; then a ledger that does not parse.
 */
export function leaksOf(channel: readonly Listed[], spaces: readonly Listed[], ledger: string | null): string[] {
  const { copies, fault } = sanctionedCopies(ledger);
  const inSpaces = new Map<string, string[]>();
  for (const f of spaces.toSorted((a, b) => byCodeUnit(a.path, b.path)))
    if (f.size > 0 && f.sha256 !== null) inSpaces.set(f.sha256, [...(inSpaces.get(f.sha256) ?? []), f.path]);
  const leaks = channel
    .toSorted((a, b) => byCodeUnit(a.path, b.path))
    .flatMap((f) => {
      if (f.size > CHANNEL_FILE_MAX_BYTES)
        return [`${f.path}: ${String(f.size)} bytes, over ${String(CHANNEL_FILE_MAX_BYTES)}`];
      const same = f.size > 0 && f.sha256 !== null ? (inSpaces.get(f.sha256) ?? []) : [];
      const tied = GAP_SCREEN_FILE.test(f.path) ? copies.get(f.path) : undefined;
      const copied = same.find((path) => path !== tied);
      return copied === undefined ? [] : [`${f.path}: a copy of ${copied}`];
    });
  return [...leaks, ...fault];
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

/** `leaksOf` for a one-process run's folders: its channel's space against its spaces, by its ledger (`TwinRun.root`). */
export async function channelLeaks(root: string): Promise<string[]> {
  let ledger: string | null;
  try {
    ledger = await readFile(join(root, 'channel', 'ledger.jsonl'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    ledger = null;
  }
  return leaksOf(await listed(join(root, 'channel'), ''), await listed(join(root, 'spaces'), 'spaces/'), ledger);
}

/**
 * What a space holds, as the daemon's listing measures it: entries of every kind under `dir`, and its regular files'
 * bytes; nothing when it is not there.
 */
async function heldIn(dir: string): Promise<Held> {
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { bytes: 0, entries: 0 };
    throw error;
  }
  const sizes = await Promise.all(
    entries.filter((e) => e.isFile()).map(async (e) => (await lstat(join(e.parentPath, e.name))).size),
  );
  return { bytes: sizes.reduce((sum, n) => sum + n, 0), entries: entries.length };
}

/** The space a write path's place is written back into, as the daemon bounds it: the channel, a team space, or none. */
function spaceOfPlace(place: string): string | null {
  if (place === 'channel') return 'channel';
  return place.startsWith(SPACE_PLACE) ? place.slice(SPACE_PLACE.length) : null;
}
const SPACE_PLACE = 'spaces/';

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
  { readonly args: Record<string, unknown>; readonly collected: WritePath[] } | { readonly refused: string }
> {
  const { command, dir, channel } = props;
  const args: Record<string, unknown> = {};
  const collected: WritePath[] = [];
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
      if (declared.mode === 'write') collected.push({ ...at, given: String(value) });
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
};

/** The `input/` of a case with no intake: one stub, which its `inspect` row lists as no file. */
const NO_INPUT: Readonly<Record<string, string>> = {
  'input/README.md': 'nothing for the intake: this case supplies every set.\n',
};

/**
 * The `input/` of the case `intake` (A39, R36): rows, notes, a copy of the held-out set and a file of no format. Its
 * `inspect` row's listing gives each file's bytes, sha256 and lines as they are here, and copies the notes alone.
 */
const INPUTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  intake: {
    'input/archive.bin': 'PK not a format the intake places\n',
    'input/notes.md': 'Look an order up before you answer about it; the users ask about refunds most.\n',
    'input/positions-copy.jsonl': JOB_FOLDER_REST['heldout/positions/set.jsonl'] ?? '',
    'input/rows.jsonl':
      '{"messages": [{"role": "user", "content": "Where is order A1?"}, {"role": "assistant", "content": "Order A1 shipped on Monday."}]}\n',
  },
};

/**
 * A case's job folder (path to text): the `spec.json` of its first `inspect` row of the specification, the stubs, its
 * `input/` (`INPUTS`, else the stub README), and a stub `set.jsonl` for each other supplied set's folder.
 */
export async function twinJobFolder(caseId: string): Promise<Readonly<Record<string, string>>> {
  const table = JSON.parse(await readFile(join(PACK, 'python', 'twin', 'blocks.json'), 'utf8')) as {
    cases: Record<string, readonly { command: string; files?: Record<string, string>; into?: unknown }[]>;
  };
  const rows = table.cases[caseId];
  if (rows === undefined) throw new Error(`twin run: blocks.json has no case ${caseId}`);
  const spec = rows.find((r) => r.command === 'inspect' && r.files?.['spec.json'] !== undefined)?.files?.['spec.json'];
  if (spec === undefined) throw new Error(`twin run: case ${caseId} has no inspect row writing spec.json`);
  // A supplied set's folder beside positions' (the served case's select): a stub, as the twin reads none of it.
  const supplied = (JSON.parse(spec) as { evals: { supplied: readonly { id: string; folder: string }[] } }).evals
    .supplied;
  const stubs = supplied
    .filter((s) => !(`${s.folder}/set.jsonl` in JOB_FOLDER_REST))
    .map((s) => [`${s.folder}/set.jsonl`, `{"id": "${s.id}-1"}\n`] as const);
  return { 'spec.json': spec, ...JOB_FOLDER_REST, ...(INPUTS[caseId] ?? NO_INPUT), ...Object.fromEntries(stubs) };
}

/** The served case's base (run-facts.md `servedAs`), the one model a case's quantise row copies (Answered 93). */
const SERVED_BASE = 'qwen3-8b-q4_k_m';
/** The stub of its GGUF, in the case's model folder: the twin copies it, so its bytes are never read as a model. */
const STUB_GGUF = "GGUF the twin's stub of Qwen3-8B-Q4_K_M\n";
/** Every chat answer of the served case: the base's tool call, whose numbers `score`'s rows give (the twin scores nothing). */
const SERVED_TEXT = '<tool_call>\n{"name": "lookup_order", "arguments": {"orderId": "A1"}}\n</tool_call>';
const PROMPT_TOKENS = 120;
const COMPLETION_TOKENS = 24;

/** What a case's run is given of run models: its jobs' `--model` arguments, R33's routes and the gateway. */
interface Served {
  readonly argv: readonly string[];
  readonly runModels: Parameters<typeof turnPorts>[0]['runModels'];
  readonly chat: (request: { readonly model: string }) => Promise<unknown>;
}

/**
 * A case's run models under `root`: for a case one of whose rows copies a model (its quantise's GGUF; Answered 62, 93),
 * its base's folder holding the stub GGUF, given to every job as the daemon gives a job its environment's declared
 * models (`--model <id>=<folder>`), and `servedRoutes`; for any other, no argument and every call refused.
 */
async function servedOf(caseId: string, root: string, trace: string[]): Promise<Served> {
  const table = JSON.parse(await readFile(join(PACK, 'python', 'twin', 'blocks.json'), 'utf8')) as {
    cases: Record<string, readonly { copy?: { model: string } }[]>;
  };
  if (!(table.cases[caseId] ?? []).some((r) => r.copy !== undefined)) {
    const refused = (what: string) => () =>
      Promise.reject(new Error(`twin run: ${what}, in a case with no served set`));
    return {
      argv: [],
      runModels: { post: refused('a run model'), delete: refused('a run model') },
      chat: refused('a model call'),
    };
  }
  const models = join(root, 'models', SERVED_BASE);
  await mkdir(models, { recursive: true });
  await writeFile(join(models, 'Qwen3-8B-Q4_K_M.gguf'), STUB_GGUF);
  return { argv: [`--model ${SERVED_BASE}=${models}`], ...servedRoutes(trace) };
}

/**
 * R33's routes and the gateway as the daemon answers them, for a case that serves a run model; each traced. A POST for
 * a file no run model holds answers a new server number, one for a held file the same (R33: `server: 1` again); a
 * DELETE removes it, so the next POST is a new server; a chat call naming a held model answers its server (R37).
 */
function servedRoutes(trace: string[]): Omit<Served, 'argv'> {
  const held = new Map<string, number>();
  let servers = 0;
  return {
    runModels: {
      post: (body) => {
        const model = `job ${body.job}/${body.path}`;
        if (body.base !== SERVED_BASE) throw new Error(`twin run: a run model of base ${body.base}`);
        let server = held.get(model);
        if (server === undefined) {
          servers += 1;
          server = servers;
          held.set(model, server);
        }
        trace.push(`serve ${model} ${String(server)}`);
        return Promise.resolve({ ok: true as const, model, server });
      },
      delete: (model) => {
        if (!held.delete(model)) throw new Error(`twin run: a delete of ${model}, which no run model is`);
        trace.push(`remove ${model}`);
        return Promise.resolve({ ok: true as const });
      },
    },
    chat: (request) => {
      const server = held.get(request.model);
      if (server === undefined) throw new Error(`twin run: a model call of ${request.model}, which no run model is`);
      trace.push(`chat ${request.model} ${String(server)}`);
      return Promise.resolve({
        ok: true,
        text: SERVED_TEXT,
        toolCalls: [],
        measurement: {
          finishReason: 'stop',
          promptTokens: PROMPT_TOKENS,
          completionTokens: COMPLETION_TOKENS,
          server,
        },
      });
    },
  };
}

/**
 * The dataset host's origin the one-process fake answers as (`twinDatasets`): a name under `.invalid`, which no
 * resolver answers (RFC 2606), so a refusal's GET names a host no request could reach.
 */
export const TWIN_DATASET_BASE = 'https://datasets.twin.invalid';

/**
 * R20's two routes as the daemon answers them for `caseId` (`src/daemon/datasets`) over its host in DATASET_HOSTS
 * (tests/helpers/dataset-host.ts) at `base`: a search from its table, a stage written into the job folder `jobRoot` at
 * `run/datasets/<entry>/files/` and answered with each file's size and sha256, or, for a repository the host answers
 * 404 for, the stager's own refusal naming the GET of its revision; each traced `search <query>` or `stage <repo>`. A
 * case with no host refuses both, as no case without public datasets should reach them; a query or repository the
 * host has not is a defect of the case. tests/unit/dataset-host.test.ts sees it answer as the real stager over the
 * served host does.
 */
export function twinDatasets(
  caseId: string,
  jobRoot: string,
  trace: string[],
  base: string,
): Parameters<typeof turnPorts>[0]['datasets'] {
  const host = DATASET_HOSTS[caseId];
  if (host === undefined)
    return {
      search: () => Promise.reject(new Error('twin run: a dataset search, in a case with no dataset host')),
      stage: () => Promise.reject(new Error('twin run: a dataset stage, in a case with no dataset host')),
    };
  return {
    search: (query) => {
      trace.push(`search ${query}`);
      const results = host.searches[query];
      if (results === undefined) throw new Error(`twin run: the dataset host of ${caseId} has no search ${query}`);
      return Promise.resolve({ ok: true as const, results });
    },
    stage: async ({ repo }) => {
      trace.push(`stage ${repo}`);
      const staged = host.stages[repo];
      if (staged === undefined) throw new Error(`twin run: the dataset host of ${caseId} has no repository ${repo}`);
      if ('missing' in staged)
        return { ok: false as const, reason: 'upstream_error', detail: missingDetail(base, repo) };
      const entry = datasetEntryId(repo, staged.revision);
      const files = [];
      for (const [path, text] of Object.entries(staged.files).sort(([a], [b]) => byCodeUnit(a, b))) {
        const file = join(jobRoot, 'run', 'datasets', entry, 'files', path);
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, text);
        files.push({ path, size: Buffer.byteLength(text), sha256: sha256(Buffer.from(text)) });
      }
      return { ok: true as const, entry, repo, revision: staged.revision, files };
    },
  };
}

/**
 * The first of a reply's files the daemon would refuse, with its rule, or undefined (agent-files R12): each path, a
 * file on disk under `channel` as the director's ports give it, put as its container path and held to the daemon's own
 * check, `returnPathRule`, imported and never copied; then read as the daemon's copy-out reads it (`readOut`,
 * `ReturnReader`): a missing file is `no such file in the space`, and anything but a regular file
 * `<name>: not a regular file`, the tar entry's rule. An upload's folder is never returned by the director.
 */
export async function twinReturnRefusal(
  channel: string,
  files: readonly string[],
): Promise<{ readonly file: string; readonly rule: string } | undefined> {
  for (const path of files) {
    const rel = relative(channel, path);
    const file = rel.startsWith('..') || isAbsolute(rel) ? path : `/channel/${rel.split(sep).join('/')}`;
    const rule = returnPathRule(file);
    if (rule !== undefined) return { file, rule };
    let held;
    try {
      held = await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { file, rule: 'no such file in the space' };
      throw error;
    }
    if (!held.isFile()) return { file, rule: `${basename(path)}: not a regular file` };
  }
  return undefined;
}

/** One case's run and what it left: the ledger, every job started and every consult and output, in order. */
export interface TwinRun {
  readonly events: readonly LedgerEvent[];
  readonly result: string | null;
  /**
   * `start <command>`, `consult <member> <tag>`, `say <text>`, `post <text>`, `discard <command> <job>`, and for a
   * case that stops the daemon `stop <command> <job>`, `relaunch <the resume text>` and `resume <command> <job>`, and
   * for a case that serves a run model `serve <model> <server>`, `chat <model> <server>` and `remove <model>`, in order.
   */
  readonly trace: readonly string[];
  /** Each consult's member and its whole text, in order (A34: what an eval member is given). */
  readonly asked: readonly (readonly [string, string])[];
  readonly root: string;
  /** The ledger when the daemon's stop began, its SIGTERM to the director, for a case run with `stopAt`. */
  readonly atStop?: readonly LedgerEvent[];
  /** The ledger when the director's process ended in that stop, before the jobs were interrupted. */
  readonly atExit?: readonly LedgerEvent[];
  /** Each `context.size` call, in order: its units, and `at`, the length of the trace when it was made. */
  readonly sized: readonly { readonly at: number; readonly units: Readonly<Record<string, number>> }[];
  /** Every post and write-back the channel's allowance refused (`TwinAllowance.refused`), in order. */
  readonly refused: readonly string[];
}

/** How a case is run: `stopAt` the job, by its command and its place among that command's jobs from 1, the daemon stops in. */
export interface TwinOptions {
  readonly stopAt?: { readonly command: string; readonly nth: number };
  /**
   * The start the scheduler refuses for resources, once, by its command and its place among that command's starts
   * from 1 (A27): `insufficient_resources`, as the daemon's admission answers (resource-scheduler R5).
   */
  readonly refuse?: { readonly command: string; readonly nth: number };
  /** The user's messages, each delivered to the director once the run has a result and nothing is queued (R4, R24). */
  readonly messages?: readonly string[];
}

/** The result a run ends with: `ended`, once no message of `given` is left to hand to `push` (each once, in order). */
function endOf(
  given: readonly string[] | undefined,
  push: (text: string) => void,
): (ended: Extract<LedgerEvent, { event: 'result' }> | null) => ended is Extract<LedgerEvent, { event: 'result' }> {
  const messages = [...(given ?? [])];
  return (ended): ended is Extract<LedgerEvent, { event: 'result' }> => {
    if (ended === null) return false;
    const message = messages.shift();
    if (message !== undefined) push(message);
    return message === undefined;
  };
}

/**
 * Whether the scheduler refuses a start of `command` for resources (`TwinOptions.refuse`, once), each fresh start
 * counted by its command; the refusal traced `refuse <command>`.
 */
function refusalOf(refuse: TwinOptions['refuse'], trace: string[]): (command: string, fresh: boolean) => boolean {
  const asks = new Map<string, number>();
  let refused = false;
  return (command, fresh) => {
    if (fresh) asks.set(command, (asks.get(command) ?? 0) + 1);
    if (refused || refuse?.command !== command || refuse.nth !== asks.get(command)) return false;
    refused = true;
    trace.push(`refuse ${command}`);
    return true;
  };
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
  const allowance = new TwinAllowance({ allowance: TWIN_ALLOWANCE, spaces: TWIN_SPACES, conversation: 'c1' });
  const sized: { readonly at: number; readonly units: Readonly<Record<string, number>> }[] = [];
  let conversations = 1;
  const served = await servedOf(caseId, root, trace);
  const asked: (readonly [string, string])[] = [];
  /** A turn, or a message from the user; `relaunch` the team's resume text to a new director after the daemon's stop. */
  const queue: (TurnInput | { readonly kind: 'message'; readonly text: string; readonly trace: string })[] = [
    { kind: 'next' },
  ];
  const refusesStart = refusalOf(options.refuse, trace);
  /** The user's next message, queued once the run has a result and nothing else is queued; false when none is left. */
  const isEnd = endOf(options.messages, (text) => queue.push({ kind: 'message', text, trace: `message ${text}` }));
  /** Each command's jobs started, in order (blocks.py's `nth`). */
  const started = new Map<string, string[]>();
  /** The job the daemon's stop is in, while it runs. */
  let stopping: string | null = null;
  /** The director's drain once the stop has begun: when its bound falls on the run's clock. */
  let drain: { readonly endsAt: number } | null = null;
  let atStop: readonly LedgerEvent[] | undefined;
  let atExit: readonly LedgerEvent[] | undefined;
  const views = new Map<string, JobView>();
  const writes = new Map<string, WritePath[]>();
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
    if (refusesStart(body.command, previous === undefined))
      return {
        ok: false as const,
        reason: 'insufficient_resources',
        detail: `insufficient resources: ${body.command} needs more memory than is free`,
      };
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
    const argv = [
      ...['--job', id, '--command', body.command, '--dir', dir, '--attempt', String(attempt)],
      ...served.argv,
    ];
    const ofCommand = [...(started.get(body.command) ?? []).filter((j) => j !== id), id];
    started.set(body.command, ofCommand);
    const stop = options.stopAt;
    if (stop !== undefined && atStop === undefined && stop.command === body.command && stop.nth === ofCommand.length)
      return stopIn(body, id, argv);
    let failure: string | null = null;
    try {
      await exec(hostPython314(), ['-I', '-B', BLOCKS_PY, ...argv], { timeout: JOB_TIMEOUT_MS });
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
          : // As the daemon's runner records an exit (src/daemon/jobs/runner.ts): the reason is the exit, the block's own
            // message only in its output's tail.
            { exitCode: 1, signal: null, stderrTail: failure, reason: 'exited with code 1, signal null' },
      outputs,
      discarded: false,
    });
    return { ok: true as const, job: id, state: 'starting' as const };
  };
  /** The daemon's stop during job `id`: its blocks.py killed mid-hold; the director's wait on it then ends its process. */
  const stopIn = async (body: { readonly module: string; readonly command: string }, id: string, argv: string[]) => {
    let killed = false;
    try {
      await exec(hostPython314(), ['-I', '-B', BLOCKS_PY, ...argv], { timeout: STOP_AFTER_MS });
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
    const view = views.get(id);
    return view === undefined ? { ok: false as const, reason: 'job_unknown', detail: `no job ${id}` } : view;
  };
  /**
   * The stop's SIGTERM, at the director's first call on the job the stop is in: its drain's bound set, the ledger kept;
   * a call once that bound has passed ends with the director's process.
   */
  const draining = async (id: string): Promise<{ readonly endsAt: number } | null> => {
    if (id !== stopping) return null;
    if (drain === null) {
      drain = { endsAt: clock + DIRECTOR_DRAIN_MS };
      atStop = await ports.events();
    }
    if (clock >= drain.endsAt) throw new DaemonStopped(`the director's drain ended during job ${id}`);
    return drain;
  };
  /** A wait the daemon holds for `waitMs` on the run's clock while the job runs; the drain's bound ends it first. */
  const wait = async (id: string, waitMs: number) => {
    const held = await draining(id);
    if (held === null) return known(id);
    clock = Math.min(clock + waitMs, held.endsAt);
    if (clock >= held.endsAt)
      throw new DaemonStopped(`the director's drain of ${String(DIRECTOR_DRAIN_MS)} ms ended in its wait on job ${id}`);
    return known(id);
  };
  /** A cancel, which the daemon still answers while the director drains: the job's process ends, `cancelled`. */
  const cancel = async (id: string) => {
    if ((await draining(id)) === null) return known(id);
    const view = views.get(id) as JobView;
    const cancelled: JobView = { ...view, state: 'cancelled', endedAt: new Date(clock).toISOString() };
    views.set(id, cancelled);
    stopping = null;
    trace.push(`cancel ${view.command} ${id}`);
    return cancelled;
  };
  /** A write-back held to its space's bounds beside what that space holds (files/index.ts); a root's has none. */
  const bounded = async (id: string, at: WritePath): Promise<WriteAnswer> => {
    const space = spaceOfPlace(at.place);
    if (space === null) return { ok: true };
    const into = space === 'channel' ? channel : join(spaces, space);
    return allowance.write(space, await heldIn(into), await heldIn(join(sealedRoot, id, at.place, at.rel)));
  };
  const collect = async (id: string) => {
    const view = views.get(id);
    if (view?.state !== 'succeeded' || view.discarded)
      return { ok: false as const, reason: 'invalid_arguments', detail: `job ${id} is not a succeeded job` };
    const paths: string[] = [];
    for (const at of writes.get(id) ?? []) {
      const found = await writtenFolder(join(sealedRoot, id), at);
      if (!found.ok) return { ok: false as const, reason: 'path_refused', detail: found.detail };
      const to = at.place === 'channel' ? join(channel, at.rel) : join(root, at.place, at.rel);
      if (!found.missing) {
        const written = await bounded(id, at);
        if (!written.ok) return written;
      }
      await rm(to, { recursive: true, force: true });
      await mkdir(dirname(to), { recursive: true });
      if (found.missing) await mkdir(to);
      else await cp(join(sealedRoot, id, at.place, at.rel), to, { recursive: true });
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
      status: async (id: string) => {
        await draining(id);
        return known(id);
      },
      wait,
      cancel,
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
      allowance.consult(request.requests.length);
      const member = memberOf(ask.to);
      const tag = ask.text.split('\n', 1)[0] ?? '';
      trace.push(`consult ${member} ${tag}`);
      asked.push([member, ask.text]);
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
      allowance.post();
      queue.push({ kind: 'next' });
      return Promise.resolve();
    },
    resume: () => Promise.resolve(),
    size: async (request: { units: Readonly<Record<string, number>> }) => {
      sized.push({ at: trace.length, units: request.units });
      return allowance.size(request.units, await heldIn(channel));
    },
    post: (message: { text: string }) => {
      allowance.post();
      trace.push(`say ${message.text}`);
      return Promise.resolve({ ok: true as const });
    },
    replyWithFiles: async (message: { text: string; files: readonly string[] }) => {
      // The daemon checks the paths before it counts the post (`ChannelFileSpaces.reply`, then the post's budget).
      const refusal = await twinReturnRefusal(channel, message.files);
      if (refusal !== undefined) {
        allowance.refused.push(`file_refused: ${refusal.file}: ${refusal.rule}`);
        return { ok: false as const, reason: 'file_refused' as const };
      }
      allowance.post();
      allowance.returned(message.files.length);
      trace.push(`post ${message.text} ${JSON.stringify(message.files)}`);
      return { ok: true as const };
    },
    model: {
      chat: served.chat,
    },
  } as unknown as AgentContext;
  const delivery = { deliveryId: 'd1', message: { conversation: 'c1' } } as unknown as Delivery;
  const ports = turnPorts({
    delivery,
    context,
    paths: { channel, spaces },
    runModels: served.runModels,
    datasets: twinDatasets(caseId, join(root, 'job'), trace, TWIN_DATASET_BASE),
    clock: () => clock,
  });
  let turns = new Turns(ports, facts);
  let receiver = new Director();
  /** One delivery: a turn, or the relaunch's, the team's resume text to a new director over the same files. */
  const deliver = async (input: (typeof queue)[number]): Promise<void> => {
    if (input.kind !== 'message') {
      await turns.turn(input);
      return;
    }
    trace.push(input.trace);
    // A user's message, and a relaunch's resume, is an input: it starts a new conversation (channel/index.ts).
    conversations += 1;
    allowance.newConversation(`c${String(conversations)}`);
    await receiver.deliver({ kind: 'message', text: input.text }, turns, ports);
  };
  /**
   * The daemon's stop once the director's process has ended: what was queued dies with it, and the job still running
   * is interrupted, as its start finds it (resource-scheduler R26).
   */
  const stopDaemon = async (): Promise<void> => {
    atExit = await ports.events();
    if (stopping !== null) {
      const view = views.get(stopping) as JobView;
      views.set(stopping, { ...view, state: 'interrupted', endedAt: new Date(clock).toISOString() });
      stopping = null;
    }
    turns = new Turns(ports, facts);
    receiver = new Director();
    const text = team.resume.text;
    queue.splice(0, queue.length, { kind: 'message', text, trace: `relaunch ${text}` });
  };
  /** The ledger at the stop's SIGTERM and at the director's exit, for a case that stopped the daemon. */
  const stopped = () => ({
    ...(atStop === undefined ? {} : { atStop }),
    ...(atExit === undefined ? {} : { atExit }),
  });
  /**
   * Delivery `n`, `input`; then, when the daemon's stop began in it, the stop run on once the director's process has
   * ended, at its drain's bound or with its delivery done inside it. Whether the daemon stopped.
   */
  const deliveredOrStopped = async (input: (typeof queue)[number], n: number): Promise<boolean> => {
    try {
      await deliver(input);
    } catch (error) {
      if (!isStop(error))
        throw new Error(
          `twin run ${caseId}: delivery ${String(n + 1)} (${JSON.stringify(input)}) after ${trace.at(-1) ?? 'nothing'}: ${(error as Error).message}`,
          { cause: error },
        );
    }
    if (drain === null || atExit !== undefined) return false;
    await stopDaemon();
    return true;
  };
  for (let n = 0; n < MAX_DELIVERIES; n += 1) {
    const input = queue.shift();
    if (input === undefined) break;
    if (await deliveredOrStopped(input, n)) continue;
    const ended = endedWith(await ports.events());
    if (isEnd(ended))
      return {
        events: await ports.events(),
        result: ended.result,
        trace,
        asked,
        root,
        ...stopped(),
        sized,
        refused: allowance.refused,
      };
  }
  throw new Error(
    `twin run ${caseId}: no result after ${String(MAX_DELIVERIES)} deliveries or with none left; last ${trace.slice(-TRACE_TAIL).join(' | ')}`,
  );
}

/**
 * A ledger's events as one line each, by what each is (A35's order of a gap set's steps): a job by its iteration, block,
 * set and reading; a consult's record, a frozen set, a reading, the thresholds, an objective and a pre-registration;
 * every other event left out.
 */
export function ledgerLines(events: readonly LedgerEvent[]): string[] {
  return events.flatMap((e): string[] => {
    switch (e.event) {
      case 'job':
        return [[`job ${String(e.iteration)} ${e.block}`, e.of, e.reading].filter((x) => x !== undefined).join(' ')];
      case 'consulted':
        return [`consulted ${e.member} ${e.of} round ${String(e.round)} ${String(e.items)}`];
      case 'frozen':
        return [`frozen ${e.set}.${String(e.version)} ${e.kind} ${String(e.items)}`];
      case 'reading':
        return [`reading ${String(e.iteration)} ${JSON.stringify(e.numbers)}`];
      case 'thresholds':
        return [`thresholds ${JSON.stringify(e.values)}`];
      case 'objective':
        return [
          `objective ${e.measure}@${e.set}.${String(e.version)} ${e.compare} ${String(e.value)} ${String(e.threshold)}`,
        ];
      case 'preregistration':
        return [`preregistration ${String(e.iteration)}`];
      default:
        return [];
    }
  });
}

/**
 * Whether a failed read of the director's ledger (`docker exec <director> cat /channel/ledger.jsonl`) only found no
 * ledger yet: the director writes its first line some seconds after the user's message, so a poll before then sees no
 * file (the twin suite's run of 2026-11-30 failed `resume` on its first poll). Any other failure is not this.
 */
export function ledgerNotYetWritten(message: string): boolean {
  return message.includes("cat: can't open '/channel/ledger.jsonl': No such file or directory");
}
