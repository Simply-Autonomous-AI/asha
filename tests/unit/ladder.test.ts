// A pack command's ladder (docs/plans/archive/image-generation.md R2–R6; A1–A3, A5's pure half): the manifest's `ladder`
// block and the environment's floor, refused by their exact messages; the budget on fake machine sizes; the offer's
// fit; R5's refusal text; which rungs' models an install takes; and the pack's own team's residents. The case of
// the entries a laddered environment's server is given, whose template is a catalogue entry of the repository's
// image_generation pack, is in the internal ladder-tree.test.ts (docs/plans/archive/oss-release.md R12).

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { ManifestInvalid, parseModuleManifest, type CommandLadder } from '../../src/shared/modules.js';
import {
  budgetBesideHeld,
  budgetBreakdown,
  freeNowDetail,
  insufficientDetail,
  ladderBudgetGiB,
  machineMemory,
  notDownloadedDetail,
  offeredLadder,
  rungDownloads,
} from '../../src/daemon/modules/ladder.js';
import { DefinitionError } from '../../src/daemon/definitions/index.js';
import { packTeamResidents } from '../../src/daemon/modules/host-catalogue.js';
import type { HostTiming } from '../../src/daemon/modules/rung-timings.js';
import { ladderedPack, parsed, writePackTeam, type Raw } from '../helpers/laddered-pack.js';

const G = 2 ** 30;
const REPO = join(import.meta.dirname, '..', '..');

/** `raw`'s command `i`. */
const commandOf = (raw: Raw, i: number): Raw => present((raw['commands'] as Raw[])[i], `commands[${String(i)}]`);
/** `raw`'s command `i`'s ladder. */
const ladderOf = (raw: Raw, i: number): Raw => commandOf(raw, i)['ladder'] as Raw;
/** `raw`'s command `i`'s rung `j`. */
const rungOf = (raw: Raw, i: number, j: number): Raw =>
  present((ladderOf(raw, i)['rungs'] as Raw[])[j], `commands[${String(i)}].ladder.rungs[${String(j)}]`);

/** The refusal `change` makes of the pack. */
function refusal(change: (raw: Raw) => void): ManifestInvalid {
  const raw = ladderedPack();
  change(raw);
  try {
    parseModuleManifest(raw, 'module.json');
  } catch (error) {
    if (error instanceof ManifestInvalid) return error;
    throw error;
  }
  throw new Error('the pack parsed');
}

describe("the manifest's ladder (R2; A1)", () => {
  it('parses the two ladders whole, each rung with its models, and leaves a command without one bare', () => {
    const manifest = parsed();
    expect(manifest.commands.map((c) => [c.name, c.ladder])).toEqual([
      [
        'generate',
        {
          argument: 'pipeline',
          default: 'mid',
          rungs: [
            {
              value: 'small',
              peakGiB: 9.6,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'small: a fixture pipeline',
              models: ['m-small'],
            },
            {
              value: 'mid',
              peakGiB: 20,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'mid: a fixture pipeline',
              models: ['m-mid', 'm-shared'],
            },
            {
              value: 'big',
              peakGiB: 41,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'big: a fixture pipeline',
              models: ['m-big'],
            },
          ],
        },
      ],
      [
        'edit',
        {
          argument: 'pipeline',
          default: 'ebig',
          rungs: [
            {
              value: 'esmall',
              peakGiB: 14.2,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'esmall: a fixture pipeline',
              models: ['m-esmall'],
            },
            {
              value: 'ebig',
              peakGiB: 44,
              benchmarkSeconds: 30,
              steps: 4,
              summary: 'ebig: a fixture pipeline',
              models: ['m-shared'],
            },
          ],
        },
      ],
    ]);
    // A pack with no ladder anywhere parses as before: no command carries the key.
    const bare = ladderedPack();
    (bare['commands'] as Raw[]).forEach((c) => {
      delete c['ladder'];
    });
    expect(parsed(bare).commands.map((c) => Object.hasOwn(c, 'ladder'))).toEqual([false, false]);
  });

  it.each<[string, (raw: Raw) => void, string, string]>([
    [
      'an argument not in required',
      (raw) => {
        commandOf(raw, 0)['required'] = ['prompt', 'out'];
      },
      'commands[0].ladder.argument',
      '"pipeline" is not one of command generate\'s required arguments of type enum',
    ],
    [
      'an argument that is not an enum',
      (raw) => {
        ladderOf(raw, 0)['argument'] = 'prompt';
      },
      'commands[0].ladder.argument',
      '"prompt" is not one of command generate\'s required arguments of type enum',
    ],
    [
      'an argument the command does not declare (toString included)',
      (raw) => {
        ladderOf(raw, 0)['argument'] = 'toString';
      },
      'commands[0].ladder.argument',
      '"toString" is not one of command generate\'s required arguments of type enum',
    ],
    [
      'values out of order',
      (raw) => {
        (commandOf(raw, 0)['arguments'] as Record<string, Raw>)['pipeline'] = {
          type: 'enum',
          values: ['mid', 'small', 'big'],
          description: 'The rung.',
        };
      },
      'commands[0].ladder.rungs',
      'their values ["small","mid","big"] must equal argument pipeline\'s values ["mid","small","big"], element for element',
    ],
    [
      'one rung fewer than the values',
      (raw) => {
        (ladderOf(raw, 0)['rungs'] as Raw[]).pop();
      },
      'commands[0].ladder.rungs',
      'their values ["small","mid"] must equal argument pipeline\'s values ["small","mid","big"], element for element',
    ],
    [
      'no rung',
      (raw) => {
        ladderOf(raw, 0)['rungs'] = [];
      },
      'commands[0].ladder.rungs',
      'must be a list of at least one rung',
    ],
    [
      'a default not a rung',
      (raw) => {
        ladderOf(raw, 0)['default'] = 'nope';
      },
      'commands[0].ladder.default',
      '"nope" is not one of the rungs\' values',
    ],
    [
      'peakGiB 0',
      (raw) => {
        rungOf(raw, 0, 0)['peakGiB'] = 0;
      },
      'commands[0].ladder.rungs[0].peakGiB',
      'must be a number of GiB in (0, 1024] with at most one decimal',
    ],
    [
      'peakGiB 1024.1',
      (raw) => {
        rungOf(raw, 0, 2)['peakGiB'] = 1024.1;
      },
      'commands[0].ladder.rungs[2].peakGiB',
      'must be a number of GiB in (0, 1024] with at most one decimal',
    ],
    [
      'peakGiB with two decimals',
      (raw) => {
        rungOf(raw, 0, 0)['peakGiB'] = 9.65;
      },
      'commands[0].ladder.rungs[0].peakGiB',
      'must be a number of GiB in (0, 1024] with at most one decimal',
    ],
    [
      'benchmarkSeconds 1.5',
      (raw) => {
        rungOf(raw, 0, 1)['benchmarkSeconds'] = 1.5;
      },
      'commands[0].ladder.rungs[1].benchmarkSeconds',
      'must be a positive safe integer',
    ],
    [
      'steps 0',
      (raw) => {
        rungOf(raw, 1, 0)['steps'] = 0;
      },
      'commands[1].ladder.rungs[0].steps',
      'must be a positive safe integer',
    ],
    [
      'a 161-character summary',
      (raw) => {
        rungOf(raw, 0, 0)['summary'] = 's'.repeat(161);
      },
      'commands[0].ladder.rungs[0].summary',
      'must be 1 to 160 visible characters, and is 161',
    ],
    [
      'a summary holding a direction-changing character',
      (raw) => {
        rungOf(raw, 0, 0)['summary'] = 'fast \u202e pipeline';
      },
      'commands[0].ladder.rungs[0].summary',
      'holds an invisible or direction-changing character (\\u202e)',
    ],
    [
      'a rung value that is no rung id, so the telemetry sample could not name it (review M1 of 00b42c194)',
      (raw) => {
        rungOf(raw, 0, 0)['value'] = 'SDXL-Turbo';
        const pipeline = (commandOf(raw, 0)['arguments'] as Raw)['pipeline'] as Raw;
        pipeline['values'] = ['SDXL-Turbo', 'mid', 'big'];
      },
      'commands[0].ladder.rungs[0].value',
      'must be lower-case letters, digits, dots, dashes and underscores, 1 to 128, the first a letter or digit, matching /^[a-z0-9][a-z0-9._-]{0,127}$/: the telemetry sample names a loaded pipeline by it',
    ],
    [
      'a summary whose name holds a slash',
      (raw) => {
        rungOf(raw, 0, 0)['summary'] = 'Wan 2.2 T2V/I2V: 4 steps';
      },
      'commands[0].ladder.rungs[0].summary',
      'names the rung "Wan 2.2 T2V/I2V" by its words before the first colon or comma, which must be 1 to 64 characters with no slash, backslash or control character',
    ],
    [
      'a summary whose name is empty',
      (raw) => {
        rungOf(raw, 0, 0)['summary'] = ': 4 steps';
      },
      'commands[0].ladder.rungs[0].summary',
      'names the rung "" by its words before the first colon or comma, which must be 1 to 64 characters with no slash, backslash or control character',
    ],
    [
      'a sixth key on a rung',
      (raw) => {
        rungOf(raw, 0, 0)['quality'] = 'high';
      },
      'commands[0].ladder.rungs[0].quality',
      'unknown field',
    ],
    [
      'a fourth key on the ladder',
      (raw) => {
        ladderOf(raw, 0)['top'] = 'big';
      },
      'commands[0].ladder.top',
      'unknown field',
    ],
    [
      'a model not in files',
      (raw) => {
        rungOf(raw, 0, 0)['models'] = ['m-gone'];
      },
      'commands[0].ladder.rungs[0].models',
      '"catalogue/m-gone.json" is not in files',
    ],
    [
      'a model named twice',
      (raw) => {
        rungOf(raw, 0, 0)['models'] = ['m-small', 'm-small'];
      },
      'commands[0].ladder.rungs[0].models',
      'names an entry twice',
    ],
    [
      'a model id that is no catalogue id',
      (raw) => {
        rungOf(raw, 0, 0)['models'] = ['../x'];
      },
      'commands[0].ladder.rungs[0].models',
      'must be a list of catalogue ids matching /^[a-z0-9][a-z0-9._-]*$/',
    ],
    [
      'one laddered and one unladdered command in one environment',
      (raw) => {
        delete commandOf(raw, 1)['ladder'];
      },
      'commands[1].ladder',
      "environment o1's command generate declares a ladder, so every command of it declares one",
    ],
  ])('refuses %s, naming the field', (_label, change, field, detail) => {
    expect(refusal(change)).toEqual(new ManifestInvalid('pack_test', field, detail));
  });

  it('accepts a 160-character summary, counted in visible characters (an emoji is one)', () => {
    const raw = ladderedPack();
    rungOf(raw, 0, 0)['summary'] = `${'s'.repeat(159)}🙂`;
    expect(present(parsed(raw).commands[0]?.ladder?.rungs[0], 'the rung').summary).toBe(`${'s'.repeat(159)}🙂`);
  });

  it("refuses a container environment's rung naming a model: none is ever downloaded for it", () => {
    const raw = ladderedPack();
    raw['python'] = [
      {
        id: 'o1',
        mode: 'container',
        python: '3.14',
        lock: 'python/o1/requirements.lock',
        licences: 'python/o1/licences.json',
        limits: { memoryGiB: 1, cpus: 1 },
      },
    ];
    (raw['commands'] as Raw[]).forEach((c) => {
      c['prefix'] = ['python', '/opt/asha/checks/fixture.py'];
    });
    expect(() => parseModuleManifest(raw, 'module.json')).toThrow(
      new ManifestInvalid(
        'pack_test',
        'commands[0].ladder.rungs[0].models',
        'a container environment loads no catalogue model: it must be []',
      ),
    );
    // With no models, the container environment's ladders parse, and its limits are never held to a floor.
    (raw['commands'] as Raw[]).forEach((c) => {
      ((c['ladder'] as Raw)['rungs'] as Raw[]).forEach((r) => {
        r['models'] = [];
      });
    });
    expect(parsed(raw).commands.map((c) => c.ladder?.rungs.map((r) => r.models))).toEqual([
      [[], [], []],
      [[], []],
    ]);
  });
});

describe("the environment's floor (R3; A2's parser half)", () => {
  it.each([14, 16, 110])('refuses memoryGiB %d, naming it and the floor 15', (memoryGiB) => {
    expect(
      refusal((raw) => {
        present((raw['python'] as Raw[])[0], 'python[0]')['memoryGiB'] = memoryGiB;
      }),
    ).toEqual(
      new ManifestInvalid(
        'pack_test',
        'python[0].memoryGiB',
        `is ${String(memoryGiB)}, and must be the ladders' floor 15: the least rung peak of each command, the largest of those, rounded up (docs/plans/archive/image-generation.md R3)`,
      ),
    );
  });

  it('is the largest least peak rounded up: an integer peak is its own floor', () => {
    const raw = ladderedPack();
    rungOf(raw, 1, 0)['peakGiB'] = 9;
    present((raw['python'] as Raw[])[0], 'python[0]')['memoryGiB'] = 10;
    expect(parsed(raw).python[0]?.memoryGiB).toBe(10);
    rungOf(raw, 0, 0)['peakGiB'] = 8;
    present((raw['python'] as Raw[])[0], 'python[0]')['memoryGiB'] = 9;
    expect(parsed(raw).python[0]?.memoryGiB).toBe(9);
  });
});

/** The team's two chat models as the launch counts them: the writer's and director's 8B once, the critic's vision model. */
const TEAM = [
  { name: 'qwen3-8b-q4_k_m', peakGiB: 14.9 },
  { name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 19 },
];

describe('the budget on fake machine sizes (R4; A3)', () => {
  it.each([
    // The plan's table: the studio, the dev Mac, and the machines between.
    [512, 96, 378.1],
    [48, 8, 2.1],
    [64, 8, 18.1],
    [96, 8, 50.1],
    [128, 8, 82.1],
  ])('a %d GiB machine with colima at %d has %d GiB beside the team', (machine, colima, budget) => {
    expect(ladderBudgetGiB({ hwMemsizeBytes: machine * G, colimaGiB: colima, otherVmsGiB: 0 }, TEAM)).toBe(budget);
  });

  it('is rounded down to one decimal, never up, and may be below zero', () => {
    // 64 GiB less a MiB: 18.099… GiB rounds down to 18. (A difference under a ten-millionth of a GiB, float noise
    // such as 378.09999…, is not a tenth lost: the sum is fixed to six decimals of tenths first.)
    expect(ladderBudgetGiB({ hwMemsizeBytes: 64 * G - 2 ** 20, colimaGiB: 8, otherVmsGiB: 0 }, TEAM)).toBe(18);
    expect([ladderBudgetGiB({ hwMemsizeBytes: 32 * G, colimaGiB: 8, otherVmsGiB: 0 }, TEAM)]).toEqual([-13.9]);
    expect(ladderBudgetGiB({ hwMemsizeBytes: 16 * G, colimaGiB: 2, otherVmsGiB: 0 }, [])).toBe(10);
  });

  it("machineMemory reads the machine's memory, then colima VMs' allocations: asha's as colima's figure and the others beside it (asha-vm R10)", async () => {
    const asked: string[] = [];
    const machine = machineMemory({
      hwMemsizeBytes: () => {
        asked.push('memory');
        return 96 * G;
      },
      vmAllocations: () => {
        asked.push('listing');
        return Promise.resolve({ allocatedGiB: 9, otherVmsGiB: 8, sizes: { cpus: 4, memoryGiB: 9, diskGiB: 100 } });
      },
    });
    expect(await machine()).toEqual({ hwMemsizeBytes: 96 * G, colimaGiB: 9, otherVmsGiB: 8 });
    expect(asked).toEqual(['memory', 'listing']);
  });

  it('other colima VMs running beside asha’s are subtracted from the budget and named after colima’s figure (asha-vm R10; A16)', () => {
    const alone = { hwMemsizeBytes: 96 * G, colimaGiB: 9, otherVmsGiB: 0 };
    const beside = { ...alone, otherVmsGiB: 8 };
    // 8.0 lower again, to the tenth: 96 - 4 - 9 - 33.9 = 49.1, and 41.1 beside 8 GiB of other VMs.
    expect([ladderBudgetGiB(alone, TEAM), ladderBudgetGiB(beside, TEAM)]).toEqual([49.1, 41.1]);
    expect(budgetBreakdown(beside, TEAM)).toBe(
      "96 GiB less the system's 4, colima's 9, other colima VMs 8 GiB, qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB",
    );
    expect(budgetBreakdown(beside, [])).toBe("96 GiB less the system's 4, colima's 9, other colima VMs 8 GiB");
  });

  it('with no other colima VMs, 0, nothing is subtracted for them and the breakdown names none', () => {
    const none = { hwMemsizeBytes: 96 * G, colimaGiB: 9, otherVmsGiB: 0 };
    expect([ladderBudgetGiB(none, TEAM), budgetBreakdown(none, TEAM), budgetBreakdown(none, [])]).toEqual([
      49.1,
      "96 GiB less the system's 4, colima's 9, qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB",
      "96 GiB less the system's 4, colima's 9",
    ]);
  });

  it("says what it is made of, as R5's refusal names it", () => {
    expect(budgetBreakdown({ hwMemsizeBytes: 96 * G, colimaGiB: 8, otherVmsGiB: 0 }, TEAM)).toBe(
      "96 GiB less the system's 4, colima's 8, qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB",
    );
    expect(budgetBreakdown({ hwMemsizeBytes: 96 * G, colimaGiB: 8, otherVmsGiB: 0 }, [])).toBe(
      "96 GiB less the system's 4, colima's 8",
    );
  });
});

describe("the offer's fit (R4, R6; A3)", () => {
  const ladder: CommandLadder = present(parsed().commands[0]?.ladder, "generate's ladder");
  /** No rung has run on this host (R26). */
  const UNTIMED = new Map<string, HostTiming>();
  /** More memory free than any rung's peak (R11): each rung's fitsNow is true. */
  const ROOMY = { freeGiB: 1024, heldGiB: 0 } as const;

  it('on 96/8 (50.1 GiB) the rungs at or under it fit, the one above does not; on 512/96 every rung fits', () => {
    const at96 = offeredLadder(ladder, 50.1, () => true, UNTIMED, ROOMY);
    expect(at96).toEqual({
      argument: 'pipeline',
      default: 'mid',
      budgetGiB: 50.1,
      freeGiB: 1024,
      rungs: [
        {
          value: 'small',
          peakGiB: 9.6,
          benchmarkSeconds: 30,
          steps: 4,
          summary: 'small: a fixture pipeline',
          fits: true,
          fitsNow: true,
        },
        {
          value: 'mid',
          peakGiB: 20,
          benchmarkSeconds: 30,
          steps: 4,
          summary: 'mid: a fixture pipeline',
          fits: true,
          fitsNow: true,
        },
        {
          value: 'big',
          peakGiB: 41,
          benchmarkSeconds: 30,
          steps: 4,
          summary: 'big: a fixture pipeline',
          fits: true,
          fitsNow: true,
        },
      ],
    });
    expect(offeredLadder(ladder, 41, () => true, UNTIMED, ROOMY).rungs.map((r) => r.fits)).toEqual([true, true, true]);
    expect(offeredLadder(ladder, 40.9, () => true, UNTIMED, ROOMY).rungs.map((r) => r.fits)).toEqual([
      true,
      true,
      false,
    ]);
    expect(offeredLadder(ladder, 18.1, () => true, UNTIMED, ROOMY).rungs.map((r) => r.fits)).toEqual([
      true,
      false,
      false,
    ]);
    expect(offeredLadder(ladder, 2.1, () => true, UNTIMED, ROOMY).rungs.map((r) => r.fits)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('a rung whose models are not here is offered fits: false, the budget unchanged', () => {
    const asked: string[] = [];
    const offered = offeredLadder(
      ladder,
      378.1,
      (r) => {
        asked.push(r.value);
        return r.value !== 'mid';
      },
      UNTIMED,
      ROOMY,
    );
    expect([offered.budgetGiB, offered.rungs.map((r) => r.fits), asked]).toEqual([
      378.1,
      [true, false, true],
      ['small', 'mid', 'big'],
    ]);
  });

  it("a rung timed on this host carries its estimate and its runs beside the studio's benchmark; one not timed, the benchmark alone (R26; A21)", () => {
    const offered = offeredLadder(ladder, 50.1, () => true, new Map([['mid', { seconds: 74, runs: 3 }]]), ROOMY);
    expect(offered.rungs).toEqual([
      {
        value: 'small',
        peakGiB: 9.6,
        benchmarkSeconds: 30,
        steps: 4,
        summary: 'small: a fixture pipeline',
        fits: true,
        fitsNow: true,
      },
      {
        value: 'mid',
        peakGiB: 20,
        benchmarkSeconds: 30,
        hostSeconds: 74,
        hostRuns: 3,
        steps: 4,
        summary: 'mid: a fixture pipeline',
        fits: true,
        fitsNow: true,
      },
      {
        value: 'big',
        peakGiB: 41,
        benchmarkSeconds: 30,
        steps: 4,
        summary: 'big: a fixture pipeline',
        fits: true,
        fitsNow: true,
      },
    ]);
    // A time for a value that is no rung of this ladder is no rung's.
    expect(offeredLadder(ladder, 50.1, () => true, new Map([['huge', { seconds: 1, runs: 1 }]]), ROOMY).rungs).toEqual(
      offeredLadder(ladder, 50.1, () => true, UNTIMED, ROOMY).rungs,
    );
  });

  it('free now: the offer carries freeGiB, and fitsNow is the peak within it plus what the environment already holds; fits keeps its meaning (resource-scheduler R11, A11)', () => {
    const offered = offeredLadder(ladder, 50.1, () => true, UNTIMED, { freeGiB: 15, heldGiB: 6 });
    expect([offered.freeGiB, offered.rungs.map((r) => [r.value, r.fits, r.fitsNow])]).toEqual([
      15,
      [
        ['small', true, true],
        ['mid', true, true],
        ['big', true, false],
      ],
    ]);
    // 20 is exactly 14 + 6: within.
    expect(offeredLadder(ladder, 50.1, () => true, UNTIMED, { freeGiB: 14, heldGiB: 6 }).rungs[1]?.fitsNow).toBe(true);
    expect(offeredLadder(ladder, 50.1, () => true, UNTIMED, { freeGiB: 13.9, heldGiB: 6 }).rungs[1]?.fitsNow).toBe(
      false,
    );
  });

  it("free now: a container environment's rung is fitsNow exactly when it fits, whatever the host's memory free (the lead's call under the owner's 2026-11-26 instruction)", () => {
    const offered = offeredLadder(ladder, 18.1, () => true, UNTIMED, { freeGiB: 0, container: true });
    expect([offered.freeGiB, offered.rungs.map((r) => [r.fits, r.fitsNow])]).toEqual([
      0,
      [
        [true, true],
        [false, false],
        [false, false],
      ],
    ]);
  });

  it("R5's and R6's refusal details, exactly", () => {
    const big = present(ladder.rungs[2], 'big');
    expect(
      insufficientDetail(big, 18.1, budgetBreakdown({ hwMemsizeBytes: 64 * G, colimaGiB: 8, otherVmsGiB: 0 }, TEAM)),
    ).toBe(
      "pipeline big needs 41 GiB resident; this launch has 18.1 GiB for it (64 GiB less the system's 4, colima's 8, qwen3-8b-q4_k_m 14.9 GiB, qwen3-vl-8b-instruct-q4_k_m 19 GiB)",
    );
    expect(notDownloadedDetail(big)).toBe(
      "pipeline big's models are not downloaded on this machine; restart the daemon to install them",
    );
  });

  it('free now: a rung within the budget and over the free memory is refused naming both figures (resource-scheduler R11, A11)', () => {
    const big = present(ladder.rungs[2], 'big');
    const free =
      "insufficient resources: pack/env needs 37 GiB and 20.0 GiB is free (64 GiB less the system's 4, colima's 8; 50.0 GiB measured available)";
    expect(freeNowDetail(big, 50.1, "64 GiB less the system's 4, colima's 8", free)).toBe(
      `pipeline big needs 41 GiB resident and fits this launch's 50.1 GiB for it (64 GiB less the system's 4, colima's 8), but not the memory free now: ${free}`,
    );
  });
});

describe('a host budget beside what the other host environments hold (docs/plans/archive/film-crew.md R33)', () => {
  const VIDEO = "512 GiB less the system's 4, colima's 96, a 19 GiB, b 41 GiB, image_generation/images 27 GiB";
  const edit = { env: 'image_generation/images', rung: 'joyai-image-edit', peakGiB: 95.9, floorGiB: 27 };

  it("subtracts each other environment's excess over its floor and names it after the breakdown; its own, and one at or under its floor, change nothing", () => {
    expect(budgetBesideHeld('video_generation/video', 325, VIDEO, [])).toEqual({ budgetGiB: 325, breakdown: VIDEO });
    expect(budgetBesideHeld('video_generation/video', 325, VIDEO, [edit])).toEqual({
      budgetGiB: 256.1,
      breakdown: `${VIDEO}, image_generation/images running joyai-image-edit 68.9 GiB over its floor`,
    });
    // The environment's own last rung is never counted against its next: one pipeline takes the other's place.
    expect(budgetBesideHeld('image_generation/images', 100, 'x', [edit])).toEqual({ budgetGiB: 100, breakdown: 'x' });
    expect(
      budgetBesideHeld('video_generation/video', 325, VIDEO, [
        { ...edit, rung: 'at-floor', peakGiB: 27 },
        { env: 'audio_generation/audio', rung: 'under', peakGiB: 9.6, floorGiB: 16 },
        { env: 'pack_x/y', rung: 'big', peakGiB: 40.25, floorGiB: 30 },
        edit,
      ]),
    ).toEqual({
      // 325 − 10.2 − 68.9 = 245.9: each excess rounded down to a tenth, as the budget is.
      budgetGiB: 245.9,
      breakdown: `${VIDEO}, pack_x/y running big 10.2 GiB over its floor, image_generation/images running joyai-image-edit 68.9 GiB over its floor`,
    });
  });
});

describe('what the install downloads (R6; A5)', () => {
  const manifest = parsed();
  const ids = ['m-small', 'm-mid', 'm-shared', 'm-big', 'm-esmall', 'm-unladdered'];

  it.each<[number, readonly string[], readonly string[]]>([
    // Every rung fits: every model.
    [378.1, ids, []],
    // 41 GiB: all but ebig (44); m-shared is still taken, for mid.
    [41, ids, ['ebig']],
    // 18.1 GiB: small and esmall only; m-shared goes with mid and ebig.
    [18.1, ['m-small', 'm-esmall', 'm-unladdered'], ['mid', 'big', 'ebig']],
    // 2.1 GiB (the dev Mac): no rung, so only an entry no rung names.
    [2.1, ['m-unladdered'], ['small', 'mid', 'big', 'esmall', 'ebig']],
  ])('at %d GiB it takes %j and skips %j', (budget, wanted, skipped) => {
    const downloads = rungDownloads(manifest, 'o1', budget);
    expect([ids.filter((id) => downloads.wanted(id)), downloads.skipped.map((r) => r.value)]).toEqual([
      wanted,
      skipped,
    ]);
  });

  it('an environment with no ladder takes every entry and skips none', () => {
    const downloads = rungDownloads(manifest, 'other', 0);
    expect([ids.filter((id) => downloads.wanted(id)), downloads.skipped]).toEqual([ids, []]);
  });
});

describe("the pack's own team and the server's entries (R6; A5)", () => {
  let dir: string;
  const tiny = async (): Promise<Raw> =>
    JSON.parse(await readFile(join(REPO, 'catalogue', 'qwen3-8b-q4_k_m.json'), 'utf8')) as Raw;

  beforeEach(async () => {
    dir = join(await mkdtemp(join(tmpdir(), 'asha-ladder-')), 'pack_test');
    await mkdir(join(dir, 'catalogue'), { recursive: true });
    await writePackTeam(dir);
  });

  afterEach(async () => {
    await rm(join(dir, '..'), { recursive: true, force: true });
  });

  it("is each member's local model once, in the order first named, at its entry's resident peak; a provider's model is none", async () => {
    expect(await packTeamResidents(dir, parsed(), REPO)).toEqual(TEAM);
  });

  it("throws naming the entry's file when its entry records no resident peak, the pack's own catalogue read first", async () => {
    const entry = await tiny();
    const { residentPeakGiB, ...serve } = entry['serve'] as Raw;
    expect([residentPeakGiB]).toEqual([14.9]);
    await writeFile(join(dir, 'catalogue', 'peakless.json'), JSON.stringify({ ...entry, id: 'peakless', serve }));
    await writeFile(
      join(dir, 'writer.json'),
      JSON.stringify({
        id: 'writer',
        image: 'default-image',
        description: 'The writer.',
        prompt: 'You help.',
        model: 'peakless',
        startupTimeoutMs: 60_000,
        messageTimeoutMs: 300_000,
        chat: { temperature: 0 },
        tools: [],
      }),
    );
    // The entry itself is refused, by the definitions (resource-scheduler R6), naming its own file.
    await expect(packTeamResidents(dir, parsed(), REPO)).rejects.toStrictEqual(
      new DefinitionError(
        join(dir, 'catalogue', 'peakless.json'),
        'serve.residentPeakGiB is missing: every chat and embedding entry records its measured peak (docs/plans/archive/resource-scheduler.md R6)',
      ),
    );
  });
});
