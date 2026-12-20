// A persisted agent's stop, on a fake clock (docs/plans/archive/agent-persistence.md R10; A8a cases 1–9, A13): no signal
// until its delivery in hand is acknowledged — until S+65 s in a full stop — then its checkpoint, bounded by 5 s,
// then `drain` with the whole seconds left to S+70 s and never fewer than 3; with no ack, stop_unsaved and `kill`;
// nothing released once the stop begins; a persisted channel's board checkpointed once its persisted agents are
// checkpointed and its other agents have exited, or at S+2,230 s, the grace of an agent that persists nothing; the whole
// full stop ending at 2,245 s against the CLI's 2,250 s, its other agent draining a model call for its whole grace
// (case 8: 85 s against 90 s, the checkpoint by S+70 s, until film-crew decision 86 raised that grace, corrected from
// 86 s before that); and
// the same sequence run to the bounded stop's deadlines. The filesystem is in memory, so fake time alone drives it.

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, IdentityInUse, boundedStopDeadlines } from '../../src/daemon/agents/index.js';
import { STATE_CHECKPOINT_MS } from '../../src/daemon/agents/persisted.js';
import { stopDaemon } from '../../src/daemon/compose.js';
import { PendingRecord } from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { assetTar, harness, until, type Harness, DISK_LOAD_TIMEOUT_MS } from '../helpers/persistence.js';
import { MemoryStateFs } from '../helpers/state-fakes.js';
import { NO_BOOT_ENSURE } from '../helpers/daemon-fakes.js';

// Real writes and fsyncs: the timeout of disk load (tests/helpers/persistence.ts).
vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const S = 0;
const IDENTITY = { channel: 'main', team: null, name: 'keeper' };

let fs: MemoryStateFs;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: S });
  fs = new MemoryStateFs();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The keeper online on main, holding `delivery` (released, unacknowledged), its copies taking `copyMs` for /memory. */
async function holding(copyMs = 0): Promise<{ h: Harness; c: string; delivery: Delivery }> {
  const h = await harness({ fs });
  await h.supervisor.launchNew('keeper', h.main, h.sink);
  const c = h.container();
  present(h.runtime.contents.get(c), `runtime contents for ${c}`).set(
    '/memory',
    assetTar('memory', { 'u/f.json': 'saved' }),
  );
  h.runtime.onCopy = (_name, path) =>
    path === '/memory' && copyMs > 0
      ? new Promise((resolve) =>
          setTimeout(() => {
            resolve(undefined);
          }, copyMs),
        )
      : Promise.resolve(undefined);
  h.input('task');
  await vi.advanceTimersByTimeAsync(0);
  return { h, c, delivery: present(present(h.inbox.get(c), `inbox for ${c}`)[0], `inbox for ${c}, entry 0`) };
}

/** Advances fake time to `at` ms. */
async function to(at: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(at - Date.now());
}

/** Every runtime.stop, whole: the container, its mode, its grace and the fake time it came. */
const stops = (h: Harness) => h.runtime.stopRecords.map((s) => [s.name, s.mode, s.graceS, s.at]);
const at = (h: Harness, event: string) => h.logger.entries.filter((e) => e.event === event);
const KEEPER_KEY = 'main/-/keeper';
/** The error a checkpoint's bound aborts it with (persisted.ts CheckpointTimedOut), as the record carries it. */
const timedOut = () =>
  Object.assign(new Error('the checkpoint did not finish within its bound'), { name: 'CheckpointTimedOut' });
/** A state.save_failed record whole. */
const saveFailed = (identity: string, asset: string, reason: string, error: Error) => ({
  level: 'error',
  event: 'state.save_failed',
  fields: { identity, asset, reason, error },
});

/**
 * The record's entry for the post `late` made at 1 s in the greeter's conversation: an agent's message, so it holds
 * no user, text or recipient (R9 (a), (h)); recorded before any checkpoint of this run (generation 0).
 */
const lateEntry = (messageId: string, conversation: string) => ({
  messageId,
  conversation,
  deliveryId: 'id0008',
  daemonStartedAt: '1970-01-01T00:00:00.000Z',
  afterGeneration: 0,
  attempts: 0,
  savedAt: '1970-01-01T00:00:01.000Z',
  kind: 'internal',
});

/** What `act` throws; the test fails if it returns. */
function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw, and it returned');
}

describe('the full stop of a persisted agent (A8a cases 1–6)', () => {
  it('(1) an ack at 50 s — past the old 30 s wait — is awaited with no signal, checkpointed, then drained with the seconds left to 70 s', async () => {
    const { h, c, delivery } = await holding(4_900);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(49_999);
    expect(h.runtime.stopRecords).toEqual([]);
    await to(50_000);
    h.ack(c, delivery);
    await to(54_900);
    await stopping;
    expect(stops(h)).toEqual([[c, 'drain', 15, 54_900]]);
    // The turn's writes are in the promoted generation — its /memory the snapshot set above, byte for byte — and its
    // entry is gone.
    expect(at(h, 'state.promoted')).toEqual([
      // 4,608 bytes: memory.tar's 3,072 (memory/, memory/u/, f.json's header and block, the end) and an empty
      // workspace.tar's 1,536.
      {
        level: 'info',
        event: 'state.promoted',
        fields: { identity: KEEPER_KEY, generation: 1, bytes: 4_608, files: 1 },
      },
    ]);
    expect(fs.files.get(`${h.state.agentDir(IDENTITY)}/gen-1/memory.tar`)).toEqual(
      assetTar('memory', { 'u/f.json': 'saved' }),
    );
    expect((await PendingRecord.load({ fs, dir: h.state.agentDir(IDENTITY) })).entries).toEqual([]);
  });

  it('(2) an ack at 64.9 s and a 5 s checkpoint: drain with the 3 s floor at 69.9 s, never 0; it exits 143, agent.exited, no agent.stop_killed', async () => {
    const { h, c, delivery } = await holding(5_000);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(64_900);
    h.ack(c, delivery);
    await to(69_900);
    await stopping;
    expect(stops(h)).toEqual([[c, 'drain', 3, 69_900]]);
    expect(at(h, 'agent.exited')).toEqual([
      { level: 'info', event: 'agent.exited', fields: { handle: 'keep-1', container: c, code: 143 } },
    ]);
    expect(at(h, 'agent.stop_killed')).toEqual([]);
  });

  it('(3) with nothing in flight, it checkpoints at once — before any runtime.stop — then drains with the whole 70 s, the stop having begun at 1 s', async () => {
    const { h, c, delivery } = await holding();
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    const promotedBefore = at(h, 'state.promoted').length;
    await to(1_000);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await vi.advanceTimersByTimeAsync(0);
    await stopping;
    expect(at(h, 'state.promoted')).toHaveLength(promotedBefore + 1);
    expect(h.runtime.calls.filter((l) => l.startsWith('copyOut') || l.startsWith('stop')).slice(-3)).toEqual([
      `copyOut ${c} /memory`,
      `copyOut ${c} /workspace`,
      `stop ${c} drain 70`,
    ]);
    expect(stops(h)).toEqual([[c, 'drain', 70, 1_000]]);
  });

  it('(4) an ack that comes at 66 s: stop_unsaved at 65 s and kill at once; its entry kept for the next run; the late ack not checkpointed', async () => {
    const { h, c, delivery } = await holding();
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(65_000);
    await stopping;
    expect(stops(h)).toEqual([[c, 'kill', undefined, 65_000]]);
    expect(at(h, 'state.stop_unsaved').map((e) => [e.level, e.fields])).toEqual([
      ['warn', { identity: 'main/-/keeper' }],
    ]);
    await to(66_000);
    expect(
      thrownBy(() => {
        h.ack(c, delivery);
      }),
    ).toStrictEqual(new AgentRequestInvalid('token is not a running agent'));
    expect(at(h, 'state.promoted')).toEqual([]);
    expect((await PendingRecord.load({ fs, dir: h.state.agentDir(IDENTITY) })).entries.map((e) => e.text)).toEqual([
      'task',
    ]);
  });

  it('(4b) a container that exits during the ack wait ends the wait then, not at 65 s: stop_unsaved and kill at once; its entry kept for the next run (R234)', async () => {
    const { h, c } = await holding();
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(3_000);
    // The agent is gone before it acked: no ack can come, so nothing is left to wait for.
    h.runtime.exit(c, 137);
    let stoppedAt: number | undefined;
    void stopping.then(() => {
      stoppedAt = Date.now();
    });
    await to(65_000);
    // Before: the wait went on to its 65 s deadline though no ack could come.
    expect(stoppedAt).toBe(3_000);
    expect(at(h, 'state.stop_unsaved').map((e) => [e.level, e.fields])).toEqual([
      ['warn', { identity: 'main/-/keeper' }],
    ]);
    expect(at(h, 'state.promoted')).toEqual([]);
    expect((await PendingRecord.load({ fs, dir: h.state.agentDir(IDENTITY) })).entries.map((e) => e.text)).toEqual([
      'task',
    ]);
  });

  it('(5) a checkpoint that never finishes is abandoned at 5 s, save_failed timeout, the previous generation byte-identical, then drained with the floor or more', async () => {
    const { h, c, delivery } = await holding();
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    const before = new Map(fs.files);
    h.runtime.onCopy = () => new Promise(() => undefined);
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(5_000);
    await stopping;
    expect(at(h, 'state.save_failed')).toEqual([saveFailed(KEEPER_KEY, 'memory', 'timeout', timedOut())]);
    for (const [path, bytes] of before)
      if (path.includes('/gen-1/') || path.endsWith('current.json'))
        expect(present(fs.files.get(path), `file at ${path}`).equals(bytes), path).toBe(true);
    expect([...fs.dirs].filter((d) => /\/gen-\d+$/.test(d))).toEqual([`${h.state.agentDir(IDENTITY)}/gen-1`]);
    expect(stops(h)).toEqual([[c, 'drain', 65, 5_000]]);
  });

  it('(5b) the bound holds whatever hangs: a checkpoint whose write of memory.tar never returns is abandoned at 5 s too, and logged once', async () => {
    const { h, c, delivery } = await holding();
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    const promoted = at(h, 'state.promoted').length;
    let held = false;
    fs.delay = (line) =>
      !held && line.startsWith('write') && line.endsWith('/memory.tar') ? ((held = true), 3_600_000) : 0;
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(5_000);
    await stopping;
    expect(at(h, 'state.save_failed')).toEqual([saveFailed(KEEPER_KEY, 'memory', 'timeout', timedOut())]);
    expect(stops(h)).toEqual([[c, 'drain', 65, 5_000]]);
    // The write returns an hour later: the abandoned generation is discarded, nothing promoted, nothing more logged.
    await to(3_605_000);
    expect(at(h, 'state.promoted')).toHaveLength(promoted);
    expect(at(h, 'state.save_failed')).toEqual([saveFailed(KEEPER_KEY, 'memory', 'timeout', timedOut())]);
    expect([...fs.dirs].filter((d) => /\/gen-\d+$/.test(d))).toEqual([`${h.state.agentDir(IDENTITY)}/gen-1`]);
  });

  it('(5c) outside a stop, a checkpoint that hangs is abandoned at STATE_CHECKPOINT_MS, and the next delivery is released', async () => {
    const { h, c, delivery } = await holding();
    h.input('second');
    await vi.advanceTimersByTimeAsync(0);
    let held = false;
    fs.delay = (line) =>
      !held && line.startsWith('write') && line.endsWith('/memory.tar') ? ((held = true), 3_600_000) : 0;
    h.ack(c, delivery);
    await to(STATE_CHECKPOINT_MS - 1);
    expect(at(h, 'state.save_failed')).toEqual([]);
    expect(present(h.inbox.get(c), `inbox for ${c}`).map((d) => d.message.text)).toEqual(['task']);
    await to(STATE_CHECKPOINT_MS);
    expect(at(h, 'state.save_failed')).toEqual([saveFailed(KEEPER_KEY, 'memory', 'timeout', timedOut())]);
    await vi.advanceTimersByTimeAsync(0);
    expect(present(h.inbox.get(c), `inbox for ${c}`).map((d) => d.message.text)).toEqual(['task', 'second']);
  });

  it('(5d) outside a stop, a timeout names workspace, the asset whose write was held, and that write, returning long after its bound, is discarded quietly, nothing logged or promoted again', async () => {
    const { h, c, delivery } = await holding();
    await vi.advanceTimersByTimeAsync(0);
    let held = false;
    // workspace, the *last* asset: by the time its write finally returns, every asset before it (memory) has
    // already copied cleanly, so copyAssets resolves with no failure of its own — only then does write() see the
    // signal its own bound aborted long ago, and discards the generation itself (PersistedAgent.write()).
    fs.delay = (line) =>
      !held && line.startsWith('write') && line.endsWith('/workspace.tar') ? ((held = true), 3_600_000) : 0;
    h.ack(c, delivery);
    await to(STATE_CHECKPOINT_MS);
    // The timeout names the asset being written when the bound passed — workspace, memory long since copied — as the
    // channel's checkpoint does (R2-SEM-122).
    expect(at(h, 'state.save_failed')).toEqual([saveFailed(KEEPER_KEY, 'workspace', 'timeout', timedOut())]);
    // The write that was abandoned finally returns, an hour after it began: discarded in the background — nothing
    // ever promoted, nothing more said — the comment on PersistedAgent.save() names this exactly (R10's own-bound
    // race, as opposed to a stop's tighter one, which (5), (5b) and (5c) above already cover).
    await to(STATE_CHECKPOINT_MS + 3_600_000 + 10_000);
    expect(at(h, 'state.save_failed')).toEqual([saveFailed(KEEPER_KEY, 'workspace', 'timeout', timedOut())]);
    expect(at(h, 'state.promoted')).toEqual([]);
    expect([...fs.dirs].filter((d) => /\/gen-\d+$/.test(d))).toEqual([]);
  });

  it("a generation already on disk where the checkpoint's own would go fails it write_failed naming the first asset, none being written yet, logged, nothing promoted", async () => {
    const { h, c, delivery } = await holding();
    // Nothing has promoted yet (no pointer): the checkpoint's own begin() would take gen-1 — already there.
    fs.dirs.add(`${h.state.agentDir(IDENTITY)}/gen-1`);
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    expect(at(h, 'state.save_failed')).toEqual([
      saveFailed(
        KEEPER_KEY,
        'memory',
        'write_failed',
        Object.assign(new Error(`EEXIST: ${h.state.agentDir(IDENTITY)}/gen-1`), { code: 'EEXIST' }),
      ),
    ]);
    expect(at(h, 'state.promoted')).toEqual([]);
  });

  it("a copy that fails with a cut stream is copy_failed naming docker cp's detail, never invalid_entry (R1-DESIGN-004)", async () => {
    const { h, c, delivery } = await holding();
    // docker cp dies at once (the container exited before the snapshot): no stream reaches the packer, whose
    // normaliser would fail 'the archive ends before its end marker'. The copy's own outcome is the cause said.
    h.runtime.onCopy = (_name, path) =>
      path === '/memory'
        ? Promise.resolve({ ok: false, detail: 'docker cp x:/memory - exited 1: the container has exited' })
        : Promise.resolve(undefined);
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    expect(at(h, 'state.save_failed')).toEqual([
      saveFailed(
        KEEPER_KEY,
        'memory',
        'copy_failed',
        new Error('docker cp x:/memory - exited 1: the container has exited'),
      ),
    ]);
    expect(at(h, 'state.promoted')).toEqual([]);
  });

  it('a reset holds what it removes: a launch of the identity while it runs is refused identity_in_use, and succeeds after (the completion review, finding 7)', async () => {
    const { h, c, delivery } = await holding();
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    h.runtime.exit(c, 0);
    await vi.advanceTimersByTimeAsync(0);
    fs.delay = (line) => (line.startsWith('remove') && line.endsWith('/keeper') ? 1_000 : 0);
    const resetting = h.supervisor.state.reset({ channel: 'main', name: 'keeper' });
    await vi.advanceTimersByTimeAsync(10);
    await expect(h.supervisor.launchNew('keeper', h.main, h.sink)).rejects.toThrow(new IdentityInUse('main/-/keeper'));
    await to(Date.now() + 1_000);
    // What it removed: the checkpoint the ack promoted, both its assets.
    expect(await resetting).toEqual({
      ok: true,
      removed: [
        { kind: 'agent', identity: KEEPER_KEY, asset: 'memory', bytes: 3_072 },
        { kind: 'agent', identity: KEEPER_KEY, asset: 'workspace', bytes: 1_536 },
      ],
    });
    fs.delay = () => 0;
    const relaunched = await h.supervisor.launchNew('keeper', h.main, h.sink);
    // The launch after it starts the keeper's image again with nothing to restore: what it held is gone.
    const image = present(h.runtime.starts[0], 'the first start').image;
    expect([relaunched.handle, h.runtime.starts.map((s) => [s.image, s.archive === undefined])]).toEqual([
      'keep-2',
      [
        [image, true],
        [image, true],
      ],
    ]);
  });

  it('a stop that lands while a relaunch is still restoring removes the container unstarted, logged agent.exited at info, never agent.container_failed (R3-DESIGN-005)', async () => {
    const { h, c, delivery } = await holding();
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    h.runtime.exit(c, 0);
    await vi.advanceTimersByTimeAsync(0);
    let release = (): void => undefined;
    h.runtime.onRestore = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const launching = h.supervisor.launchNew('keeper', h.main, h.sink).then(
      (agent) => agent.handle,
      (error: unknown) => error,
    );
    await until(async () => {
      await vi.advanceTimersByTimeAsync(0);
      expect(h.runtime.starts).toHaveLength(2);
    });
    const second = present(h.runtime.starts[1], 'the relaunch').name;
    const stopping = h.supervisor.stopAll('daemon stopping');
    await vi.advanceTimersByTimeAsync(0);
    release();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    expect([
      present(h.runtime.starts[1], 'the relaunch').archive === undefined,
      h.tokens.has(second),
      h.logger.entries.filter((e) => e.event === 'agent.exited' && e.fields['container'] === second),
      at(h, 'agent.container_failed'),
      String(await launching),
    ]).toEqual([
      false,
      false,
      [
        {
          level: 'info',
          event: 'agent.exited',
          fields: {
            handle: null,
            container: second,
            code: null,
            detail: `container ${second} was stopped before it started, and removed`,
          },
        },
      ],
      [],
      `AgentStartFailed: agent ${second} did not come online: container failed: container ${second} was stopped before it started, and removed`,
    ]);
  });

  it("(6) a delivery another agent posts to it during the ack wait is recorded and synced, never released — not even when the stop's checkpoint is promoted — and kept for the next run", async () => {
    const { h, c, delivery } = await holding();
    await h.supervisor.launchNew('greeter', h.main, h.sink);
    const g = h.container(1);
    h.input('for greeter', 'ivy', 'keep-2');
    await vi.advanceTimersByTimeAsync(0);
    const held = present(present(h.inbox.get(g), `inbox for ${g}`)[0], `inbox for ${g}, entry 0`);
    h.runtime.onStop = (name, mode) => {
      // The greeter drains for 10 s, finishing its turn — which posts to the keeper — while the stop runs.
      if (name === g)
        setTimeout(() => {
          h.runtime.exit(name, 143);
        }, 10_000);
      else h.runtime.exit(name, mode === 'drain' ? 143 : 137);
      return Promise.resolve();
    };
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(1_000);
    const before = fs.calls.length;
    const late = h.supervisor.post(
      present(h.tokens.get(g), `token for ${g}`),
      { kind: 'internal', conversation: held.message.conversation, to: 'keep-1', text: 'late' },
      'c'.repeat(16),
    );
    await vi.advanceTimersByTimeAsync(0);
    // Recorded and synced: the record replaced, then its directory fsynced, and nothing else.
    expect(fs.calls.slice(before)).toEqual([
      `replace ${h.state.agentDir(IDENTITY)}/pending.json`,
      `fsyncDir ${h.state.agentDir(IDENTITY)}`,
    ]);
    await to(2_000);
    h.ack(c, delivery);
    await to(20_000);
    await stopping;
    expect(present(h.inbox.get(c), `inbox for ${c}`).map((d) => d.message.text)).toEqual(['task']);
    expect((await PendingRecord.load({ fs, dir: h.state.agentDir(IDENTITY) })).entries).toEqual([
      lateEntry(late.id, held.message.conversation),
    ]);
  });
});

describe("a persisted channel's final checkpoint, and the whole stop's timing (A8a cases 7, 8)", () => {
  /**
   * pat, the member that persists nothing, drains for `exitMs` after its stop, then exits `code`, its stop returning then
   * as `docker stop` does once the container has gone; any other stop exits at once.
   */
  function patExitsAfter(h: Harness, pat: string, exitMs: number, code = 137): void {
    h.runtime.onStop = (name, mode) => {
      if (name === pat && mode === 'drain')
        return new Promise((resolve) =>
          setTimeout(() => {
            h.runtime.exit(name, code);
            resolve();
          }, exitMs),
        );
      h.runtime.exit(name, mode === 'drain' ? 143 : 137);
      return Promise.resolve();
    };
  }

  /** Each /memory copy takes `ms` of fake time. */
  function memoryCopyTakes(h: Harness, ms: number): void {
    h.runtime.onCopy = (_n, path) =>
      path === '/memory'
        ? new Promise((resolve) =>
            setTimeout(() => {
              resolve(undefined);
            }, ms),
          )
        : Promise.resolve(undefined);
  }

  /** The fake time of each create of the board's file — each channel checkpoint's start — from now on. */
  function boardCreates(): number[] {
    const times: number[] = [];
    const delay = fs.delay;
    fs.delay = (line) => {
      if (line.startsWith('create') && line.endsWith('/board.json')) times.push(Date.now());
      return delay(line);
    };
    return times;
  }

  /** The mixed team online on main, lee holding a delivery: its container names and that delivery. */
  async function mixed(): Promise<{ h: Harness; lee: string; pat: string; delivery: Delivery }> {
    const h = await harness({ fs });
    await h.supervisor.launchTeam('mixed', h.main, h.teamSink);
    const [lee, pat] = [h.container(0), h.container(1)];
    h.input('for lee', 'ivy', 'lee-1');
    await vi.advanceTimersByTimeAsync(0);
    return {
      h,
      lee,
      pat,
      delivery: present(present(h.inbox.get(lee), `inbox for ${lee}`)[0], `inbox for ${lee}, entry 0`),
    };
  }

  /** The promotions logged so far, as [identity, generation]. */
  const promotions = (h: Harness) => at(h, 'state.promoted').map((e) => [e.fields['identity'], e.fields['generation']]);

  it("(7) starts only once the persisted agent's checkpoint is promoted and the other agent has exited by itself, at 40 s, before any deadline", async () => {
    const { h, lee, pat, delivery } = await mixed();
    patExitsAfter(h, pat, 40_000, 143);
    const creates = boardCreates();
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(20_000);
    h.ack(lee, delivery);
    await to(39_999);
    // The board's checkpoint that follows every ack on the channel, and lee's, are promoted at 20 s; the final one
    // waits for pat.
    expect([promotions(h), creates]).toEqual([
      [
        ['main', 1],
        ['main/mixed/lee', 1],
      ],
      [20_000],
    ]);
    await to(40_000);
    await stopping;
    expect([promotions(h), creates]).toEqual([
      [
        ['main', 1],
        ['main/mixed/lee', 1],
        ['main', 2],
      ],
      [20_000, 40_000],
    ]);
    expect(stops(h)).toEqual([
      [pat, 'drain', 2230, 0],
      [lee, 'drain', 50, 20_000],
    ]);
  });

  it("(7) waits for the other agent past 70 s: it exits by itself at 100 s, inside its 2,230 s grace, and what it finished then is in the final checkpoint (film-crew decision 86's short review, R1-DESIGN-001)", async () => {
    const { h, lee, pat, delivery } = await mixed();
    patExitsAfter(h, pat, 100_000, 143);
    const creates = boardCreates();
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(20_000);
    h.ack(lee, delivery);
    await to(99_999);
    // The board's checkpoint that follows every ack on the channel, and lee's, are promoted at 20 s; the final one
    // waits for pat.
    expect([promotions(h), creates]).toEqual([
      [
        ['main', 1],
        ['main/mixed/lee', 1],
      ],
      [20_000],
    ]);
    await to(100_000);
    await stopping;
    expect([promotions(h), creates]).toEqual([
      [
        ['main', 1],
        ['main/mixed/lee', 1],
        ['main', 2],
      ],
      [20_000, 100_000],
    ]);
    expect(stops(h)).toEqual([
      [pat, 'drain', 2230, 0],
      [lee, 'drain', 50, 20_000],
    ]);
  });

  it("(7) the other way round: with the other agent gone at 10 s, it starts only once the persisted agent's checkpoint, acknowledged at 20 s and copying for 4.9 s, is promoted at 24.9 s", async () => {
    const { h, lee, pat, delivery } = await mixed();
    patExitsAfter(h, pat, 10_000);
    memoryCopyTakes(h, 4_900);
    const creates = boardCreates();
    const stopping = h.supervisor.stopAll('daemon stopping');
    await to(20_000);
    h.ack(lee, delivery);
    await to(24_899);
    // Only the board's checkpoint that follows the ack: lee's is still copying, and the final one waits for it.
    expect([promotions(h), creates]).toEqual([[['main', 1]], [20_000]]);
    await to(24_900);
    await stopping;
    expect([promotions(h), creates]).toEqual([
      [
        ['main', 1],
        ['main/mixed/lee', 1],
        ['main', 2],
      ],
      [20_000, 24_900],
    ]);
    expect(stops(h)).toEqual([
      [pat, 'drain', 2230, 0],
      [lee, 'drain', 45, 24_900],
    ]);
  });

  it('(8) the worst case ends daemon.stopped at 2,245.000 s: an ack at 64.999 s and a 5 s checkpoint, the other agent killed at its 2,230 s grace, the channel 2,230–2,235 s, then the reclaim (1 s) beside the model servers (10 s; extension-modules A38 (d): 85.000 s until film-crew decision 86, corrected from 86.000 s)', async () => {
    const { h, lee, pat, delivery } = await mixed();
    patExitsAfter(h, pat, 2_230_000);
    memoryCopyTakes(h, 5_000);
    // The board's final write takes its whole 5 s.
    fs.delay = (line) => (line.startsWith('write') && line.endsWith('/board.json') && Date.now() >= 70_000 ? 5_000 : 0);
    const creates = boardCreates();
    // Each of the stop's own steps with the fake time it came; the reclaim's and the model servers' ends too.
    const steps: [string, number][] = [];
    const step = (name: string): void => {
      steps.push([name, Date.now()]);
    };
    const stopped = stopDaemon({
      bootEnsure: NO_BOOT_ENSURE,
      pythonServers: { stopAll: () => Promise.resolve() },
      jobs: { stopAll: () => Promise.resolve() },
      runModels: { releaseAll: () => undefined },
      scheduler: { stop: () => Promise.resolve() },
      logger: h.logger,
      beginStopping: () => {
        step('beginStopping');
        return Promise.resolve(undefined);
      },
      removeDaemonFile: () => {
        step('removeDaemonFile');
        return Promise.resolve(undefined);
      },
      supervisor: h.supervisor,
      closeServer: () => {
        step('closeServer');
        return Promise.resolve(undefined);
      },
      runtime: {
        reclaim: () => {
          step('reclaim');
          return new Promise((resolve) =>
            setTimeout(() => {
              step('reclaim ended');
              resolve({ rules: 0, containers: 0, network: false, volumes: 0, networks: 0 });
            }, 1_000),
          );
        },
      },
      moduleHost: {
        reclaimBegins: () => {
          step('reclaimBegins');
        },
      },
      modelServer: {
        stopAll: () => {
          step('modelServer.stopAll');
          return new Promise((resolve) =>
            setTimeout(() => {
              step('modelServer.stopAll ended');
              resolve();
            }, 10_000),
          );
        },
      },
      closeTraces: () => {
        step('closeTraces');
      },
      release: () => {
        step('release');
        return Promise.resolve(undefined);
      },
    });
    let ended = false;
    const ending = stopped.then(() => {
      ended = true;
    });
    await to(64_999);
    h.ack(lee, delivery);
    await to(2_244_999);
    // A millisecond before 2,245 s it has not ended: the agents' stop ended at 2,235 s — lee's checkpoint, its copy
    // taking the whole of its 5 s bound, ended by that bound at 69.999 s; pat, draining a model call, killed at its
    // 2,230 s grace; the board's final checkpoint, waiting for pat, from 2,230 s, ended by its 5 s bound at 2,235 s — and
    // the model servers' 10 s from then still run.
    const beforeEnd: [string, number][] = [
      ['beginStopping', 0],
      ['closeServer', 2_235_000],
      ['modelServer.stopAll', 2_235_000],
      ['reclaimBegins', 2_235_000],
      ['reclaim', 2_235_000],
      ['reclaim ended', 2_236_000],
    ];
    const patLog = join(h.home, 'logs', 'agents', `${pat}.log`);
    expect([
      ended,
      h.logger.events().includes('daemon.stopped'),
      steps,
      creates,
      promotions(h),
      h.logger.entries.filter((e) => e.level !== 'info'),
    ]).toEqual([
      false,
      false,
      beforeEnd,
      [64_999, 2_230_000],
      [['main', 1]],
      [
        saveFailed('main/mixed/lee', 'memory', 'timeout', timedOut()),
        {
          level: 'error',
          event: 'agent.stop_killed',
          fields: {
            handle: 'pat-1',
            container: pat,
            code: 137,
            logFile: patLog,
            error: new Error(`killed 2230 s after SIGTERM, before it exited by itself; its log: ${patLog}`),
          },
        },
        saveFailed('main', 'board', 'timeout', timedOut()),
      ],
    ]);
    await to(2_245_000);
    expect([ended, steps, h.logger.events().at(-1)]).toEqual([
      true,
      [
        ...beforeEnd,
        ['modelServer.stopAll ended', 2_245_000],
        ['closeTraces', 2_245_000],
        ['release', 2_245_000],
        ['removeDaemonFile', 2_245_000],
      ],
      'daemon.stopped',
    ]);
    await ending;
    expect(stops(h)).toEqual([
      [pat, 'drain', 2230, 0],
      [lee, 'drain', 3, 69_999],
    ]);
  });
});

describe("a stop's timeline is fake time's alone (the portal's completion review, finding 5)", () => {
  // Case (8) timed out about once in 200 loaded runs: an agent's exit read its log file's tail on the way to `gone`,
  // which every stop waits on, so a real read finishing after fake time had moved on shifted the stop (75 s, 85 s, or
  // never). The tail is for a launch that failed; a stop must not wait on reading it.
  it("an online agent's stop ends with no read of its log: with the log a FIFO nobody writes, the stop still ends", async () => {
    const { h, c, delivery } = await holding();
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    // Opening a FIFO with no writer never returns: a read of the log would hold the stop for ever.
    execFileSync('mkfifo', [join(h.home, 'logs', 'agents', `${c}.log`)]);
    let ended = false;
    void h.supervisor.stopAll('daemon stopping').then(() => (ended = true));
    await vi.advanceTimersByTimeAsync(0);
    // Real turns of the event loop: none is needed, and a read could not finish in them anyway.
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect([ended, Date.now()]).toEqual([true, 0]);
    expect(at(h, 'agent.exited').map((e) => e.fields['container'])).toEqual([c]);
  });
});

describe("the persisted stop run to the bounded stop's deadlines (A8a case 9)", () => {
  it('an ack at 29 s: a checkpoint ending by 34 s, then drain with 6 s (40 − 34)', async () => {
    const { h, c, delivery } = await holding(4_900);
    const stopping = h.supervisor.stopAll('SIGTERM', boundedStopDeadlines(0));
    await to(29_000);
    h.ack(c, delivery);
    await to(34_000);
    await stopping;
    expect(stops(h)).toEqual([[c, 'drain', 6, 33_900]]);
  });

  it('no ack by 30 s: stop_unsaved and kill at 30 s', async () => {
    const { h, c } = await holding();
    const stopping = h.supervisor.stopAll('SIGTERM', boundedStopDeadlines(0));
    await to(30_000);
    await stopping;
    expect(stops(h)).toEqual([[c, 'kill', undefined, 30_000]]);
    expect(at(h, 'state.stop_unsaved')).toEqual([
      { level: 'warn', event: 'state.stop_unsaved', fields: { identity: KEEPER_KEY } },
    ]);
  });

  it('a checkpoint still running at T+35 s is abandoned, timeout; a channel checkpoint starting at T+35 s is abandoned at T+40 s', async () => {
    const h = await harness({ fs });
    await h.supervisor.launchTeam('mixed', h.main, h.teamSink);
    await to(32_000);
    // The stop's clock started 32 s ago (T = 0): nothing in flight, the checkpoint starts now, capped at T+35 s.
    h.runtime.onCopy = () => new Promise(() => undefined);
    const boardCreates: number[] = [];
    fs.delay = (line) => {
      if (line.startsWith('create') && line.endsWith('/board.json')) boardCreates.push(Date.now());
      return line.startsWith('write') && line.endsWith('/board.json') ? 60_000 : 0;
    };
    const stopping = h.supervisor.stopAll('SIGTERM', boundedStopDeadlines(0));
    // Neither abandoned a millisecond early: lee's checkpoint runs to T+35 s, the channel's from then to T+40 s.
    await to(34_999);
    expect([at(h, 'state.save_failed'), boardCreates]).toEqual([[], []]);
    await to(35_000);
    const lee = saveFailed('main/mixed/lee', 'memory', 'timeout', timedOut());
    expect([at(h, 'state.save_failed'), boardCreates]).toEqual([[lee], [35_000]]);
    await to(39_999);
    expect(at(h, 'state.save_failed')).toEqual([lee]);
    await to(40_000);
    await stopping;
    expect(at(h, 'state.save_failed')).toEqual([lee, saveFailed('main', 'board', 'timeout', timedOut())]);
  });
});

describe("one channel's stop of a persisted agent (docs/plans/archive/portal-demo-stop.md R2): as the daemon's full stop, from its own start", () => {
  it("no ack by 65 s: stop_unsaved and kill at 65 s; its entry kept for the next run, as at the daemon's stop, not removed as agent_exited", async () => {
    const { h, c } = await holding();

    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await to(65_000);
    await expect(stopping).resolves.toEqual(['keep-1']);

    expect(stops(h)).toEqual([[c, 'kill', undefined, 65_000]]);
    expect(at(h, 'state.stop_unsaved').map((e) => [e.level, e.fields])).toEqual([
      ['warn', { identity: 'main/-/keeper' }],
    ]);
    expect(at(h, 'state.redelivery_failed')).toEqual([]);
    expect((await PendingRecord.load({ fs, dir: h.state.agentDir(IDENTITY) })).entries.map((e) => e.text)).toEqual([
      'task',
    ]);
  });

  it('a checkpoint that never finishes is abandoned at 5 s, save_failed timeout, then drained with the seconds left to 70 s', async () => {
    const { h, c, delivery } = await holding();
    h.ack(c, delivery);
    await vi.advanceTimersByTimeAsync(0);
    h.runtime.onCopy = () => new Promise(() => undefined);

    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await to(5_000);
    await stopping;

    expect(at(h, 'state.save_failed')).toEqual([saveFailed(KEEPER_KEY, 'memory', 'timeout', timedOut())]);
    expect(stops(h)).toEqual([[c, 'drain', 65, 5_000]]);
  });

  it('releases no delivery to a persisted agent once the stop begins: one posted to it then is recorded, never released, and kept', async () => {
    const { h, c, delivery } = await holding();
    await h.supervisor.launchNew('greeter', h.main, h.sink);
    const g = h.container(1);
    h.input('for greeter', 'ivy', 'keep-2');
    await vi.advanceTimersByTimeAsync(0);
    const held = present(present(h.inbox.get(g), `inbox for ${g}`)[0], `inbox for ${g}, entry 0`);
    h.runtime.onStop = (name, mode) => {
      // The greeter drains for 10 s, finishing its turn — which posts to the keeper — while the stop runs.
      if (name === g)
        setTimeout(() => {
          h.runtime.exit(name, 143);
        }, 10_000);
      else h.runtime.exit(name, mode === 'drain' ? 143 : 137);
      return Promise.resolve();
    };

    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await to(1_000);
    const late = h.supervisor.post(
      present(h.tokens.get(g), `token for ${g}`),
      { kind: 'internal', conversation: held.message.conversation, to: 'keep-1', text: 'late' },
      'c'.repeat(16),
    );
    await to(2_000);
    h.ack(c, delivery);
    await to(20_000);
    await stopping;

    expect(present(h.inbox.get(c), `inbox for ${c}`).map((d) => d.message.text)).toEqual(['task']);
    expect((await PendingRecord.load({ fs, dir: h.state.agentDir(IDENTITY) })).entries).toEqual([
      lateEntry(late.id, held.message.conversation),
    ]);
  });

  it("a daemon stop that comes during a channel's stop leaves the channel's final checkpoint to it: once, and no EEXIST", async () => {
    const h = await harness({ fs });
    await h.supervisor.launchTeam('pair', h.main, h.teamSink);
    const boards = () => fs.calls.filter((l) => l.startsWith('create') && l.endsWith('/board.json')).length;
    const before = boards();
    fs.delay = (line) => (line.startsWith('write') && line.endsWith('/board.json') ? 2_000 : 0);

    const channelStop = h.supervisor.stopChannel('main', 'cli', () => undefined);
    await to(500);
    const daemonStop = h.supervisor.stopAll('daemon stopping');
    await to(20_000);
    await channelStop;
    await daemonStop;

    expect(at(h, 'state.save_failed')).toEqual([]);
    expect(boards() - before).toBe(1);
  });

  it('a board checkpoint an ack begins during the stop is bounded by 5 s, not the 60 s of a checkpoint outside a stop', async () => {
    const h = await harness({ fs });
    await h.supervisor.launchTeam('pair', h.main, h.teamSink);
    const [ann, bea] = [h.container(0), h.container(1)];
    h.input('for ann', 'ivy', 'ann-1');
    h.input('for bea', 'ivy', 'bea-1');
    await vi.advanceTimersByTimeAsync(0);
    const forAnn = present(present(h.inbox.get(ann), `inbox for ${ann}`)[0], `inbox for ${ann}, entry 0`);
    const forBea = present(present(h.inbox.get(bea), `inbox for ${bea}`)[0], `inbox for ${bea}, entry 0`);
    fs.delay = (line) => (line.startsWith('write') && line.endsWith('/board.json') ? 60_000 : 0);
    const boardFailures = () =>
      at(h, 'state.save_failed')
        .filter((e) => e.fields['identity'] === 'main')
        .map((e) => e.fields['reason']);

    const stopping = h.supervisor.stopChannel('main', 'cli', () => undefined);
    // ann's ack begins its checkpoint and the board's; bea still holds hers, so the channel's final has not begun.
    await to(20_000);
    h.ack(ann, forAnn);
    await to(24_999);
    expect(boardFailures()).toEqual([]);
    await to(25_000);
    expect(boardFailures()).toEqual(['timeout']);
    await to(30_000);
    h.ack(bea, forBea);
    await to(90_000);
    await stopping;
  });
});
