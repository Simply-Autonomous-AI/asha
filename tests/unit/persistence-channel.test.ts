// A persisted channel and a team's persisted members (docs/plans/archive/agent-persistence.md R6, R7, R8, R9 (e), R14; A6,
// A8 test 6's team case, A12): the board resumed with its ids and a new session, `state.channel_full` once, a team
// onto an online channel persisting something else refused, a relaunched team getting its handles back, a
// member's re-sends held until the team is whole and one conversation per original message across members, and
// a channel saved while an agent that keeps memory was online marked tainted, which a cloud-granted launch is
// refused onto, and R6's notice at a channel's first failed save in a run, whichever asset failed. One case runs on
// the real disk, its timers fake: the board resumed after a restart, whose kim restores a promoted checkpoint, reading
// the stored tars with createReadStream outside the StateFs seam. Every other harness case runs on an in-memory store
// under fake timers (`memoryHarness`) — a restart's second daemon on the first's store, its members restoring no tar
// (none acknowledged before the restart) — waiting on the event it needs or on one turn of fake time (`flush`). No
// startup, delivery or checkpoint bound runs on the real clock: a launch held in progress cannot time out under a
// loaded machine.

import type { FileSpaces, SnapshotPlan } from '../../src/daemon/files/index.js';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentStartFailed,
  MemoryEgressForbidden,
  PersistMismatch,
  TeamLaunchFailed,
  classify,
  egressRefusal,
} from '../../src/daemon/agents/index.js';
import { parseRecipe, type Definitions } from '../../src/daemon/definitions/index.js';
import { isCloudGrantedRecipe, TURN_OVERHEAD_MS } from '../../src/daemon/modules/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { parseModuleManifest } from '../../src/shared/modules.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import {
  cloudToolManifest,
  installedModule,
  providerManifest,
  storeSecrets,
  toolModuleManifest,
} from '../helpers/modules.js';
import { BLACKBOARD_MAX_ENTRIES } from '../../src/shared/protocol.js';
import { PersistedChannel, fullStopDeadlines, savedBoard } from '../../src/daemon/agents/persisted.js';
import { StateStore, StateStoreCorrupt, TAR_BLOCK, type ChannelPointer } from '../../src/daemon/state/index.js';
import { RecordingLogger, RecordingRunModels } from '../helpers/fakes.js';
import { KEEPER, DISK_LOAD_TIMEOUT_MS } from '../helpers/persistence.js';
import { harness, persistenceRoot, until, type Harness, type HarnessOptions } from '../helpers/persistence.js';
import { MemoryStateFs } from '../helpers/state-fakes.js';

// Real writes and fsyncs: the timeout of disk load (tests/helpers/persistence.ts).
vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

/** The clock of the in-memory cases: every board entry they post, and every generation they promote, carries this time. */
const NOW = '2026-10-22T12:00:00.000Z';

/** The folders an in-memory store holds once main's only generation is discarded: main's folder and each above it. */
const STATE_DIRS = ['/', '/asha', '/asha/state', '/asha/state/channels', '/asha/state/channels/main'];

/** A saved /memory or /workspace that holds nothing: its folder's header block and the two end-of-archive blocks. */
const EMPTY_ASSET_TAR_BYTES = 3 * 512;

/** The sha256 of an empty board's record, `{"session":1,"entries":[]}` and a newline (shasum -a 256). */
const EMPTY_BOARD_SHA256 = 'a63392ce1d6fd14f5b6b9f53bc980ccc7b4f987da5cf7b36c0b82ec32a8ba268';

afterEach(() => {
  vi.useRealTimers();
});

/**
 * A harness on an in-memory state store (`fs`, to read back what it holds) under fake timers, its clock at NOW: every
 * write of the store resolves in a microtask, so what a delivery or an ack sets off has finished by the next `flush`.
 */
async function memoryHarness(options: HarnessOptions = {}): Promise<Harness & { readonly fs: MemoryStateFs }> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const fs = new MemoryStateFs();
  return { ...(await harness({ fs, clock: () => new Date(NOW), ...options })), fs };
}

/** Runs every microtask, and every timer due now, of fake time: the in-memory store's writes and the fake agents' connects. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** The promotions of main's channel checkpoint logged so far. */
function channelPromotions(h: Harness): number {
  return h.logger.entries.filter((e) => e.event === 'state.promoted' && e.fields['identity'] === 'main').length;
}

/** The `n`-th delivery to `container`. */
function delivery(h: Harness, container: string, n: number) {
  return present(
    present(h.inbox.get(container), `inbox for ${container}`)[n],
    `inbox for ${container}, entry ${String(n)}`,
  );
}

/** Acks a delivery and waits, on the real disk, for the channel's checkpoint that follows every ack on it. */
async function ackAndBoard(h: Harness, container: string, n: number): Promise<void> {
  const before = channelPromotions(h);
  h.ack(container, delivery(h, container, n));
  await until(() => {
    expect(channelPromotions(h)).toBeGreaterThan(before);
  });
}

/** Acks a delivery on an in-memory harness: the channel's checkpoint that follows it is promoted by the next flush, once. */
async function ackAndCheckpoint(h: Harness, container: string, n: number): Promise<void> {
  const before = channelPromotions(h);
  h.ack(container, delivery(h, container, n));
  await flush();
  expect(channelPromotions(h)).toBe(before + 1);
}

/** Each container started, by name without the six random hex digits that end it (`asha-main-kim`). */
function started(h: Harness): string[] {
  return h.runtime.starts.map((s) => s.name.replace(/-[0-9a-f]{6}$/, ''));
}

/** Every runtime call from the `from`-th on, each agent's container named as started() names it (`asha-main-kim`). */
function runtimeCalls(h: Harness, from = 0): string[] {
  return h.runtime.calls.slice(from).map((c) => c.replace(/\b(asha-main-[a-z]+)-[0-9a-f]{6}\b/g, '$1'));
}

/** The image tag the first container started for `recipe` on main ran: the holder of a space it made has the same. */
function tagOf(h: Harness, recipe: string): string {
  return present(
    h.runtime.starts.find((s) => s.name.startsWith(`asha-main-${recipe}-`)),
    `the start of ${recipe}`,
  ).image;
}

/** main's file space in the harness's run (agent-files R10): its volume, its holder `<volume>-files`. */
const SPACE = 'asha-abcd1234-0123abcd-main';

/** The runtime calls of a launch that makes main's file space from `image`: created, labelled, its holder made, its root set and read. */
function spaceMade(image: string): string[] {
  return [
    `createVolume ${SPACE}`,
    `volumeLabel ${SPACE} asha.space`,
    `createHolder ${SPACE}-files ${image} ${SPACE}`,
    `copyIn ${SPACE}-files`,
    `copyIn ${SPACE}-files input ended, end blocks present`,
    `copyIn ${SPACE}-files exit 0`,
    `copyOut ${SPACE}-files /channel`,
  ];
}

/** The runtime calls of a channel's stop that removes its file space. */
const SPACE_REMOVED = [`removeContainer ${SPACE}-files`, `removeVolume ${SPACE}`];

/** What each start reports as its phases, the fakes answering: the runtime ready, tiny-model cached and served, `image` built. */
function phases(image = 'keeper-image'): string[] {
  return [
    'phase container_runtime ready',
    'phase model tiny-model cached',
    'phase model_server tiny-model serving',
    `phase image asha-image-${image} built`,
  ];
}

/** What a team member's start tells its client: named, its phases, online, launched (its image keeper-image unless given). */
function memberTold(name: string, handle: string, image?: string): string[] {
  return [`member ${name} ${name}`, ...phases(image), `announced ${handle}`, `launched ${handle}`];
}

/** What a team's launch tells its client as it comes online whole: each member's start, [name, handle], then the team. */
function teamTold(...members: readonly (readonly [string, string, string?])[]): string[] {
  return [
    ...members.flatMap(([name, handle, image]) => memberTold(name, handle, image)),
    `team launched ${members.map(([, handle]) => handle).join(' ')}`,
  ];
}

/** What a solo launch tells its client as it comes online: its phases, then its announcement. */
function soloTold(handle: string, image?: string): string[] {
  return [...phases(image), `announced ${handle}`];
}

/**
 * Everything the supervisor asked of the model store, the model server and fetch: each start stages and serves its
 * recipe's model, `models` here; no call leases, holds, unloads or stops a model, and nothing is fetched.
 */
function modelCalls(h: Harness): Record<string, unknown> {
  return {
    ensured: h.store.ensured,
    served: h.modelServer.served,
    leased: h.modelServer.leased,
    holds: h.modelServer.holds,
    unloaded: h.modelServer.unloadCalls,
    stoppedIdle: h.modelServer.stoppedIdle,
    stopped: h.modelServer.stopped,
    reclaimed: h.modelServer.reclaimed,
    fetched: h.fetch.requests,
  };
}

/** modelCalls' value when the starts staged and served `models`, in order, and nothing else was asked. */
function servedOnly(...models: string[]): Record<string, unknown> {
  return {
    ensured: models,
    served: models,
    leased: [],
    holds: [],
    unloaded: [],
    stoppedIdle: [],
    stopped: 0,
    reclaimed: 0,
    fetched: [],
  };
}

/** A refused team launch's error whole: its team, member, members left online and message, and its cause. */
function refusal(error: unknown): unknown[] {
  const e = error as TeamLaunchFailed;
  return [e instanceof TeamLaunchFailed, e.team, e.member, e.stillOnline, e.message, e.cause];
}

/** Every record `h`'s logger wrote above info, whole: its warnings and errors. */
function failures(h: Harness): unknown[] {
  return h.logger.entries.filter((e) => e.level !== 'info');
}

/** Settles once `h`'s logger records the info entry `event`, from now on. */
function loggedInfo(h: Harness, event: string): Promise<void> {
  return new Promise((resolve) => {
    const info = h.logger.info.bind(h.logger);
    vi.spyOn(h.logger, 'info').mockImplementation((e, fields) => {
      info(e, fields);
      if (e === event) resolve();
    });
  });
}

describe("a team's persisted board (R14; A12)", () => {
  it('is resumed after a restart: its entries keep their ids, the next id continues, and every new entry carries the next session', async () => {
    const before = '2026-09-28T01:00:00.000Z';
    const after = '2026-09-29T01:00:00.000Z';
    // On the real disk, its timers fake: no startup or delivery bound can expire while the disk is slow.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const first = await harness({ daemonStartedAt: '2026-09-28T00:00:00.000Z', clock: () => new Date(before) });
    await first.supervisor.launchTeam('solo', first.main, first.teamSink);
    const c = first.container();
    const token = present(first.tokens.get(c), `token for ${c}`);
    const firstNote = { id: 1, author: 'kim-1', ts: before, text: 'first note', session: 1 };
    const secondNote = { id: 2, author: 'kim-1', ts: before, text: 'second note', session: 1 };
    expect(first.supervisor.blackboardPost(token, 'first note')).toEqual({ ok: true, entry: firstNote });
    expect(first.supervisor.blackboardPost(token, 'second note')).toEqual({ ok: true, entry: secondNote });
    first.input('go', 'ivy', 'kim-1');
    await until(() => {
      expect(first.inbox.get(c)).toHaveLength(1);
    });
    await ackAndBoard(first, c, 0);
    // kim's own checkpoint, which the ack began beside the channel's, is promoted too before the restart reads it.
    await until(() => {
      expect(
        first.logger.entries
          .filter((e) => e.event === 'state.promoted')
          .map((e) => String(e.fields['identity']))
          .sort(byCodeUnit),
      ).toEqual(['main', 'main/solo/kim']);
    });
    // kim keeps memory, so a channel checkpoint while it is online is tainted (R7); the board's record is its two
    // entries, `{"session":1,"entries":[firstNote,secondNote]}` and a newline: 207 bytes.
    expect(await first.state.readChannelPointer('main')).toEqual({
      kind: 'channel',
      generation: 1,
      savedAt: before,
      team: 'solo',
      assets: {
        board: { bytes: 207, files: 2, sha256: 'e53609bcb418b85a917b0e755a10985ecf94ae2f7e0a4f25dc31f2f10a668239' },
      },
      lastDelivery: null,
      memoryTainted: true,
    });
    // The restart: a new daemon, minting other ids, the team relaunched on a fresh channel.
    const h = await harness({
      root: first.root,
      home: first.home,
      daemonStartedAt: '2026-09-29T00:00:00.000Z',
      clock: () => new Date(after),
      idPrefix: 'run2-',
    });
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    const hc = h.container();
    const t = present(h.tokens.get(hc), `token for ${hc}`);
    expect(h.supervisor.blackboardRead(t, 0)).toEqual({ entries: [firstNote, secondNote], more: false });
    const thirdNote = { id: 3, author: 'kim-1', ts: after, text: 'after the restart', session: 2 };
    expect(h.supervisor.blackboardPost(t, 'after the restart')).toEqual({ ok: true, entry: thirdNote });
    // The control API's read of the board (docs/plans/archive/patterns-phase-4.md R3): the resumed board as it stands.
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({
      entries: [firstNote, secondNote, thirdNote],
      more: false,
    });
    // The same handle as before, and the welcome names it as its previous one and when it was saved (R8).
    expect([first.reports, h.reports]).toEqual([
      teamTold(['kim', 'kim-1']),
      [
        'member kim kim',
        ...phases(),
        `announced kim-1 resumed ${before} kim-1`,
        'launched kim-1',
        'team launched kim-1',
      ],
    ]);
    // Each run made main's space and started kim; the first run's ack checkpointed kim's two assets, copied out of its
    // container, and the restart restored them into kim's next one, which its start's own archive carries.
    expect([runtimeCalls(first), runtimeCalls(h)]).toEqual([
      [
        'ensureReady 4321',
        ...spaceMade(tagOf(first, 'kim')),
        'start asha-main-kim',
        'copyOut asha-main-kim /memory',
        'copyOut asha-main-kim /workspace',
      ],
      ['ensureReady 4321', ...spaceMade(tagOf(h, 'kim')), 'start asha-main-kim'],
    ]);
    expect([failures(first), failures(h)]).toEqual([[], []]);
    expect([modelCalls(first), modelCalls(h)]).toEqual([servedOnly('tiny-model'), servedOnly('tiny-model')]);
  });

  it("logs state.channel_full once per channel per run when the board's bound is reached, with the reset command", async () => {
    const h = await memoryHarness();
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    const hc = h.container();
    const token = present(h.tokens.get(hc), `token for ${hc}`);
    for (let i = 0; i < BLACKBOARD_MAX_ENTRIES; i += 1) h.supervisor.blackboardPost(token, `n${String(i)}`);
    expect(h.supervisor.blackboardPost(token, 'over')).toEqual({ ok: false, reason: 'blackboard_full' });
    expect(h.supervisor.blackboardPost(token, 'over again')).toEqual({ ok: false, reason: 'blackboard_full' });
    // The one record above info, a warning: no error, and no second warning for the second post refused.
    expect(failures(h)).toEqual([
      {
        level: 'warn',
        event: 'state.channel_full',
        fields: { channel: 'main', asset: 'board', reset: 'asha --reset-state channel=main' },
      },
    ]);
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    // The posts reach no container: the runtime saw solo's launch alone.
    expect(runtimeCalls(h)).toEqual(['ensureReady 4321', ...spaceMade(tagOf(h, 'kim')), 'start asha-main-kim']);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it("refuses a team onto an online channel whose persisted assets differ from the team's: persist_mismatch, naming both", async () => {
    const h = await memoryHarness();
    await h.supervisor.launchTeam('plain', h.main, h.teamSink);
    const callsBefore = h.runtime.calls.length;
    const error = await h.supervisor.launchTeam('solo', h.main, h.teamSink).catch((e: unknown) => e);
    // The team's first member is named: the mismatch is the team's, found before any member starts.
    expect(refusal(error)).toEqual([
      true,
      'solo',
      'kim',
      [],
      'team solo: member "kim" did not start: channel main is online persisting [], and team solo persists [board]; stop it first (asha --stop)',
      new PersistMismatch('main', [], 'solo', ['board']),
    ]);
    expect(started(h)).toEqual(['asha-main-pat']);
    // Refused before anything ran: no runtime call, nothing stopped, nothing told its client, nothing logged above
    // info, no model asked for.
    expect(h.runtime.calls.slice(callsBefore)).toEqual([]);
    expect(h.runtime.stops).toEqual([]);
    expect(h.reports).toEqual(teamTold(['pat', 'pat-1', 'greeter-image']));
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('accepts a team whose persist names the same assets in another order (R14 compares sets; the s1 review R1-DESIGN-009)', async () => {
    const h = await memoryHarness({
      root: await persistenceRoot({
        'teams/flip/team.json': JSON.stringify({
          id: 'flip',
          description: 'Same assets, team.json lists them in the other order.',
          persist: ['files', 'board'],
          entry: 'fay',
          members: [{ name: 'fay', recipe: 'fay.json' }],
        }),
        'teams/flip/fay.json': JSON.stringify({ ...KEEPER, id: 'fay', persist: ['workspace'] }),
        'teams/kept/team.json': JSON.stringify({
          id: 'kept',
          description: 'The same assets in team.json order.',
          persist: ['board', 'files'],
          entry: 'kay',
          members: [{ name: 'kay', recipe: 'kay.json' }],
        }),
        'teams/kept/kay.json': JSON.stringify({ ...KEEPER, id: 'kay', persist: ['workspace'] }),
      }),
    });
    // flip goes first and publishes [files, board]; the same assets in team.json's other order join it.
    await h.supervisor.launchTeam('flip', h.main, h.teamSink);
    const joined = await h.supervisor.launchTeam('kept', h.main, h.teamSink);
    expect(joined.map((r) => r.handle)).toEqual(['kay-1']);
    expect(started(h)).toEqual(['asha-main-fay', 'asha-main-kay']);
    expect(h.runtime.stops).toEqual([]);
    expect(h.reports).toEqual([...teamTold(['fay', 'fay-1']), ...teamTold(['kay', 'kay-1'])]);
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model'));
  });

  it('refuses a second team launched while a first is still coming online: no R14 bypass, nothing replaced or dropped (the s1 review R1-DESIGN-002)', async () => {
    const h = await memoryHarness();
    // The solo team's kim starts but its connection is held back: its launch waits for its announcement,
    // which the test releases only after the second team has been refused.
    const connection = holdFirstConnection(h);
    const firstLaunch = h.supervisor.launchTeam('solo', h.main, h.teamSink);
    await connection.reached;
    // While kim's launch is in flight, plain's pat targets the same channel: it must see the channel occupied
    // (the launch in progress), not nobody's — otherwise R14's mismatch check is skipped and a persist-[]
    // team deletes the first team's published persistence (the failure the old `online()`-only count let through).
    const callsBefore = h.runtime.calls.length;
    const pointerBefore = await h.state.readChannelPointer('main');
    const boardBefore = h.supervisor.channelBlackboard(h.main, 0);
    const error = await h.supervisor.launchTeam('plain', h.main, h.teamSink).catch((e: unknown) => e);
    const mismatch = [
      true,
      'plain',
      'pat',
      [],
      'team plain: member "pat" did not start: channel main is online persisting [board], and team plain persists []; stop it first (asha --stop)',
      new PersistMismatch('main', ['board'], 'plain', []),
    ];
    expect(refusal(error)).toEqual(mismatch);
    expect(started(h)).toEqual(['asha-main-kim']);
    // Nothing replaced or dropped by the refusal: no runtime call, nothing stopped, and the channel's saved pointer
    // (none yet: nothing has been checkpointed) and its board as they were.
    expect(h.runtime.calls.slice(callsBefore)).toEqual([]);
    expect(h.runtime.stops).toEqual([]);
    expect([pointerBefore, await h.state.readChannelPointer('main')]).toEqual([undefined, undefined]);
    expect([boardBefore, h.supervisor.channelBlackboard(h.main, 0)]).toEqual([
      { entries: [], more: false },
      { entries: [], more: false },
    ]);
    // The first team is untouched: kim comes online, the channel still persists the board (plain is refused again,
    // naming it), and the channel's checkpoint after her ack is solo's — what a persist-[] take-over would have dropped.
    connection.release();
    expect((await firstLaunch).map((a) => a.handle)).toEqual(['kim-1']);
    const again = await h.supervisor.launchTeam('plain', h.main, h.teamSink).catch((e: unknown) => e);
    expect(refusal(again)).toEqual(mismatch);
    expect(started(h)).toEqual(['asha-main-kim']);
    h.input('go', 'ivy', 'kim-1');
    await flush();
    expect(h.inbox.get(h.container())).toHaveLength(1);
    await ackAndCheckpoint(h, h.container(), 0);
    expect(await h.state.readChannelPointer('main')).toEqual({
      kind: 'channel',
      generation: 1,
      savedAt: NOW,
      team: 'solo',
      assets: { board: { bytes: 27, files: 0, sha256: EMPTY_BOARD_SHA256 } },
      lastDelivery: null,
      memoryTainted: true,
    });
    expect(h.runtime.stops).toEqual([]);
    // solo's client told of kim alone, and the team once; plain's two refusals told nothing.
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('the mirror: a board-keeping team launched while a persist-[] team is still coming online is refused, as it would be once that team is online (the s1 review R1-DESIGN-002)', async () => {
    const h = await memoryHarness();
    const connection = holdFirstConnection(h);
    const firstLaunch = h.supervisor.launchTeam('plain', h.main, h.teamSink);
    await connection.reached;
    // The old code counted only announced records: pat's channel looked like nobody's, so solo's board launch
    // skipped R14's mismatch check and began restoring a saved board under a launch still in flight.
    const callsBefore = h.runtime.calls.length;
    const error = await h.supervisor.launchTeam('solo', h.main, h.teamSink).catch((e: unknown) => e);
    expect(refusal(error)).toEqual([
      true,
      'solo',
      'kim',
      [],
      'team solo: member "kim" did not start: channel main is online persisting [], and team solo persists [board]; stop it first (asha --stop)',
      new PersistMismatch('main', [], 'solo', ['board']),
    ]);
    expect(started(h)).toEqual(['asha-main-pat']);
    expect(h.runtime.calls.slice(callsBefore)).toEqual([]);
    connection.release();
    expect((await firstLaunch).map((a) => a.handle)).toEqual(['pat-1']);
    expect(h.runtime.stops).toEqual([]);
    // plain's client told of pat and the team; solo's refusal told nothing.
    expect(h.reports).toEqual(teamTold(['pat', 'pat-1', 'greeter-image']));
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  // The s1 review's R1-DESIGN-002, reopened: 0ecfe25c counted a team's own launch once in launchingOn but subtracted
  // its member count, so a team of N ≥ 2 took up to N - 1 other launches in progress for its own and skipped R14.
  it('a team of three launched while a one-member team is still coming online is refused, as it would be once that team is online', async () => {
    const h = await memoryHarness({ root: await persistenceRoot(TRIO) });
    const connection = holdFirstConnection(h);
    const firstLaunch = h.supervisor.launchTeam('plain', h.main, h.teamSink);
    await connection.reached;
    // plain's launch and pat's start are two launches in progress; trio's own is the third, and trio has three members.
    const callsBefore = h.runtime.calls.length;
    const error = await h.supervisor.launchTeam('trio', h.main, h.teamSink).catch((e: unknown) => e);
    expect(refusal(error)).toEqual([
      true,
      'trio',
      'ada',
      [],
      'team trio: member "ada" did not start: channel main is online persisting [], and team trio persists [board]; stop it first (asha --stop)',
      new PersistMismatch('main', [], 'trio', ['board']),
    ]);
    expect(started(h)).toEqual(['asha-main-pat']);
    expect(h.runtime.calls.slice(callsBefore)).toEqual([]);
    connection.release();
    expect((await firstLaunch).map((a) => a.handle)).toEqual(['pat-1']);
    expect(h.runtime.stops).toEqual([]);
    expect(h.reports).toEqual(teamTold(['pat', 'pat-1', 'greeter-image']));
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('a team of two launched while a recipe= launch is still coming online is refused, as it would be once that agent is online', async () => {
    const h = await memoryHarness();
    const connection = holdFirstConnection(h);
    const firstLaunch = h.supervisor.launchNew('keeper', h.main, h.sink);
    await connection.reached;
    // keeper's start is the one other launch in progress; pair's own is the second, and pair has two members.
    const callsBefore = h.runtime.calls.length;
    const error = await h.supervisor.launchTeam('pair', h.main, h.teamSink).catch((e: unknown) => e);
    expect(refusal(error)).toEqual([
      true,
      'pair',
      'ann',
      [],
      'team pair: member "ann" did not start: channel main is online persisting [], and team pair persists [board]; stop it first (asha --stop)',
      new PersistMismatch('main', [], 'pair', ['board']),
    ]);
    expect(started(h)).toEqual(['asha-main-keeper']);
    expect(h.runtime.calls.slice(callsBefore)).toEqual([]);
    connection.release();
    expect((await firstLaunch).handle).toBe('keep-1');
    expect(h.runtime.stops).toEqual([]);
    // The keeper's client told of its start; pair's refusal told nothing.
    expect(h.reports).toEqual(soloTold('keep-1'));
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  // The window between a team's occupancy decision on a free channel and its PersistedChannel's publication: a team
  // launched in it saw the first team's launch in progress, but compared its persist with nothing published yet.
  it("a team launched while another sets a free channel's persistence up waits for it, then is refused against what it published", async () => {
    const h = await memoryHarness();
    const setup = holdChannelPointerRead(h);
    const firstLaunch = h.supervisor.launchTeam('solo', h.main, h.teamSink);
    await setup.reached;
    const waiting = loggedInfo(h, 'team.waiting');
    const second = h.supervisor.launchTeam('plain', h.main, h.teamSink).catch((e: unknown) => e);
    // plain has decided once it waits on solo's set-up (or, had it not waited, once its launch has settled).
    await Promise.race([waiting, second]);
    setup.release();
    expect(refusal(await second)).toEqual([
      true,
      'plain',
      'pat',
      [],
      'team plain: member "pat" did not start: channel main is online persisting [board], and team plain persists []; stop it first (asha --stop)',
      new PersistMismatch('main', ['board'], 'plain', []),
    ]);
    expect(h.logger.entries.filter((e) => e.event === 'team.waiting').map((e) => [e.level, e.fields])).toEqual([
      ['info', { team: 'plain', channel: 'main', behind: 'solo' }],
    ]);
    expect((await firstLaunch).map((a) => a.handle)).toEqual(['kim-1']);
    // The channel's one pointer read is solo's set-up, of main: plain, refused against what solo published, read none.
    expect(setup.reads()).toEqual([['main']]);
    // Every runtime call is solo's own launch — its channel's file space, then kim's start — and plain, refused, made
    // none: one ensureReady, one start, nothing stopped.
    const kim = present(h.runtime.starts[0], "kim's start");
    const space = 'asha-abcd1234-0123abcd-main';
    expect(h.runtime.calls).toEqual([
      'ensureReady 4321',
      `createVolume ${space}`,
      `volumeLabel ${space} asha.space`,
      `createHolder ${space}-files ${kim.image} ${space}`,
      `copyIn ${space}-files`,
      `copyIn ${space}-files input ended, end blocks present`,
      `copyIn ${space}-files exit 0`,
      `copyOut ${space}-files /channel`,
      `start ${kim.name}`,
    ]);
    expect(started(h)).toEqual(['asha-main-kim']);
    expect(h.runtime.stops).toEqual([]);
    // solo's client told of kim and the team; plain's refusal told nothing.
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('a team persisting the same assets, launched in that window, joins the persistence the first team published', async () => {
    const h = await memoryHarness();
    const setup = holdChannelPointerRead(h);
    // Each launch reports to sinks of its own: their members' starts interleave.
    const solo = h.sinks();
    const pair = h.sinks();
    const firstLaunch = h.supervisor.launchTeam('solo', h.main, solo.teamSink);
    await setup.reached;
    const waiting = loggedInfo(h, 'team.waiting');
    const second = h.supervisor.launchTeam('pair', h.main, pair.teamSink);
    await waiting;
    expect(h.logger.entries.filter((e) => e.event === 'team.waiting').map((e) => [e.level, e.fields])).toEqual([
      ['info', { team: 'pair', channel: 'main', behind: 'solo' }],
    ]);
    setup.release();
    expect((await firstLaunch).map((a) => a.handle)).toEqual(['kim-1']);
    expect((await second).map((a) => a.handle)).toEqual(['ann-1', 'bea-1']);
    expect([solo.reports, pair.reports, h.reports]).toEqual([
      teamTold(['kim', 'kim-1']),
      teamTold(['ann', 'ann-1'], ['bea', 'bea-1']),
      [],
    ]);
    // pair joined what solo published: the one pointer read is solo's.
    expect(setup.reads()).toEqual([['main']]);
    // One board, solo's: what kim posts, ann reads. (kim's and pair's starts interleave: each found by its recipe.)
    const posted = { id: 1, author: 'kim-1', ts: NOW, text: 'from kim', session: 1 };
    expect(h.supervisor.blackboardPost(tokenOf(h, 'kim'), 'from kim')).toEqual({ ok: true, entry: posted });
    expect(h.supervisor.blackboardRead(tokenOf(h, 'ann'), 0)).toEqual({ entries: [posted], more: false });
    expect(started(h).sort(byCodeUnit)).toEqual(['asha-main-ann', 'asha-main-bea', 'asha-main-kim']);
    expect(h.runtime.stops).toEqual([]);
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model', 'tiny-model'));
  });

  it("a team waiting on a set-up that fails takes the free channel itself, as it would have after that launch's failure", async () => {
    const h = await memoryHarness();
    const setup = holdChannelPointerRead(h);
    const firstLaunch = h.supervisor.launchTeam('solo', h.main, h.teamSink).catch((e: unknown) => e);
    await setup.reached;
    const waiting = loggedInfo(h, 'team.waiting');
    const second = h.supervisor.launchTeam('pair', h.main, h.teamSink);
    await waiting;
    expect(h.logger.entries.filter((e) => e.event === 'team.waiting').map((e) => [e.level, e.fields])).toEqual([
      ['info', { team: 'pair', channel: 'main', behind: 'solo' }],
    ]);
    const unreadable = new Error('the channel pointer could not be read');
    setup.release(unreadable);
    expect(await firstLaunch).toBe(unreadable);
    // solo's launch counted until it ended: pair, woken only then, finds the channel free, not occupied persisting [].
    expect((await second).map((a) => a.handle)).toEqual(['ann-1', 'bea-1']);
    expect(started(h)).toEqual(['asha-main-ann', 'asha-main-bea']);
    // Two reads of main's pointer: solo's, which failed, then pair's own set-up of the free channel.
    expect(setup.reads()).toEqual([['main'], ['main']]);
    expect(h.supervisor.blackboardPost(tokenOf(h, 'ann'), 'from ann')).toEqual({
      ok: true,
      entry: { id: 1, author: 'ann-1', ts: NOW, text: 'from ann', session: 1 },
    });
    expect(h.runtime.stops).toEqual([]);
    // solo, failed before any member's start, told its client nothing: what the sinks heard is pair's launch alone.
    expect(h.reports).toEqual(teamTold(['ann', 'ann-1'], ['bea', 'bea-1']));
    // The failed set-up is solo's caller's to report (the server's launch.failed): the supervisor logs no error.
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model'));
  });
});

/** The one entry of the board saved for main by an earlier run (`saveBoard`). */
const KEPT = { id: 1, author: 'user-1', ts: '2026-10-01T00:00:00.000Z', text: 'kept over', session: 1 };

// Team launches beside each other, a reset and a stop (agent-persistence R1, R5, R14; portal-demo-stop R2; the cleanup
// review's R1-DESIGN-002 to R1-DESIGN-005): every team decides on the channel under its persistence lock, one at a
// time, against what the teams before it decided; a failed team's persistence goes with its last hold; a reset holds
// the channel's lock and is refused while anything is on it or launching onto it; a stop refuses a launch at its
// entry and waits for one in progress, which publishes nothing.
describe('team launches, resets and stops on one channel (the cleanup review R1-DESIGN-002 to R1-DESIGN-005)', () => {
  it('two teams waiting on a set-up that fails decide one at a time: the first takes the free channel, the second joins what it published (R1-DESIGN-005)', async () => {
    const h = await memoryHarness({ root: await persistenceRoot(TRIO) });
    const setup = holdChannelPointerRead(h);
    // pair and trio report to sinks of their own: once both have decided, their members' starts interleave.
    const pairSinks = h.sinks();
    const trioSinks = h.sinks();
    const failed = h.supervisor.launchTeam('solo', h.main, h.teamSink).catch((e: unknown) => e);
    await setup.reached;
    const pair = h.supervisor.launchTeam('pair', h.main, pairSinks.teamSink);
    const trio = h.supervisor.launchTeam('trio', h.main, trioSinks.teamSink);
    await until(() => {
      expect(h.logger.entries.filter((e) => e.event === 'team.waiting')).toHaveLength(2);
    });
    const unreadable = new Error('the channel pointer could not be read');
    setup.release(unreadable);
    expect(await failed).toBe(unreadable);
    // Woken together, the old code had each refuse the other "online persisting []"; here pair decides first.
    expect((await pair).map((a) => a.handle)).toEqual(['ann-1', 'bea-1']);
    expect((await trio).map((a) => a.handle)).toEqual(['ada-1', 'bo-1', 'cy-1']);
    expect(h.logger.entries.filter((e) => e.event === 'team.waiting').map((e) => [e.level, e.fields])).toEqual([
      ['info', { team: 'pair', channel: 'main', behind: 'solo' }],
      ['info', { team: 'trio', channel: 'main', behind: 'solo' }],
    ]);
    // Two reads of main's pointer: solo's, which failed, then pair's set-up of the free channel; trio, joining what
    // pair published, read none.
    expect(setup.reads()).toEqual([['main'], ['main']]);
    // One board, pair's, which trio joined: what ann posts, ada reads.
    const posted = { id: 1, author: 'ann-1', ts: NOW, text: 'from ann', session: 1 };
    expect(h.supervisor.blackboardPost(tokenOf(h, 'ann'), 'from ann')).toEqual({ ok: true, entry: posted });
    expect(h.supervisor.blackboardRead(tokenOf(h, 'ada'), 0)).toEqual({ entries: [posted], more: false });
    // solo, failed before any member's start, told its client nothing; each team its own members, in team.json's order.
    expect([h.reports, pairSinks.reports, trioSinks.reports]).toEqual([
      [],
      teamTold(['ann', 'ann-1'], ['bea', 'bea-1']),
      teamTold(['ada', 'ada-1'], ['bo', 'bo-1'], ['cy', 'cy-1']),
    ]);
    // Five starts, the space made once by whichever came first, nothing stopped: the two teams' calls interleave, so
    // they are compared as one sorted list.
    expect(runtimeCalls(h).sort(byCodeUnit)).toEqual(
      [
        ...['ann', 'bea', 'ada', 'bo', 'cy'].flatMap((m) => ['ensureReady 4321', `start asha-main-${m}`]),
        ...spaceMade(tagOf(h, 'ann')),
      ].sort(byCodeUnit),
    );
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly(...Array.from({ length: 5 }, () => 'tiny-model')));
  });

  it('a team deciding while another is still loading its definition takes the free channel; the other, persisting the same, then joins it (R1-DESIGN-005)', async () => {
    const h = await memoryHarness();
    const definition = holdTeamDefinition(h, 'pair');
    const pair = h.supervisor.launchTeam('pair', h.main, h.teamSink);
    await definition.reached;
    // pair has decided nothing yet: solo finds the channel free, not occupied persisting [].
    expect((await h.supervisor.launchTeam('solo', h.main, h.teamSink)).map((a) => a.handle)).toEqual(['kim-1']);
    definition.release();
    expect((await pair).map((a) => a.handle)).toEqual(['ann-1', 'bea-1']);
    const posted = { id: 1, author: 'kim-1', ts: NOW, text: 'from kim', session: 1 };
    expect(h.supervisor.blackboardPost(tokenOf(h, 'kim'), 'from kim')).toEqual({ ok: true, entry: posted });
    expect(h.supervisor.blackboardRead(tokenOf(h, 'bea'), 0)).toEqual({ entries: [posted], more: false });
    // Neither waited: each found the lock free.
    expect(h.logger.entries.filter((e) => e.event === 'team.waiting')).toEqual([]);
    expect(definition.loads()).toEqual([['pair'], ['solo']]);
    // solo's launch whole before pair told anything: pair's first report follows its definition's load.
    expect(h.reports).toEqual([...teamTold(['kim', 'kim-1']), ...teamTold(['ann', 'ann-1'], ['bea', 'bea-1'])]);
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      'ensureReady 4321',
      'start asha-main-ann',
      'ensureReady 4321',
      'start asha-main-bea',
    ]);
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model', 'tiny-model'));
  });

  it("a team whose turn at the channel's persistence has not come in 540 s is refused, logged team.wait_timed_out; the set-up it waited behind goes on", async () => {
    const h = await memoryHarness();
    const setup = holdChannelPointerRead(h);
    const first = h.supervisor.launchTeam('solo', h.main, h.teamSink);
    await setup.reached;
    const second = h.supervisor.launchTeam('pair', h.main, h.teamSink).catch((e: unknown) => e);
    await until(() => {
      expect(h.logger.entries.filter((e) => e.event === 'team.waiting')).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(539_999);
    expect(h.logger.entries.filter((e) => e.event === 'team.wait_timed_out')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const detail = "channel main's persistence, held by solo, was not free within 540000 ms";
    const cause = new AgentStartFailed('ann', detail);
    const timedOut = {
      level: 'error',
      event: 'team.wait_timed_out',
      fields: {
        team: 'pair',
        channel: 'main',
        behind: 'solo',
        why: 'timeout',
        ms: 540_000,
        error: new TeamLaunchFailed('pair', 'ann', cause),
      },
    };
    // The one record above info: the wait's timeout.
    expect(failures(h)).toEqual([timedOut]);
    const error = await second;
    expect(refusal(error)).toEqual([
      true,
      'pair',
      'ann',
      [],
      `team pair: member "ann" did not start: agent ann did not come online: ${detail}`,
      cause,
    ]);
    expect(classify(error)).toBe('agent_start');
    setup.release();
    expect((await first).map((a) => a.handle)).toEqual(['kim-1']);
    // The one pointer read is solo's set-up: pair, refused while it waited its turn, read none.
    expect(setup.reads()).toEqual([['main']]);
    // pair told its client nothing and started nothing: solo's launch is all the sinks and the runtime saw.
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(runtimeCalls(h)).toEqual(['ensureReady 4321', ...spaceMade(tagOf(h, 'kim')), 'start asha-main-kim']);
    expect(failures(h)).toEqual([timedOut]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it("a failed team's persistence goes though a persist-[] team launched after it is still loading its definition; that team then takes the free channel (R1-DESIGN-004)", async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    const connections = holdConnections(h);
    const solo = h.supervisor.launchTeam('solo', h.main, h.teamSink).catch((e: unknown) => e);
    await until(() => {
      expect(h.runtime.starts).toHaveLength(1);
    });
    // solo has published, its board restored, while kim is coming online; plain is launched and loads its definition.
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [KEPT], more: false });
    const definition = holdTeamDefinition(h, 'plain');
    const plain = h.supervisor.launchTeam('plain', h.main, h.teamSink);
    await definition.reached;
    const kim = h.container(0);
    await logged(h, kim, 'starting\nno model answered\n');
    h.runtime.exit(kim, 1);
    // kim's exit before coming online: the start's failure says so, never a startup bound passed (no real clock runs it).
    expect(refusal(await solo)).toEqual(exitedBeforeOnline(h, 'solo', 'kim', kim, 'starting\nno model answered'));
    // Nothing of solo's is left: the board it restored went with its persistence, though plain was launching.
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [], more: false });
    connections.pass();
    definition.release();
    // plain finds the channel free: no persistence of [board] left to refuse it against.
    expect((await plain).map((a) => a.handle)).toEqual(['pat-1']);
    expect(definition.loads()).toEqual([['plain']]);
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [], more: false });
    // solo told of kim's start up to its container; plain, after it, its launch whole.
    expect(h.reports).toEqual(['member kim kim', ...phases(), ...teamTold(['pat', 'pat-1', 'greeter-image'])]);
    // A start that fails kills its container, though it has exited already (awaitOnline: killed either way).
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      'stop asha-main-kim kill',
      'ensureReady 4321',
      'start asha-main-pat',
    ]);
    // kim's exit before coming online, and the team's failure for it.
    expect(failures(h)).toEqual(exitedRecords(h, 'solo', 'kim', kim, 'starting\nno model answered'));
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model'));
  });

  it("a failed team's persistence goes though a recipe= launch is still starting; that agent comes online on a channel persisting nothing (R1-DESIGN-004)", async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    const connections = holdConnections(h);
    // solo and the greeter report to sinks of their own: the greeter starts while kim is still coming online.
    const soloSinks = h.sinks();
    const greeterSinks = h.sinks();
    const solo = h.supervisor.launchTeam('solo', h.main, soloSinks.teamSink).catch((e: unknown) => e);
    await until(() => {
      expect(h.runtime.starts).toHaveLength(1);
    });
    // solo has published: its board restored from the saved state, while kim is coming online.
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [KEPT], more: false });
    const greeter = h.supervisor.launchNew('greeter', h.main, greeterSinks.sink);
    await until(() => {
      expect(h.runtime.starts).toHaveLength(2);
    });
    const kim = h.container(0);
    await logged(h, kim, 'no model answered\n');
    h.runtime.exit(kim, 1);
    expect(refusal(await solo)).toEqual(exitedBeforeOnline(h, 'solo', 'kim', kim, 'no model answered'));
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [], more: false });
    connections.pass();
    connections.release(h.container(1));
    expect((await greeter).handle).toBe('keep-1');
    // Online beside nothing persisted: a persist-[] team joins it, where solo's persistence would have refused it.
    expect((await h.supervisor.launchTeam('plain', h.main, h.teamSink)).map((a) => a.handle)).toEqual(['pat-1']);
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [], more: false });
    expect([soloSinks.reports, greeterSinks.reports, h.reports]).toEqual([
      ['member kim kim', ...phases()],
      soloTold('keep-1', 'greeter-image'),
      teamTold(['pat', 'pat-1', 'greeter-image']),
    ]);
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      'ensureReady 4321',
      'start asha-main-greeter',
      'stop asha-main-kim kill',
      'ensureReady 4321',
      'start asha-main-pat',
    ]);
    // kim's exit before coming online, and the team's failure for it.
    expect(failures(h)).toEqual(exitedRecords(h, 'solo', 'kim', kim, 'no model answered'));
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model', 'tiny-model'));
  });

  it('a persistence two teams hold outlives the failure of the one that published it, and goes with the failure of the other', async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    const connections = holdConnections(h);
    // solo and pair report to sinks of their own: pair's member starts while solo's is still coming online.
    const soloSinks = h.sinks();
    const pairSinks = h.sinks();
    const solo = h.supervisor.launchTeam('solo', h.main, soloSinks.teamSink).catch((e: unknown) => e);
    await until(() => {
      expect(h.runtime.starts).toHaveLength(1);
    });
    // pair joins what solo published while kim is still coming online.
    const pair = h.supervisor.launchTeam('pair', h.main, pairSinks.teamSink).catch((e: unknown) => e);
    await until(() => {
      expect(h.runtime.starts).toHaveLength(2);
    });
    const [kim, ann] = [h.container(0), h.container(1)];
    await logged(h, kim, 'kim gave up\n');
    h.runtime.exit(kim, 1);
    expect([refusal(await solo), h.supervisor.channelBlackboard(h.main, 0)]).toEqual([
      exitedBeforeOnline(h, 'solo', 'kim', kim, 'kim gave up'),
      { entries: [KEPT], more: false },
    ]);
    await logged(h, ann, 'ann gave up\n');
    h.runtime.exit(ann, 1);
    expect([refusal(await pair), h.supervisor.channelBlackboard(h.main, 0)]).toEqual([
      exitedBeforeOnline(h, 'pair', 'ann', ann, 'ann gave up'),
      { entries: [], more: false },
    ]);
    connections.pass();
    expect((await h.supervisor.launchTeam('plain', h.main, h.teamSink)).map((a) => a.handle)).toEqual(['pat-1']);
    expect([soloSinks.reports, pairSinks.reports, h.reports]).toEqual([
      ['member kim kim', ...phases()],
      ['member ann ann', ...phases()],
      teamTold(['pat', 'pat-1', 'greeter-image']),
    ]);
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      'ensureReady 4321',
      'start asha-main-ann',
      'stop asha-main-kim kill',
      'stop asha-main-ann kill',
      // The last of the two to fail removes the space made for them; the next team's is its own.
      ...SPACE_REMOVED,
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'pat')),
      'start asha-main-pat',
    ]);
    // Each exit before coming online, and its team's failure for it: no startup bound passed.
    expect(failures(h)).toEqual([
      ...exitedRecords(h, 'solo', 'kim', kim, 'kim gave up'),
      ...exitedRecords(h, 'pair', 'ann', ann, 'ann gave up'),
    ]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model', 'tiny-model'));
  });

  it('a reset of the channel is refused online while a team launches onto it — loading its definition, or setting its persistence up — removing nothing (R1-DESIGN-002)', async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    const online = { ok: false, reason: 'online', detail: 'channel main is online; stop it first (asha --stop)' };
    const removals = vi.spyOn(h.state, 'reset');
    const definition = holdTeamDefinition(h, 'solo');
    const launching = h.supervisor.launchTeam('solo', h.main, h.teamSink);
    await definition.reached;
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual(online);
    const setup = holdChannelPointerRead(h);
    definition.release();
    await setup.reached;
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual(online);
    setup.release();
    expect((await launching).map((a) => a.handle)).toEqual(['kim-1']);
    // Nothing was removed — neither reset reached the store — and the team resumed the saved board.
    expect(removals.mock.calls).toEqual([]);
    expect(definition.loads()).toEqual([['solo']]);
    // The one pointer read is solo's own set-up: neither refused reset read one.
    expect(setup.reads()).toEqual([['main']]);
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [KEPT], more: false });
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(runtimeCalls(h)).toEqual(['ensureReady 4321', ...spaceMade(tagOf(h, 'kim')), 'start asha-main-kim']);
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('a team launched while a reset of its channel runs waits for it, then finds nothing saved (R1-DESIGN-002)', async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    const removal = holdStateReset(h);
    const resetting = h.supervisor.state.reset({ channel: 'main' });
    await removal.reached;
    // The channel being reset is online to a second reset, as an identity being erased is.
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual({
      ok: false,
      reason: 'online',
      detail: 'channel main is online; stop it first (asha --stop)',
    });
    let settled = false;
    const launching = h.supervisor.launchTeam('solo', h.main, h.teamSink).finally(() => (settled = true));
    // It has decided once it waits for the reset (or, had it not waited, once its launch has settled).
    await until(() => {
      expect(settled || h.logger.entries.some((e) => e.event === 'team.waiting')).toBe(true);
    });
    removal.release();
    expect(await resetting).toEqual({
      ok: true,
      removed: [{ kind: 'channel', identity: 'main', asset: 'board', bytes: SAVED_BOARD_BYTES }],
    });
    expect((await launching).map((a) => a.handle)).toEqual(['kim-1']);
    // The refused second reset never reached the store.
    expect(removal.resets()).toEqual([[{ channel: 'main' }]]);
    expect(h.logger.entries.filter((e) => e.event === 'team.waiting').map((e) => [e.level, e.fields])).toEqual([
      ['info', { team: 'solo', channel: 'main', behind: '--reset-state' }],
    ]);
    // It read no pointer the reset removed: a fresh board, and kim not resumed — announced with no `resumed`.
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [], more: false });
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(runtimeCalls(h)).toEqual(['ensureReady 4321', ...spaceMade(tagOf(h, 'kim')), 'start asha-main-kim']);
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it("a team's persistence left with no agent on the channel refuses a reset until the channel's stop finalises it (R1-DESIGN-002)", async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    // kim exits on its own; nothing restarts it: the channel has no agent left, and solo's persistence.
    const kim = h.container();
    h.runtime.exit(kim, 0);
    await until(() => {
      expect(h.supervisor.list()).toEqual([]);
    });
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual({
      ok: false,
      reason: 'online',
      detail: 'channel main is online; stop it first (asha --stop)',
    });
    // The stop the refusal names has something to stop: the persistence, finalised and removed.
    expect(h.supervisor.hasAgentsOn('main')).toBe(true);
    expect(await h.supervisor.stopChannel('main', 'cli', () => undefined)).toEqual([]);
    expect(h.supervisor.hasAgentsOn('main')).toBe(false);
    // Finalised: the stop's final checkpoint saved the board solo resumed, as generation 2 — its one entry, in the
    // session after the saved one's (R14), untainted (no agent that keeps memory was online at a checkpoint).
    expect(await h.state.readChannelPointer('main')).toEqual({
      kind: 'channel',
      generation: 2,
      savedAt: NOW,
      team: 'solo',
      assets: { board: { bytes: SAVED_BOARD_BYTES, files: 1, sha256: RESUMED_BOARD_SHA256 } },
      lastDelivery: null,
      memoryTainted: false,
    });
    // Removed by the reset the stop let through: that board, of the size it was saved at.
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual({
      ok: true,
      removed: [{ kind: 'channel', identity: 'main', asset: 'board', bytes: SAVED_BOARD_BYTES }],
    });
    expect(await h.state.readChannelPointer('main')).toBeUndefined();
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    // kim gone already, the stop stopped no container: it removed the channel's space.
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      ...SPACE_REMOVED,
    ]);
    // kim's own exit is the one failure: the stop's final checkpoint failed no save.
    expect(failures(h)).toEqual([exitedUnexpectedly(h, 'kim-1', kim, 0)]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('a team launched onto a channel whose stop is running is refused in the turn it begins, reading nothing (R1-DESIGN-003)', async () => {
    const h = await memoryHarness();
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    let exit!: () => void;
    h.runtime.onStop = (name) =>
      new Promise<void>((resolve) => {
        exit = () => {
          h.runtime.exit(name, 143);
          resolve();
        };
      });
    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await until(() => {
      expect(h.runtime.stops).toHaveLength(1);
    });
    // pair persists what solo does: the old code let it join the stopping channel's persistence, which the stop then
    // removed, and read the channel's pointer meanwhile.
    const pointer = holdChannelPointerRead(h);
    const teams = vi.spyOn(definitionsOf(h), 'team');
    const members = watchMembers(h);
    const outcome = await Promise.race([
      h.supervisor.launchTeam('pair', h.main, h.teamSink).catch((e: unknown) => e),
      pointer.reached.then(() => 'it read the channel pointer'),
    ]);
    expect(refusal(outcome)).toEqual(stoppingRefusal('pair', 'ann', 'channel main is stopping'));
    // Refused at its entry: its team loaded only to name its first member, no member prepared — no image or model
    // definition read — and no pointer read. A check later in the launch refuses it with the same words, prepared.
    expect([teams.mock.calls, members.images(), members.models()]).toEqual([[['pair']], [], []]);
    exit();
    expect(await stopping).toEqual(['kim-1']);
    expect(pointer.reads()).toEqual([]);
    expect(h.supervisor.hasAgentsOn('main')).toBe(false);
    // pair told its client nothing; kim checkpointed, drained, and the channel's space removed.
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      'copyOut asha-main-kim /memory',
      'copyOut asha-main-kim /workspace',
      'stop asha-main-kim drain 70',
      ...SPACE_REMOVED,
    ]);
    expect([failures(h), stopped(h)]).toEqual([[], [{ channel: 'main', handles: ['kim-1'], source: 'cli', ms: 0 }]]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('a team launched while its channel stops is refused as it began, though the stop ends before its definition is loaded (R1-DESIGN-003)', async () => {
    const h = await memoryHarness();
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    let exit!: () => void;
    h.runtime.onStop = (name) =>
      new Promise<void>((resolve) => {
        exit = () => {
          h.runtime.exit(name, 143);
          resolve();
        };
      });
    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await until(() => {
      expect(h.runtime.stops).toHaveLength(1);
    });
    const definition = holdTeamDefinition(h, 'pair');
    const launching = h.supervisor.launchTeam('pair', h.main, h.teamSink).catch((e: unknown) => e);
    await definition.reached;
    exit();
    expect(await stopping).toEqual(['kim-1']);
    definition.release();
    expect(refusal(await launching)).toEqual(stoppingRefusal('pair', 'ann', 'channel main is stopping'));
    expect(definition.loads()).toEqual([['pair']]);
    expect(h.supervisor.hasAgentsOn('main')).toBe(false);
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      'copyOut asha-main-kim /memory',
      'copyOut asha-main-kim /workspace',
      'stop asha-main-kim drain 70',
      ...SPACE_REMOVED,
    ]);
    expect([failures(h), stopped(h)]).toEqual([[], [{ channel: 'main', handles: ['kim-1'], source: 'cli', ms: 0 }]]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('a team launched once the daemon has begun to stop is refused in the turn it begins, reading nothing (R1-DESIGN-003)', async () => {
    const h = await memoryHarness();
    const stopping = h.supervisor.stopAll('daemon stopping');
    const pointer = holdChannelPointerRead(h);
    const members = watchMembers(h);
    const definition = holdTeamDefinition(h, 'solo');
    const launching = h.supervisor.launchTeam('solo', h.main, h.teamSink).catch((e: unknown) => e);
    await definition.reached;
    // While the refusal loads the team, to name its first member, nothing launches onto main: a launch let past its
    // entry would be a launch job on main from its first turn.
    expect(h.supervisor.hasAgentsOn('main')).toBe(false);
    definition.release();
    expect(refusal(await launching)).toEqual(stoppingRefusal('solo', 'kim', 'the daemon is stopping'));
    await stopping;
    // No member prepared — no image or model definition read — and no pointer read.
    expect([definition.loads(), members.images(), members.models(), pointer.reads()]).toEqual([[['solo']], [], [], []]);
    expect([h.runtime.calls, h.supervisor.hasAgentsOn('main')]).toEqual([[], false]);
    expect([h.reports, failures(h)]).toEqual([[], []]);
    expect(modelCalls(h)).toEqual(servedOnly());
  });

  it("a channel's stop waits for the team launches setting its persistence up or waiting their turn, each refused before it decides or publishes (R1-DESIGN-003)", async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    const setup = holdChannelPointerRead(h);
    const order: string[] = [];
    const launching = h.supervisor
      .launchTeam('solo', h.main, h.teamSink)
      .catch((e: unknown) => e)
      .finally(() => order.push('solo settled'));
    await setup.reached;
    const waiting = h.supervisor
      .launchTeam('pair', h.main, h.teamSink)
      .catch((e: unknown) => e)
      .finally(() => order.push('pair settled'));
    await until(() => {
      expect(h.logger.entries.filter((e) => e.event === 'team.waiting')).toHaveLength(1);
    });
    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined).finally(() => order.push('stopped'));
    // Every step the stop can take without the launches has been taken: it waits for them.
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual([]);
    setup.release();
    // solo is refused in the turn it would publish; pair, given its turn, as it would decide.
    expect(refusal(await launching)).toEqual(stoppingRefusal('solo', 'kim', 'channel main is stopping'));
    expect(refusal(await waiting)).toEqual(stoppingRefusal('pair', 'ann', 'channel main is stopping'));
    expect(await stopping).toEqual([]);
    expect(order).toEqual(['solo settled', 'pair settled', 'stopped']);
    // pair read nothing once its turn came: the channel's one pointer read is solo's.
    expect(setup.reads()).toEqual([['main']]);
    // Nothing it read was published: no board restored, no persistence left on the channel, nothing started — no
    // runtime call at all, the space never made — and nothing told either client.
    expect(h.supervisor.channelBlackboard(h.main, 0)).toEqual({ entries: [], more: false });
    expect(h.supervisor.hasAgentsOn('main')).toBe(false);
    expect([h.runtime.calls, h.reports]).toEqual([[], []]);
    expect([failures(h), stopped(h)]).toEqual([[], [{ channel: 'main', handles: [], source: 'cli', ms: 0 }]]);
    expect(modelCalls(h)).toEqual(servedOnly());
  });

  it('a team whose member fails while its channel stops leaves its persistence to the stop, which saves the board it restored, not an empty one', async () => {
    const h = await memoryHarness();
    await saveBoard(h);
    // kim's start waits on its model's server, past the last check before its record (a stop begun during its
    // download refuses it before its model is served: the cleanup review's R2-DESIGN-010); solo has published, its
    // board restored.
    let ready!: () => void;
    const held = new Promise<void>((resolve) => (ready = resolve));
    const ensureServing = h.modelServer.ensureServing.bind(h.modelServer);
    let first = true;
    h.modelServer.ensureServing = async (entry) => {
      if (!first) return ensureServing(entry);
      first = false;
      await held;
      return ensureServing(entry);
    };
    // solo reports to sinks of its own: the keeper's launch runs while kim's start is held.
    const soloSinks = h.sinks();
    const solo = h.supervisor.launchTeam('solo', h.main, soloSinks.teamSink).catch((e: unknown) => e);
    await until(() => {
      expect([h.runtime.calls, h.store.ensured, h.modelServer.served]).toEqual([
        ['ensureReady 4321'],
        ['tiny-model'],
        [],
      ]);
    });
    // A solo agent joins the channel meanwhile; the stop's final checkpoint waits for its own checkpoint, held here.
    const keeper = await h.supervisor.launchNew('keeper', h.main, h.sink);
    let copied!: () => void;
    const copying = new Promise<void>((resolve) => (copied = resolve));
    let reachedCopy!: () => void;
    const copyReached = new Promise<void>((resolve) => (reachedCopy = resolve));
    h.runtime.onCopy = async (name, path) => {
      if (name === keeper.container && path === '/memory') {
        reachedCopy();
        await copying;
      }
      return undefined;
    };
    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await copyReached;
    ready();
    const error = await solo;
    // Refused at its record, named by its container, which was never created: its name's last six hex digits are
    // random (randomBytes(3)), so only they are left open; the rest of the refusal is compared whole.
    const container = ((error as TeamLaunchFailed).cause as AgentStartFailed).container;
    expect(container).toMatch(/^asha-main-kim-[0-9a-f]{6}$/);
    expect(refusal(error)).toEqual([
      true,
      'solo',
      'kim',
      [],
      `team solo: member "kim" did not start: agent ${container} did not come online: channel main is stopping`,
      new AgentStartFailed(container, 'channel main is stopping'),
    ]);
    // The last hold given back while the channel stops: the persistence and its board are the stop's.
    expect([h.supervisor.channelBlackboard(h.main, 0), h.supervisor.hasAgentsOn('main')]).toEqual([
      { entries: [KEPT], more: false },
      true,
    ]);
    copied();
    expect(await stopping).toEqual([keeper.handle]);
    // The board solo restored, saved whole as generation 2: its entry, in the session after the saved one's (R14).
    const pointer = present(await h.state.readChannelPointer('main'), "main's saved pointer");
    expect(pointer).toEqual({
      kind: 'channel',
      generation: 2,
      savedAt: NOW,
      team: 'solo',
      assets: { board: { bytes: SAVED_BOARD_BYTES, files: 1, sha256: RESUMED_BOARD_SHA256 } },
      lastDelivery: null,
      memoryTainted: false,
    });
    expect(await savedBoard(h.state, pointer, 'main')).toEqual({ session: 2, entries: [KEPT] });
    expect(h.supervisor.hasAgentsOn('main')).toBe(false);
    // solo told of kim's start up to its refusal, never online; the keeper its own launch.
    expect([soloSinks.reports, h.reports]).toEqual([['member kim kim', ...phases()], soloTold('keep-1')]);
    // kim's start never reached its container; the keeper, started on the space it made, checkpointed and drained.
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'keeper')),
      'start asha-main-keeper',
      'copyOut asha-main-keeper /memory',
      'copyOut asha-main-keeper /workspace',
      'stop asha-main-keeper drain 70',
      ...SPACE_REMOVED,
    ]);
    // kim's refusal is the team's failure, logged as a member's start that failed; the stop failed nothing.
    expect([failures(h), stopped(h)]).toEqual([
      [
        {
          level: 'error',
          event: 'team.launch_failed',
          fields: {
            team: 'solo',
            channel: 'main',
            member: 'kim',
            stopping: [],
            error: new AgentStartFailed(container, 'channel main is stopping'),
          },
        },
      ],
      [{ channel: 'main', handles: ['keep-1'], source: 'cli', ms: 0 }],
    ]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model', 'tiny-model'));
  });
});

/** The size of the board file `saveBoard` saves, as `--list-state` and a reset report it. */
const SAVED_BOARD_BYTES = 116;

/**
 * The sha256 of that board resumed and saved again by the run that resumed it: `{"session":2,"entries":[KEPT]}` and a
 * newline, SAVED_BOARD_BYTES long (shasum -a 256).
 */
const RESUMED_BOARD_SHA256 = 'e13b9a878b04f63c186d25b573b8e76c8b64ff92b11075375492ccf924540a4a';

/** The supervisor's definitions, which a test spies on. */
function definitionsOf(h: Harness): Definitions {
  return (h.supervisor as unknown as { readonly props: { readonly definitions: Definitions } }).props.definitions;
}

/** Watches, from now on, the image and chat-model definitions read: each member a launch prepares reads both. */
function watchMembers(h: Harness): { images(): readonly unknown[][]; models(): readonly unknown[][] } {
  const definitions = definitionsOf(h);
  const images = vi.spyOn(definitions, 'image');
  const models = vi.spyOn(definitions, 'chatModel');
  return { images: () => images.mock.calls, models: () => models.mock.calls };
}

/** A team launch refused because the daemon or the channel is stopping, whole: its first member named, `detail` said. */
function stoppingRefusal(team: string, member: string, detail: string): unknown[] {
  return [
    true,
    team,
    member,
    [],
    `team ${team}: member "${member}" did not start: agent ${member} did not come online: ${detail}`,
    new AgentStartFailed(member, detail),
  ];
}

/** Where the agent in `container` logs (agent-persistence R15: named, never quoted). */
function logFileOf(h: Harness, container: string): string {
  return join(h.home, 'logs', 'agents', `${container}.log`);
}

/** What the agent in `container` wrote to its log before it exits: a real container's output, which FakeRuntime writes none of. */
async function logged(h: Harness, container: string, text: string): Promise<void> {
  await writeFile(logFileOf(h, container), text);
}

/**
 * A team launch failed because its member's container exited with code 1 before coming online, whole: the cause
 * names the container and its log, and carries the log's last lines (`tail`) for the launching client alone.
 */
function exitedBeforeOnline(h: Harness, team: string, member: string, container: string, tail: string): unknown[] {
  const logFile = logFileOf(h, container);
  return [
    true,
    team,
    member,
    [],
    `team ${team}: member "${member}" did not start: agent ${container} did not come online: container exited with code 1 before coming online; its log: ${logFile}`,
    new AgentStartFailed(container, `container exited with code 1 before coming online; its log: ${logFile}`, tail),
  ];
}

/** The record of an exit no stop asked for, of the agent `handle` (null before it was online) in `container`. */
function exitedUnexpectedly(h: Harness, handle: string | null, container: string, code: number): unknown {
  const logFile = logFileOf(h, container);
  return {
    level: 'error',
    event: 'agent.exited_unexpectedly',
    fields: {
      handle,
      container,
      code,
      logFile,
      error: new Error(`container exited with code ${String(code)}; its log: ${logFile}`),
    },
  };
}

/** The records of a member's exit with code 1 before coming online: its exit, then its team's failure for it. */
function exitedRecords(h: Harness, team: string, member: string, container: string, tail: string): unknown[] {
  const logFile = logFileOf(h, container);
  return [
    exitedUnexpectedly(h, null, container, 1),
    {
      level: 'error',
      event: 'team.launch_failed',
      fields: {
        team,
        channel: 'main',
        member,
        stopping: [],
        error: new AgentStartFailed(
          container,
          `container exited with code 1 before coming online; its log: ${logFile}`,
          tail,
        ),
      },
    },
  ];
}

/** Each channel stop's record, its fields. */
function stopped(h: Harness): unknown[] {
  return h.logger.entries.filter((e) => e.event === 'agent.channel_stopped').map((e) => e.fields);
}

/** Saves a board for main, as an earlier run's team persisting [board] left it: one entry, KEPT. */
async function saveBoard(h: Harness): Promise<void> {
  const gen = await h.state.begin(h.state.channelDir('main'));
  await gen.writeJson('board', { session: 1, entries: [KEPT] }, 0);
  await gen.promote<ChannelPointer>(
    { kind: 'channel', team: 'solo', lastDelivery: null, memoryTainted: false },
    'main',
  );
}

/**
 * Holds the next load of the team `name`'s definition until `release`; `reached` settles as it begins. `loads()` is every
 * team definition loaded from the hold on, by name.
 */
function holdTeamDefinition(
  h: Harness,
  name: string,
): { readonly reached: Promise<void>; release(): void; loads(): readonly unknown[][] } {
  const definitions = definitionsOf(h);
  let begun!: () => void;
  const reached = new Promise<void>((resolve) => (begun = resolve));
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const load = definitions.team.bind(definitions);
  let held = false;
  const spy = vi.spyOn(definitions, 'team').mockImplementation(async (team) => {
    if (team === name && !held) {
      held = true;
      begun();
      await gate;
    }
    return load(team);
  });
  return { reached, release: open, loads: () => spy.mock.calls };
}

/** Holds the supervisor's next reset of the store, before it removes anything, until `release`; `resets()` is every reset of it from the hold on. */
function holdStateReset(h: Harness): {
  readonly reached: Promise<void>;
  release(): void;
  resets(): readonly unknown[][];
} {
  let begun!: () => void;
  const reached = new Promise<void>((resolve) => (begun = resolve));
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const reset = h.state.reset.bind(h.state);
  const spy = vi.spyOn(h.state, 'reset').mockImplementationOnce(async (selector) => {
    begun();
    await gate;
    return reset(selector);
  });
  return { reached, release: open, resets: () => spy.mock.calls };
}

/** Holds back every container's connection, its launch in progress, until `release(container)`; from `pass()`, none. */
function holdConnections(h: Harness): { release(container: string): void; pass(): void } {
  const held = new Map<string, () => void>();
  let passing = false;
  const connect = h.runtime.onStart;
  h.runtime.onStart = (spec) => {
    if (passing) connect(spec);
    else
      held.set(spec.name, () => {
        connect(spec);
      });
  };
  return {
    release: (container) => {
      present(held.get(container), `the held connection of ${container}`)();
    },
    pass: () => {
      passing = true;
    },
  };
}

/** A team of three members persisting the board, for a team whose member count exceeds the launches beside it. */
const TRIO = {
  'teams/trio/team.json': JSON.stringify({
    id: 'trio',
    description: 'Three keepers.',
    persist: ['board'],
    entry: 'ada',
    members: [
      { name: 'ada', recipe: 'ada.json' },
      { name: 'bo', recipe: 'bo.json' },
      { name: 'cy', recipe: 'cy.json' },
    ],
  }),
  'teams/trio/ada.json': JSON.stringify({ ...KEEPER, id: 'ada', persist: ['workspace'] }),
  'teams/trio/bo.json': JSON.stringify({ ...KEEPER, id: 'bo', persist: ['workspace'] }),
  'teams/trio/cy.json': JSON.stringify({ ...KEEPER, id: 'cy', persist: ['workspace'] }),
};

/** The token of the container started for `recipe` on main. */
function tokenOf(h: Harness, recipe: string): string {
  const spec = present(
    h.runtime.starts.find((s) => s.name.startsWith(`asha-main-${recipe}-`)),
    `the start of ${recipe}`,
  );
  return present(h.tokens.get(spec.name), `the token for ${recipe}`);
}

/**
 * Holds back the first container's connection, so its launch stays in progress, until `release`: `reached` settles as
 * that container starts, its connection held.
 */
function holdFirstConnection(h: Harness): { readonly reached: Promise<void>; release(): void } {
  let held: (() => void) | undefined;
  let begun!: () => void;
  const reached = new Promise<void>((resolve) => (begun = resolve));
  const onStart = h.runtime.onStart;
  h.runtime.onStart = (spec) => {
    if (held === undefined) {
      held = () => {
        onStart(spec);
      };
      begun();
      return;
    }
    onStart(spec);
  };
  return {
    reached,
    release: () => {
      present(held, 'the held connection')();
    },
  };
}

/**
 * Holds the supervisor's next channel-pointer read — a team setting a free channel's persistence up makes it, after its
 * occupancy decision and before it publishes (R14) — until `release`: `reached` settles as the read begins;
 * `release()` lets it through, `release(error)` fails it with `error`. Every later read goes straight to the store.
 */
function holdChannelPointerRead(h: Harness): {
  readonly reached: Promise<void>;
  release(error?: Error): void;
  /** Every read of a channel pointer from the hold on, the held one first. */
  reads(): readonly unknown[][];
} {
  let begun!: () => void;
  const reached = new Promise<void>((resolve) => (begun = resolve));
  let open!: () => void;
  let fail!: (error: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  const read = h.state.readChannelPointer.bind(h.state);
  const spy = vi.spyOn(h.state, 'readChannelPointer').mockImplementationOnce(async (channel) => {
    begun();
    await gate;
    return read(channel);
  });
  return {
    reached,
    release: (error) => {
      if (error === undefined) open();
      else fail(error);
    },
    reads: () => spy.mock.calls,
  };
}

describe('team members persisted across a restart (R8, R9 (e); A8 test 6, A12)', () => {
  it("re-sends a message two members' records both hold in one conversation, released only once the team is whole", async () => {
    const before = '2026-09-28T01:00:00.000Z';
    const after = '2026-09-29T01:00:00.000Z';
    const first = await memoryHarness({ daemonStartedAt: '2026-09-28T00:00:00.000Z', clock: () => new Date(before) });
    await first.supervisor.launchTeam('pair', first.main, first.teamSink);
    // One message to everyone: each member's record holds it; neither acks before the crash.
    const original = first.input('everyone, do it', 'ivy');
    const firstMember0 = first.container(0);
    const firstMember1 = first.container(1);
    await until(() => {
      expect([
        present(first.inbox.get(firstMember0), `inbox for ${firstMember0}`).length,
        present(first.inbox.get(firstMember1), `inbox for ${firstMember1}`).length,
      ]).toEqual([1, 1]);
    });
    // The restart, on the first daemon's store, at its own time, minting ids of its own, so a re-send into the
    // original conversation's id would be told apart.
    const h = await harness({
      root: first.root,
      home: first.home,
      fs: first.fs,
      daemonStartedAt: '2026-09-29T00:00:00.000Z',
      clock: () => new Date(after),
      idPrefix: 'run2-',
    });
    const conversations: string[] = [];
    const agents = await h.supervisor.launchTeam('pair', h.main, {
      ...h.teamSink,
      launched: (a) => {
        h.teamSink.launched(a);
        // Nothing is released to a member before the team is whole.
        const pending = [...h.inbox.values()].reduce((n, l) => n + l.length, 0);
        conversations.push(`at launched ${a.handle}: ${String(pending)}`);
      },
    });
    expect(agents.map((a) => a.handle)).toEqual(['ann-1', 'bea-1']);
    expect(conversations).toEqual(['at launched ann-1: 0', 'at launched bea-1: 0']);
    const member0 = h.container(0);
    const member1 = h.container(1);
    await until(() => {
      expect([
        present(h.inbox.get(member0), `inbox for ${member0}`).length,
        present(h.inbox.get(member1), `inbox for ${member1}`).length,
      ]).toEqual([1, 1]);
    });
    const a = delivery(h, member0, 0);
    const b = delivery(h, member1, 0);
    // One new conversation, joined by the second member: the original's user — whose data the agent may touch — as
    // its sender, its text and `to` (everyone) kept, posted now, and where it was first sent; each delivery to its
    // member alone.
    const resent = {
      id: 'run2-0003',
      channel: 'main',
      conversation: 'run2-0003',
      user: original.user,
      from: original.user,
      to: null,
      kind: 'input',
      text: 'everyone, do it',
      at: after,
      redelivered: { savedAt: before, originalConversation: original.conversation, originalMessage: original.id },
    };
    expect([original.user, a.message, b.message]).toEqual(['ivy', resent, resent]);
    // Each member's start told, the team whole, then the two re-sends into the one conversation.
    expect([first.reports, h.reports]).toEqual([
      teamTold(['ann', 'ann-1'], ['bea', 'bea-1']),
      [...teamTold(['ann', 'ann-1'], ['bea', 'bea-1']), `resent run2-0003 ${before}`, `resent run2-0003 ${before}`],
    ]);
    // It settles only once both have acknowledged: ann's ack idles her once her checkpoint is promoted, the status
    // then naming bea alone — and the conversation, with bea still on it, has not settled.
    let settled = false;
    h.main.whenSettled(a.message.conversation, () => (settled = true));
    const annIdle = new Promise<void>((resolve) => {
      h.main.watch(a.message.conversation, (e) => {
        if (e.type === 'status' && e.working.join() === 'bea-1') resolve();
      });
    });
    h.ack(member0, a);
    await annIdle;
    expect(settled).toBe(false);
    h.ack(member1, b);
    await until(() => {
      expect(settled).toBe(true);
    });
    // Each run made main's space and started the pair; only the restart's members acknowledged, each ack
    // checkpointing what that member persists: ann her /memory and /workspace, bea her /workspace.
    const launched = (run: Harness) => [
      'ensureReady 4321',
      ...spaceMade(tagOf(run, 'ann')),
      'start asha-main-ann',
      'ensureReady 4321',
      'start asha-main-bea',
    ];
    expect([runtimeCalls(first), runtimeCalls(h)]).toEqual([
      launched(first),
      [
        ...launched(h),
        'copyOut asha-main-ann /memory',
        'copyOut asha-main-ann /workspace',
        'copyOut asha-main-bea /workspace',
      ],
    ]);
    // The restart's one kind of warning, one per member: entries of an earlier run found in its record (R9 (c)).
    const found = (identity: string) => ({
      level: 'warn',
      event: 'state.pending_found',
      fields: { identity, entries: 1, savedAt: before },
    });
    expect([failures(first), failures(h)]).toEqual([[], [found('main/pair/ann'), found('main/pair/bea')]]);
    expect([modelCalls(first), modelCalls(h)]).toEqual([
      servedOnly('tiny-model', 'tiny-model'),
      servedOnly('tiny-model', 'tiny-model'),
    ]);
  });

  it('a re-send released at a solo join comes before any other delivery to the agent', async () => {
    const before = '2026-09-28T01:00:00.000Z';
    const after = '2026-09-29T01:00:00.000Z';
    const first = await memoryHarness({ daemonStartedAt: '2026-09-28T00:00:00.000Z', clock: () => new Date(before) });
    await first.supervisor.launchNew('keeper', first.main, first.sink);
    const original = first.input('from before', 'ivy');
    await until(() => {
      expect(first.inbox.get(first.container())).toHaveLength(1);
    });
    const h = await harness({
      root: first.root,
      home: first.home,
      fs: first.fs,
      daemonStartedAt: '2026-09-29T00:00:00.000Z',
      clock: () => new Date(after),
      idPrefix: 'run2-',
    });
    await h.supervisor.launchNew('keeper', h.main, h.sink);
    h.input('after the restart', 'jack');
    const c = h.container();
    await until(() => {
      expect(h.inbox.get(c)).toHaveLength(1);
    });
    // The one delivery is the re-send, in a conversation of this run's own, from the original's user, to everyone as
    // the original was, posted now, naming where it was first sent: jack's message waits behind it.
    expect([original.user, delivery(h, c, 0).message]).toEqual([
      'ivy',
      {
        id: 'run2-0001',
        channel: 'main',
        conversation: 'run2-0001',
        user: original.user,
        from: original.user,
        to: null,
        kind: 'input',
        text: 'from before',
        at: after,
        redelivered: { savedAt: before, originalConversation: original.conversation, originalMessage: original.id },
      },
    ]);
    // The re-send is reported as it starts, at the keeper's connection, before its announcement (its first status).
    expect([first.reports, h.reports]).toEqual([
      soloTold('keep-1'),
      [...phases(), `resent run2-0001 ${before}`, 'announced keep-1'],
    ]);
    expect([runtimeCalls(first), runtimeCalls(h)]).toEqual([
      ['ensureReady 4321', ...spaceMade(tagOf(first, 'keeper')), 'start asha-main-keeper'],
      ['ensureReady 4321', ...spaceMade(tagOf(h, 'keeper')), 'start asha-main-keeper'],
    ]);
    // The restart's one warning: the earlier run's entry found in the keeper's record (R9 (c)).
    expect([failures(first), failures(h)]).toEqual([
      [],
      [
        {
          level: 'warn',
          event: 'state.pending_found',
          fields: { identity: 'main/-/keeper', entries: 1, savedAt: before },
        },
      ],
    ]);
    expect([modelCalls(first), modelCalls(h)]).toEqual([servedOnly('tiny-model'), servedOnly('tiny-model')]);
  });
});

/** A team of one cloud-granted member persisting the board: eve is granted fixture_search, a module that lists a host. */
const HOSTED = {
  'teams/hosted/team.json': JSON.stringify({
    id: 'hosted',
    description: 'One cloud-granted keeper.',
    persist: ['board'],
    entry: 'eve',
    members: [{ name: 'eve', recipe: 'eve.json' }],
  }),
  'teams/hosted/eve.json': JSON.stringify({
    ...FIXTURE_RECIPE,
    id: 'eve',
    messageTimeoutMs: 35_000 + TURN_OVERHEAD_MS,
    modules: ['fixture_search/search'],
  }),
};

/** A home with the cloud module installed and its secret set, as the installer leaves both (extension-modules R20). */
async function cloudHome(): Promise<{
  readonly home: string;
  readonly installed: ReadonlyMap<string, Awaited<ReturnType<typeof installedModule>>>;
}> {
  const home = await mkdtemp(join(tmpdir(), 'asha-persist-cloud-'));
  const search = await installedModule(home, cloudToolManifest());
  await storeSecrets(home, 'fixture_search', ['SEARCH_KEY']);
  return { home, installed: new Map([['fixture_search', search]]) };
}

/** eve's refusal onto main while it is tainted (R7), whole. */
const EGRESS_REFUSED = [
  true,
  'hosted',
  'eve',
  [],
  'team hosted: member "eve" did not start: channel main\'s saved state was written while an agent that keeps memory was online on it, so no agent granted a cloud service may join it; remove it with asha --reset-state channel=main',
  new MemoryEgressForbidden('main'),
];

describe('memory kept off cloud-granted agents across sessions (R7; A6)', () => {
  it('records memoryTainted on a channel checkpoint written while an agent that keeps memory is online, and keeps it', async () => {
    const h = await memoryHarness();
    // kim's image declares keepsMemory: a checkpoint of the channel while it is online is tainted.
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    h.input('go', 'ivy', 'kim-1');
    await flush();
    await ackAndCheckpoint(h, h.container(), 0);
    // The board's record: `{"session":1,"entries":[]}` and a newline, 27 bytes.
    const pointer = (generation: number) => ({
      kind: 'channel',
      generation,
      savedAt: NOW,
      team: 'solo',
      assets: { board: { bytes: 27, files: 0, sha256: EMPTY_BOARD_SHA256 } },
      lastDelivery: null,
      memoryTainted: true,
    });
    expect(await h.state.readChannelPointer('main')).toEqual(pointer(1));
    // The channel's stop: kim checkpointed and gone, then the channel's final checkpoint — written with no agent that
    // keeps memory online, and still tainted (R7: kept until reset).
    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await flush();
    expect(await stopping).toEqual(['kim-1']);
    expect(await h.state.readChannelPointer('main')).toEqual(pointer(2));
    expect((await h.state.list()).assets.filter((a) => a.kind === 'channel')).toEqual([
      { kind: 'channel', identity: 'main', asset: 'board', bytes: 27, savedAt: NOW, full: false, tainted: true },
    ]);
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    // kim checkpointed twice — after its ack, and at the stop before its drain — then the channel's space removed.
    const kimCheckpointed = ['copyOut asha-main-kim /memory', 'copyOut asha-main-kim /workspace'];
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      ...kimCheckpointed,
      ...kimCheckpointed,
      'stop asha-main-kim drain 70',
      ...SPACE_REMOVED,
    ]);
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('refuses a cloud-granted launch onto a tainted channel, naming the reset; allows it untainted, and any launch that is not cloud-granted', () => {
    expect(egressRefusal('main', true, true)).toEqual(new MemoryEgressForbidden('main'));
    expect(new MemoryEgressForbidden('main').message).toBe(
      "channel main's saved state was written while an agent that keeps memory was online on it, so no agent granted a cloud service may join it; remove it with asha --reset-state channel=main",
    );
    expect(egressRefusal('main', true, false)).toBeUndefined();
    expect(egressRefusal('main', false, true)).toBeUndefined();
  });

  it('a channel this run published as memory-tainted is refused a cloud-granted launch from the published entry alone — the store is not read again (R7)', async () => {
    const { home, installed } = await cloudHome();
    const h = await memoryHarness({ home, installed, root: await persistenceRoot(HOSTED) });
    // kim keeps memory; the ack-checkpoint that follows her delivery publishes the channel's tainted entry.
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    h.input('go', 'ivy', 'kim-1');
    await flush();
    await ackAndCheckpoint(h, h.container(), 0);
    expect(present(await h.state.readChannelPointer('main'), "channel pointer for 'main'").memoryTainted).toBe(true);
    // eve is granted the cloud module: refused from the published entry, without a second store read — neither
    // whether the store exists nor main's pointer is read.
    const exists = vi.spyOn(h.state, 'exists');
    const reads = vi.spyOn(h.state, 'readChannelPointer');
    const callsBefore = h.runtime.calls.length;
    const error = await h.supervisor.launchTeam('hosted', h.main, h.teamSink).catch((e: unknown) => e);
    expect(refusal(error)).toEqual(EGRESS_REFUSED);
    expect([exists.mock.calls, reads.mock.calls]).toEqual([[], []]);
    expect(started(h)).toEqual(['asha-main-kim']);
    expect(h.logger.entries.filter((e) => e.event === 'team.launched' && e.fields['team'] === 'hosted')).toEqual([]);
    expect(h.runtime.calls.slice(callsBefore)).toEqual([]);
    expect(h.runtime.stops).toEqual([]);
    // hosted's refusal told its client nothing.
    expect(h.reports).toEqual(teamTold(['kim', 'kim-1']));
    expect(failures(h)).toEqual([]);
    expect(modelCalls(h)).toEqual(servedOnly('tiny-model'));
  });

  it('a recipe is cloud-granted when it grants a module that lists a host, or names a hosted model; never for a local-only module (extension-modules R25, M15)', () => {
    const recipe = (over: Record<string, unknown>) =>
      parseRecipe({ ...FIXTURE_RECIPE, ...over }, 'recipes/greeter.json');
    const installed = new Map([
      ['fixture_tool', { manifest: parseModuleManifest(toolModuleManifest(), 'm'), dir: '/m/fixture_tool' }],
      ['fixture_search', { manifest: parseModuleManifest(cloudToolManifest(), 'm'), dir: '/m/fixture_search' }],
      ['fixture_provider', { manifest: parseModuleManifest(providerManifest(), 'm'), dir: '/m/fixture_provider' }],
    ]);
    expect(isCloudGrantedRecipe(recipe({}), installed)).toBe(false);
    expect(isCloudGrantedRecipe(recipe({ modules: ['fixture_tool/lookup'] }), installed)).toBe(false);
    expect(isCloudGrantedRecipe(recipe({ modules: ['fixture_search/search'] }), installed)).toBe(true);
    expect(isCloudGrantedRecipe(recipe({ model: 'fixture_provider/small' }), installed)).toBe(true);
  });

  it('after --reset-state channel=… the channel is no longer tainted: the cloud-granted launch refused onto it before the reset comes online after it (A6)', async () => {
    const { home, installed } = await cloudHome();
    const root = await persistenceRoot(HOSTED);
    const h = await memoryHarness({ home, installed, root });
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    h.input('go', 'ivy', 'kim-1');
    await flush();
    // The ack checkpoints kim beside the channel, and ackAndCheckpoint waits for the channel's alone: kim's copy out of
    // its container is held here past it, as a slow copy (a loaded machine) leaves it.
    let copied!: () => void;
    const copying = new Promise<void>((resolve) => (copied = resolve));
    h.runtime.onCopy = async (name, path) => {
      if (name === h.container() && path === '/memory') await copying;
      return undefined;
    };
    await ackAndCheckpoint(h, h.container(), 0);
    const saved = present(h.fs.files.get(join(h.state.channelDir('main'), 'current.json')), "main's current.json");
    expect((JSON.parse(saved.toString('utf8')) as ChannelPointer).memoryTainted).toBe(true);
    // The daemon stops before the reset, as asha has it: a reset with no daemon holds daemon.lock, and a daemon's
    // refuses an online channel. The stop ends kim's checkpoint still running, so the reset removes no generation
    // being written — reset beside it, kim's save failed write_failed (ENOENT under main/solo/kim/gen-1).
    const stopped = h.supervisor.stopAll('test');
    copied();
    await flush();
    await stopped;
    expect(h.logger.entries.filter((e) => e.event === 'state.promoted').map((e) => e.fields['identity'])).toEqual([
      'main',
      'main/solo/kim',
      'main',
    ]);
    // The next daemon, on the same store: the cloud-granted launch is refused while main is tainted, read from the
    // store (nothing is published in this run yet) …
    const fresh = await harness({ root, home, installed, moduleRoot: root, fs: h.fs, clock: () => new Date(NOW) });
    expect(
      refusal(await fresh.supervisor.launchTeam('hosted', fresh.main, fresh.teamSink).catch((e: unknown) => e)),
    ).toEqual(EGRESS_REFUSED);
    // Refused before any runtime call: no container, network or space made for it.
    expect(fresh.runtime.calls).toEqual([]);
    // … the reset removes main's board and kim's saved state …
    expect(await fresh.state.reset({ channel: 'main' })).toEqual([
      { kind: 'agent', identity: 'main/solo/kim', asset: 'memory', bytes: EMPTY_ASSET_TAR_BYTES },
      { kind: 'agent', identity: 'main/solo/kim', asset: 'workspace', bytes: EMPTY_ASSET_TAR_BYTES },
      { kind: 'channel', identity: 'main', asset: 'board', bytes: 27 },
    ]);
    expect(await fresh.state.readChannelPointer('main')).toBeUndefined();
    // … and the same launch is allowed: eve comes online on main.
    expect((await fresh.supervisor.launchTeam('hosted', fresh.main, fresh.teamSink)).map((a) => a.handle)).toEqual([
      'eve-1',
    ]);
    // The refused launch told its client nothing; the one after the reset, eve's start.
    expect([h.reports, fresh.reports]).toEqual([
      teamTold(['kim', 'kim-1']),
      teamTold(['eve', 'eve-1', 'greeter-image']),
    ]);
    // The first run: kim's launch, the ack's checkpoint of its two assets, and its drain at the stop, which left the
    // space to the daemon's reclaim. The next run's launch after the reset started eve alone (its module's proxy and
    // networks are the module host's, tested with it), and stopped nothing.
    expect(runtimeCalls(h)).toEqual([
      'ensureReady 4321',
      ...spaceMade(tagOf(h, 'kim')),
      'start asha-main-kim',
      'copyOut asha-main-kim /memory',
      'copyOut asha-main-kim /workspace',
      'stop asha-main-kim drain 70',
    ]);
    expect([started(fresh), fresh.runtime.stops]).toEqual([['asha-main-eve'], []]);
    expect([failures(h), failures(fresh)]).toEqual([[], []]);
    expect([modelCalls(h), modelCalls(fresh)]).toEqual([servedOnly('tiny-model'), servedOnly('tiny-model')]);
  });
});

/** A state store on an in-memory filesystem, its clock at NOW, and its logger: the PersistedChannel cases' store. */
function memoryStore(): { readonly fs: MemoryStateFs; readonly logger: RecordingLogger; readonly state: StateStore } {
  const fs = new MemoryStateFs();
  const logger = new RecordingLogger();
  const state = new StateStore({
    dir: '/asha/state',
    fs,
    logger,
    clock: () => new Date(NOW),
    insideGitTree: () => Promise.resolve(false),
  });
  return { fs, logger, state };
}

/** A checkpoint's own bound, or final's, passed: the error a timed-out save logs. */
const TIMED_OUT = Object.assign(new Error('the checkpoint did not finish within its bound'), {
  name: 'CheckpointTimedOut',
});

describe("a persisted channel's memoryTainted (R7): set by a checkpoint while an agent that keeps memory is online, kept until reset", () => {
  it('a checkpoint with no such agent online keeps the mark an earlier one set: later in the run, and in the next run from its pointer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    let keeperOnline = false;
    const notices: string[] = [];
    const persisted = (pointer: ChannelPointer | undefined) =>
      new PersistedChannel({
        channel: 'main',
        team: 't',
        assets: ['board'],
        files: {} as FileSpaces,
        notice: (text) => notices.push(text),
        state,
        logger,
        board: () => ({ snapshot: () => ({ session: 1, entries: [] }) }) as never,
        keepsMemoryOnline: () => keeperOnline,
        pointer,
        stopDeadlines: () => undefined,
      });
    const marks: unknown[][] = [];
    const checkpoint = async (channel: PersistedChannel) => {
      channel.request();
      await flush();
      const pointer = present(await state.readChannelPointer('main'), "main's pointer");
      marks.push([pointer.generation, pointer.memoryTainted, channel.memoryTainted]);
    };
    const run = persisted(undefined);
    await checkpoint(run); // no agent that keeps memory online: untainted
    keeperOnline = true;
    await checkpoint(run); // one online: tainted
    keeperOnline = false;
    await checkpoint(run); // none online again: still tainted
    // The next run, from the last pointer, with no such agent online: tainted from the start, and its checkpoint too.
    const next = persisted(await state.readChannelPointer('main'));
    expect(next.memoryTainted).toBe(true);
    await checkpoint(next);
    expect(marks).toEqual([
      [1, false, false],
      [2, true, true],
      [3, true, true],
      [4, true, true],
    ]);
    expect(logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual(
      [1, 2, 3, 4].map((generation) => [
        'info',
        'state.promoted',
        { identity: 'main', generation, bytes: 27, files: 0 },
      ]),
    );
    expect(notices).toEqual([]);
    // Four generations written and promoted one after another, each removing the one before it — the next run's
    // too, from the pointer it was given — and nothing else written.
    expect(fs.calls).toEqual([
      ...MAIN_DIR_MADE,
      ...boardGeneration(1),
      ...boardGeneration(2),
      ...boardGeneration(3),
      ...boardGeneration(4),
    ]);
  });
});

/**
 * R6's always-shown notices for main's first failed save in a run (the unit-test review's R1-SEM-038), naming what
 * the team persists — one generation holds the board and the files, and a failure of either discards it whole.
 */
const BOARD_TIMEOUT_NOTICE =
  "⚠ channel main's state is not being saved (timeout); what changes on its board from now on is lost when it stops";
const BOARD_WRITE_FAILED_NOTICE =
  "⚠ channel main's state is not being saved (write_failed); what changes on its board from now on is lost when it stops";
const COPY_FAILED_NOTICE =
  "⚠ channel main's state is not being saved (copy_failed); what changes in /channel from now on is lost when it stops";
const BOTH_COPY_FAILED_NOTICE =
  "⚠ channel main's state is not being saved (copy_failed); what changes on its board and in /channel from now on is lost when it stops";
const BOTH_WRITE_FAILED_NOTICE =
  "⚠ channel main's state is not being saved (write_failed); what changes on its board and in /channel from now on is lost when it stops";

/** main's first generation folder, planted before a save: the store refuses to stage over it, `write_failed` (R4). */
const PLANTED_GEN = '/asha/state/channels/main/gen-1';

/** The record of a save that failed because PLANTED_GEN exists, naming `asset`. */
function plantedFailure(asset: 'board' | 'files') {
  return {
    level: 'error',
    event: 'state.save_failed',
    fields: {
      identity: 'main',
      asset,
      reason: 'write_failed',
      error: Object.assign(new Error(`EEXIST: ${PLANTED_GEN}`), { code: 'EEXIST' }),
    },
  };
}

/** A persisted channel on `state` persisting `assets`, its board empty, its notices into `notices`. */
function persistedChannel(
  state: StateStore,
  logger: RecordingLogger,
  assets: readonly ('board' | 'files')[],
  notices: string[],
  files: FileSpaces = {} as FileSpaces,
): PersistedChannel {
  return new PersistedChannel({
    channel: 'main',
    team: 't',
    assets,
    files,
    notice: (text) => notices.push(text),
    state,
    logger,
    board: () => ({ snapshot: () => ({ session: 1, entries: [] }) }) as never,
    keepsMemoryOnline: () => false,
    pointer: undefined,
    stopDeadlines: () => undefined,
  });
}

/** main's folder made and synced up to the root: the first thing a channel's first save does in a fresh store. */
const MAIN_DIR_MADE = [
  'mkdirp /asha/state/channels/main',
  'fsyncDir /asha/state/channels',
  'fsyncDir /asha/state',
  'fsyncDir /asha',
];

/**
 * main's board-only generation `n` saved and promoted (R4): its folder made, its board written and synced, the folder
 * synced, then current.json replaced and main's folder synced; and then the generation before it, if any, removed.
 */
function boardGeneration(n: number): string[] {
  const gen = `/asha/state/channels/main/gen-${String(n)}`;
  return [
    `mkdirExclusive ${gen}`,
    `create ${gen}/board.json`,
    `write ${gen}/board.json`,
    `sync ${gen}/board.json`,
    `fsyncDir ${gen}`,
    'replace /asha/state/channels/main/current.json',
    'fsyncDir /asha/state/channels/main',
    ...(n === 1 ? [] : [`remove /asha/state/channels/main/gen-${String(n - 1)}`]),
  ];
}

describe("the stop's final board checkpoint (R10; the completion review's finding 1)", () => {
  it('folds a waiting checkpoint into the final one: one promotion after the running one, no save_failed, nothing after final returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    let n = 0;
    const board = {
      snapshot: () => {
        n += 1;
        return { session: 1, entries: [{ id: n, author: 'a', ts: 't', text: 'x', session: 1 }] };
      },
    };
    const notices: string[] = [];
    const channel = new PersistedChannel({
      channel: 'main',
      team: 't',
      assets: ['board'],
      files: {} as FileSpaces,
      notice: (text) => notices.push(text),
      state,
      logger,
      board: () => board as never,
      keepsMemoryOnline: () => false,
      pointer: undefined,
      stopDeadlines: () => undefined,
    });
    channel.request(); // running
    channel.request(); // waiting
    await channel.final(fullStopDeadlines(Date.now()));
    // Two snapshots of the board, each promoted: the running checkpoint's, then final's, which the waiting one joined.
    // Each record is one entry, `{"session":1,"entries":[{"id":<n>,"author":"a","ts":"t","text":"x","session":1}]}`
    // and a newline: 80 bytes.
    const promoted = [1, 2].map((generation) => ({
      level: 'info',
      event: 'state.promoted',
      fields: { identity: 'main', generation, bytes: 80, files: 1 },
    }));
    expect([n, logger.entries]).toEqual([2, promoted]);
    await flush();
    expect([n, logger.entries]).toEqual([2, promoted]);
    // A request after the final one begins starts nothing.
    channel.request();
    await flush();
    expect([n, logger.entries, notices]).toEqual([2, promoted, []]);
    // Two generations written, the second removing the first: no third, for the waiting request final folded.
    expect(fs.calls).toEqual([...MAIN_DIR_MADE, ...boardGeneration(1), ...boardGeneration(2)]);
  });

  it('a checkpoint requested while one runs runs once it ends, its board snapshot taken then; however many such requests, one runs (one running and one waiting at most)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    // The first save's board write is held for 1 s of fake time: the checkpoint it belongs to is running meanwhile.
    fs.delay = (line) => (line === 'write /asha/state/channels/main/gen-1/board.json' ? 1_000 : 0);
    let n = 0;
    const board = {
      snapshot: () => {
        n += 1;
        return { session: 1, entries: [{ id: n, author: 'a', ts: 't', text: 'x', session: 1 }] };
      },
    };
    const notices: string[] = [];
    const channel = new PersistedChannel({
      channel: 'main',
      team: 't',
      assets: ['board'],
      files: {} as FileSpaces,
      notice: (text) => notices.push(text),
      state,
      logger,
      board: () => board as never,
      keepsMemoryOnline: () => false,
      pointer: undefined,
      stopDeadlines: () => undefined,
    });
    channel.request(); // running: its board snapshot taken, its write held
    await flush();
    // Three requests while it runs, as three acks would make: none starts a checkpoint of its own.
    channel.request();
    channel.request();
    channel.request();
    await flush();
    expect([n, logger.entries]).toEqual([1, []]);
    // The write returns: the running checkpoint is promoted, then the waiting one runs, alone, with the board as it
    // is now. Each record is one entry, as the folding case's: 80 bytes.
    await vi.advanceTimersByTimeAsync(1_000);
    const promoted = [1, 2].map((generation) => ({
      level: 'info',
      event: 'state.promoted',
      fields: { identity: 'main', generation, bytes: 80, files: 1 },
    }));
    expect([n, logger.entries]).toEqual([2, promoted]);
    // Nothing runs after it: the three requests were one.
    await flush();
    expect([n, logger.entries, notices]).toEqual([2, promoted, []]);
    // The pointer names the second generation, whose board is the snapshot taken after the first checkpoint ended:
    // `{"session":1,"entries":[{"id":2,"author":"a","ts":"t","text":"x","session":1}]}` and a newline (shasum -a 256).
    const pointer = present(await state.readChannelPointer('main'), "main's pointer");
    expect(pointer).toEqual({
      kind: 'channel',
      generation: 2,
      savedAt: NOW,
      team: 't',
      assets: {
        board: { bytes: 80, files: 1, sha256: 'b0c235d04d1343b0282dc8b53b15bc5e8c6f708d99a2b4f4696791594a7a35c0' },
      },
      lastDelivery: null,
      memoryTainted: false,
    });
    expect(await savedBoard(state, pointer, 'main')).toEqual({
      session: 1,
      entries: [{ id: 2, author: 'a', ts: 't', text: 'x', session: 1 }],
    });
    expect(fs.calls).toEqual([...MAIN_DIR_MADE, ...boardGeneration(1), ...boardGeneration(2)]);
  });

  it("logs save_failed timeout, posts R6's notice once from final's own record, and saves nothing more when the checkpoint it races against — begun outside any stop, bound by the full STATE_CHECKPOINT_MS — has not finished by final's own tighter bound", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { fs, logger, state } = memoryStore();
    const board = { snapshot: () => ({ session: 1, entries: [] }) };
    // The board's write never returns within final's 5 s bound (STATE_STOP_CHECKPOINT_MS), though it would return
    // well within the checkpoint's own, much longer bound (STATE_CHECKPOINT_MS) it was given outside a stop.
    fs.delay = (line) => (line.startsWith('write') && line.endsWith('/board.json') ? 3_600_000 : 0);
    // Each notice, with the count of records logged when it was posted: which record's failure posted it.
    const notices: [string, number][] = [];
    const channel = new PersistedChannel({
      channel: 'main',
      team: 't',
      assets: ['board'],
      files: {} as FileSpaces,
      notice: (text) => notices.push([text, logger.entries.length]),
      state,
      logger,
      board: () => board as never,
      keepsMemoryOnline: () => false,
      pointer: undefined,
      stopDeadlines: () => undefined,
    });
    channel.request();
    await vi.advanceTimersByTimeAsync(0);
    const finalDone = channel.final(fullStopDeadlines(Date.now()));
    await vi.advanceTimersByTimeAsync(5_000);
    await finalDone;
    await vi.advanceTimersByTimeAsync(0); // the aborted checkpoint's own record lands a turn later
    // Two records, both honest (the s1 review's R1-DESIGN-018): final's own bound, and the running checkpoint's —
    // which final's abort ends, releasing the space without waiting its own much longer 60 s bound. The old code
    // raced with no abort: one record, while the running checkpoint held on, able to promote after the stop had
    // said the save failed.
    const timedOut = {
      level: 'error',
      event: 'state.save_failed',
      fields: { identity: 'main', asset: 'board', reason: 'timeout', error: TIMED_OUT },
    };
    // One notice (R6, the unit-test review's R1-SEM-038: a stop's checkpoint past its bound is a failed checkpoint,
    // and this is the run's first), posted with final's own record, the first; the second failure posts none.
    expect([logger.entries, notices]).toEqual([[timedOut, timedOut], [[BOARD_TIMEOUT_NOTICE, 1]]]);
    // The held write returns: the abandoned checkpoint, aborted, discards its generation — it promotes nothing after
    // the stop said the save failed, and logs nothing more.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(logger.entries).toEqual([timedOut, timedOut]);
    expect(await state.readChannelPointer('main')).toBeUndefined();
    // The generation staged — main's folder made and synced up to the root, gen-1 made, its board written and synced —
    // then removed, with no fsync of it and no current.json: nothing of it is left, main's folder empty.
    expect(fs.calls).toEqual([
      'mkdirp /asha/state/channels/main',
      'fsyncDir /asha/state/channels',
      'fsyncDir /asha/state',
      'fsyncDir /asha',
      'mkdirExclusive /asha/state/channels/main/gen-1',
      'create /asha/state/channels/main/gen-1/board.json',
      'write /asha/state/channels/main/gen-1/board.json',
      'sync /asha/state/channels/main/gen-1/board.json',
      'remove /asha/state/channels/main/gen-1',
    ]);
    expect([[...fs.files.keys()], [...fs.dirs].sort(byCodeUnit)]).toEqual([[], STATE_DIRS]);
    expect(notices).toEqual([[BOARD_TIMEOUT_NOTICE, 1]]);
  });
});

describe("R6's notice for a persisted channel's failed save: once per run, whichever asset failed, naming all it loses (the unit-test review's R1-SEM-038)", () => {
  it("a board-only channel's failed save posts the notice naming its board; a second failure in the run is logged and noticed no more", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    fs.dirs.add(PLANTED_GEN);
    const notices: string[] = [];
    const channel = persistedChannel(state, logger, ['board'], notices);
    channel.request();
    await flush();
    expect([logger.entries, notices]).toEqual([[plantedFailure('board')], [BOARD_WRITE_FAILED_NOTICE]]);
    channel.request();
    await flush();
    expect([logger.entries, notices]).toEqual([
      [plantedFailure('board'), plantedFailure('board')],
      [BOARD_WRITE_FAILED_NOTICE],
    ]);
    // Nothing saved: no pointer, and each save stopped at the planted folder.
    expect(await state.readChannelPointer('main')).toBeUndefined();
    expect(fs.calls).toEqual([...MAIN_DIR_MADE, `mkdirExclusive ${PLANTED_GEN}`, `mkdirExclusive ${PLANTED_GEN}`]);
  });

  it('a channel persisting its board and files whose files snapshot fails saves neither, and its notice names both', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    const notices: string[] = [];
    const snapshots: unknown[][] = [];
    const files = {
      snapshot: async (
        channel: string,
        start: (taken: SnapshotPlan) => (chunk: Buffer) => Promise<'more' | 'stop'>,
        signal: AbortSignal,
      ) => {
        snapshots.push([channel, signal instanceof AbortSignal, signal.aborted]);
        const push = start({ skip: () => false, table: [], returned: [] });
        await push(Buffer.alloc(2 * TAR_BLOCK));
        return { ok: false as const, detail: 'the checkpoint ended before the space was free' };
      },
    } as unknown as FileSpaces;
    // Named in the other order than the notice names them (R14 compares sets): the notice's order is its own.
    const channel = persistedChannel(state, logger, ['files', 'board'], notices, files);
    channel.request();
    await flush();
    expect([logger.entries, notices]).toEqual([
      [
        {
          level: 'error',
          event: 'state.save_failed',
          fields: {
            identity: 'main',
            asset: 'files',
            reason: 'copy_failed',
            error: new Error('the checkpoint ended before the space was free'),
          },
        },
      ],
      [BOTH_COPY_FAILED_NOTICE],
    ]);
    // One snapshot, of main's space, given the checkpoint's signal, not aborted.
    expect(snapshots).toEqual([['main', true, false]]);
    // The board was written into the same generation, and went with it: neither asset is saved.
    expect(await state.readChannelPointer('main')).toBeUndefined();
    expect(fs.calls).toEqual([
      ...MAIN_DIR_MADE,
      'mkdirExclusive /asha/state/channels/main/gen-1',
      'create /asha/state/channels/main/gen-1/board.json',
      'write /asha/state/channels/main/gen-1/board.json',
      'sync /asha/state/channels/main/gen-1/board.json',
      'create /asha/state/channels/main/gen-1/files.tar',
      'write /asha/state/channels/main/gen-1/files.tar',
      'sync /asha/state/channels/main/gen-1/files.tar',
      'remove /asha/state/channels/main/gen-1',
    ]);
    expect([[...fs.files.keys()], [...fs.dirs].sort(byCodeUnit)]).toEqual([[], STATE_DIRS]);
  });

  it("the stop's final checkpoint, the run's first failed save, posts the notice; one of a channel persisting both names both", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    fs.dirs.add(PLANTED_GEN);
    const notices: string[] = [];
    await persistedChannel(state, logger, ['board', 'files'], notices).final(fullStopDeadlines(Date.now()));
    expect([logger.entries, notices]).toEqual([[plantedFailure('board')], [BOTH_WRITE_FAILED_NOTICE]]);
    expect(fs.calls).toEqual([...MAIN_DIR_MADE, `mkdirExclusive ${PLANTED_GEN}`]);
  });

  it("the stop's final checkpoint failing after a failed checkpoint earlier in the run is logged and posts no second notice", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    fs.dirs.add(PLANTED_GEN);
    const notices: string[] = [];
    const channel = persistedChannel(state, logger, ['board'], notices);
    channel.request();
    await flush();
    await channel.final(fullStopDeadlines(Date.now()));
    expect([logger.entries, notices]).toEqual([
      [plantedFailure('board'), plantedFailure('board')],
      [BOARD_WRITE_FAILED_NOTICE],
    ]);
    expect(fs.calls).toEqual([...MAIN_DIR_MADE, `mkdirExclusive ${PLANTED_GEN}`, `mkdirExclusive ${PLANTED_GEN}`]);
  });
});

describe('writeFilesAsset (agent-files R15): a snapshot that answers not ok fails the checkpoint', () => {
  it("logs save_failed copy_failed naming the snapshot's own detail, nothing promoted, its generation discarded, noticed once in the run", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    const notices: string[] = [];
    const snapshots: unknown[][] = [];
    const files = {
      // Streams a structurally valid (if empty) tar — its end-of-archive blocks, as a real docker cp always ends
      // with — so writeTar's own normaliser succeeds; only afterward does the snapshot itself answer not ok, as a
      // real one does when the lock could not be acquired before the checkpoint's signal aborted.
      snapshot: async (
        channel: string,
        start: (taken: SnapshotPlan) => (chunk: Buffer) => Promise<'more' | 'stop'>,
        signal: AbortSignal,
      ) => {
        snapshots.push([channel, signal instanceof AbortSignal, signal.aborted]);
        const push = start({ skip: () => false, table: [], returned: [] });
        await push(Buffer.alloc(2 * TAR_BLOCK));
        return { ok: false as const, detail: 'the checkpoint ended before the space was free' };
      },
    } as unknown as FileSpaces;
    const channel = new PersistedChannel({
      channel: 'main',
      team: 't',
      assets: ['files'],
      files,
      notice: (text) => notices.push(text),
      state,
      logger,
      board: () => ({ snapshot: () => ({ session: 1, entries: [] }) }) as never,
      keepsMemoryOnline: () => false,
      pointer: undefined,
      stopDeadlines: () => undefined,
    });
    const failed = {
      level: 'error',
      event: 'state.save_failed',
      fields: {
        identity: 'main',
        asset: 'files',
        reason: 'copy_failed',
        error: new Error('the checkpoint ended before the space was free'),
      },
    };
    channel.request();
    await flush();
    expect(logger.entries).toEqual([failed]);
    expect(notices).toEqual([COPY_FAILED_NOTICE]);
    // A second failed save in the run: logged again, noticed no more (R6: the first failure per run).
    channel.request();
    await flush();
    expect(logger.entries).toEqual([failed, failed]);
    expect(notices).toEqual([COPY_FAILED_NOTICE]);
    // Each snapshot of main's space was given the checkpoint's signal, not aborted.
    expect(snapshots).toEqual([
      ['main', true, false],
      ['main', true, false],
    ]);
    // Each failed generation was discarded, the previous (none) kept: gen-1 staged — its files.tar written whole and
    // synced — then removed, with no current.json; so the second save could stage gen-1 afresh. Nothing is left.
    expect(await state.readChannelPointer('main')).toBeUndefined();
    const staged = [
      'mkdirExclusive /asha/state/channels/main/gen-1',
      'create /asha/state/channels/main/gen-1/files.tar',
      'write /asha/state/channels/main/gen-1/files.tar',
      'sync /asha/state/channels/main/gen-1/files.tar',
      'remove /asha/state/channels/main/gen-1',
    ];
    expect(fs.calls).toEqual([
      'mkdirp /asha/state/channels/main',
      'fsyncDir /asha/state/channels',
      'fsyncDir /asha/state',
      'fsyncDir /asha',
      ...staged,
      ...staged,
    ]);
    expect([[...fs.files.keys()], [...fs.dirs].sort(byCodeUnit)]).toEqual([[], STATE_DIRS]);
  });

  it('a snapshot that fails mid-stream is copy_failed naming its own detail, never the packer invalid_entry (R1-DESIGN-004)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { fs, logger, state } = memoryStore();
    const notices: string[] = [];
    const snapshots: unknown[][] = [];
    const files = {
      // Streams one real entry — a directory header, as docker cp emits first — and is cut before any
      // end-of-archive, then fails, as docker cp does when the container dies first: the normaliser sees a cut
      // stream (invalid_entry on the old order), but the snapshot's outcome is the cause said.
      snapshot: async (
        channel: string,
        start: (taken: SnapshotPlan) => (chunk: Buffer) => Promise<'more' | 'stop'>,
        signal: AbortSignal,
      ) => {
        snapshots.push([channel, signal instanceof AbortSignal, signal.aborted]);
        const push = start({ skip: () => false, table: [], returned: [] });
        await push(cutTar());
        return { ok: false as const, detail: 'docker cp main-files:/channel - exited 1: container gone' };
      },
    } as unknown as FileSpaces;
    const channel = new PersistedChannel({
      channel: 'main',
      team: 't',
      assets: ['files'],
      files,
      notice: (text) => notices.push(text),
      state,
      logger,
      board: () => ({ snapshot: () => ({ session: 1, entries: [] }) }) as never,
      keepsMemoryOnline: () => false,
      pointer: undefined,
      stopDeadlines: () => undefined,
    });
    channel.request();
    await flush();
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'state.save_failed',
        fields: {
          identity: 'main',
          asset: 'files',
          reason: 'copy_failed',
          error: new Error('docker cp main-files:/channel - exited 1: container gone'),
        },
      },
    ]);
    expect(notices).toEqual([COPY_FAILED_NOTICE]);
    expect(snapshots).toEqual([['main', true, false]]);
    // gen-1 staged, its files.tar cut after the one entry the copy gave, then removed unsynced: nothing is left.
    expect(await state.readChannelPointer('main')).toBeUndefined();
    expect(fs.calls).toEqual([
      'mkdirp /asha/state/channels/main',
      'fsyncDir /asha/state/channels',
      'fsyncDir /asha/state',
      'fsyncDir /asha',
      'mkdirExclusive /asha/state/channels/main/gen-1',
      'create /asha/state/channels/main/gen-1/files.tar',
      'write /asha/state/channels/main/gen-1/files.tar',
      'remove /asha/state/channels/main/gen-1',
    ]);
    expect([[...fs.files.keys()], [...fs.dirs].sort(byCodeUnit)]).toEqual([[], STATE_DIRS]);
  });
});

/** One directory entry for `channel/` and no end-of-archive: a docker cp stream cut by the container dying. */
function cutTar(): Buffer {
  const h = Buffer.alloc(TAR_BLOCK);
  h.write('channel/', 0, 100, 'utf8');
  h.write('0000755\0', 100, 8, 'ascii');
  h.write('0001750\0', 108, 8, 'ascii');
  h.write('0001750\0', 116, 8, 'ascii');
  h.write('00000000000\0', 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.write('        ', 148, 8, 'ascii');
  h.write('5', 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

describe('savedBoard (agent-persistence R14): a malformed board fails loudly, StateStoreCorrupt', () => {
  async function pointerWithBoard(
    content: string,
  ): Promise<{ readonly state: StateStore; readonly pointer: ChannelPointer }> {
    const fs = new MemoryStateFs();
    const state = new StateStore({
      dir: '/home/state',
      fs,
      logger: new RecordingLogger(),
      clock: () => new Date(),
      insideGitTree: () => Promise.resolve(false),
    });
    const dir = state.channelDir('main');
    const gen = await state.begin(dir);
    await gen.writeJson('board', { session: 1, entries: [] }, 0);
    const pointer = await gen.promote<ChannelPointer>(
      { kind: 'channel', team: 't', lastDelivery: null, memoryTainted: false },
      'main',
    );
    fs.files.set(state.assetPath(dir, pointer, 'board'), Buffer.from(content));
    return { state, pointer };
  }

  it('not JSON: StateStoreCorrupt naming the parse error', async () => {
    const { state, pointer } = await pointerWithBoard('{not json');
    const path = state.assetPath(state.channelDir('main'), pointer, 'board');
    await expect(savedBoard(state, pointer, 'main')).rejects.toEqual(
      new StateStoreCorrupt(path, 'not JSON (SyntaxError)'),
    );
  });

  it('valid JSON but the wrong shape: StateStoreCorrupt naming the rule', async () => {
    const { state, pointer } = await pointerWithBoard(JSON.stringify({ session: 0, entries: [] }));
    const path = state.assetPath(state.channelDir('main'), pointer, 'board');
    await expect(savedBoard(state, pointer, 'main')).rejects.toEqual(
      new StateStoreCorrupt(path, 'not a board: expected {session, entries: [{id, author, ts, text, session}]}'),
    );
  });

  it('an entry of the wrong shape is also refused', async () => {
    const { state, pointer } = await pointerWithBoard(
      JSON.stringify({ session: 1, entries: [{ id: 1, author: 'a', ts: 't', text: 'x' }] }),
    );
    const path = state.assetPath(state.channelDir('main'), pointer, 'board');
    await expect(savedBoard(state, pointer, 'main')).rejects.toEqual(
      new StateStoreCorrupt(path, 'not a board: expected {session, entries: [{id, author, ts, text, session}]}'),
    );
  });
});

describe("a team member gone while a later one comes online (the cleanup review's R2-DESIGN-002)", () => {
  /** pair launched — ann, then bea, both persisted — with `gone` done to ann as bea's container starts. */
  function launchPairWith(h: Harness, gone: () => void): Promise<unknown> {
    const onStart = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      if (h.runtime.starts.length === 2) gone();
      onStart(spec);
    };
    return h.supervisor.launchTeam('pair', h.main, h.teamSink).catch((e: unknown) => e);
  }

  /** What the launch told its client: each member's start, never the team's being online. */
  const TOLD = [...memberTold('ann', 'ann-1'), ...memberTold('bea', 'bea-1')];

  it('a persisted member whose stream closed, its exit not yet seen: the team fails naming it, never told it is online; bea is rolled back, ann left to its exit, and nothing of the team stays', async () => {
    const h = await memoryHarness();
    const failed = launchPairWith(h, () => {
      // ann crashes: its channel stream closes, and its container's exit is not seen yet.
      h.supervisor.disconnect(present(h.tokens.get(h.container(0)), "ann's token"));
    });

    const error = await failed;

    const cause = new AgentStartFailed('ann', 'ann-1 left the channel before the whole team was online');
    expect(refusal(error)).toEqual([
      true,
      'pair',
      'ann',
      [],
      'team pair: member "ann" did not start: agent ann did not come online: ann-1 left the channel before the whole team was online',
      cause,
    ]);
    expect(classify(error)).toBe('agent_start');
    expect(h.reports).toEqual(TOLD);
    // bea, still on the channel, is stopped by the rollback, drained with the full grace; ann, on it no more, is not.
    expect(h.runtime.stopRecords.map((r) => [r.name, r.mode, r.graceS])).toEqual([[h.container(1), 'drain', 70]]);
    expect(h.logger.entries.filter((e) => e.event.startsWith('team.'))).toEqual([
      {
        level: 'error',
        event: 'team.launch_failed',
        fields: { team: 'pair', channel: 'main', member: 'ann', stopping: ['bea-1'], error: cause },
      },
    ]);
    // ann's exit, seen now: no agent of the team, nor its persistence, is left on the channel.
    h.runtime.exit(h.container(0), 1);
    await until(() => {
      expect(h.supervisor.hasAgentsOn('main')).toBe(false);
    });
    expect(h.supervisor.list()).toEqual([]);
    expect(h.logger.events('error')).toEqual(['team.launch_failed', 'agent.exited_unexpectedly']);
  });

  it('a member whose stop began, its container not yet gone: the team fails naming it, never told it is online, and its rollback joins that stop', async () => {
    const h = await memoryHarness();
    const drain = h.runtime.onStop;
    // ann's kill is held: its container is not gone until the rollback has stopped bea, the other member.
    let exitAnn!: () => void;
    h.runtime.onStop = (name, mode) => {
      if (name !== h.container(0)) {
        exitAnn();
        return drain(name, mode);
      }
      return new Promise<void>((resolve) => {
        exitAnn = () => {
          h.runtime.exit(name, 137);
          resolve();
        };
      });
    };
    const failed = launchPairWith(h, () => {
      void h.supervisor.stopHandle('main', 'ann-1', 'held a delivery past its bound');
    });

    const error = await failed;

    const cause = new AgentStartFailed('ann', 'ann-1 began stopping before the whole team was online');
    expect(refusal(error)).toEqual([
      true,
      'pair',
      'ann',
      [],
      'team pair: member "ann" did not start: agent ann did not come online: ann-1 began stopping before the whole team was online',
      cause,
    ]);
    expect(h.reports).toEqual(TOLD);
    // ann's own kill, which the rollback joins rather than stopping it again; bea drained with the full grace.
    expect(h.runtime.stopRecords.map((r) => [r.name, r.mode, r.graceS])).toEqual([
      [h.container(0), 'kill', undefined],
      [h.container(1), 'drain', 70],
    ]);
    expect(h.logger.entries.filter((e) => e.event.startsWith('team.'))).toEqual([
      {
        level: 'error',
        event: 'team.launch_failed',
        fields: { team: 'pair', channel: 'main', member: 'ann', stopping: ['ann-1', 'bea-1'], error: cause },
      },
    ]);
    expect([h.supervisor.hasAgentsOn('main'), h.supervisor.list()]).toEqual([false, []]);
    expect(h.logger.events('error')).toEqual(['team.launch_failed']);
  });
});

describe("a reset's jobs (resource-scheduler R30)", () => {
  it("a channel's reset removes its jobs, a line each, even with no state saved; one refused names the job, nothing removed", async () => {
    const asked: unknown[] = [];
    const removing = await harness({
      jobs: {
        reset: (which) => {
          asked.push(which);
          return Promise.resolve({ ok: true, removed: [{ channel: 'main', id: '9f3c2a7b1d4e5f60', bytes: 12 }] });
        },
      },
    });
    expect(await removing.supervisor.state.reset({ channel: 'main' })).toEqual({
      ok: true,
      removed: [{ kind: 'channel', identity: 'main/9f3c2a7b1d4e5f60', asset: 'job', bytes: 12 }],
    });
    // An agent's reset is not the channel's: its jobs are not asked.
    await removing.supervisor.state.reset({ channel: 'main', name: 'kim' });
    expect(asked).toEqual([{ channel: 'main' }]);
    const detail =
      'job 9f3c2a7b1d4e5f60 of channel main is running: cancel it first (asha --cancel-job id=9f3c2a7b1d4e5f60)';
    const refusing = await harness({ jobs: { reset: () => Promise.resolve({ ok: false, detail }) } });
    const removals = vi.spyOn(refusing.state, 'reset');
    expect(await refusing.supervisor.state.reset({ all: true })).toEqual({ ok: false, reason: 'online', detail });
    expect(removals).not.toHaveBeenCalled();
  });

  it("a channel with an agent on it and nothing saved is online to its reset and to all's, its jobs not asked (the late review's R1-RELIABILITY-001)", async () => {
    const asked: unknown[] = [];
    const h = await harness({
      jobs: {
        reset: (which) => {
          asked.push(which);
          return Promise.resolve({ ok: true, removed: [] });
        },
      },
    });
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    expect((await h.state.list()).assets).toEqual([]);
    const online = { ok: false, reason: 'online', detail: 'channel main is online; stop it first (asha --stop)' };
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual(online);
    expect(await h.supervisor.state.reset({ all: true })).toEqual(online);
    expect(asked).toEqual([]);
  });
});

describe("a reset's run models (model-training-team R33)", () => {
  it("a channel's reset removes its run models, a reset of all every channel's, an agent's reset none", async () => {
    const runModels = new RecordingRunModels();
    const h = await harness({ runModels });
    const nothing = (what: string) => ({
      ok: false,
      reason: 'nothing_matches',
      detail: `nothing saved matches ${what}`,
    });
    expect([
      await h.supervisor.state.reset({ channel: 'main' }),
      await h.supervisor.state.reset({ channel: 'main', name: 'kim' }),
      await h.supervisor.state.reset({ all: true }),
    ]).toEqual([nothing('channel=main'), nothing('channel=main name=kim'), nothing('all')]);
    expect(runModels.removed).toEqual(['main', '*']);
  });

  it('a reset refused — its channel online, or a job of it running — removes no run model', async () => {
    const runModels = new RecordingRunModels();
    const online = await harness({ runModels });
    await online.supervisor.launchTeam('solo', online.main, online.teamSink);
    expect(await online.supervisor.state.reset({ channel: 'main' })).toEqual({
      ok: false,
      reason: 'online',
      detail: 'channel main is online; stop it first (asha --stop)',
    });
    const detail =
      'job 9f3c2a7b1d4e5f60 of channel main is running: cancel it first (asha --cancel-job id=9f3c2a7b1d4e5f60)';
    const refusing = await harness({ runModels, jobs: { reset: () => Promise.resolve({ ok: false, detail }) } });
    expect(await refusing.supervisor.state.reset({ all: true })).toEqual({ ok: false, reason: 'online', detail });
    expect(runModels.removed).toEqual([]);
  });
});
