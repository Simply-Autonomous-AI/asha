// This host's times of each ladder rung (docs/plans/archive/image-generation.md R26; A21): src/daemon/modules/rung-timings.ts
// over a real file in a temporary home, written through an injected writer that keeps every version.

import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { hostEstimate, RUNG_TIMES_KEPT, RungTimings } from '../../src/daemon/modules/rung-timings.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { RecordingLogger } from '../helpers/fakes.js';

async function store(write: (file: string, content: string) => Promise<void> = writePrivateFile) {
  const dir = await mkdtemp(join(tmpdir(), 'asha-timings-'));
  const file = join(dir, 'rung-timings.json');
  const logger = new RecordingLogger();
  const writes: string[] = [];
  const timings = new RungTimings({
    file,
    logger,
    write: async (path, content) => {
      writes.push(content);
      await write(path, content);
    },
  });
  return { dir, file, logger, writes, timings };
}

const onDisk = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8')) as unknown;

describe("a rung's host estimate (R26): the median of its times, in whole seconds", () => {
  it('is the middle time of an odd count and the mean of the two middle of an even, rounded to the nearest second', () => {
    expect(hostEstimate([9_400, 12_000, 8_100])).toBe(9);
    expect(hostEstimate([8_100, 9_400, 12_000, 30_000])).toBe(11);
    // 10.5 s, the even count's mean of 9.4 and 11.6, rounds up.
    expect(hostEstimate([9_400, 11_600])).toBe(11);
    expect(hostEstimate([1_499])).toBe(1);
    expect(hostEstimate([1_500])).toBe(2);
  });

  it('is never below 1 s: a call of a few hundred ms is about 1 s', () => {
    expect(hostEstimate([300])).toBe(1);
    expect(hostEstimate([1])).toBe(1);
  });

  it('is none for no times', () => {
    expect(hostEstimate([])).toBeUndefined();
  });
});

describe('the rung timings store (R26)', () => {
  it('records an ok call keyed by module, command and rung, and the estimates of a command are its rungs’', async () => {
    const t = await store();
    expect(await t.timings.estimates('image_generation', 'generate')).toEqual(new Map());
    await t.timings.record('image_generation', 'generate', 'flux-2-klein-4b', 9_400);
    await t.timings.record('image_generation', 'generate', 'flux-2-klein-4b', 8_100);
    await t.timings.record('image_generation', 'generate', 'z-image-turbo', 31_200);
    await t.timings.record('image_generation', 'edit', 'omnigen-v1', 700_000);
    expect(await onDisk(t.file)).toEqual({
      modules: {
        image_generation: {
          generate: { 'flux-2-klein-4b': [9_400, 8_100], 'z-image-turbo': [31_200] },
          edit: { 'omnigen-v1': [700_000] },
        },
      },
    });
    expect(await t.timings.estimates('image_generation', 'generate')).toEqual(
      new Map([
        ['flux-2-klein-4b', { seconds: 9, runs: 2 }],
        ['z-image-turbo', { seconds: 31, runs: 1 }],
      ]),
    );
    expect(await t.timings.estimates('image_generation', 'edit')).toEqual(
      new Map([['omnigen-v1', { seconds: 700, runs: 1 }]]),
    );
    expect(await t.timings.estimates('other_pack', 'generate')).toEqual(new Map());
    expect(t.logger.entries).toEqual([]);
  });

  it('keeps the last 5 times of a key, the oldest dropped first', async () => {
    const t = await store();
    expect(RUNG_TIMES_KEPT).toBe(5);
    for (const ms of [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000])
      await t.timings.record('pack', 'generate', 'small', ms);
    expect(await onDisk(t.file)).toEqual({
      modules: { pack: { generate: { small: [3_000, 4_000, 5_000, 6_000, 7_000] } } },
    });
    expect(await t.timings.estimates('pack', 'generate')).toEqual(new Map([['small', { seconds: 5, runs: 5 }]]));
  });

  it('loses no entry when calls end at once: seven records made together are all written, in their order', async () => {
    const t = await store();
    await Promise.all(
      [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000].map((ms, i) =>
        t.timings.record('pack', i % 2 === 0 ? 'generate' : 'edit', 'small', ms),
      ),
    );
    expect(await onDisk(t.file)).toEqual({
      modules: { pack: { generate: { small: [1_000, 3_000, 5_000, 7_000] }, edit: { small: [2_000, 4_000, 6_000] } } },
    });
    // One whole version per record, each read after the last was written.
    expect(t.writes.map((w) => (JSON.parse(w) as { modules: { pack: object } }).modules.pack)).toHaveLength(7);
  });

  it('holds a rung named __proto__ as any other, never as an object’s prototype', async () => {
    const t = await store();
    await t.timings.record('pack', 'generate', '__proto__', 2_000);
    expect(await readFile(t.file, 'utf8')).toBe('{"modules":{"pack":{"generate":{"__proto__":[2000]}}}}');
    expect(await t.timings.estimates('pack', 'generate')).toEqual(new Map([['__proto__', { seconds: 2, runs: 1 }]]));
  });

  it.each([
    ['not JSON', '{"modules": '],
    ['another top-level key', '{"modules": {}, "version": 1}'],
    ['a list of no times', '{"modules": {"pack": {"generate": {"small": []}}}}'],
    ['six times', '{"modules": {"pack": {"generate": {"small": [1, 2, 3, 4, 5, 6]}}}}'],
    ['a time of 0 ms', '{"modules": {"pack": {"generate": {"small": [0]}}}}'],
    ['a fractional time', '{"modules": {"pack": {"generate": {"small": [1.5]}}}}'],
    ['a command that is a list', '{"modules": {"pack": {"generate": [1]}}}'],
    ['a module that is null', '{"modules": {"pack": null}}'],
  ])(
    'a file holding %s is logged at error and never read as empty: no estimate, and no record over it',
    async (_what, text) => {
      const t = await store();
      await writeFile(t.file, text);
      expect(await t.timings.estimates('pack', 'generate')).toEqual(new Map());
      await t.timings.record('pack', 'generate', 'small', 2_000);
      // The file as it was: never reset.
      expect(await readFile(t.file, 'utf8')).toBe(text);
      expect(t.writes).toEqual([]);
      const detail = `${t.file} does not parse as the rung timings' file: this host's times are not read or recorded until it is repaired or removed`;
      expect(t.logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
        ['error', 'module.timings_unreadable', { file: t.file, error: new Error(detail) }],
        [
          'error',
          'module.timing_unrecorded',
          { module: 'pack', command: 'generate', pipeline: 'small', file: t.file, error: new Error(detail) },
        ],
      ]);
    },
  );

  it('a file it cannot read is logged at error with the read’s own error, and no record replaces it', async () => {
    const t = await store();
    await writeFile(t.file, '{"modules": {}}');
    await chmod(t.file, 0o000);
    expect(await t.timings.estimates('pack', 'generate')).toEqual(new Map());
    await t.timings.record('pack', 'generate', 'small', 2_000);
    await chmod(t.file, 0o600);
    expect(await readFile(t.file, 'utf8')).toBe('{"modules": {}}');
    expect(t.logger.entries.map((e) => [e.level, e.event, (e.fields['error'] as Error).message])).toEqual([
      ['error', 'module.timings_unreadable', expect.stringContaining('EACCES')],
      ['error', 'module.timing_unrecorded', expect.stringContaining('EACCES')],
    ]);
  });

  it('a write that fails is logged at error naming the rung, and the next record still writes', async () => {
    let fail = true;
    const t = await store(async (path, content) => {
      if (fail) throw new Error('disk full');
      await writePrivateFile(path, content);
    });
    await t.timings.record('pack', 'generate', 'small', 2_000);
    expect(t.logger.entries).toEqual([
      {
        level: 'error',
        event: 'module.timing_unrecorded',
        fields: { module: 'pack', command: 'generate', pipeline: 'small', file: t.file, error: new Error('disk full') },
      },
    ]);
    fail = false;
    await t.timings.record('pack', 'generate', 'small', 4_000);
    expect(await onDisk(t.file)).toEqual({ modules: { pack: { generate: { small: [4_000] } } } });
  });

  it('a time that is not a positive whole number of ms is a defect of its caller: it throws, nothing written', async () => {
    const t = await store();
    await expect(t.timings.record('pack', 'generate', 'small', 0)).rejects.toThrow(
      'record: 0 ms is not a positive safe integer',
    );
    await expect(t.timings.record('pack', 'generate', 'small', 1.5)).rejects.toThrow(
      'record: 1.5 ms is not a positive safe integer',
    );
    expect(t.writes).toEqual([]);
  });
});
