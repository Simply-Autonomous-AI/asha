// A team's workspace at launch (docs/plans/archive/coding-team.md R8, R9, R32; A8, A32): a team whose team.json declares
// `workspace` gets one workspace and one packages volume per launch, made before its first member starts; each member's
// container mounts the workspace at /repo in that member's mode beside /channel; the volumes go when the channel stops
// and when the launch fails; a team without the key mounts the channel alone. The supervisor runs against the fake
// Docker and the real state store.

import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { TeamLaunchFailed } from '../../src/daemon/agents/index.js';
import type { PackRoot } from '../../src/daemon/definitions/packs.js';
import { WorkspaceVolumes } from '../../src/daemon/workspace/volumes.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { present } from '../../src/shared/assert-present.js';
import { FILM_ALLOWANCE } from '../helpers/allowance.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import { drawing } from '../helpers/fakes.js';
import { harness, persistenceRoot, type Harness } from '../helpers/persistence.js';

const member = (id: string) => JSON.stringify({ ...FIXTURE_RECIPE, id, messageTimeoutMs: 120_000 });

/**
 * `coders` declares the workspace, a read-write lead and a read-only reader; `claimed` declares it beside an allowance,
 * which the launch claims for its channel before the volumes are made; `plain` declares none.
 */
const TEAMS = {
  'teams/coders/team.json': JSON.stringify({
    id: 'coders',
    description: 'Codes in a workspace.',
    entry: 'lead',
    workspace: { path: '/repo' },
    members: [
      { name: 'lead', recipe: 'lead.json', workspace: 'read-write' },
      { name: 'reader', recipe: 'reader.json', workspace: 'read-only' },
    ],
  }),
  'teams/coders/lead.json': member('lead'),
  'teams/coders/reader.json': member('reader'),
  'teams/claimed/team.json': JSON.stringify({
    id: 'claimed',
    description: 'Codes in a workspace under an allowance.',
    entry: 'lead',
    workspace: { path: '/repo' },
    allowance: FILM_ALLOWANCE,
    members: [{ name: 'lead', recipe: 'lead.json', workspace: 'read-write' }],
  }),
  'teams/claimed/lead.json': member('lead'),
  'teams/plain/team.json': JSON.stringify({
    id: 'plain',
    description: 'No workspace.',
    entry: 'lead',
    members: [{ name: 'lead', recipe: 'lead.json' }],
  }),
  'teams/plain/lead.json': member('lead'),
};

const RUN = '0123456789abcdef';
const WS = `asha-abcd1234-run-${RUN}-workspace`;
const PK = `asha-abcd1234-run-${RUN}-packages`;
const MARK = 'fedcba9876543210';
/** A second launch's run id. */
const RUN2 = '1111111111111111';
const WS2 = `asha-abcd1234-run-${RUN2}-workspace`;
/** Each launch's run id, then its creation's mark: 8 bytes each, as the volumes ask for them. */
const draws = (): ((bytes: number) => string) => drawing(RUN, MARK, RUN2, MARK);

let h: Harness;
afterEach(async () => {
  await h.supervisor.stopAll('the test is over');
});

async function withWorkspaces(): Promise<Harness> {
  return harness({
    root: await persistenceRoot(TEAMS),
    workspaces: (runtime, logger) => new WorkspaceVolumes({ runtime, logger, homeId: 'abcd1234', random: draws() }),
  });
}

const workspaceEvents = () =>
  h.logger.entries.filter((e) => e.event.startsWith('workspace.')).map((e) => [e.event, e.fields]);
const volumeCalls = () => h.runtime.calls.filter((c) => c.includes('-run-'));

describe("AgentSupervisor: a team's workspace volumes (coding-team R8, R9, R32; A8, A32)", { timeout: 30_000 }, () => {
  it("makes one workspace and one packages volume before the first member starts, mounts the workspace at /repo in each member's mode, and removes both at the channel's stop (workspace)", async () => {
    h = await withWorkspaces();
    await h.supervisor.launchTeam('coders', h.main, h.teamSink);
    expect(volumeCalls()).toEqual([
      `createVolume ${WS}`,
      `volumeLabel ${WS} asha.workspace`,
      `createVolume ${PK}`,
      `volumeLabel ${PK} asha.workspace`,
    ]);
    // Made before any container: the first start comes after the last volume call.
    const firstStart = h.runtime.calls.findIndex((c) => c.startsWith('start '));
    expect(firstStart).toBeGreaterThan(h.runtime.calls.indexOf(`volumeLabel ${PK} asha.workspace`));
    expect(h.runtime.starts.map((s) => s.workspace)).toEqual([
      { volume: WS, path: '/repo', readOnly: false },
      { volume: WS, path: '/repo', readOnly: true },
    ]);
    expect(h.runtime.volumes.get(WS)?.labels).toEqual({
      'asha.home': 'abcd1234',
      'asha.run': RUN,
      'asha.channel': 'main',
      'asha.team': 'coders',
      'asha.workspace': MARK,
    });
    // The repository routes see each member's run, which names the runs' folder (R3, Answered 29).
    expect(h.runtime.starts.map((s) => h.supervisor.repoAgent(s.env['ASHA_AGENT_TOKEN'] ?? '')?.run)).toEqual([
      RUN,
      RUN,
    ]);
    await h.supervisor.stopChannel('main', 'cli', () => undefined);
    expect(volumeCalls().slice(4)).toEqual([`removeVolume ${WS}`, `removeVolume ${PK}`]);
    expect(workspaceEvents()).toEqual([
      ['workspace.created', { channel: 'main', team: 'coders', run: RUN, volumes: [WS, PK] }],
      ['workspace.removed', { channel: 'main', team: 'coders', run: RUN, volumes: [WS, PK] }],
    ]);
  });

  it('mounts no workspace and makes no volume for a team that declares none (workspace)', async () => {
    h = await withWorkspaces();
    await h.supervisor.launchTeam('plain', h.main, h.teamSink);
    expect(h.runtime.starts.map((s) => s.workspace)).toEqual([undefined]);
    expect(volumeCalls()).toEqual([]);
    expect(workspaceEvents()).toEqual([]);
  });

  it("removes the launch's volumes when a member fails to come online and the team is rolled back (workspace)", async () => {
    h = await withWorkspaces();
    let starts = 0;
    const connect = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      starts += 1;
      if (starts === 2) {
        queueMicrotask(() => {
          h.runtime.exit(spec.name, 1);
        });
        return;
      }
      connect(spec);
    };
    const failed = await h.supervisor.launchTeam('coders', h.main, h.teamSink).catch((e: unknown) => e);
    const reader = present(h.runtime.starts[1], "the reader's start").name;
    const readerLog = join(h.home, 'logs', 'agents', `${reader}.log`);
    expect(failed).toBeInstanceOf(TeamLaunchFailed);
    expect((failed as TeamLaunchFailed).message).toBe(
      `team coders: member "reader" did not start: agent ${reader} did not come online: container exited with code 1 before coming online; its log: ${readerLog}`,
    );
    expect(volumeCalls().slice(4)).toEqual([`removeVolume ${WS}`, `removeVolume ${PK}`]);
    expect(workspaceEvents()).toEqual([
      ['workspace.created', { channel: 'main', team: 'coders', run: RUN, volumes: [WS, PK] }],
      ['workspace.removed', { channel: 'main', team: 'coders', run: RUN, volumes: [WS, PK] }],
    ]);
  });

  it("rejects the launch with the create's own error when the volumes cannot be made, starting no container and giving back the allowance it claimed, and launches again once they can (workspace)", async () => {
    h = await withWorkspaces();
    const [allow, disallow] = [vi.spyOn(h.files, 'allow'), vi.spyOn(h.files, 'disallow')];
    const error = new Error('docker volume create failed:\nno space');
    h.runtime.failSpace.volumeCreate = error;
    await expect(h.supervisor.launchTeam('claimed', h.main, h.teamSink)).rejects.toBe(error);
    expect(h.runtime.starts).toEqual([]);
    expect(h.runtime.calls.some((c) => c.startsWith('start '))).toBe(false);
    // Nothing was made, so nothing is removed; the failure is logged once, naming the run and what was made.
    expect(volumeCalls()).toEqual([`createVolume ${WS}`]);
    expect(workspaceEvents()).toEqual([
      ['workspace.create_failed', { channel: 'main', team: 'claimed', run: RUN, made: [], cleanup: [], error }],
    ]);
    // The channel's one claim of the allowance, made before the volumes, is given back with the launch.
    expect([allow.mock.calls, disallow.mock.calls]).toEqual([[['main']], [['main']]]);
    // The channel is as before: the same team launches onto it once the volumes can be made, with the next run's.
    delete h.runtime.failSpace.volumeCreate;
    await h.supervisor.launchTeam('claimed', h.main, h.teamSink);
    expect(h.runtime.starts.map((s) => s.workspace)).toEqual([{ volume: WS2, path: '/repo', readOnly: false }]);
    expect([allow.mock.calls, disallow.mock.calls]).toEqual([[['main'], ['main']], [['main']]]);
  });

  it('refuses the launch of a team that declares a workspace when the daemon has no workspace volumes wired, before any container (workspace)', async () => {
    h = await harness({ root: await persistenceRoot(TEAMS) });
    const failed = await h.supervisor.launchTeam('coders', h.main, h.teamSink).catch((e: unknown) => e);
    expect((failed as Error).message).toBe(
      'team coders declares a workspace (docs/plans/archive/coding-team.md R8), but this daemon has no workspace volumes: it cannot launch',
    );
    expect(h.runtime.starts).toEqual([]);
  });
});

// R36's place and R8's stop (A33's supervisor half): the install route finds, from the asking member's container, the
// director's image, the run's two volumes and the team's pack's hosts (R35); a channel's stop, and a launch that
// fails, stop each run's install before its volumes are removed.
describe("a workspace team's install: its place and its stop (coding-team R8, R35, R36)", { timeout: 30_000 }, () => {
  const REGISTRIES = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];
  /** `packed`, a pack of `coders`' shape listing the three registries. */
  const PACKED = {
    'modules/packed/team.json': JSON.stringify({
      id: 'packed',
      description: 'Codes in a workspace, from a pack.',
      entry: 'lead',
      workspace: { path: '/repo' },
      members: [{ name: 'lead', recipe: 'lead.json', workspace: 'read-write' }],
    }),
    'modules/packed/lead.json': member('lead'),
  };
  const pack = (root: string): PackRoot => ({
    id: 'packed',
    dir: join(root, 'modules', 'packed'),
    manifest: parseModuleManifest(
      {
        id: 'packed',
        kind: 'TeamPack',
        version: '0.1.0',
        files: { 'team.json': '0'.repeat(64) },
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
        hosts: REGISTRIES,
        secrets: [],
        cost: { model: 'local' },
        python: [],
        commands: [],
      },
      'module.json',
      'packed',
    ),
  });
  /** Each install stop asked, in order, beside the runtime's calls so their order shows. */
  const stopping = (into: string[]) => ({
    stop: (run: string) => {
      into.push(`installs.stop ${run}`);
      return Promise.resolve();
    },
  });

  it("names the director's image, the run's workspace and packages volumes and the pack's hosts for a member's container", async () => {
    const root = await persistenceRoot({ ...TEAMS, ...PACKED });
    h = await harness({
      root,
      packs: [pack(root)],
      workspaces: (runtime, logger) => new WorkspaceVolumes({ runtime, logger, homeId: 'abcd1234', random: draws() }),
    });
    await h.supervisor.launchTeam('packed', h.main, h.teamSink);
    const [lead] = h.runtime.starts;
    const started = present(lead, "the lead's start");
    expect(h.supervisor.installPlace(started.name)).toEqual({
      image: started.image,
      workspace: WS,
      packages: PK,
      hosts: REGISTRIES,
    });
  });

  it('names no host for a team that is no pack, and refuses a container of no workspace team or none live', async () => {
    h = await withWorkspaces();
    await h.supervisor.launchTeam('coders', h.main, h.teamSink);
    const lead = present(h.runtime.starts[0], "the lead's start").name;
    expect(h.supervisor.installPlace(lead).hosts).toEqual([]);
    await h.supervisor.launchTeam('plain', h.main, h.teamSink);
    const plain = present(h.runtime.starts[2], "plain's lead's start").name;
    expect(() => h.supervisor.installPlace(plain)).toThrow(
      `${plain} is no workspace team's member, so its run has no install place`,
    );
    expect(() => h.supervisor.installPlace('asha-gone')).toThrow(
      "asha-gone is no workspace team's member, so its run has no install place",
    );
  });

  it("stops the run's install before its volumes are removed, at the channel's stop", async () => {
    const order: string[] = [];
    h = await harness({
      root: await persistenceRoot(TEAMS),
      workspaces: (runtime, logger) => new WorkspaceVolumes({ runtime, logger, homeId: 'abcd1234', random: draws() }),
      installs: stopping(order),
    });
    await h.supervisor.launchTeam('coders', h.main, h.teamSink);
    const removeVolume = h.runtime.removeVolume.bind(h.runtime);
    h.runtime.removeVolume = (name: string) => {
      if (name.includes('-run-')) order.push(`removeVolume ${name}`);
      return removeVolume(name);
    };
    await h.supervisor.stopChannel('main', 'cli', () => undefined);
    expect(order).toEqual([`installs.stop ${RUN}`, `removeVolume ${WS}`, `removeVolume ${PK}`]);
  });

  // A8's run whose delivery times out: the channels stop the member that held it (onDeliveryTimeout → stopHandle,
  // daemon-start.test.ts "the channels' delivery timeout"); the run's volumes stay for inspection while the channel
  // stands, and go, after the install's stop, when the channel stops (Answered 29).
  it("keeps the run's volumes when a member is stopped for holding a delivery past its bound, and removes them, after the install's stop, at the channel's stop (workspace)", async () => {
    const order: string[] = [];
    h = await harness({
      root: await persistenceRoot(TEAMS),
      workspaces: (runtime, logger) => new WorkspaceVolumes({ runtime, logger, homeId: 'abcd1234', random: draws() }),
      installs: stopping(order),
    });
    await h.supervisor.launchTeam('coders', h.main, h.teamSink);
    const removeVolume = h.runtime.removeVolume.bind(h.runtime);
    h.runtime.removeVolume = (name: string) => {
      if (name.includes('-run-')) order.push(`removeVolume ${name}`);
      return removeVolume(name);
    };
    await h.supervisor.stopHandle('main', 'lead-1', 'held a delivery past its bound');
    expect(h.runtime.stopRecords.map((r) => [r.name, r.mode])).toEqual([[h.container(0), 'kill']]);
    expect(order).toEqual([]);
    expect([...h.runtime.volumes.keys()].filter((v) => v.includes('-run-'))).toEqual([WS, PK]);
    await h.supervisor.stopChannel('main', 'cli', () => undefined);
    expect(order).toEqual([`installs.stop ${RUN}`, `removeVolume ${WS}`, `removeVolume ${PK}`]);
    expect([...h.runtime.volumes.keys()].filter((v) => v.includes('-run-'))).toEqual([]);
  });

  it("stops the run's install before its volumes are removed, when the launch fails", async () => {
    const order: string[] = [];
    h = await harness({
      root: await persistenceRoot(TEAMS),
      workspaces: (runtime, logger) => new WorkspaceVolumes({ runtime, logger, homeId: 'abcd1234', random: draws() }),
      installs: stopping(order),
    });
    let starts = 0;
    const connect = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      starts += 1;
      if (starts === 2) {
        queueMicrotask(() => {
          h.runtime.exit(spec.name, 1);
        });
        return;
      }
      connect(spec);
    };
    const removeVolume = h.runtime.removeVolume.bind(h.runtime);
    h.runtime.removeVolume = (name: string) => {
      if (name.includes('-run-')) order.push(`removeVolume ${name}`);
      return removeVolume(name);
    };
    await expect(h.supervisor.launchTeam('coders', h.main, h.teamSink)).rejects.toBeInstanceOf(TeamLaunchFailed);
    expect(order).toEqual([`installs.stop ${RUN}`, `removeVolume ${WS}`, `removeVolume ${PK}`]);
  });
});

// R11, R34 at launch (A11's launch half, A14's container half): a member on a `"workspace": true` image launches only
// in a team that declares a workspace, its container given its recipe's memberTask memory and CPUs as coding-agent
// R13's folder limits; in a team with none, or launched alone, it is refused before any container starts.
describe("a workspace image's member at launch (coding-team R11, R34)", { timeout: 30_000 }, () => {
  const TASK = { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4, cpus: 2 };
  const CODER = JSON.stringify({
    ...FIXTURE_RECIPE,
    id: 'coder',
    image: 'member-image',
    messageTimeoutMs: 630_000,
    memberTask: TASK,
  });
  const MEMBER_IMAGE = {
    'images/member-image/Dockerfile': 'FROM scratch\n',
    'images/member-image/image.json': JSON.stringify({
      tools: [],
      workspace: true,
      loopTools: [{ name: 'read', class: 'files' }],
    }),
    'images/member-image/opencode.json': '{}\n',
    'dist/images/member-image/src/main.js': '// agent\n',
    'teams/workers/team.json': JSON.stringify({
      id: 'workers',
      description: 'A lead and a coder in a workspace.',
      entry: 'lead',
      workspace: { path: '/repo' },
      members: [
        { name: 'lead', recipe: 'lead.json', workspace: 'read-write' },
        { name: 'coder', recipe: 'coder.json', workspace: 'read-write' },
      ],
    }),
    'teams/workers/lead.json': member('lead'),
    'teams/workers/coder.json': CODER,
    'teams/loose/team.json': JSON.stringify({
      id: 'loose',
      description: 'A coder with no workspace.',
      entry: 'coder',
      members: [{ name: 'coder', recipe: 'coder.json' }],
    }),
    'teams/loose/coder.json': CODER,
    'recipes/coder.json': CODER,
  };
  const withMembers = async (vm?: { readonly memoryGiB: number; readonly cpus: number }): Promise<Harness> =>
    harness({
      root: await persistenceRoot({ ...TEAMS, ...MEMBER_IMAGE }),
      workspaces: (runtime, logger) => new WorkspaceVolumes({ runtime, logger, homeId: 'abcd1234', random: draws() }),
      ...(vm === undefined ? {} : { vm }),
    });

  it("starts the member's container with memberTask's memory and CPUs and the workspace in its mode, the lead with neither limit", async () => {
    h = await withMembers();
    await h.supervisor.launchTeam('workers', h.main, h.teamSink);
    expect(h.runtime.starts.map((s) => [s.folder, s.workspace])).toEqual([
      [undefined, { volume: WS, path: '/repo', readOnly: false }],
      [
        { memoryGiB: 4, cpus: 2 },
        { volume: WS, path: '/repo', readOnly: false },
      ],
    ]);
  });

  it.each([
    ['memory', { memoryGiB: 3, cpus: 4 }, "over the colima VM's 3 GiB and 4 CPUs"],
    ['CPUs', { memoryGiB: 8, cpus: 1 }, "over the colima VM's 8 GiB and 1 CPUs"],
  ])(
    "refuses a team whose member's memberTask asks for more %s than the VM has, naming memberTask and the VM, before any container starts (R34)",
    async (_resource, vm, over) => {
      h = await withMembers(vm);
      const failed = await h.supervisor.launchTeam('workers', h.main, h.teamSink).catch((e: unknown) => e);
      expect(failed).toBeInstanceOf(TeamLaunchFailed);
      expect(((failed as TeamLaunchFailed).cause as Error).message).toBe(
        `${join(h.root, 'teams', 'workers', 'coder.json')}: memberTask asks for memoryGiB 4 and cpus 2, ${over} (docs/plans/archive/coding-team.md R34)`,
      );
      expect(h.runtime.starts).toEqual([]);
      expect(h.runtime.calls.some((c) => c.startsWith('start '))).toBe(false);
    },
  );

  it("starts a team whose member's memberTask asks for exactly the VM's memory and CPUs (R34)", async () => {
    h = await withMembers({ memoryGiB: 4, cpus: 2 });
    await h.supervisor.launchTeam('workers', h.main, h.teamSink);
    expect(h.runtime.starts.map((s) => s.folder)).toEqual([undefined, { memoryGiB: 4, cpus: 2 }]);
  });

  it('refuses the member in a team that declares no workspace, naming its image, before any container starts', async () => {
    h = await withMembers();
    const failed = await h.supervisor.launchTeam('loose', h.main, h.teamSink).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(TeamLaunchFailed);
    expect(((failed as TeamLaunchFailed).cause as Error).message).toBe(
      `${join(h.root, 'teams', 'loose', 'coder.json')}: its image "member-image" says "workspace": true, so it runs only as a member of a team that declares workspace, and this launch is not one (docs/plans/archive/coding-team.md R11)`,
    );
    expect(h.runtime.starts).toEqual([]);
  });

  it('refuses the recipe launched alone, before any container starts', async () => {
    h = await withMembers();
    await expect(h.supervisor.ensureOnline('coder', h.main, h.sink)).rejects.toThrow(
      `${join(h.root, 'recipes', 'coder.json')}: its image "member-image" says "workspace": true, so it runs only as a member of a team that declares workspace, and this launch is not one (docs/plans/archive/coding-team.md R11)`,
    );
    expect(h.runtime.starts).toEqual([]);
  });
});
