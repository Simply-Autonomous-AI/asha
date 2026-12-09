// The telemetry sample's `loaded` list as the daemon builds it (the web plan cloud-connect-wake-telemetry R28 as amended
// 2026-12-06; review M1 and L1 of harness 00b42c194): an entry the wire rules would refuse is renamed or dropped, a
// ninth model and any that would push the frame past its 3,000 bytes are dropped, each logged once, and the sample
// still goes out with every other figure.

import { describe, expect, it } from 'vitest';

import { HostMetrics } from '../../src/daemon/cloud/host-metrics.js';
import { loadedListOk, loadedModels, type LoadedModel } from '../../src/daemon/cloud/loaded-models.js';
import { writeHostFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { HeldRung } from '../../src/daemon/modules/ladder.js';
import { present } from '../../src/shared/assert-present.js';
import { rungName } from '../../src/shared/loaded-names.js';
import { RecordingLogger } from '../helpers/fakes.js';

const FIGURES = {
  cpuLoad: 1.5,
  memUsed: 8_000_000_000,
  memTotal: 64_000_000_000,
  diskFree: 100_000_000_000,
  agents: 2,
};

/** A held rung of a drop-in pack, as `recordHeldRung` records it from the rung's value and summary. */
function held(rung: string, summary: string, env = 'pack_x/images'): HeldRung {
  return { env, rung, peakGiB: 12, floorGiB: 4, command: 'generate', name: rungName(summary) };
}

/** A sampler over `models`, its clock never firing, and its logger. */
function sampler(models: () => readonly LoadedModel[]): { metrics: HostMetrics; logger: RecordingLogger } {
  const logger = new RecordingLogger();
  const metrics = new HostMetrics(
    {
      memorySource: 'os',
      memory: () => Promise.resolve({ usedBytes: FIGURES.memUsed, totalBytes: FIGURES.memTotal }),
      cpuLoad: () => FIGURES.cpuLoad,
      diskFree: () => Promise.resolve(FIGURES.diskFree),
      agents: () => FIGURES.agents,
      models,
      others: () => Promise.resolve([]),
    },
    { now: () => 0, elapsed: () => 0, schedule: () => () => undefined },
    logger,
  );
  return { metrics, logger };
}

const image = (id: string, name: string): LoadedModel => ({ id, name, kind: 'image', gib: 12, module: 'pack_x' });

describe("the sample's loaded list, held to the wire rules where it is built (review M1)", () => {
  it("renames a summary's slash and empty name, drops an id that is no id and a ninth model, and sends the rest", async () => {
    const six = Array.from({ length: 6 }, (_, at) => held(`r${String(at)}`, `R${String(at)}: fine`));
    const models = loadedModels(
      [],
      [
        held('sdxl', 'Wan 2.2 T2V/I2V: 4 steps'),
        held('SDXL-Turbo', 'SDXL Turbo: one step'),
        held('blank', ': 4 steps'),
        ...six,
        held('ninth', 'Ninth: one too many'),
      ],
    );
    const { metrics, logger } = sampler(() => models);
    const sample = await metrics.take();
    const kept = [
      image('sdxl', 'Wan 2.2 T2V I2V'),
      image('blank', 'blank'),
      ...six.map((each) => image(each.rung, each.name)),
    ];
    expect(sample).toEqual({ ...FIGURES, models: kept.map((each) => each.id), loaded: kept, others: [] });
    expect(loadedListOk(sample?.loaded)).toBe(true);
    const logged = logger.entries.map((entry) => [entry.level, entry.event, entry.fields]);
    const dropped = [
      ['warn', 'cloud.loaded_renamed', { id: 'sdxl', from: 'Wan 2.2 T2V/I2V', to: 'Wan 2.2 T2V I2V' }],
      ['warn', 'cloud.loaded_dropped', { id: 'SDXL-Turbo', why: 'its id is not a catalogue id or rung value' }],
      ['warn', 'cloud.loaded_renamed', { id: 'blank', from: '', to: 'blank' }],
      ['warn', 'cloud.loaded_dropped', { id: 'ninth', why: 'a sample names at most 8 loaded models' }],
    ];
    expect(logged).toEqual(dropped);
    // Once: a second sample of the same models logs nothing more.
    expect(await metrics.take()).toEqual(sample);
    expect(logger.entries).toHaveLength(dropped.length);
  });

  it('names an entry with an empty name and an id over 64 characters by its id cut to 64, and keeps the sample (the delta review DU-L3)', async () => {
    const id = `${'a'.repeat(99)}9`;
    const models: LoadedModel[] = [{ id, name: '', kind: 'image', gib: 12, module: null }];
    const { metrics, logger } = sampler(() => models);
    const named = { ...present(models[0], 'the model'), name: 'a'.repeat(64) };
    expect(await metrics.take()).toEqual({ ...FIGURES, models: [id], loaded: [named], others: [] });
    expect(logger.entries.map((entry) => [entry.level, entry.event, entry.fields])).toEqual([
      ['warn', 'cloud.loaded_renamed', { id, from: '', to: 'a'.repeat(64) }],
    ]);
  });

  it('drops an entry whose pack is no id or whose peak is out of bounds, and keeps the sample', async () => {
    const models: LoadedModel[] = [
      { id: 'a', name: 'A', kind: 'image', gib: 12, module: 'a/b' },
      { id: 'b', name: 'B', kind: 'image', gib: 4_097, module: null },
      { id: 'c', name: 'C', kind: 'chat', gib: 4_096, module: null },
    ];
    const { metrics, logger } = sampler(() => models);
    expect(await metrics.take()).toEqual({ ...FIGURES, models: ['c'], loaded: [models[2]], others: [] });
    expect(logger.entries.map((entry) => entry.fields)).toEqual([
      { id: 'a', why: 'its pack is not a pack id' },
      { id: 'b', why: 'its peak is not a number of GiB from 0 to 4096' },
    ]);
  });

  it('drops the last entries, logged, until the sample with the widest usage figures fits its 3,000 bytes (review L1)', async () => {
    const long = (at: number): LoadedModel => ({
      id: `${'a'.repeat(127)}${String(at)}`,
      name: `${'N'.repeat(63)}${String(at)}`,
      kind: 'image',
      gib: 4_096,
      module: `${'p'.repeat(127)}${String(at)}`,
    });
    const models = Array.from({ length: 8 }, (_, at) => long(at));
    const { metrics, logger } = sampler(() => models);
    const sample = await metrics.take();
    expect(sample?.models).toEqual(models.map((each) => each.id));
    expect(sample?.loaded).toEqual(models.slice(0, 4));
    const widest = { cpuCores: 1_024, cpuPercent: 100, gpuPercent: 100 };
    expect(() =>
      writeHostFrame({ kind: 'telemetry', sample: { ...present(sample, 'the sample'), ...widest } }),
    ).not.toThrow();
    expect(logger.entries.map((entry) => entry.fields)).toEqual(
      models
        .slice(4)
        .reverse()
        .map((each) => ({ id: each.id, why: 'the sample would be over its 3000 bytes' })),
    );
  });
});
