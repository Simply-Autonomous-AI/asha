// The pure parts of A40's studio half (docs/plans/archive/model-training-team.md R37, probe P7;
// tests/studio/model-training-determinism.test.ts): R37's list read from the daemon's own source, as probe P7's help half
// reads it; an engine's `--help` checked for each argument; the run model's llama-server found in `ps`; two collections
// of one set compared item by item; and, in a run's ledger, each of the base's three readings of a served set after a
// `served` event of its own. Unit-tested in tests/unit/model-training-determinism.test.ts.

import type { LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import type { ChatResponse } from '../../src/shared/protocol.js';

/**
 * The body of `measurementArgs` in src/daemon/model-server/index.ts: in "function measurementArgs(n: number):
 * string[] {\n  return [\n    '--parallel',\n  ];" the group is "\n    '--parallel',". Tester:
 * https://regex101.com/?regex=function%20measurementArgs%5C(%5B%5E)%5D*%5C)%3A%20string%5C%5B%5C%5D%20%5C%7B%5Cn%20%20return%20%5C%5B(%5B%5Cs%5CS%5D*%3F)%5Cn%20%20%5C%5D%3B
 */
const MEASUREMENT_ARGS = /function measurementArgs\([^)]*\): string\[\] \{\n {2}return \[([\s\S]*?)\n {2}\];/u;
/**
 * One quoted flag of that body: `'--ctx-size'` gives `--ctx-size`; `'0'` and `'f16'` match nothing. Tester:
 * https://regex101.com/?regex=%27(--%5Ba-z-%5D%2B)%27&flags=g&testString=%27--ctx-size%27%2C%20%278192%27%2C%20%27f16%27
 */
const QUOTED_FLAG = /'(--[a-z-]+)'/gu;

/** R37's arguments, the flags of `measurementArgs` in the daemon's source, in order: what the daemon passes. */
export function measurementFlags(source: string): readonly string[] {
  const body = MEASUREMENT_ARGS.exec(source)?.[1];
  if (body === undefined) throw new Error('measurementFlags: no measurementArgs in the source');
  const flags = [...body.matchAll(QUOTED_FLAG)].map((m) => m[1] ?? '');
  if (flags.length === 0) throw new Error('measurementFlags: measurementArgs holds no flag');
  return flags;
}

/**
 * A character a regular expression gives a meaning to: in `--top-k.1` the `.`; in `--top-k` nothing. Tester:
 * https://regex101.com/?regex=%5B.*%2B%3F%5E%24%7B%7D()%7C%5B%5C%5D%5C%5C%5D&flags=g&testString=--top-k.1%0A--top-k
 */
const SPECIAL = /[.*+?^${}()|[\]\\]/gu;
const escaped = (text: string): string => text.replaceAll(SPECIAL, String.raw`\$&`);

/**
 * White space between a command's words: `1 /bin/llama-server --alias x` splits into four. Tester:
 * https://regex101.com/?regex=%5Cs%2B&flags=g&testString=1%20%2Fbin%2Fllama-server%20--alias%20x
 */
const SPACES = /\s+/u;

/**
 * The flags of `flags` that no line of `help` names, in their order: a flag is named where it stands at a line's start
 * or after a space or comma, and is followed by a space, a comma, `=` or the line's end — probe P7's `grep -E`
 * (evals/probes/model-training-2026-11-27/p7-help.sh), so `--cache-reuse` is not found in `--cache-reuse-x`.
 */
export function missingFromHelp(help: string, flags: readonly string[]): readonly string[] {
  // `--temp` is named in "  --temp N  temperature" and in "-t, --temp N", not in "--temperature" (the probe's tester:
  // https://regex101.com/?regex=(%5E%7C%5B%20%2C%5D)--temp(%5B%20%2C%3D%5D%7C%24)&flags=m&testString=%20%20--temp%20N%0A-t%2C%20--temp%20N%0A--temperature).
  return flags.filter((flag) => !new RegExp(`(^|[ ,])${escaped(flag)}([ ,=]|$)`, 'mu').test(help));
}

/** A run model's llama-server as `ps -axww -o pid=,command=` shows it: its pid, its binary and its arguments. */
export interface ServerProcess {
  readonly pid: number;
  readonly binary: string;
  readonly args: readonly string[];
}

/**
 * The one llama-server in `ps` (`ps -axww -o pid=,command=`) whose `--alias` begins `run-<job>-` (R33's alias,
 * `run-<job id>-<16 hex>`), or a throw naming how many there are. Its command is split at white space, as no path the
 * daemon gives it holds any. Its binary is argv[0] as ps shows it: the daemon's watch starts a stock server as
 * `llama-server` from PATH, so a bare name, which executableOf resolves to the file that runs.
 */
export function runModelProcess(ps: string, job: string): ServerProcess {
  const found = ps
    .split('\n')
    .map((line) => line.trim().split(SPACES))
    .filter(([, binary, ...args]) => {
      const alias = args[args.indexOf('--alias') + 1];
      const named = binary === 'llama-server' || binary?.endsWith('/llama-server') === true;
      return named && args.includes('--alias') && alias?.startsWith(`run-${job}-`) === true;
    });
  const [only] = found;
  if (found.length !== 1 || only === undefined)
    throw new Error(`runModelProcess: ${String(found.length)} llama-servers hold an alias run-${job}-, not one`);
  const [pid = '', binary = '', ...args] = only;
  return { pid: Number(pid), binary, args };
}

/**
 * The executable of process `pid` from `lsof -a -p <pid> -d txt -Fn`: lsof's `p<pid>` line, then its `txt` files, the
 * first the process's own image (lsof 4.91 on macOS, checked 2026-12-01). A throw when lsof names none for that pid.
 */
export function executableOf(lsof: string, pid: number): string {
  const lines = lsof.split('\n');
  const at = lines.indexOf(`p${String(pid)}`);
  const file = at === -1 ? undefined : lines.slice(at + 1).find((l) => l.startsWith('n'));
  if (file === undefined) throw new Error(`executableOf: lsof names no executable for pid ${String(pid)}`);
  return file.slice(1);
}

/** One item's answer in a collection: the item's id and the gateway's whole answer. */
export interface Collected {
  readonly id: string;
  readonly answer: ChatResponse;
}

/** An ok answer's bytes: its JSON whole, or, with `server: false`, without its measurement's `server`. */
export function answerBytes(answer: ChatResponse, server = true): string {
  if (!answer.ok) throw new Error(`answerBytes: the call failed, ${answer.reason}: ${answer.detail}`);
  const { measurement } = answer;
  if (measurement === undefined) throw new Error('answerBytes: the answer carries no measurement');
  if (server) return JSON.stringify(answer);
  return JSON.stringify({ ...answer, measurement: { ...measurement, server: undefined } });
}

/**
 * The ids of the items whose answers differ between two collections of one set, in `a`'s order, matched by id
 * whatever each collection's order; with `server: false` an answer's `server` is left out of the comparison. Two
 * collections that are not of the same items throw.
 */
export function differingItems(a: readonly Collected[], b: readonly Collected[], server = true): readonly string[] {
  const byId = new Map(b.map((c) => [c.id, c.answer]));
  if (byId.size !== b.length || a.length !== b.length || a.some((c) => !byId.has(c.id)))
    throw new Error('differingItems: the two collections are not of the same items');
  return a
    .filter((c) => answerBytes(c.answer, server) !== answerBytes(byId.get(c.id) as ChatResponse, server))
    .map((c) => c.id);
}

/** One of the base's readings of a served set: its number, the server that answered it and its served event's index. */
export interface BaseReading {
  readonly reading: number;
  readonly server: number;
}

/** The base's readings of a set, R10's three, each from a start of its own. */
const BASE_READINGS: readonly number[] = [1, 2, 3];

/**
 * A40's ledger half: each of the base's three readings of `set` (iteration 0's `score` jobs of it, readings 1 to 3)
 * follows a `served` event of its own for that reading, the last before it, and the three servers differ. Answers the
 * three in reading order, or throws naming what does not hold.
 */
export function baseReadings(events: readonly LedgerEvent[], set: string): readonly BaseReading[] {
  const readings = BASE_READINGS.map((reading) => {
    const scored = events.findIndex(
      (e) => e.event === 'job' && e.block === 'score' && e.iteration === 0 && e.of === set && e.reading === reading,
    );
    if (scored < 0) throw new Error(`baseReadings: no score job of ${set} for the base's reading ${String(reading)}`);
    const served = events
      .slice(0, scored)
      .findLast((e) => e.event === 'served' && e.iteration === 0 && e.set === set && e.reading === reading);
    if (served?.event !== 'served')
      throw new Error(`baseReadings: the base's reading ${String(reading)} of ${set} follows no served event`);
    return { reading, server: served.server };
  });
  if (new Set(readings.map((r) => r.server)).size !== readings.length)
    throw new Error(`baseReadings: the base's readings of ${set} share a server: ${JSON.stringify(readings)}`);
  return readings;
}

/**
 * A run model's name (R33), `job <id>/<path>`: in "job 9f3c2a7b/model-q4_k_m.gguf" the job `9f3c2a7b` and the path
 * `model-q4_k_m.gguf`; "qwen3-8b-q4_k_m" and "job /x.gguf" match nothing. Tester:
 * https://regex101.com/?regex=%5Ejob%20(%5B%5E%2F%5Cs%5D%2B)%5C%2F(.%2B)%24&testString=job%209f3c2a7b%2Fmodel-q4_k_m.gguf%0Aqwen3-8b-q4_k_m%0Ajob%20%2Fx.gguf
 */
const RUN_MODEL_NAME = /^job ([^/\s]+)\/(.+)$/u;

/** The job and the path a run model's name holds, or a throw naming a name that is not one. */
export function runModelFile(model: string): { readonly job: string; readonly path: string } {
  const [, job, path] = RUN_MODEL_NAME.exec(model) ?? [];
  if (job === undefined || path === undefined)
    throw new Error(`runModelFile: ${JSON.stringify(model)} is no run model`);
  return { job, path };
}

/**
 * A time's ISO form less its separators and its milliseconds: "2026-11-30T06:51:16.123Z" gives "20261130T065116Z", as
 * the probes' `date -u +%Y%m%dT%H%M%SZ` stamps a run's folder. Tester:
 * https://regex101.com/?regex=%5B-%3A%5D%7C%5C.%5Cd%2B(%3F%3DZ%24)&flags=g&testString=2026-11-30T06%3A51%3A16.123Z
 */
const STAMP_DROPPED = /[-:]|\.\d+(?=Z$)/gu;

/** A run's UTC stamp, `20261130T065116Z`. */
export function utcStamp(at: Date): string {
  return at.toISOString().replaceAll(STAMP_DROPPED, '');
}
