// A recipe's model ladder at a launch (docs/plans/archive/model-ladder.md R4, R6, R7, R9, R27): which rung a launch takes,
// on the memory rule's own arithmetic, and the llama.cpp versions it compares. Pure: the ladder, the machine's figures
// and the launch's other residents are given.

import { CommandTimedOut, type CommandRunner } from '../process/index.js';
import type { Engine } from '../definitions/engines.js';
import { budgetBreakdown, ladderBudgetGiB, type MachineMemory, type MemoryContributor } from './ladder.js';

/**
 * A version line's version (R7): the dotted run of whole numbers after the first `version: ` — `0.7.0` in
 * `version: 0.7.0 (build 11669, commit 620d2225c)` — or undefined when the line holds none. Matches "version: 0.7"
 * and "version: 0.10.0 (build 1)", rejects "version: unknown" and "0.7.0" with no `version: ` before it.
 */
const VERSION = /version: (\d+(?:\.\d+)*)/;

/** The numbers of a version line's version, or undefined when it holds no version (R7). */
export function llamaVersion(line: string): readonly number[] | undefined {
  const found = VERSION.exec(line);
  return found?.[1] === undefined ? undefined : found[1].split('.').map(Number);
}

/** A version's numbers written back, `0.7.0`. */
export function versionText(version: readonly number[]): string {
  return version.join('.');
}

/**
 * Two versions compared number by number from the left, a missing number counting as 0 (R7): negative when `a` is
 * older, 0 when equal (`0.7` and `0.7.0`), positive when newer (`0.10.0` against `0.9.3`).
 */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  const length = Math.max(a.length, b.length);
  const differing = Array.from({ length }, (_, i) => (a[i] ?? 0) - (b[i] ?? 0)).find((d) => d !== 0);
  return differing ?? 0;
}

/**
 * The share of the machine's memory Metal's working set allows a model server (R27): the smaller of the two machines'
 * `recommendedMaxWorkingSetSize` over their memory, rounded down to two decimals, and 1 when both are at least 0.95 or
 * either log has no such line. Neither machine's line is recorded yet (step 8 reads them), so the limit is unmeasured.
 */
export const GPU_WORKING_SET_SHARE = 1;

/** Bytes in a GiB, 2^30. */
const GIB = 1_073_741_824;
/** Tenths of a GiB: a budget is rounded down to one decimal, as `ladderBudgetGiB` rounds it. */
const TENTHS = 10;
/** The decimals a figure's tenths are fixed to before the floor, so float noise never drops a tenth. */
const NOISE_DECIMALS = 6;

/** `n` rounded down to one decimal, the float noise of the arithmetic fixed away first. */
function floorTenth(n: number): number {
  return Math.floor(Number((n * TENTHS).toFixed(NOISE_DECIMALS))) / TENTHS;
}

/** An earlier rung the walk passed over, and why (R7): `needs <peak> GiB` or `not passed`. */
interface SkippedRung {
  readonly model: string;
  readonly why: string;
}

/** The rung a launch takes (R4, R7, R9): what R7's event and log record say of it. */
export interface ChosenRung {
  readonly ok: true;
  readonly ladder: string;
  readonly model: string;
  /** 1-based, in file order. */
  readonly rung: number;
  readonly rungs: number;
  readonly peakGiB: number;
  readonly budgetGiB: number;
  readonly skipped: readonly SkippedRung[];
  /** Named by `rung=` (R9). */
  readonly forced: boolean;
  /** A candidate, not passed (R9: only a forced one). */
  readonly candidate: boolean;
  /** The passed rung's record's `llamaServer`, null for a candidate (R7). */
  readonly llamaServer: string | null;
  /** R7's event detail, before any llama.cpp note. */
  readonly detail: string;
}

/** Why a ladder gives a launch no rung (R6, R8, R9), naming the ladder's file. */
export interface NoRung {
  readonly ok: false;
  readonly file: string;
  /** The refusal's text after the file. */
  readonly detail: string;
  /** R6's second form: the rung's peak and the budget it had, for `ladder.no_rung`; absent otherwise. */
  readonly needsGiB?: number;
  readonly hasGiB?: number;
  /** R8's refusal of a `rung=` naming another rung than the saved one, for `ladder.rung_mismatch`; absent otherwise. */
  readonly mismatch?: { readonly saved: string; readonly forced: string };
}

/** A ladder as the choice reads it: its id, eval and file, and its rungs best first. */
interface ChoosableLadder {
  readonly id: string;
  readonly eval: string;
  readonly file: string;
  readonly rungs: readonly {
    readonly model: string;
    readonly peakGiB: number;
    readonly passed: unknown;
    readonly llamaServer: string | null;
  }[];
}

type Rung = ChoosableLadder['rungs'][number];

/** One rung's budget and what it is made of (R4, R27): the memory rule's, or the GPU's working set where smaller. */
function rungBudget(
  rung: Rung,
  machine: MachineMemory,
  others: readonly MemoryContributor[],
  share: number,
): { readonly budgetGiB: number; readonly breakdown: string } {
  // The launch holds one server for a model a fixed member and this rung both name: it is not counted twice.
  const besides = others.filter((o) => o.name !== rung.model);
  const memory = ladderBudgetGiB(machine, besides);
  const breakdown = budgetBreakdown(machine, besides);
  if (share >= 1) return { budgetGiB: memory, breakdown };
  const held = besides.reduce((n, o) => n + o.peakGiB, 0);
  const gpu = floorTenth((share * machine.hwMemsizeBytes) / GIB - held);
  return gpu < memory
    ? { budgetGiB: gpu, breakdown: `${breakdown}, the GPU's working set ${String(gpu)} GiB` }
    : { budgetGiB: memory, breakdown };
}

/** R6's second refusal, for `rung`. */
function noneFits(ladder: ChoosableLadder, rung: Rung, budget: { budgetGiB: number; breakdown: string }): NoRung {
  return {
    ok: false,
    file: ladder.file,
    detail: `no rung of model ladder ${ladder.id} fits this machine: ${rung.model}, the least of them, needs ${String(rung.peakGiB)} GiB resident and this launch has ${String(budget.budgetGiB)} GiB for it (${budget.breakdown})`,
    needsGiB: rung.peakGiB,
    hasGiB: budget.budgetGiB,
  };
}

/** R7's detail of a chosen rung. */
function chosenDetail(ladder: ChoosableLadder, chosen: Omit<ChosenRung, 'detail'>): string {
  const head = `${ladder.id}: ${chosen.model} (rung ${String(chosen.rung)} of ${String(chosen.rungs)}, ${String(chosen.peakGiB)} GiB of ${String(chosen.budgetGiB)} GiB)`;
  const skipped = chosen.skipped.map((s) => `; skipped ${s.model} (${s.why})`).join('');
  if (!chosen.forced) return `${head}${skipped}`;
  return chosen.candidate ? `${head}, forced, not passed ${ladder.eval}` : `${head}, forced`;
}

/** The rung `i` of `ladder` as chosen. */
function chosen(
  ladder: ChoosableLadder,
  i: number,
  budgetGiB: number,
  props: { readonly skipped: readonly SkippedRung[]; readonly forced: boolean },
): ChosenRung {
  const rung = ladder.rungs[i];
  if (rung === undefined) throw new Error(`chooseRung: ladder ${ladder.id} has no rung ${String(i + 1)}`);
  const result = {
    ok: true as const,
    ladder: ladder.id,
    model: rung.model,
    rung: i + 1,
    rungs: ladder.rungs.length,
    peakGiB: rung.peakGiB,
    budgetGiB,
    skipped: props.skipped,
    forced: props.forced,
    candidate: rung.passed === null,
    llamaServer: rung.llamaServer,
  };
  return { ...result, detail: chosenDetail(ladder, result) };
}

/** A named rung, forced (R9) or resumed (R8): its index, or the refusal when the ladder has no such rung. */
function namedRung(ladder: ChoosableLadder, model: string): number | NoRung {
  const i = ladder.rungs.findIndex((r) => r.model === model);
  return i === -1 ? { ok: false, file: ladder.file, detail: `${model} is not a rung of model ladder ${ladder.id}` } : i;
}

/**
 * The rung a launch takes when `rung=` names one (R9) or a saved pointer does (R8): a forced rung checked by R9 first,
 * whatever a pointer says, and refused beside a saved rung it differs from, since a launch's choice never changes while
 * its agents live (the lead's call of 2026-11-26); a saved rung alone refused when gone, a candidate or too big.
 */
function namedChoice(
  ladder: ChoosableLadder,
  budget: (rung: Rung) => { budgetGiB: number; breakdown: string },
  forced: string | undefined,
  resumed: string | undefined,
): ChosenRung | NoRung {
  const named = forced ?? resumed;
  if (named === undefined) throw new Error(`namedChoice: ladder ${ladder.id} names no rung`);
  const i = namedRung(ladder, named);
  if (typeof i !== 'number') return i;
  const rung = ladder.rungs[i] as Rung;
  if (forced === undefined && rung.passed === null)
    return {
      ok: false,
      file: ladder.file,
      detail: `model ladder ${ladder.id}: ${named} has not passed ${ladder.eval} and this launch does not force it`,
    };
  const b = budget(rung);
  if (rung.peakGiB > b.budgetGiB) return noneFits(ladder, rung, b);
  if (forced !== undefined && resumed !== undefined && resumed !== forced)
    return {
      ok: false,
      file: ladder.file,
      detail: `model ladder ${ladder.id}: its agents run on ${resumed}; rung=${ladder.id}:${forced} names another rung`,
      mismatch: { saved: resumed, forced },
    };
  return chosen(ladder, i, b.budgetGiB, { skipped: [], forced: forced !== undefined });
}

/**
 * The rung a launch takes for one ladder (R4, R6, R8, R9, R27): on the machine's figures and the launch's other
 * residents (`others`, each once by name), never what is free. `resumed` is the model a member's pointer names (R8),
 * `forced` the one `rung=` names (R9), refused beside a `resumed` that is another rung; otherwise the first passed rung, in file order, whose peak is within its budget.
 * A rung's budget is `ladderBudgetGiB(machine, others)` less nothing of a contributor whose name is its own model, and,
 * where `share` is below 1, at most the GPU's working set's figure.
 */
export function chooseRung(
  ladder: ChoosableLadder,
  machine: MachineMemory,
  others: readonly MemoryContributor[],
  forced?: string,
  resumed?: string,
  share: number = GPU_WORKING_SET_SHARE,
): ChosenRung | NoRung {
  const budget = (rung: Rung): { budgetGiB: number; breakdown: string } => rungBudget(rung, machine, others, share);
  if (forced !== undefined || resumed !== undefined) return namedChoice(ladder, budget, forced, resumed);
  const passed = ladder.rungs.filter((r) => r.passed !== null);
  if (passed.length === 0)
    return {
      ok: false,
      file: ladder.file,
      detail: `model ladder ${ladder.id} has no rung that has passed ${ladder.eval}`,
    };
  const skipped: SkippedRung[] = [];
  for (const [i, rung] of ladder.rungs.entries()) {
    if (rung.passed === null) {
      skipped.push({ model: rung.model, why: 'not passed' });
      continue;
    }
    const b = budget(rung);
    if (rung.peakGiB <= b.budgetGiB) return chosen(ladder, i, b.budgetGiB, { skipped, forced: false });
    skipped.push({ model: rung.model, why: `needs ${String(rung.peakGiB)} GiB` });
  }
  // The least of the passed rungs, the later in file order on a tie.
  const least = passed.reduce((a, r) => (r.peakGiB <= a.peakGiB ? r : a), passed[0] as Rung);
  return noneFits(ladder, least, budget(least));
}

/** The bound on `llama-server --version` (R7). */
export const LLAMA_VERSION_TIMEOUT_MS = 5_000;

/** This machine's serving llama.cpp as R7 reads it: its version line, or why it cannot be read. */
export type LlamaServerVersion =
  | { readonly ok: true; readonly line: string; readonly version: readonly number[] }
  | { readonly ok: false; readonly reason: string };

/**
 * `llama-server --version` of one binary (R7): the stock one on PATH by default, or an engine build by its path. Each is
 * read once for the daemon's life, at its first call, and kept: its version, or why not — `llama-server --version
 * exited <code>`, `no answer in 5,000 ms` or `no version in its output`. A binary not found rejects, as every command
 * does.
 */
export function llamaServerVersionOnce(runner: CommandRunner): (binary?: string) => Promise<LlamaServerVersion> {
  const reads = new Map<string, Promise<LlamaServerVersion>>();
  const once = async (binary: string): Promise<LlamaServerVersion> => {
    let result;
    try {
      result = await runner.run(binary, ['--version'], { timeoutMs: LLAMA_VERSION_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof CommandTimedOut) return { ok: false, reason: 'no answer in 5,000 ms' };
      throw error;
    }
    if (result.code !== 0) return { ok: false, reason: `llama-server --version exited ${String(result.code)}` };
    const output = `${result.stdout}\n${result.stderr}`;
    const line = output.split('\n').find((l) => llamaVersion(l) !== undefined);
    const version = line === undefined ? undefined : llamaVersion(line);
    return line === undefined || version === undefined
      ? { ok: false, reason: 'no version in its output' }
      : { ok: true, line: line.trim(), version };
  };
  return (binary = 'llama-server') => {
    const known = reads.get(binary);
    if (known !== undefined) return known;
    const read = once(binary);
    reads.set(binary, read);
    return read;
  };
}

/** The engines a daemon serves from (model-builds): an engine file by id, and its build's server once checked. */
export interface ServingEngines {
  readonly find: (id: string) => Promise<Engine>;
  readonly store: { readonly locate: (engine: Engine) => Promise<string> };
}

/** The commit a version line names: `b72050d` in `version: 0.7.0-dev (build 1, commit b72050d)`. */
const LINE_COMMIT = /\bcommit ([0-9a-f]{7,40})\b/u;

/**
 * The version of the binary that will serve a rung (R7; the completion review's ML-C1, 2026-11-28): the entry's engine
 * build when it names one, located and checked by the engine store and never built here; else the stock one. An engine
 * the store cannot locate (not built here yet, or failing its checks, which moves it aside) is built at its pinned
 * commit before it serves, so (amended 2026-11-30, A31's first run in a fresh home) when the record the rung passed
 * with names that commit, the build to come is the one that passed and reads as its version; any other is unreadable,
 * naming the engine and both commits, so the launch refuses rather than compare Homebrew's beside it.
 */
export function servingLlamaServerVersion(
  read: (binary?: string) => Promise<LlamaServerVersion>,
  engines: ServingEngines | undefined,
): (rung: {
  readonly model: string;
  readonly engine?: string;
  readonly passedWith?: string;
}) => Promise<LlamaServerVersion> {
  return async (rung) => {
    if (rung.engine === undefined) return read();
    if (engines === undefined)
      throw new Error(`${rung.model} names the engine ${rung.engine}, and this daemon has no engine store`);
    const engine = await engines.find(rung.engine);
    let binary: string;
    try {
      binary = await engines.store.locate(engine);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const unlocated = `its engine ${rung.engine} cannot be located on this machine (${why})`;
      const passed = rung.passedWith === undefined ? undefined : LINE_COMMIT.exec(rung.passedWith)?.[1];
      const version = rung.passedWith === undefined ? undefined : llamaVersion(rung.passedWith);
      if (passed !== undefined && version !== undefined && engine.commit.startsWith(passed))
        return { ok: true, line: rung.passedWith ?? '', version };
      return {
        ok: false,
        reason:
          passed === undefined
            ? unlocated
            : `${unlocated}, and it builds commit ${engine.commit.slice(0, 12)}, not the commit ${passed} the rung passed with`,
      };
    }
    return read(binary);
  };
}

/**
 * R7's comparison of this machine's llama.cpp with the one a chosen rung passed with: undefined for a candidate (no
 * record, nothing compared) and for equal versions; `older` and `unreadable` refuse; `newer` is said and goes on.
 */
export function engineComparison(
  ladder: { readonly id: string; readonly eval: string },
  chosen: ChosenRung,
  machine: LlamaServerVersion,
):
  | undefined
  | {
      readonly outcome: 'older' | 'unreadable';
      readonly refusal: string;
      readonly evaluated: string;
      readonly machine: string;
    }
  | { readonly outcome: 'newer'; readonly note: string; readonly evaluated: string; readonly machine: string } {
  if (chosen.llamaServer === null) return undefined;
  const evaluatedVersion = llamaVersion(chosen.llamaServer);
  if (evaluatedVersion === undefined)
    throw new Error(`engineComparison: ${chosen.model}'s record holds no version; the ladder's load refuses one (R3)`);
  const evaluated = versionText(evaluatedVersion);
  if (!machine.ok)
    return {
      outcome: 'unreadable',
      refusal: `model ladder ${ladder.id}: this machine's llama.cpp version cannot be read (${machine.reason}); ${chosen.model} passed ${ladder.eval} with llama.cpp ${evaluated}`,
      evaluated,
      machine: machine.reason,
    };
  const here = versionText(machine.version);
  const order = compareVersions(machine.version, evaluatedVersion);
  if (order < 0)
    return {
      outcome: 'older',
      refusal: `model ladder ${ladder.id}: ${chosen.model} passed ${ladder.eval} with llama.cpp ${evaluated}; this machine has llama.cpp ${here}, which is older`,
      evaluated,
      machine: here,
    };
  if (order > 0)
    return {
      outcome: 'newer',
      note: `; evaluated with llama.cpp ${evaluated}, served here with the newer ${here}`,
      evaluated,
      machine: here,
    };
  return undefined;
}
