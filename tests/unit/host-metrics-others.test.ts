// The telemetry sample's `others` as the daemon sends it (the web plan cloud-connect-wake-telemetry R28 as amended
// 2026-12-07): the model servers on the machine that this daemon does not own, beside its own `loaded`. They never cost
// the sample: a list the wire would refuse is sent empty, and past the frame's 3,000 bytes they are left out, last
// first, before any model this daemon holds.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HostMetrics } from '../../src/daemon/cloud/host-metrics.js';
import type { LoadedModel } from '../../src/daemon/cloud/loaded-models.js';
import type { OtherModel } from '../../src/daemon/cloud/other-models.js';
import { telemetryBodyOk } from '../../src/daemon/cloud/relay-frames.js';
import { RecordingLogger } from '../helpers/fakes.js';

const FIGURES = {
  cpuLoad: 1.5,
  memUsed: 8_000_000_000,
  memTotal: 64_000_000_000,
  diskFree: 100_000_000_000,
  agents: 2,
};

function sampler(
  models: readonly LoadedModel[],
  others: () => Promise<readonly OtherModel[]>,
): { metrics: HostMetrics; logger: RecordingLogger } {
  const logger = new RecordingLogger();
  const metrics = new HostMetrics(
    {
      memorySource: 'os',
      memory: () => Promise.resolve({ usedBytes: FIGURES.memUsed, totalBytes: FIGURES.memTotal }),
      cpuLoad: () => FIGURES.cpuLoad,
      diskFree: () => Promise.resolve(FIGURES.diskFree),
      agents: () => FIGURES.agents,
      models: () => models,
      others,
    },
    { now: () => 0, elapsed: () => 0, schedule: () => () => undefined },
    logger,
  );
  return { metrics, logger };
}

/** What host-metrics.ts logs of a list not of its form: never the list itself. */
const LIST_REFUSED = ['Error', 'the other model servers are not of their form, so none is sent'];
const QWEN: OtherModel = { name: 'Qwen3-VL-8B-Instruct', program: 'llama-server', gib: 21 };
const PIPELINE: OtherModel = { name: 'image_generation', program: 'asha', gib: 8.1 };

/** A loaded model and another program's server at their widest. */
const wide = (at: number): LoadedModel => ({
  id: `${'m'.repeat(127)}${String(at)}`,
  name: 'N'.repeat(64),
  kind: 'embedding',
  gib: 4095.5,
  module: `${'p'.repeat(127)}${String(at)}`,
});
const wideOther = (at: number): OtherModel => ({
  name: `${'O'.repeat(63)}${String(at)}`,
  program: 'llama-server',
  gib: 4095.5,
});

describe("the sample's other model servers (R28 as amended 2026-12-07)", () => {
  it('sends them as the scan gives them, beside no model of its own', async () => {
    const { metrics, logger } = sampler([], () => Promise.resolve([QWEN, PIPELINE]));
    const sample = await metrics.take();
    expect(sample).toEqual({ ...FIGURES, models: [], loaded: [], others: [QWEN, PIPELINE] });
    expect(telemetryBodyOk({ k: 'telemetry', ...sample })).toBe(true);
    expect(logger.entries).toEqual([]);
  });

  it('sends none, logged once, when the list is not of its form, and keeps every other figure', async () => {
    const bad = [{ ...QWEN, name: 'models/x.gguf' }];
    const { metrics, logger } = sampler([], () => Promise.resolve(bad));
    expect(await metrics.take()).toEqual({ ...FIGURES, models: [], loaded: [], others: [] });
    expect(await metrics.take()).toEqual({ ...FIGURES, models: [], loaded: [], others: [] });
    expect(logger.entries.map((each) => [each.level, each.event])).toEqual([['error', 'cloud.others_dropped']]);
    const error = logger.entries[0]?.fields['error'];
    expect(error instanceof Error ? [error.name, error.message] : error).toEqual(LIST_REFUSED);
  });

  it('leaves out the last of them first while the frame would be over, before any of its own', async () => {
    const loaded = [0, 1, 2, 3, 4].map(wide);
    const others = [0, 1, 2, 3].map(wideOther);
    const { metrics, logger } = sampler(loaded, () => Promise.resolve(others));
    const sample = await metrics.take();
    expect(sample).toEqual({ ...FIGURES, models: loaded.map((each) => each.id), loaded, others: others.slice(0, 1) });
    const why = 'the sample would be over its 3000 bytes';
    const dropped = [3, 2, 1].map((at) => [
      'warn',
      'cloud.others_dropped',
      { program: 'llama-server', name: others[at]?.name, why },
    ]);
    expect(logger.entries.map((each) => [each.level, each.event, each.fields])).toEqual(dropped);
    await metrics.take();
    expect(logger.entries).toHaveLength(3);
  });

  it('leaves out all of them, then its own last model, when its own alone are over', async () => {
    const loaded = [0, 1, 2, 3, 4, 5].map(wide);
    const others = [0, 1].map(wideOther);
    const { metrics, logger } = sampler(loaded, () => Promise.resolve(others));
    const sample = await metrics.take();
    expect(sample).toEqual({
      ...FIGURES,
      models: loaded.map((each) => each.id),
      loaded: loaded.slice(0, 5),
      others: [],
    });
    expect(logger.entries.map((each) => [each.event, each.fields['name'] ?? each.fields['id']])).toEqual([
      ['cloud.others_dropped', others[1]?.name],
      ['cloud.others_dropped', others[0]?.name],
      ['cloud.loaded_dropped', loaded[5]?.id],
    ]);
  });
});

describe('PRIVACY.md names what a sample says of other programs', () => {
  it('names the four servers, their program, memory and catalogue name, and nothing of their memory or files', () => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', 'PRIVACY.md'), 'utf8').replaceAll(/\s+/g, ' ');
    expect(text).toContain(
      "up to four model servers of other programs on the same computer (another asha, llama.cpp, Ollama or MLX), each by that kind of program, its memory and, only where asha's own catalogue names its model, that model's name or the asha pack's id, read from the computer's process list and nothing of the program's memory or files;",
    );
  });
});
