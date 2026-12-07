// The unit suite's load guard (tests/helpers/unit-load-guard.ts; debt D298): a whole-suite run starts only while the
// one-minute load is at most 1.5 times the machine's cores, and a run of named files is never judged. The decision takes
// the load, the cores and the refusal as arguments, so every case here is an exact figure; the real vitest run is the
// integration test's (tests/integration/unit-load-guard.test.ts).

import { describe, expect, it, vi } from 'vitest';

import integrationConfig from '../../vitest.integration.config.mjs';
import unitConfig from '../../vitest.config.mjs';
import {
  guardUnitLoad,
  loadBound,
  namesFiles,
  unitLoadSetup,
  type UnitLoadMachine,
} from '../helpers/unit-load-guard.js';

// What `sysctl -n hw.ncpu` and os.availableParallelism() read on this repo's two Macs (2026-11-30), the bound each
// gives, and the figures a hundredth either side of it.
const DEV_MAC_CORES = 14;
const DEV_MAC_BOUND = 21;
const DEV_MAC_UNDER = 20.99;
const DEV_MAC_OVER = 21.01;
const STUDIO_CORES = 32;
const STUDIO_BOUND = 48;
const STUDIO_UNDER = 47.99;
const STUDIO_OVER = 48.01;
// The studio's count as first given, 24 performance cores of its 32, and a count whose bound is a half figure.
const STUDIO_24_CORES = 24;
const STUDIO_24_BOUND = 36;
const STUDIO_24_UNDER = 35.99;
const STUDIO_24_OVER = 36.01;
const ODD_CORES = 5;
const ODD_BOUND = 7.5;
const ODD_UNDER = 7.49;
const ODD_OVER = 7.51;

interface Machine {
  readonly name: string;
  readonly cores: number;
  readonly bound: number;
  readonly under: number;
  readonly over: number;
  readonly shown: string;
}
const MACHINES: readonly Machine[] = [
  {
    name: 'dev Mac',
    cores: DEV_MAC_CORES,
    bound: DEV_MAC_BOUND,
    under: DEV_MAC_UNDER,
    over: DEV_MAC_OVER,
    shown: '21.01',
  },
  { name: 'studio', cores: STUDIO_CORES, bound: STUDIO_BOUND, under: STUDIO_UNDER, over: STUDIO_OVER, shown: '48.01' },
  {
    name: '24 cores',
    cores: STUDIO_24_CORES,
    bound: STUDIO_24_BOUND,
    under: STUDIO_24_UNDER,
    over: STUDIO_24_OVER,
    shown: '36.01',
  },
  { name: '5 cores', cores: ODD_CORES, bound: ODD_BOUND, under: ODD_UNDER, over: ODD_OVER, shown: '7.51' },
];

// Loads a normal day reads (uptime, 2026-11-30): the studio with a coding-team eval running, the dev Mac at the 12 the
// whole-suite run is started under.
const STUDIO_NORMAL_LOAD = 2.49;
const DEV_MAC_START_LOAD = 12;
// A spike D298 saw (up to 43), one as os.loadavg() gives it, and loads a hair over the dev Mac's bound, which two
// decimals would print as the bound itself.
const SPIKE = 43;
const RAW_READING = 25.37939453125;
const HAIR_OVER = 21.0004;
const FOUR_THOUSANDTHS_OVER = 21.004;
const SIX_THOUSANDTHS_OVER = 21.006;
// The one-, five- and fifteen-minute figures of os.loadavg(): the first over the dev Mac's bound with the others quiet,
// the first under it with the others far over, one at the bound, and a studio's day.
const LOAD_OVER = 22;
const LOAD_FIVE_QUIET = 9;
const LOAD_FIFTEEN_QUIET = 4;
const LOAD_UNDER = 3;
const LOAD_LONG_BUSY = 99;
const LOAD_NONE = 0;
const LOAD_FIVE_STUDIO = 2.2;
const LOAD_FIFTEEN_STUDIO = 1.4;
const LOAD_BUSY = 500;
// Figures the guard refuses to judge.
const NEGATIVE_LOAD = -0.5;
const A_LOAD = 3;
const NO_CORES = 0;
const HALF_A_CORE = 13.5;
const NOT_A_NUMBER = Number.NaN;

const refusal = (shown: string, bound: number, cores: number): string =>
  `unit suite refused: load ${shown} is over ${String(bound)} (1.5 × ${String(cores)} cores); start it when the machine is quieter. Nothing ran.`;

describe('the bound', () => {
  it('is 1.5 times the cores: 21 on the 14-core dev Mac, 48 on the 32-core studio, a half figure for an odd count', () => {
    expect(loadBound(DEV_MAC_CORES)).toBe(DEV_MAC_BOUND);
    expect(loadBound(STUDIO_CORES)).toBe(STUDIO_BOUND);
    expect(loadBound(STUDIO_24_CORES)).toBe(STUDIO_24_BOUND);
    expect(loadBound(ODD_CORES)).toBe(ODD_BOUND);
  });
});

describe('guardUnitLoad', () => {
  const run = (load: number, cores: number): string[] => {
    const refuse = vi.fn<(message: string) => void>();
    guardUnitLoad({ load, cores, refuse });
    return refuse.mock.calls.map(([message]) => message);
  };

  it.each(MACHINES)('starts under the bound and at it ($name: $under and $bound)', (m) => {
    expect(run(m.under, m.cores)).toEqual([]);
    expect(run(m.bound, m.cores)).toEqual([]);
  });

  it.each(MACHINES)('refuses over the bound, once, with the exact message ($name: $over)', (m) => {
    expect(run(m.over, m.cores)).toEqual([refusal(m.shown, m.bound, m.cores)]);
  });

  it('prints the load as a Mac reads it to two decimals: 25.37939453125 as 25.38, a spike of 43 as 43.00', () => {
    expect(run(RAW_READING, DEV_MAC_CORES)).toEqual([refusal('25.38', DEV_MAC_BOUND, DEV_MAC_CORES)]);
    expect(run(SPIKE, DEV_MAC_CORES)).toEqual([refusal('43.00', DEV_MAC_BOUND, DEV_MAC_CORES)]);
  });

  it('never prints a refused load as the bound itself: a load a hair over shows its own digits', () => {
    // 21.0004 to two places is "21.00", which would read "load 21.00 is over 21".
    expect(run(HAIR_OVER, DEV_MAC_CORES)).toEqual([refusal('21.0004', DEV_MAC_BOUND, DEV_MAC_CORES)]);
    expect(run(FOUR_THOUSANDTHS_OVER, DEV_MAC_CORES)).toEqual([refusal('21.004', DEV_MAC_BOUND, DEV_MAC_CORES)]);
    // 21.006 to two places is "21.01", already over it.
    expect(run(SIX_THOUSANDTHS_OVER, DEV_MAC_CORES)).toEqual([refusal('21.01', DEV_MAC_BOUND, DEV_MAC_CORES)]);
  });

  it('is quiet at the loads a normal day reads: the studio at 2.49, the dev Mac at 12', () => {
    expect(run(STUDIO_NORMAL_LOAD, STUDIO_CORES)).toEqual([]);
    expect(run(DEV_MAC_START_LOAD, DEV_MAC_CORES)).toEqual([]);
  });

  it.each([
    ['a load that is not a number', NOT_A_NUMBER, DEV_MAC_CORES],
    ['an infinite load', Number.POSITIVE_INFINITY, DEV_MAC_CORES],
    ['a negative load', NEGATIVE_LOAD, DEV_MAC_CORES],
    ['no cores', A_LOAD, NO_CORES],
    ['a fractional core count', A_LOAD, HALF_A_CORE],
    ['a core count that is not a number', A_LOAD, NOT_A_NUMBER],
  ])('fails on %s, never judging it', (_name, load, cores) => {
    const refuse = vi.fn<(message: string) => void>();
    expect(() => {
      guardUnitLoad({ load, cores, refuse });
    }).toThrow(RangeError);
    expect(refuse).not.toHaveBeenCalled();
  });
});

describe('namesFiles', () => {
  it('is true for the filters `vitest run <file>` leaves, and false for none', () => {
    expect(namesFiles({ filenamePattern: ['tests/unit/a.test.ts'] })).toBe(true);
    expect(namesFiles({ filenamePattern: ['tests/unit/a.test.ts', 'b'] })).toBe(true);
    expect(namesFiles({ filenamePattern: undefined })).toBe(false);
  });

  it('fails when vitest no longer has the field, naming it, rather than judging every run a whole suite', () => {
    expect(() => namesFiles({})).toThrow('vitest no longer has the `filenamePattern` field');
  });

  it.each([[[]], ['tests/unit/a.test.ts'], [[1]], [null]])(
    'fails on the shape %j that vitest does not produce',
    (shape) => {
      expect(() => namesFiles({ filenamePattern: shape })).toThrow(
        '`filenamePattern` is not a non-empty list of names',
      );
    },
  );
});

describe('unitLoadSetup', () => {
  const machine = (
    loads: readonly number[],
    cores: number,
  ): UnitLoadMachine & { readonly read: ReturnType<typeof vi.fn> } => {
    const read = vi.fn(() => loads);
    return { loadavg: read, availableParallelism: () => cores, read };
  };
  const WHOLE = { filenamePattern: undefined };

  it('refuses a whole-suite run over the bound, by throwing the exact message', () => {
    const loads = [LOAD_OVER, LOAD_FIVE_QUIET, LOAD_FIFTEEN_QUIET];
    expect(() => {
      unitLoadSetup({ vitest: WHOLE, ...machine(loads, DEV_MAC_CORES) });
    }).toThrow(new Error(refusal('22.00', DEV_MAC_BOUND, DEV_MAC_CORES)));
  });

  it('reads the one-minute figure: the five- and fifteen-minute ones do not decide', () => {
    expect(() => {
      unitLoadSetup({ vitest: WHOLE, ...machine([LOAD_UNDER, LOAD_LONG_BUSY, LOAD_LONG_BUSY], DEV_MAC_CORES) });
    }).not.toThrow();
    expect(() => {
      unitLoadSetup({ vitest: WHOLE, ...machine([DEV_MAC_BOUND, LOAD_NONE, LOAD_NONE], DEV_MAC_CORES) });
    }).not.toThrow();
  });

  it('starts a whole-suite run at the studio load of a normal day', () => {
    const loads = [STUDIO_NORMAL_LOAD, LOAD_FIVE_STUDIO, LOAD_FIFTEEN_STUDIO];
    expect(() => {
      unitLoadSetup({ vitest: WHOLE, ...machine(loads, STUDIO_CORES) });
    }).not.toThrow();
  });

  it('never judges a run of named files, however high the load, and does not read the load', () => {
    const m = machine([LOAD_BUSY, LOAD_BUSY, LOAD_BUSY], DEV_MAC_CORES);
    unitLoadSetup({ vitest: { filenamePattern: ['tests/unit/pid-lock.test.ts'] }, ...m });
    unitLoadSetup({ vitest: { filenamePattern: ['a.test.ts', 'b.test.ts', 'c.test.ts'] }, ...m });
    expect(m.read).not.toHaveBeenCalled();
  });

  it('fails when the machine gives no load figures', () => {
    expect(() => {
      unitLoadSetup({ vitest: WHOLE, ...machine([], DEV_MAC_CORES) });
    }).toThrow('os.loadavg() returned no figures');
  });
});

describe('where it is wired', () => {
  const setups = (config: { readonly test?: { readonly globalSetup?: unknown } }): unknown => config.test?.globalSetup;

  it('is the unit config only, after the run folder and before the run registers itself', () => {
    expect(setups(unitConfig)).toEqual([
      'tests/helpers/run-temp.global.ts',
      'tests/helpers/refuse-unit-load.global.ts',
      'tests/helpers/refuse-agent-suite.global.ts',
    ]);
    expect(setups(integrationConfig)).not.toContain('tests/helpers/refuse-unit-load.global.ts');
  });
});
