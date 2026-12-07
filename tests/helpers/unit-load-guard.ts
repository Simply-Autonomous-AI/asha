// The unit suite's load guard (debt D298): a whole-suite run starts only while the machine's one-minute load is at most
// 1.5 times its cores, and says why when it is not. The suite's 5 s test and hook bounds hold at the load it is built for
// (three copies at once at 13 to 16 passed every case) and fail past it, when other agents' suites, mutation batches and
// repro bursts push a Mac to 25 to 43; a run started then cannot be told from a defect except by re-measuring it, and a
// whole-suite run is never re-run into a pass (PRINCIPLES §14). So it is refused at the start, naming the load and the
// bound. It only refuses: it never waits for the load to fall or tries again, and a load that rises after the start is
// not held.
//
// The bound follows the cores because the same suite runs on the dev Mac (14 cores, 21) and the studio (32 logical cores,
// 24 performance and 8 efficiency, 48): one fixed figure cannot serve both, 20 being 1.4 times the dev Mac's cores and
// 0.6 times the studio's.
//
// The decision (`guardUnitLoad`) takes the load, the cores and the refusal as arguments; `unitLoadSetup` adds the two
// readings of the machine and vitest's own record of the files the run was asked for; the real `os` calls are in
// refuse-unit-load.global.ts, the unit config's global setup.

/** The bound on the one-minute load, per core. */
const LOAD_PER_CORE = 1.5;
/** The decimals a refusal prints the load to, as `uptime` does. */
const SHOWN_DECIMALS = 2;

/** The one-minute load above which a whole-suite run is refused. */
export function loadBound(cores: number): number {
  return LOAD_PER_CORE * cores;
}

/**
 * The load as the refusal prints it: two decimals, except that a refused load is never printed as the bound itself
 * ("load 21.00 is over 21" for 21.0004); such a load keeps its own digits.
 */
function shownLoad(load: number, bound: number): string {
  const rounded = load.toFixed(SHOWN_DECIMALS);
  return Number(rounded) > bound ? rounded : String(load);
}

/**
 * Calls `refuse` once, with the message that says why, when `load` is over the bound of `cores`; a load at the bound
 * starts the run. A figure that cannot be a load or a core count fails with RangeError instead of being judged: NaN
 * compares false with everything, and would start every run.
 */
export function guardUnitLoad(props: {
  readonly load: number;
  readonly cores: number;
  readonly refuse: (message: string) => void;
}): void {
  const { load, cores } = props;
  if (!Number.isFinite(load) || load < 0)
    throw new RangeError(`the one-minute load is ${String(load)}, not a number from 0 up`);
  if (!Number.isInteger(cores) || cores < 1)
    throw new RangeError(`the core count is ${String(cores)}, not a whole number from 1 up`);
  const bound = loadBound(cores);
  if (load > bound)
    props.refuse(
      `unit suite refused: load ${shownLoad(load, bound)} is over ${String(bound)} (${String(LOAD_PER_CORE)} × ${String(cores)} cores); ` +
        'start it when the machine is quieter. Nothing ran.',
    );
}

/** The field of vitest's own instance that holds the file filters of `vitest run <file>...`; internal to vitest 5.0.2. */
const FILTERS = 'filenamePattern';

/**
 * Whether the run was asked for named files (`vitest run tests/unit/a.test.ts`). Vitest's `start` sets
 * `filenamePattern` to the filters, or leaves it undefined for none, before it runs the global setups. The field is
 * internal to vitest, so a vitest that no longer has it, or gives it another shape, fails here, naming it, and does not
 * quietly count every run a whole suite or every run a named one; tests/integration/unit-load-guard.test.ts runs the real
 * vitest through both. `vitest related`, `--changed`, `--shard` and `-t` are not file names: a change to a widely imported
 * file selects most of the suite, so they are judged as whole-suite runs.
 */
export function namesFiles(vitest: object): boolean {
  if (!(FILTERS in vitest)) {
    throw new Error(
      `vitest no longer has the \`${FILTERS}\` field that tells a run of named files from the whole suite: ` +
        'update tests/helpers/unit-load-guard.ts for this vitest',
    );
  }
  const filters: unknown = (vitest as Record<string, unknown>)[FILTERS];
  if (filters === undefined) return false;
  if (Array.isArray(filters) && filters.length > 0 && filters.every((f) => typeof f === 'string')) return true;
  throw new Error(`vitest's \`${FILTERS}\` is not a non-empty list of names: ${JSON.stringify(filters)}`);
}

/** The two readings of the machine the guard takes: `os.loadavg` and `os.availableParallelism`. */
export interface UnitLoadMachine {
  /** The one-, five- and fifteen-minute load averages. */
  readonly loadavg: () => readonly number[];
  readonly availableParallelism: () => number;
}

/**
 * The unit config's global setup: nothing for a run of named files, which is never refused; for a whole-suite run, the
 * guard on the machine's one-minute load, throwing the refusal.
 */
export function unitLoadSetup(props: UnitLoadMachine & { readonly vitest: object }): void {
  if (namesFiles(props.vitest)) return;
  const [load] = props.loadavg();
  if (load === undefined) throw new Error("os.loadavg() returned no figures, so the machine's load cannot be read");
  guardUnitLoad({
    load,
    cores: props.availableParallelism(),
    refuse: (message) => {
      throw new Error(message);
    },
  });
}
