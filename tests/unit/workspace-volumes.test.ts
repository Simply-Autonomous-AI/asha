// docs/plans/archive/coding-team.md R8, R32 (A8, A32): a team's workspace and packages volumes, one pair per launch, labelled
// with the home and the run, never a host path, removed when the team's channel stops; `workspace.created` and
// `workspace.removed` logged once each with their fields.
import { describe, expect, it } from 'vitest';

import { WorkspaceVolumes, type WorkspaceRuntime } from '../../src/daemon/workspace/volumes.js';
import { drawing, RecordingLogger } from '../helpers/fakes.js';

/** A runtime that records each volume call; `labels` is what an inspect reads back, `failRemove` the names whose rm fails. */
class FakeVolumes implements WorkspaceRuntime {
  readonly calls: string[] = [];
  readonly labels = new Map<string, Readonly<Record<string, string>>>();
  failCreate = new Set<string>();
  failRemove = new Set<string>();
  /** Names a create finds already taken: Docker keeps the old labels (agent-files probe P5). */
  taken = new Map<string, Readonly<Record<string, string>>>();

  createVolume(name: string, labels: Readonly<Record<string, string>>): Promise<void> {
    this.calls.push(`create ${name} ${JSON.stringify(labels)}`);
    if (this.failCreate.has(name)) return Promise.reject(new Error(`docker volume create ${name} failed:\nno space`));
    this.labels.set(name, this.taken.get(name) ?? labels);
    return Promise.resolve();
  }

  volumeLabel(name: string, key: string): Promise<string> {
    this.calls.push(`label ${name} ${key}`);
    return Promise.resolve(this.labels.get(name)?.[key] ?? '');
  }

  removeVolume(name: string): Promise<void> {
    this.calls.push(`rm ${name}`);
    if (this.failRemove.has(name)) return Promise.reject(new Error(`docker volume rm ${name} failed: in use`));
    this.labels.delete(name);
    return Promise.resolve();
  }
}

const RUN = '0123456789abcdef';
const MARK = 'fedcba9876543210';
const WS = `asha-home1-run-${RUN}-workspace`;
const PK = `asha-home1-run-${RUN}-packages`;
/** What a create of a taken packages name throws. */
const TAKEN = `workspace volume ${PK} already existed (its asha.workspace label is not the one this creation drew); it is left for the reclaim`;
const LABELS = {
  'asha.home': 'home1',
  'asha.run': RUN,
  'asha.channel': 'general',
  'asha.team': 'coding_team',
  'asha.workspace': MARK,
};

function made(runtime = new FakeVolumes(), random = drawing(RUN, MARK)) {
  const logger = new RecordingLogger();
  return { runtime, logger, volumes: new WorkspaceVolumes({ runtime, logger, homeId: 'home1', random }) };
}

describe('WorkspaceVolumes (docs/plans/archive/coding-team.md R8, R32; A8, A32)', () => {
  it('creates the workspace and packages volumes, each labelled with the home and the run and read back, and logs workspace.created once (workspace)', async () => {
    const { runtime, logger, volumes } = made();
    const run = await volumes.create({ channel: 'general', team: 'coding_team' });
    expect(run).toEqual({ run: RUN, workspace: WS, packages: PK });
    expect(runtime.calls).toEqual([
      `create ${WS} ${JSON.stringify(LABELS)}`,
      `label ${WS} asha.workspace`,
      `create ${PK} ${JSON.stringify(LABELS)}`,
      `label ${PK} asha.workspace`,
    ]);
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'workspace.created',
        fields: { channel: 'general', team: 'coding_team', run: RUN, volumes: [WS, PK] },
      },
    ]);
  });

  it("refuses a volume whose name was taken (its label is not this creation's), removing only what it made, logged workspace.create_failed (workspace)", async () => {
    const runtime = new FakeVolumes();
    runtime.taken.set(PK, { 'asha.workspace': 'someone-elses' });
    const { logger, volumes } = made(runtime);
    await expect(volumes.create({ channel: 'general', team: 'coding_team' })).rejects.toThrow(TAKEN);
    expect(runtime.calls.slice(4)).toEqual([`rm ${WS}`]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'workspace.create_failed',
        fields: {
          channel: 'general',
          team: 'coding_team',
          run: RUN,
          made: [WS],
          cleanup: [],
          error: new Error(TAKEN),
        },
      },
    ]);
  });

  it('removes what it made when the second create fails, and rethrows naming the docker error (workspace)', async () => {
    const runtime = new FakeVolumes();
    runtime.failCreate.add(PK);
    const { logger, volumes } = made(runtime);
    await expect(volumes.create({ channel: 'general', team: 'coding_team' })).rejects.toThrow(
      `docker volume create ${PK} failed:\nno space`,
    );
    expect(runtime.calls.slice(3)).toEqual([`rm ${WS}`]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'workspace.create_failed',
        fields: {
          channel: 'general',
          team: 'coding_team',
          run: RUN,
          made: [WS],
          cleanup: [],
          error: new Error(`docker volume create ${PK} failed:\nno space`),
        },
      },
    ]);
    expect(volumes.runsOf('general')).toEqual([]);
  });

  it('logs the cleanup that failed beside the create error, which it still throws, and leaves the removal to the reclaim (workspace)', async () => {
    const runtime = new FakeVolumes();
    runtime.failCreate.add(PK);
    runtime.failRemove.add(WS);
    const { logger, volumes } = made(runtime);
    await expect(volumes.create({ channel: 'general', team: 'coding_team' })).rejects.toThrow(
      `docker volume create ${PK} failed:\nno space`,
    );
    expect(runtime.calls.slice(3)).toEqual([`rm ${WS}`]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'workspace.create_failed',
        fields: {
          channel: 'general',
          team: 'coding_team',
          run: RUN,
          made: [WS],
          cleanup: [`${WS}: docker volume rm ${WS} failed: in use`],
          error: new Error(`docker volume create ${PK} failed:\nno space`),
        },
      },
    ]);
    expect(volumes.runsOf('general')).toEqual([]);
  });

  it("removes a channel's runs' volumes when its team stops, logging workspace.removed once each; a second removal does nothing (workspace)", async () => {
    const runtime = new FakeVolumes();
    const second = '1111111111111111';
    const { logger, volumes } = made(runtime, drawing(RUN, MARK, second, MARK));
    await volumes.create({ channel: 'general', team: 'coding_team' });
    await volumes.create({ channel: 'other', team: 'coding_team' });
    runtime.calls.length = 0;
    logger.entries.length = 0;
    await volumes.removeChannel('general');
    await volumes.removeChannel('general');
    expect(runtime.calls).toEqual([`rm ${WS}`, `rm ${PK}`]);
    expect(logger.entries).toEqual([
      {
        level: 'info',
        event: 'workspace.removed',
        fields: { channel: 'general', team: 'coding_team', run: RUN, volumes: [WS, PK] },
      },
    ]);
    expect(volumes.runsOf('other')).toEqual([
      {
        run: second,
        workspace: `asha-home1-run-${second}-workspace`,
        packages: `asha-home1-run-${second}-packages`,
      },
    ]);
  });

  it('logs workspace.remove_failed naming the volume and goes on to the next when a removal fails, leaving it to the reclaim (workspace)', async () => {
    const runtime = new FakeVolumes();
    runtime.failRemove.add(WS);
    const { logger, volumes } = made(runtime);
    await volumes.create({ channel: 'general', team: 'coding_team' });
    logger.entries.length = 0;
    await volumes.removeChannel('general');
    expect(runtime.calls.slice(4)).toEqual([`rm ${WS}`, `rm ${PK}`]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'workspace.remove_failed',
        fields: {
          channel: 'general',
          team: 'coding_team',
          run: RUN,
          volume: WS,
          error: new Error(`docker volume rm ${WS} failed: in use`),
        },
      },
    ]);
  });

  it('names the packages volume when it is the removal that fails, and logs no workspace.removed for the run (workspace)', async () => {
    const runtime = new FakeVolumes();
    runtime.failRemove.add(PK);
    const { logger, volumes } = made(runtime);
    await volumes.create({ channel: 'general', team: 'coding_team' });
    logger.entries.length = 0;
    await volumes.removeRun('general', RUN);
    expect(runtime.calls.slice(4)).toEqual([`rm ${WS}`, `rm ${PK}`]);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'workspace.remove_failed',
        fields: {
          channel: 'general',
          team: 'coding_team',
          run: RUN,
          volume: PK,
          error: new Error(`docker volume rm ${PK} failed: in use`),
        },
      },
    ]);
    expect(volumes.runsOf('general')).toEqual([]);
  });

  it("removes one run alone (a launch that failed), leaving the channel's other runs (workspace)", async () => {
    const runtime = new FakeVolumes();
    const second = '2222222222222222';
    const { logger, volumes } = made(runtime, drawing(RUN, MARK, second, MARK));
    const first = await volumes.create({ channel: 'general', team: 'coding_team' });
    await volumes.create({ channel: 'general', team: 'coding_team' });
    runtime.calls.length = 0;
    logger.entries.length = 0;
    await volumes.removeRun('general', first.run);
    await volumes.removeRun('general', first.run);
    expect(runtime.calls).toEqual([`rm ${WS}`, `rm ${PK}`]);
    expect(volumes.runsOf('general').map((r) => r.run)).toEqual([second]);
    expect(logger.events()).toEqual(['workspace.removed']);
  });
});
