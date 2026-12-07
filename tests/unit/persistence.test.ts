// A persisted agent, model-free (docs/plans/archive/agent-persistence.md R2–R4, R6, R8–R13; A2, A5, A7, A8's model-free
// tests, A10, A11, A13): FakeRuntime as the container, the test as the agent, the real state store on MemoryStateFs —
// every call resolving in a microtask — under fake timers, so fake time alone drives each case and no verdict waits on
// a disk or the real clock (R2-REL-012). A delivery is recorded and synced before it is made; the next is held until
// the ack's checkpoint is promoted; a restart resumes the state byte for byte and re-sends an unsaved user's message
// once, to the agent alone. `flush` runs everything due now; an absence is asserted after it, when nothing left to
// happen could. Every case runs so, where state is kept too: the modes the real filesystem gives are state-fs.test.ts's.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AgentStartFailed,
  IdentityInUse,
  StateImageMismatch,
  StateSchemaChanged,
  TeamLaunchFailed,
} from '../../src/daemon/agents/index.js';
import { resetCommand } from '../../src/daemon/agents/persisted.js';
import { CallRefused, PendingFull } from '../../src/daemon/channel/index.js';
import { serializeError } from '../../src/daemon/log.js';
import {
  PENDING_MAX_ENTRIES,
  PendingRecord,
  readStoredEntries,
  type PendingEntry,
} from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RETRY_LINE, type ConversationMessage, type Delivery } from '../../src/shared/protocol.js';
import { describeMessage } from '../../src/agent-sdk/channel.js';
import {
  KEEPER,
  assetTar,
  harness,
  persistenceRoot,
  type Harness,
  DISK_LOAD_TIMEOUT_MS,
} from '../helpers/persistence.js';
import { InjectedFault, MemoryStateFs, SpyFs } from '../helpers/state-fakes.js';

// Real writes and fsyncs: the timeout of disk load (tests/helpers/persistence.ts).
vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const IDENTITY = { channel: 'main', team: null, name: 'keeper' };
const KEY = 'main/-/keeper';
/** The fake time each case starts at: the earlier run's day. */
const NOW = Date.parse('2026-09-28T00:00:00.000Z');

let fs: MemoryStateFs;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW });
  fs = new MemoryStateFs();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Runs every microtask, and every timer due now: the in-memory store's writes and the fake agents' connects. */
async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

/** Launches the keeper alone on main and waits until it is online. */
async function launchKeeper(h: Harness): Promise<string> {
  const agent = await h.supervisor.launchNew('keeper', h.main, h.sink);
  return agent.handle;
}

/** What the keeper's container holds, as the test sets it: its /memory and /workspace. */
function holds(h: Harness, container: string, memory: Record<string, string>, workspace: Record<string, string>): void {
  const contents = present(h.runtime.contents.get(container), `runtime contents for ${container}`);
  contents.set('/memory', assetTar('memory', memory));
  contents.set('/workspace', assetTar('workspace', workspace));
}

/** The deliveries a container has received once everything due has run: exactly `n`. */
async function received(h: Harness, container: string, n: number): Promise<Delivery[]> {
  await flush();
  const inbox = present(h.inbox.get(container), `inbox for ${container}`);
  expect(inbox).toHaveLength(n);
  return inbox;
}

/** The record of unsaved deliveries in the store, read through the filesystem the harness's store runs on. */
const record = (h: Harness, identity: typeof IDENTITY | { channel: string; team: string; name: string } = IDENTITY) =>
  PendingRecord.load({ fs: h.fs, dir: h.state.agentDir(identity) });

/** The checkpoints ended so far: promoted, or their save failed. */
const checkpoints = (h: Harness) =>
  h.logger.entries.filter((e) => e.event === 'state.promoted' || e.event === 'state.save_failed').length;

/** Acks a delivery, runs what follows, and checks one more checkpoint has ended and the conversation has no worker. */
async function ackAndSave(h: Harness, container: string, delivery: Delivery): Promise<void> {
  const before = checkpoints(h);
  h.ack(container, delivery);
  await flush();
  expect([checkpoints(h), h.main.working(delivery.message.conversation)]).toEqual([before + 1, []]);
}

/** Every warn and error record, whole: what a test rules in, and everything else out. */
const failures = (h: Harness) => h.logger.entries.filter((e) => e.level !== 'info');
/** The records of `event`, whole. */
const at = (h: Harness, event: string) => h.logger.entries.filter((e) => e.event === event);

/** A state.save_failed record whole. */
const saveFailed = (asset: string, reason: string, error: Error, identity = KEY) => ({
  level: 'error',
  event: 'state.save_failed',
  fields: { identity, asset, reason, error },
});
/** A state.redelivery_failed record whole: a delivery of this run that ended without an ack. */
const redeliveryFailed = (reason: string, identity = KEY) => ({
  level: 'error',
  event: 'state.redelivery_failed',
  fields: { identity, reason, error: new Error(`an unsaved delivery ended without an ack: ${reason}`) },
});
/** A state.redelivery_failed record whole: an earlier run's entry the launch cannot re-send. */
const notResent = (reason: string, identity = KEY) => ({
  level: 'error',
  event: 'state.redelivery_failed',
  fields: { identity, reason, error: new Error(`an unsaved delivery cannot be re-sent: ${reason}`) },
});
/** A state.pending_found record whole: the launch found `entries` from an earlier run, the oldest saved at `savedAt`. */
const pendingFound = (entries: number, savedAt: string, identity = KEY) => ({
  level: 'warn',
  event: 'state.pending_found',
  fields: { identity, entries, savedAt },
});
/** A channel.notice record whole. */
const noticed = (conversation: string | null, text: string) => ({
  level: 'info',
  event: 'channel.notice',
  fields: { channel: 'main', conversation, text },
});
const overWorkspace = () => new Error('workspace/f256.md: workspace is over its bound of 256 files');
const overMemory = () => new Error('memory/u1/facts.json: memory is over its bound of 67108864 bytes');
const notSavedNotice = (reason: string) =>
  `⚠ keep-1's state is not being saved (${reason}); what it does from now on is lost when it stops`;

/** 257 files of /workspace: past its bound of 256, so every checkpoint fails over_bound (R6). */
const pastWorkspaceBound = () => Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`f${String(i)}.md`, 'x']));

describe('a delivery to a persisted agent (R9 (a), R10; A8 test 1, A13)', () => {
  it("is recorded — written, then its directory fsynced — before it is made; and the next is held until the ack's checkpoint is promoted", async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    const c = h.container();
    const dir = h.state.agentDir(IDENTITY);
    // The agent's receipt of each delivery, in the same record as the filesystem's calls.
    const inbox = present(h.inbox.get(c), `inbox for ${c}`);
    const push = inbox.push.bind(inbox);
    inbox.push = (...d) => {
      fs.calls.push(`deliver ${present(d[0], 'the pushed delivery').message.text}`);
      return push(...d);
    };
    fs.calls.length = 0;
    const relevant = () =>
      fs.calls.filter((l) => l.includes('pending.json') || l.startsWith('deliver') || l === `fsyncDir ${dir}`);
    // The record's write and its directory's sync each take 1 s of fake time: the delivery waits for both to finish.
    fs.delay = (line) => (line === `replace ${dir}/pending.json` || line === `fsyncDir ${dir}` ? 1_000 : 0);
    h.input('one');
    await vi.advanceTimersByTimeAsync(999);
    expect(relevant()).toEqual([`replace ${dir}/pending.json`]);
    await vi.advanceTimersByTimeAsync(1);
    expect(relevant()).toEqual([`replace ${dir}/pending.json`, `fsyncDir ${dir}`]);
    await vi.advanceTimersByTimeAsync(999);
    expect(relevant()).toEqual([`replace ${dir}/pending.json`, `fsyncDir ${dir}`]);
    // Its entry written and its directory synced, then — only then — the delivery made.
    await vi.advanceTimersByTimeAsync(1);
    expect(relevant()).toEqual([`replace ${dir}/pending.json`, `fsyncDir ${dir}`, 'deliver one']);
    fs.delay = () => 0;
    h.input('two');
    await flush();
    // "two" is recorded, and waits: one delivery at a time, the next only after the ack's checkpoint.
    expect(relevant()).toEqual([
      `replace ${dir}/pending.json`,
      `fsyncDir ${dir}`,
      'deliver one',
      `replace ${dir}/pending.json`,
      `fsyncDir ${dir}`,
    ]);
    expect(inbox.map((d) => d.message.text)).toEqual(['one']);
    holds(h, c, { 'a/facts.json': '1' }, { 'notes.md': 'n' });
    // The checkpoint's pointer write takes 1 s: "two" is not released until the checkpoint is promoted.
    fs.delay = (line) => (line === `replace ${dir}/current.json` ? 1_000 : 0);
    const firstDelivery = present(inbox[0], 'inbox entry 0');
    h.ack(c, firstDelivery);
    await vi.advanceTimersByTimeAsync(999);
    expect([
      inbox.map((d) => d.message.text),
      h.main.working(firstDelivery.message.conversation),
      at(h, 'state.promoted'),
    ]).toEqual([['one'], ['keep-1'], []]);
    await vi.advanceTimersByTimeAsync(1);
    expect(inbox.map((d) => d.message.text)).toEqual(['one', 'two']);
    // The checkpoint followed the ack: promoted, naming it, holding the snapshot, and its entry cleared from the record.
    const memoryTar = assetTar('memory', { 'a/facts.json': '1' });
    const workspaceTar = assetTar('workspace', { 'notes.md': 'n' });
    expect([fs.files.get(`${dir}/gen-1/memory.tar`), fs.files.get(`${dir}/gen-1/workspace.tar`)]).toEqual([
      memoryTar,
      workspaceTar,
    ]);
    expect(await h.state.readAgentPointer(IDENTITY)).toEqual({
      kind: 'agent',
      generation: 1,
      savedAt: '2026-09-28T00:00:02.000Z',
      recipe: 'keeper',
      image: 'keeper-image',
      source: present(h.runtime.images[0], 'the image built for the keeper').sourceDigest,
      schema: '1',
      // Each tar's 512-byte blocks: memory/, memory/a/, facts.json's header and its block, the 1,024-byte end;
      // workspace/, notes.md's header and its block, the end.
      assets: {
        memory: { bytes: 3_072, files: 1, sha256: sha(memoryTar) },
        workspace: { bytes: 2_560, files: 1, sha256: sha(workspaceTar) },
      },
      lastDelivery: firstDelivery.deliveryId,
      handle: 'keep-1',
    });
    expect((await record(h)).entries.map((e) => e.text)).toEqual(['two']);
    expect(at(h, 'state.promoted')).toEqual([
      { level: 'info', event: 'state.promoted', fields: { identity: KEY, generation: 1, bytes: 5_632, files: 2 } },
    ]);
    // The container was asked for its two assets once each, and nothing else after its start.
    expect(h.runtime.calls.slice(h.runtime.calls.indexOf(`start ${c}`))).toEqual([
      `start ${c}`,
      `copyOut ${c} /memory`,
      `copyOut ${c} /workspace`,
    ]);
    expect(failures(h)).toEqual([]);
  });

  it('counts a held delivery in the working set, and starts its bound at its release, not its posting (R10; A8 test 9)', async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    const c = h.container();
    h.input('one');
    const second = h.input('two');
    await flush();
    expect(present(h.inbox.get(c), `inbox for ${c}`).map((d) => d.message.text)).toEqual(['one']);
    expect(h.main.working(second.conversation)).toEqual(['keep-1']);
    // Held behind "one" for longer than its own 120 s bound: it does not expire while held.
    await vi.advanceTimersByTimeAsync(KEEPER.messageTimeoutMs - 1);
    h.ack(c, present(present(h.inbox.get(c), `inbox for ${c}`)[0], `inbox for ${c}, entry 0`));
    await flush();
    expect(present(h.inbox.get(c), `inbox for ${c}`).map((d) => d.message.text)).toEqual(['one', 'two']);
    await vi.advanceTimersByTimeAsync(KEEPER.messageTimeoutMs - 1);
    expect(failures(h)).toEqual([]);
    // Its bound runs from its release: it expires 120 s after it, not after its posting.
    await vi.advanceTimersByTimeAsync(1);
    const two = present(present(h.inbox.get(c), `inbox for ${c}`)[1], `inbox for ${c}, entry 1`);
    expect(failures(h)).toEqual([
      {
        level: 'error',
        event: 'channel.delivery_timeout',
        fields: {
          channel: 'main',
          conversation: second.conversation,
          deliveryId: two.deliveryId,
          handle: 'keep-1',
          error: new Error(`keep-1 did not ack delivery ${two.deliveryId} within its bound`),
        },
      },
      redeliveryFailed('expired'),
    ]);
  });
});

describe('a failed save (R6; A5)', () => {
  it('is logged at error, noticed on the channel once per run, and the agent keeps running: its next delivery is made', async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    const c = h.container();
    // /workspace past its bound of 256 files: the copy is stopped at the entry over it.
    holds(h, c, { 'a/f.json': 'x' }, pastWorkspaceBound());
    const one = h.input('one');
    h.watch(one.conversation);
    h.input('two');
    const [first] = await received(h, c, 1);
    await ackAndSave(h, c, present(first, 'the first delivery'));
    expect(failures(h)).toEqual([saveFailed('workspace', 'over_bound', overWorkspace())]);
    // The notice, in the conversation the save followed, from the harness, before the conversation settled.
    const notices = h.events.filter(
      (e) => e.type === 'message' && e.message.from === 'asha' && e.message.kind === 'status',
    );
    expect(notices.map((e) => (e as { message: { text: string } }).message.text)).toEqual([
      notSavedNotice('over_bound'),
    ]);
    // Still running: the next delivery is made.
    const both = await received(h, c, 2);
    expect(both.map((d) => d.message.text)).toEqual(['one', 'two']);
    // No generation was promoted; the acknowledged turn's entry went with the ack.
    expect(await h.state.readAgentPointer(IDENTITY)).toBeUndefined();
    await ackAndSave(h, c, present(both[1], 'the second delivery'));
    // A second failure in the same run: logged, not noticed again.
    expect(failures(h)).toEqual([
      saveFailed('workspace', 'over_bound', overWorkspace()),
      saveFailed('workspace', 'over_bound', overWorkspace()),
    ]);
    expect(at(h, 'channel.notice')).toEqual([noticed(one.conversation, notSavedNotice('over_bound'))]);
  });

  it('a /memory past 64 MiB fails every later checkpoint whichever user it follows, with one notice, and --list-state marks it full', async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    const c = h.container();
    holds(h, c, { 'u1/facts.json': 'ok' }, {});
    h.input('first', 'ivy');
    const firstReceived = await received(h, c, 1);
    await ackAndSave(h, c, present(firstReceived[0], 'the first delivery'));
    expect(present(await h.state.readAgentPointer(IDENTITY), "keeper's agent pointer").generation).toBe(1);
    // Past the bound: 64 MiB and one byte of files.
    present(h.runtime.contents.get(c), `runtime contents for ${c}`).set(
      '/memory',
      assetTar('memory', { 'u1/facts.json': 'x'.repeat(64 * 1024 * 1024 + 1) }),
    );
    let n = 1;
    const conversations: string[] = [];
    for (const user of ['ivy', 'jack']) {
      conversations.push(h.input(`from ${user}`, user).conversation);
      n += 1;
      const soFar = await received(h, c, n);
      await ackAndSave(h, c, present(soFar.at(-1), `delivery ${String(n - 1)}`));
    }
    expect(failures(h)).toEqual([
      saveFailed('memory', 'over_bound', overMemory()),
      saveFailed('memory', 'over_bound', overMemory()),
    ]);
    expect(at(h, 'channel.notice')).toEqual([noticed(present(conversations[0], 'ivy'), notSavedNotice('over_bound'))]);
    expect(present(await h.state.readAgentPointer(IDENTITY), "keeper's agent pointer").generation).toBe(1);
    // --list-state: both assets of generation 1 as saved, memory marked full.
    const listed = (asset: string, bytes: number, full: boolean) => ({
      kind: 'agent',
      identity: KEY,
      asset,
      bytes,
      savedAt: '2026-09-28T00:00:00.000Z',
      full,
      tainted: false,
    });
    expect((await h.state.list()).assets).toEqual([listed('memory', 3_072, true), listed('workspace', 1_536, false)]);
  });

  it("a failed checkpoint after an ack keeps the acknowledged message in the record — logged at error — and the next run re-sends it with the retry line (R9 (b); the lead's decision, 2026-09-29)", async () => {
    const first = await harness({ fs, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await launchKeeper(first);
    const c = first.container();
    // Past /memory's bound: the checkpoint after the ack fails over_bound.
    holds(first, c, { 'u1/facts.json': 'x'.repeat(64 * 1024 * 1024 + 1) }, {});
    first.input('answered, never saved', 'ivy');
    const firstReceived = await received(first, c, 1);
    await ackAndSave(first, c, present(firstReceived[0], 'the first delivery'));
    expect(failures(first)).toEqual([saveFailed('memory', 'over_bound', overMemory())]);
    expect((await record(first)).entries.map((e) => [e.kind, e.text])).toEqual([['input', 'answered, never saved']]);
    // The next run: re-sent once, framed as a retry.
    const h = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    await launchKeeper(h);
    const [resentEntry] = await received(h, h.container(), 1);
    const resent = present(resentEntry, 'the resent delivery');
    expect(resent.message.text).toBe('answered, never saved');
    expect(describeMessage(resent.message, 'keep-1').split('\n')[0]).toBe(RETRY_LINE);
    // At most once (R9 (e)): its attempt is counted before it goes, so a third run that finds it unacknowledged drops it.
    expect((await record(h)).entries.map((e) => [e.text, e.attempts])).toEqual([['answered, never saved', 1]]);
    const third = await harness({
      root: first.root,
      home: first.home,
      fs,
      daemonStartedAt: '2026-09-30T00:00:00.000Z',
    });
    await launchKeeper(third);
    await flush();
    expect(third.inbox.get(third.container()) ?? []).toEqual([]);
    expect(failures(third)).toEqual([pendingFound(1, '2026-09-28T00:00:00.000Z'), notResent('daemon_lost')]);
  });

  it("a stop's checkpoint promoted after a failed ack's follows the acknowledged message: it leaves the record, the pointer names it, and nothing is re-sent (R9 (b); the review of 8c8af95)", async () => {
    const first = await harness({ fs, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await launchKeeper(first);
    const c = first.container();
    holds(first, c, { 'u1/facts.json': 'x'.repeat(64 * 1024 * 1024 + 1) }, {});
    first.input('answered, saved by the stop', 'ivy');
    const [deliveryEntry] = await received(first, c, 1);
    const delivery = present(deliveryEntry, 'the delivery');
    await ackAndSave(first, c, delivery);
    expect((await record(first)).entries.map((e) => e.text)).toEqual(['answered, saved by the stop']);
    // Back under the bound: the stop's checkpoint, with nothing in hand, is promoted.
    holds(first, c, { 'u1/facts.json': 'ok' }, {});
    const stopping = first.supervisor.stopAll('daemon stopping');
    await flush();
    await stopping;
    expect(present(await first.state.readAgentPointer(IDENTITY), "keeper's agent pointer").lastDelivery).toBe(
      delivery.deliveryId,
    );
    expect((await record(first)).entries).toEqual([]);
    const h = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    await launchKeeper(h);
    await flush();
    expect([h.inbox.get(h.container()), failures(h)]).toEqual([[], []]);
  });

  it('a write of workspace.tar that throws, memory already copied, is write_failed naming workspace, the asset it was writing, and nothing is promoted (R2-SEM-122)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-p-'));
    const spy = new SpyFs(home, fs);
    const h = await harness({ home, fs: spy });
    await launchKeeper(h);
    const c = h.container();
    holds(h, c, { 'u1/facts.json': 'one' }, { 'notes.md': 'kept' });
    spy.faults.push({ op: 'write', path: 'workspace.tar', afterBytes: 0 });
    h.input('one');
    const [first] = await received(h, c, 1);
    await ackAndSave(h, c, present(first, 'the first delivery'));
    expect(failures(h)).toEqual([
      saveFailed('workspace', 'write_failed', new InjectedFault({ op: 'write', path: 'workspace.tar', afterBytes: 0 })),
    ]);
    expect(at(h, 'state.promoted')).toEqual([]);
    expect(await h.state.readAgentPointer(IDENTITY)).toBeUndefined();
  });

  it("a checkpoint whose identity fsync fails after the pointer's rename is write_failed naming workspace, the last asset written, and discards nothing: the pointer's generation is kept, and the next start removes the previous one (R4; R1-DESIGN-001; R2-SEM-122)", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-p-'));
    const spy = new SpyFs(home, fs);
    const h = await harness({ home, fs: spy });
    await launchKeeper(h);
    const c = h.container();
    const dir = h.state.agentDir(IDENTITY);
    holds(h, c, { 'u1/facts.json': 'one' }, {});
    h.input('one');
    const [first] = await received(h, c, 1);
    await ackAndSave(h, c, present(first, 'the first delivery'));
    // Armed by the pointer's rename, the identity directory's next fsync fails once.
    let armed = false;
    const fault = new InjectedFault({ op: 'fsyncDir', path: relative(home, dir) });
    spy.onCall = (line) => {
      if (line === `replace ${relative(home, dir)}/current.json`) armed = true;
      else if (armed && line === `fsyncDir ${relative(home, dir)}`) {
        armed = false;
        throw fault;
      }
    };
    holds(h, c, { 'u1/facts.json': 'two' }, {});
    h.input('two');
    const both = await received(h, c, 2);
    await ackAndSave(h, c, present(both[1], 'the second delivery'));
    // The store's PromotionUnsynced, its cause the fault.
    const unsynced = Object.assign(
      new Error(
        `${dir}/current.json now names generation 2, but syncing ${dir} failed: ${fault.message}; both generations are kept, and the next start removes the one it does not name`,
        { cause: fault },
      ),
      { name: 'PromotionUnsynced', identityDir: dir, generation: 2 },
    );
    // The promotion follows the last asset's write, and names it, as the channel's checkpoint does.
    expect(failures(h)).toEqual([saveFailed('workspace', 'write_failed', unsynced)]);
    const generations = async () =>
      present(await fs.list(dir), `the listing of ${dir}`)
        .map((e) => e.name)
        .filter((n) => n.startsWith('gen-'))
        .sort(byCodeUnit);
    expect(await generations()).toEqual(['gen-1', 'gen-2']);
    expect(present(await h.state.readAgentPointer(IDENTITY), "keeper's agent pointer").generation).toBe(2);
    await h.state.cleanupAtStart();
    expect(await generations()).toEqual(['gen-2']);
  });

  it('a record write that fails is journal_failed, logged and noticed, and the delivery is still made (A8 test 8)', async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-p-'));
    const spy = new SpyFs(home, fs);
    const h = await harness({ home, fs: spy });
    await launchKeeper(h);
    spy.faults.push({ op: 'replace', path: 'pending.json' });
    const one = h.input('one');
    await received(h, h.container(), 1);
    expect(failures(h)).toEqual([
      saveFailed('pending', 'journal_failed', new InjectedFault({ op: 'replace', path: 'pending.json' })),
    ]);
    expect(at(h, 'channel.notice')).toEqual([noticed(one.conversation, notSavedNotice('journal_failed'))]);
  });
});

describe('a restart (R3, R8, R9 (b)–(e), R12, R13; A2, A7, A8 tests 2, 3, 6, 7, A10, A11)', () => {
  /** What the earlier run's keeper holds when its one checkpoint is taken. */
  const memoryTar = () => assetTar('memory', { 'u1/facts.json': '{"fact":"blue"}' });
  const workspaceTar = () => assetTar('workspace', { 'notes.md': 'kept', 'guidance.md': 'edited' });

  /**
   * A keeper saved once, holding `memory` and `workspace`, and one unsaved input from an earlier run: the run, and
   * that input as it was posted.
   */
  async function earlierRun(root?: string): Promise<{ first: Harness; original: ConversationMessage }> {
    const h = await harness({
      ...(root === undefined ? {} : { root }),
      fs,
      daemonStartedAt: '2026-09-28T00:00:00.000Z',
    });
    await launchKeeper(h);
    const c = h.container();
    holds(h, c, { 'u1/facts.json': '{"fact":"blue"}' }, { 'notes.md': 'kept', 'guidance.md': 'edited' });
    h.input('saved one', 'ivy');
    const savedOne = await received(h, c, 1);
    await ackAndSave(h, c, present(savedOne[0], 'the first delivery'));
    // Accepted and delivered, never acknowledged: the run ends (a crash) with it unsaved.
    const original = h.input('do task 3', 'ivy');
    await received(h, c, 2);
    return { first: h, original };
  }

  it('restores every saved file byte for byte, resumes with the previous handle, and re-sends the unsaved input once, to the agent alone, marked', async () => {
    const { first, original } = await earlierRun();
    const dir = first.state.agentDir(IDENTITY);
    // Saved byte for byte: the generation holds exactly what the container gave.
    expect([fs.files.get(`${dir}/gen-1/memory.tar`), fs.files.get(`${dir}/gen-1/workspace.tar`)]).toEqual([
      memoryTar(),
      workspaceTar(),
    ]);
    const h = await harness({
      root: first.root,
      home: first.home,
      fs,
      daemonStartedAt: '2026-09-29T00:00:00.000Z',
      idPrefix: 'run2-',
    });
    // Another agent online on main first, under a base of its own: a re-send made to every member would reach it.
    const keepers = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      queueMicrotask(() => {
        const token = present(spec.env['ASHA_AGENT_TOKEN'], 'ASHA_AGENT_TOKEN env var');
        h.tokens.set(spec.name, token);
        h.inbox.set(spec.name, []);
        h.supervisor.connect(token, 'greet', (d) => present(h.inbox.get(spec.name), `inbox for ${spec.name}`).push(d));
        h.supervisor.post(token, { kind: 'status', text: 'Hi' });
      });
    };
    const greeter = await h.supervisor.launchNew('greeter', h.main, h.sink);
    h.runtime.onStart = keepers;
    const launch = h.sinks();
    await h.supervisor.launchNew('keeper', h.main, launch.sink);
    const [g, c] = [h.container(0), h.container(1)];
    // The restore: each saved tar, byte for byte, and nothing else.
    const restored = present(h.runtime.contents.get(c), `runtime contents for ${c}`);
    expect([...restored]).toEqual([
      ['/memory', memoryTar()],
      ['/workspace', workspaceTar()],
    ]);
    const pointer = present(await h.state.readAgentPointer(IDENTITY), "keeper's agent pointer");
    expect(pointer.savedAt).toBe('2026-09-28T00:00:00.000Z');
    const resumedEvent = present(at(h, 'agent.resumed')[0], 'the agent.resumed log entry');
    expect(at(h, 'agent.resumed')).toEqual([
      {
        level: 'info',
        event: 'agent.resumed',
        fields: {
          identity: KEY,
          handle: 'keep-1',
          savedAt: '2026-09-28T00:00:00.000Z',
          generation: 1,
          bytes: 6_656,
          files: 3,
          imageChanged: false,
        },
      },
    ]);
    expect(resumedEvent.fields['handle']).toBe('keep-1');
    // The re-send: first, to this agent alone — the greeter is sent nothing — in a new conversation for ivy, marked
    // with the original message, its conversation and the time ivy sent it, attempts counted before it went.
    const [resentEntry] = await received(h, c, 1);
    const resent = present(resentEntry, 'the resent delivery');
    expect([greeter.handle, h.inbox.get(g)]).toEqual(['greet-1', []]);
    expect([
      resent.message.text,
      resent.message.user,
      resent.message.from,
      resent.message.to,
      resent.message.kind,
      resent.message.redelivered,
    ]).toEqual([
      'do task 3',
      'ivy',
      'ivy',
      null,
      'input',
      { savedAt: original.at, originalConversation: original.conversation, originalMessage: original.id },
    ]);
    // The earlier run's ids, and the new conversation's of this run: a conversation is named by its first message.
    expect([original.id, original.conversation, original.at, resent.message.conversation]).toEqual([
      'id0005',
      'id0005',
      '2026-09-28T00:00:00.000Z',
      'run2-0002',
    ]);
    expect((await record(h)).entries.map((e) => [e.text, e.attempts, e.deliveryId])).toEqual([
      ['do task 3', 1, resent.deliveryId],
    ]);
    expect(
      h.logger.entries
        .filter((e) => e.event.startsWith('state.pending') || e.event === 'state.redelivered')
        .map((e) => [e.level, e.event, e.fields]),
    ).toEqual([
      ['warn', 'state.pending_found', { identity: KEY, entries: 1, savedAt: original.at }],
      ['info', 'state.redelivered', { identity: KEY, originalMessage: original.id }],
    ]);
    // The launch's own sink, whole: its phases, the re-send in the tick it started, and its announcement with what it
    // resumed — the checkpoint's time and handle.
    expect(launch.reports).toEqual([
      'phase container_runtime ready',
      'phase model tiny-model cached',
      'phase model_server tiny-model serving',
      'phase image asha-image-keeper-image built',
      `resent ${resent.message.conversation} ${original.at}`,
      `announced keep-1 resumed ${pointer.savedAt} keep-1`,
    ]);
    // The SDK frames it with the retry line first (R9 (e)).
    expect(describeMessage(resent.message, 'keep-1').split('\n')).toEqual([RETRY_LINE, 'The user wrote:', 'do task 3']);
    // Its ack clears it with the checkpoint that follows.
    holds(h, c, { 'u1/facts.json': '2' }, {});
    await ackAndSave(h, c, resent);
    expect((await record(h)).entries).toEqual([]);
  });

  it('never re-sends a message twice: a re-send the daemon lost is removed at the next launch, daemon_lost', async () => {
    const { first } = await earlierRun();
    const second = await harness({
      root: first.root,
      home: first.home,
      fs,
      daemonStartedAt: '2026-09-29T00:00:00.000Z',
    });
    await launchKeeper(second);
    await received(second, second.container(), 1);
    expect((await record(second)).entries.map((e) => e.attempts)).toEqual([1]);
    // The second run dies too, the re-send unacknowledged.
    const third = await harness({
      root: first.root,
      home: first.home,
      fs,
      daemonStartedAt: '2026-09-30T00:00:00.000Z',
    });
    await launchKeeper(third);
    await flush();
    expect(present(third.inbox.get(third.container()), `inbox for ${third.container()}`)).toEqual([]);
    expect(failures(third)).toEqual([pendingFound(1, '2026-09-28T00:00:00.000Z'), notResent('daemon_lost')]);
    expect((await record(third)).entries).toEqual([]);
  });

  it("a crash between the pointer's rename and the record's rewrite re-sends nothing at the next launch: state.pending_cleared (A8 test 2)", async () => {
    const root = await persistenceRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-p-'));
    const spy = new SpyFs(home, fs);
    const h = await harness({ root, home, fs: spy, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await launchKeeper(h);
    const c = h.container();
    holds(h, c, { 'u1/facts.json': '1' }, {});
    h.input('saved', 'ivy');
    const [deliveryEntry] = await received(h, c, 1);
    const delivery = present(deliveryEntry, 'the delivery');
    // The crash: no write of the record after this point reaches the disk.
    spy.onCall = (line) => {
      if (line.includes('pending.json')) throw new Error('crashed');
    };
    h.ack(c, delivery);
    await flush();
    expect(present(await h.state.readAgentPointer(IDENTITY), "keeper's agent pointer").lastDelivery).toBe(
      delivery.deliveryId,
    );
    expect((await record(h)).entries.map((e) => e.deliveryId)).toEqual([delivery.deliveryId]);
    const again = await harness({ root, home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    await launchKeeper(again);
    await flush();
    expect(present(again.inbox.get(again.container()), `inbox for ${again.container()}`)).toEqual([]);
    expect(
      again.logger.entries.filter((e) => e.event.startsWith('state.pending')).map((e) => [e.level, e.event, e.fields]),
    ).toEqual([['info', 'state.pending_cleared', { identity: KEY, entries: 1 }]]);
  });

  it('a crash after the record is written and before the delivery is made re-sends it exactly once at the next launch (A8 test 3)', async () => {
    const root = await persistenceRoot();
    const home = await mkdtemp(join(tmpdir(), 'asha-p-'));
    const spy = new SpyFs(home, fs);
    const h = await harness({ root, home, fs: spy, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await launchKeeper(h);
    // The crash: the record's directory sync never returns, so the delivery is never made.
    const dir = `fsyncDir state/agents/main/-/keeper`;
    let written = false;
    spy.onCall = (line) => {
      if (line === dir) {
        written = true;
        throw new Error('crashed');
      }
    };
    const original = h.input('never delivered', 'ivy');
    await flush();
    expect(written).toBe(true);
    const again = await harness({ root, home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    await launchKeeper(again);
    const [resentEntry] = await received(again, again.container(), 1);
    const resent = present(resentEntry, 'the resent delivery');
    expect(resent.message.text).toBe('never delivered');
    expect([at(again, 'state.redelivered'), failures(again)]).toEqual([
      [{ level: 'info', event: 'state.redelivered', fields: { identity: KEY, originalMessage: original.id } }],
      [
        {
          level: 'warn',
          event: 'state.pending_found',
          fields: { identity: KEY, entries: 1, savedAt: original.at },
        },
      ],
    ]);
  });

  it('refuses saved state from another image, or another state schema, naming the reset; resumes another source, saying so (R12; A10)', async () => {
    const { first, original } = await earlierRun();
    const pointer = join(first.state.agentDir(IDENTITY), 'current.json');
    const saved = JSON.parse(present(fs.files.get(pointer), 'the pointer').toString('utf8')) as Record<string, unknown>;
    const write = (p: object) => fs.replaceFile(pointer, JSON.stringify({ ...saved, ...p }));
    await write({ image: 'other-image' });
    const a = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    await expect(a.supervisor.launchNew('keeper', a.main, a.sink)).rejects.toThrow(
      new StateImageMismatch(
        'main/-/keeper',
        'other-image',
        'keeper-image',
        'asha --reset-state channel=main name=keeper',
      ),
    );
    await write({ schema: '2' });
    const b = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    await expect(b.supervisor.launchNew('keeper', b.main, b.sink)).rejects.toThrow(
      new StateSchemaChanged('main/-/keeper', '2', '1', 'asha --reset-state channel=main name=keeper'),
    );
    expect(b.runtime.starts).toEqual([]);
    // Another asha.source — a changed image tag of the same image and schema — resumes, imageChanged.
    await write({ source: `sha256:${'f'.repeat(64)}` });
    const c = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    await launchKeeper(c);
    expect([at(c, 'agent.resumed'), failures(c)]).toEqual([
      [
        {
          level: 'info',
          event: 'agent.resumed',
          fields: {
            identity: KEY,
            handle: 'keep-1',
            savedAt: '2026-09-28T00:00:00.000Z',
            generation: 1,
            bytes: 6_656,
            files: 3,
            imageChanged: true,
          },
        },
      ],
      [{ level: 'warn', event: 'state.pending_found', fields: { identity: KEY, entries: 1, savedAt: original.at } }],
    ]);
  });

  it('refuses a second persisted launch of the same identity while it is online: identity_in_use, before any container starts (R2; A2)', async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    await expect(h.supervisor.launchNew('keeper', h.main, h.sink)).rejects.toThrow(new IdentityInUse('main/-/keeper'));
    // One start: the keeper on main, by the channel's space it was given.
    const spaces = () => h.runtime.starts.map((s) => s.channelVolume);
    expect(spaces()).toEqual(['asha-abcd1234-0123abcd-main']);
    // Another channel is another identity.
    await h.supervisor.launchNew('keeper', h.channels.get('other'), h.sink);
    expect(spaces()).toEqual(['asha-abcd1234-0123abcd-main', 'asha-abcd1234-0123abcd-other']);
    expect(failures(h)).toEqual([]);
  });

  it("keeps a restored document's edits, copies in a missing one, and — past the bound — skips it, logged (R13; A11)", async () => {
    const root = await persistenceRoot({
      'recipes/keeper.json': JSON.stringify({
        ...KEEPER,
        tools: ['list_files', 'read_file', 'write_file', 'append_file'],
        documents: [
          { path: 'guidance.md', fullText: true },
          { path: 'extra.md', fullText: false },
          { path: 'more.md', fullText: false },
        ],
      }),
      'recipes/guidance.md': 'original guidance',
      'recipes/extra.md': 'extra',
      'recipes/more.md': 'more',
    });
    const first = await harness({ root, fs, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await launchKeeper(first);
    const c = first.container();
    // 255 files, an edited guidance.md among them: room for one more.
    const kept = Array.from({ length: 254 }, (_, i) => `f${String(i)}.md`);
    holds(first, c, {}, { ...Object.fromEntries(kept.map((name) => [name, 'x'])), 'guidance.md': 'edited guidance' });
    first.input('x');
    const firstReceived = await received(first, c, 1);
    await ackAndSave(first, c, present(firstReceived[0], 'the first delivery'));
    const h = await harness({ root, home: first.home, fs });
    await launchKeeper(h);
    const restoredWorkspace = present(
      present(h.runtime.contents.get(h.container()), `runtime contents for ${h.container()}`).get('/workspace'),
      `/workspace contents for ${h.container()}`,
    );
    // Read back as a stored tar is: put beside the store, in memory.
    fs.files.set('/restored.tar', restoredWorkspace);
    const entries = await readStoredEntries('/restored.tar', 'workspace', (file) => fs.stream(file));
    // The saved files, the edited guidance.md among them, then extra.md copied in; more.md, past the bound, not.
    expect(entries.filter((e) => e.type === 'file').map((e) => e.name)).toEqual(
      [...kept, 'guidance.md', 'extra.md'].map((name) => `workspace/${name}`),
    );
    // The persisted copy won: the edit is kept. The missing one is the recipe folder's.
    expect(entries.filter((e) => e.name === 'workspace/guidance.md' || e.name === 'workspace/extra.md')).toEqual([
      { name: 'workspace/guidance.md', type: 'file', size: 15, sha256: sha('edited guidance') },
      { name: 'workspace/extra.md', type: 'file', size: 5, sha256: sha('extra') },
    ]);
    expect(
      h.logger.entries.filter((e) => e.event.startsWith('state.documents')).map((e) => [e.level, e.event, e.fields]),
    ).toEqual([
      ['info', 'state.documents_added', { identity: 'main/-/keeper', paths: ['extra.md'] }],
      ['warn', 'state.documents_skipped', { identity: 'main/-/keeper', paths: ['more.md'], reason: 'over_bound' }],
    ]);
    // The system prompt's full text is the recipe folder's, not the edited copy's (R13).
    const welcomedRecords = [
      ...(h.supervisor['records'] as unknown as Map<string, { guidance: { text: string }[] }>).values(),
    ];
    const welcomed = present(welcomedRecords[0], "the welcomed agent's record");
    expect(welcomed.guidance.map((g) => g.text)).toEqual(['original guidance']);
  });

  it('restores state saved a week earlier: nothing expires (R8; A7)', async () => {
    const { first, original } = await earlierRun();
    // A week later, by every clock.
    vi.setSystemTime(NOW + 7 * 24 * 3600 * 1000);
    const h = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: new Date().toISOString() });
    await launchKeeper(h);
    const c = h.container();
    // The state restored whole, and the unsaved input re-sent.
    expect([...present(h.runtime.contents.get(c), `runtime contents for ${c}`)]).toEqual([
      ['/memory', memoryTar()],
      ['/workspace', workspaceTar()],
    ]);
    const [resent] = await received(h, c, 1);
    expect([present(resent, 'the resent delivery').message.text, failures(h), at(h, 'agent.resumed')]).toEqual([
      original.text,
      [pendingFound(1, original.at)],
      [
        {
          level: 'info',
          event: 'agent.resumed',
          fields: {
            identity: KEY,
            handle: 'keep-1',
            savedAt: '2026-09-28T00:00:00.000Z',
            generation: 1,
            bytes: 6_656,
            files: 3,
            imageChanged: false,
          },
        },
      ],
    ]);
  });
});

describe("the record's entries that are not re-sent (R9 (c)–(e); A8 tests 5, 7)", () => {
  /** A saved keeper whose record holds `entries`, planted. */
  async function planted(entries: readonly PendingEntry[]) {
    const first = await harness({ fs, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await launchKeeper(first);
    const c = first.container();
    holds(first, c, {}, {});
    first.input('x');
    const firstReceived = await received(first, c, 1);
    await ackAndSave(first, c, present(firstReceived[0], 'the first delivery'));
    await fs.replaceFile(join(first.state.agentDir(IDENTITY), 'pending.json'), JSON.stringify({ entries }));
    return first;
  }
  const entry = (i: number, extra: Partial<PendingEntry> = {}): PendingEntry => ({
    messageId: `orig${String(i)}`,
    conversation: `conv${String(i)}`,
    deliveryId: `d${String(i)}`,
    daemonStartedAt: '2026-09-28T00:00:00.000Z',
    afterGeneration: 1,
    attempts: 0,
    savedAt: `2026-09-28T00:0${String(i)}:00.000Z`,
    kind: 'input',
    user: 'ivy',
    text: `task ${String(i)}`,
    to: null,
    ...extra,
  });
  const noUser = (e: PendingEntry): PendingEntry => ({
    messageId: e.messageId,
    conversation: e.conversation,
    deliveryId: e.deliveryId,
    daemonStartedAt: e.daemonStartedAt,
    afterGeneration: e.afterGeneration,
    attempts: e.attempts,
    savedAt: e.savedAt,
    kind: e.kind,
  });

  it("skips an agent's message and a call's question or gather, with the notice; removes one of this run (same_run) and one whose user the rule refuses (user_invalid)", async () => {
    const first = await planted([
      noUser(entry(1, { kind: 'internal' })),
      noUser(entry(2, { kind: 'call_question' })),
      noUser(entry(3, { kind: 'call_gather' })),
      entry(4, { daemonStartedAt: '2026-09-29T00:00:00.000Z' }),
      entry(5, { user: 'Not A User' }),
      entry(6),
    ]);
    const h = await harness({ root: first.root, home: first.home, fs, daemonStartedAt: '2026-09-29T00:00:00.000Z' });
    const watched: { from: string; text: string }[] = [];
    h.main.watchAll((e) => {
      if (e.type === 'message' && e.message.from === 'asha')
        watched.push({ from: e.message.from, text: e.message.text });
    });
    await launchKeeper(h);
    const [resentEntry] = await received(h, h.container(), 1);
    const resent = present(resentEntry, 'the resent delivery');
    expect(resent.message.text).toBe('task 6');
    const skipped = (kind: string) => ({
      level: 'warn',
      event: 'state.redelivery_skipped',
      fields: { identity: KEY, kind },
    });
    expect(failures(h)).toEqual([
      pendingFound(6, '2026-09-28T00:01:00.000Z'),
      skipped('internal'),
      skipped('call_question'),
      skipped('call_gather'),
      notResent('same_run'),
      notResent('user_invalid'),
    ]);
    expect(watched.map((w) => w.text)).toEqual([
      "⚠ keep-1 could not resume an agent's message from before the restart",
    ]);
    // None of these events names the user or the text (R9 (h)).
    for (const e of h.logger.entries.filter((x) => x.event.startsWith('state.')))
      expect(JSON.stringify(e.fields)).not.toMatch(/ivy|task \d|Not A User/);
  });

  it('removes the entries of deliveries that end without an ack within one run — the agent exits — and a relaunch in the same run re-sends nothing', async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    const c = h.container();
    h.input('one');
    h.input('two');
    await received(h, c, 1);
    expect((await record(h)).entries.map((e) => e.text)).toEqual(['one', 'two']);
    h.runtime.exit(c, 1);
    await flush();
    const logFile = join(h.home, 'logs', 'agents', `${c}.log`);
    expect(failures(h)).toEqual([
      redeliveryFailed('agent_exited'),
      redeliveryFailed('agent_exited'),
      {
        level: 'error',
        event: 'agent.exited_unexpectedly',
        fields: {
          handle: 'keep-1',
          container: c,
          code: 1,
          logFile,
          error: new Error(`container exited with code 1; its log: ${logFile}`),
        },
      },
    ]);
    expect((await record(h)).entries).toEqual([]);
    await launchKeeper(h);
    await flush();
    expect(present(h.inbox.get(h.container(1)), `inbox for ${h.container(1)}`)).toEqual([]);
  });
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

/** A warn or error record as the daemon's log line holds it, its error serialized as the logger does. */
const asLogged = (e: { readonly fields: Record<string, unknown> }): string =>
  JSON.stringify({
    ...e.fields,
    ...(e.fields['error'] === undefined ? {} : { error: serializeError(e.fields['error']) }),
  });

describe("a persisted recipient's full record (R9 (a); A8 test 8)", () => {
  it("refuses a user's message and an agent's post and consult, posting nothing, each logged state.pending_full with its kind; with no checkpoint failing, the detail says so and nothing is noticed", async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    // Fill the record: 32 accepted deliveries (the first in hand, the rest waiting).
    for (let i = 0; i < PENDING_MAX_ENTRIES; i += 1) h.input(`m${String(i)}`);
    await flush();
    expect((await record(h)).entries).toHaveLength(PENDING_MAX_ENTRIES);
    const posted = () => h.logger.events().filter((e) => e === 'channel.posted').length;
    const before = posted();
    // Not failing: the record clears as the agent works, and no reset is named (the owner's answer to
    // persisted-pending-over-bound: no cause that is not the case).
    const detail =
      "agent main/-/keeper's record of unsaved deliveries is full: it holds 32 entries and 7524 bytes, and this delivery would take it past its bound of 32 entries and 4194304 bytes; its checkpoints are not failing, so its entries leave as it acknowledges their deliveries and their conversations finish";
    expect(thrownBy(() => h.input('one too many'))).toStrictEqual(new PendingFull(detail));
    expect(posted()).toBe(before);
    // An agent's post to it, from a delivery another agent holds: CallRefused pending_full, the 409 the SDK throws on.
    const greeter = await h.supervisor.launchNew('greeter', h.main, h.sink);
    expect(greeter.handle).toBe('keep-2');
    h.input('for the greeter', 'ivy', 'keep-2');
    const [heldEntry] = await received(h, h.container(1), 1);
    const held = present(heldEntry, 'the held delivery');
    const container1 = h.container(1);
    const token = present(h.tokens.get(container1), `token for ${container1}`);
    const now = posted();
    const post = () =>
      h.supervisor.post(
        token,
        { kind: 'internal', conversation: held.message.conversation, text: 'hi', to: 'keep-1' },
        'a'.repeat(16),
      );
    expect(thrownBy(post)).toStrictEqual(new CallRefused('pending_full', detail));
    // Asked again, refused again, the same: each refusal is its own, and logged.
    expect(thrownBy(post)).toStrictEqual(new CallRefused('pending_full', detail));
    // And a consult of it: refused, no call opened.
    expect(
      thrownBy(() => h.supervisor.consult(token, held.deliveryId, [{ to: 'keep-1', text: 'what?' }], 'b'.repeat(16))),
    ).toStrictEqual(new CallRefused('pending_full', detail));
    expect(posted()).toBe(now);
    // Each refusal's record whole: the size the delivery would have brought the record to, never its text or user.
    expect(h.logger.entries.filter((e) => e.event === 'state.pending_full')).toEqual([
      {
        level: 'warn',
        event: 'state.pending_full',
        fields: { identity: 'main/-/keeper', entries: 33, bytes: 7768, kind: 'input' },
      },
      {
        level: 'warn',
        event: 'state.pending_full',
        fields: { identity: 'main/-/keeper', entries: 33, bytes: 7726, kind: 'internal' },
      },
      {
        level: 'warn',
        event: 'state.pending_full',
        fields: { identity: 'main/-/keeper', entries: 33, bytes: 7726, kind: 'internal' },
      },
      {
        level: 'warn',
        event: 'state.pending_full',
        fields: { identity: 'main/-/keeper', entries: 33, bytes: 7731, kind: 'call_question' },
      },
    ]);
    expect(h.logger.events().filter((e) => e === 'channel.notice')).toEqual([]);
  });

  it('delivers a gather to its caller whose record is full without an entry, logged state.pending_full call_gather; its end without an ack then removes nothing (R9 (a))', async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    const c = h.container();
    const greeter = await h.supervisor.launchNew('greeter', h.main, h.sink);
    const g = h.container(1);
    const inbox = () => present(h.inbox.get(c), `inbox for ${c}`);
    // Every checkpoint fails, so each acknowledged entry stays (R9 (b)): 31 of them, then a 32nd in hand.
    holds(h, c, {}, pastWorkspaceBound());
    for (let i = 0; i < PENDING_MAX_ENTRIES; i += 1) {
      h.input(`m${String(i)}`, 'ivy', 'keep-1');
      await flush();
      if (i < PENDING_MAX_ENTRIES - 1) await ackAndSave(h, c, present(inbox()[i], `delivery ${String(i)}`));
    }
    const last = present(inbox()[PENDING_MAX_ENTRIES - 1], 'the 32nd delivery');
    // In its turn the keeper asks the greeter, and acks before the answer comes: the record full, the keeper free.
    h.supervisor.consult(
      present(h.tokens.get(c), `token for ${c}`),
      last.deliveryId,
      [{ to: greeter.handle, text: 'what?' }],
      'a'.repeat(16),
    );
    await flush();
    const [question] = await received(h, g, 1);
    const ended = checkpoints(h);
    h.ack(c, last);
    await flush();
    expect(checkpoints(h)).toBe(ended + 1);
    const full = (await record(h)).entries;
    expect(full).toHaveLength(PENDING_MAX_ENTRIES);
    const writesBefore = fs.calls.filter((l) => l.endsWith('/pending.json')).length;
    // The answer makes the gather, which goes back to the keeper: delivered, with no entry, logged.
    h.supervisor.answerCall(present(h.tokens.get(g), `token for ${g}`), present(question, 'the question').deliveryId, {
      text: 'marigold',
    });
    h.ack(g, present(question, 'the question'));
    await flush();
    const gather = present(inbox()[PENDING_MAX_ENTRIES], 'the gather');
    expect([inbox().length, gather.message.call?.role, (await record(h)).entries]).toEqual([
      PENDING_MAX_ENTRIES + 1,
      'gather',
      full,
    ]);
    expect(at(h, 'state.pending_full')).toEqual([
      {
        level: 'warn',
        event: 'state.pending_full',
        fields: { identity: KEY, entries: 33, bytes: 7_857, kind: 'call_gather' },
      },
    ]);
    // Its bound passes with no ack: nothing is removed for it, the record neither changed nor written.
    await vi.advanceTimersByTimeAsync(KEEPER.messageTimeoutMs);
    expect([
      at(h, 'channel.delivery_timeout').map((e) => e.fields['deliveryId']),
      (await record(h)).entries,
      at(h, 'state.redelivery_failed'),
      fs.calls.filter((l) => l.endsWith('/pending.json')).length,
    ]).toEqual([[gather.deliveryId], full, [], writesBefore]);
  });

  it("names, behind failing checkpoints, since when they failed and the commands that clear it, with one notice per failing run — none again in the run, nor once a promoted checkpoint ends it, one again in the next — and no user's ID or text in the detail, the notice or any warn or error record (the owner's answer to persisted-pending-over-bound)", async () => {
    let now = '2026-10-23T03:00:00.000Z';
    // Nothing here is about the disk: the store runs in memory, each call resolving in a microtask (R2-LAT-018).
    const h = await harness({ clock: () => new Date(now), fs });
    await launchKeeper(h);
    const c = h.container();
    const notices: string[] = [];
    h.main.watchAll((e) => {
      if (e.type === 'message' && e.message.from === 'asha' && e.message.kind === 'status')
        notices.push(e.message.text);
    });
    // /workspace past its bound of 256 files: every checkpoint fails over_bound (R6's degraded mode).
    const overBound = () => {
      holds(h, c, {}, pastWorkspaceBound());
    };
    const inbox = () => present(h.inbox.get(c), `inbox for ${c}`);
    const deliveryOf = (i: number) => present(inbox()[i], `delivery ${String(i)}`);
    // A user, zora, whose ID and text no refusal, notice or warn or error record may hold (R9 (h), R15).
    const zora = (text: string) => h.input(`zora says ${text}`, 'zora');
    const refused = (text: string) => thrownBy(() => zora(text));
    overBound();
    zora('0');
    await received(h, c, 1);
    // The run's first failure, at 03:01: the failing run begins.
    now = '2026-10-23T03:01:00.000Z';
    await ackAndSave(h, c, deliveryOf(0));
    // A second failure, at 03:02, in the same run: the run still began at 03:01.
    zora('1');
    await received(h, c, 2);
    now = '2026-10-23T03:02:00.000Z';
    await ackAndSave(h, c, deliveryOf(1));
    now = '2026-10-23T03:03:00.000Z';
    for (let i = 2; i < PENDING_MAX_ENTRIES; i += 1) zora(String(i));
    await flush();
    expect((await record(h)).entries).toHaveLength(PENDING_MAX_ENTRIES);
    // The failed checkpoint released the next delivery: the agent holds it.
    await received(h, c, 3);
    const failingSince = (since: string, holding: string) =>
      new PendingFull(
        `agent main/-/keeper's record of unsaved deliveries is full: it holds ${holding}, and this delivery would take it past its bound of 32 entries and 4194304 bytes; its checkpoints have failed since ${since}, so they clear none of its entries; to clear it: asha --stop channel=main, then asha --reset-state channel=main name=keeper`,
      );
    const notice = (since: string, holding: string) =>
      `⚠ keep-1's record of unsaved deliveries is full (${holding}; its bound is 32 entries and 4194304 bytes) and its checkpoints have failed since ${since}, so messages to it are refused; to clear it: asha --stop channel=main, then asha --reset-state channel=main name=keeper`;
    const saveFailedNotice = notSavedNotice('over_bound');
    // The first refusal of the failing run: its detail names since when, and it is noticed.
    expect(refused('over')).toStrictEqual(failingSince('2026-10-23T03:01:00.000Z', '32 entries and 7844 bytes'));
    expect(notices).toEqual([saveFailedNotice, notice('2026-10-23T03:01:00.000Z', '32 entries and 7844 bytes')]);
    // The second, in the same run: the same detail, no second notice.
    expect(refused('again')).toStrictEqual(failingSince('2026-10-23T03:01:00.000Z', '32 entries and 7844 bytes'));
    expect(notices).toHaveLength(2);
    // A promoted checkpoint ends the run: it clears the record through the delivery it follows.
    holds(h, c, {}, { 'notes.md': 'n' });
    await ackAndSave(h, c, deliveryOf(2));
    expect((await record(h)).entries).toHaveLength(PENDING_MAX_ENTRIES - 3);
    zora('32');
    zora('33');
    zora('34');
    await received(h, c, 4);
    // Full again with no checkpoint failing: the detail says so, nothing noticed.
    expect(refused('over two')).toStrictEqual(
      new PendingFull(
        "agent main/-/keeper's record of unsaved deliveries is full: it holds 32 entries and 7847 bytes, and this delivery would take it past its bound of 32 entries and 4194304 bytes; its checkpoints are not failing, so its entries leave as it acknowledges their deliveries and their conversations finish",
      ),
    );
    expect(notices).toHaveLength(2);
    // A new failure, at 03:05, begins a new failing run: its first refusal is noticed again, naming its own start.
    overBound();
    now = '2026-10-23T03:05:00.000Z';
    await ackAndSave(h, c, deliveryOf(3));
    expect(refused('over three')).toStrictEqual(failingSince('2026-10-23T03:05:00.000Z', '32 entries and 7847 bytes'));
    expect(notices).toEqual([
      saveFailedNotice,
      notice('2026-10-23T03:01:00.000Z', '32 entries and 7844 bytes'),
      notice('2026-10-23T03:05:00.000Z', '32 entries and 7847 bytes'),
    ]);
    // The records whole, in order: each failed save at error, each refusal's warn (the size the delivery would have
    // brought the record to), each notice's info line.
    const pendingFull = (bytes: number) => ({
      level: 'warn',
      event: 'state.pending_full',
      fields: { identity: 'main/-/keeper', entries: 33, bytes, kind: 'input' },
    });
    expect(
      h.logger.entries.filter((e) => ['state.pending_full', 'channel.notice', 'state.save_failed'].includes(e.event)),
    ).toEqual([
      saveFailed('workspace', 'over_bound', overWorkspace()),
      noticed('id0002', saveFailedNotice),
      saveFailed('workspace', 'over_bound', overWorkspace()),
      pendingFull(8091),
      noticed(null, notice('2026-10-23T03:01:00.000Z', '32 entries and 7844 bytes')),
      pendingFull(8092),
      pendingFull(8098),
      saveFailed('workspace', 'over_bound', overWorkspace()),
      pendingFull(8100),
      noticed(null, notice('2026-10-23T03:05:00.000Z', '32 entries and 7847 bytes')),
    ]);
    // No user's ID or text in any warn or error record (R15), nor in a detail or a notice above.
    const failed = failures(h);
    expect(failed.length).toBeGreaterThan(0);
    for (const e of failed) expect(asLogged(e), e.event).not.toContain('zora');
    for (const text of notices) expect(text).not.toContain('zora');
  });
});

describe("the command that removes an agent's saved state (R5)", () => {
  it('names its channel and name, and team= for a team member', () => {
    expect([
      resetCommand({ channel: 'main', team: null, name: 'keeper' }),
      resetCommand({ channel: 'main', team: 'pair', name: 'ann' }),
    ]).toEqual(['asha --reset-state channel=main name=keeper', 'asha --reset-state channel=main name=ann team=pair']);
  });
});

describe('team members (R9 (e), (i); R10 rollback)', () => {
  const ANN = { channel: 'main', team: 'pair', name: 'ann' };

  it('a team whose second member fails to start stops the first with the persisted stop — checkpointed, then drained 70 s — and discards none of its saved messages', async () => {
    // An earlier run: the pair online, ann's state saved once, then a message to ann accepted and never acknowledged.
    const first = await harness({ fs, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
    await first.supervisor.launchTeam('pair', first.main, first.teamSink);
    const firstAnn = first.container(0);
    holds(first, firstAnn, { 'u1/facts.json': '1' }, {});
    first.input('saved one', 'ivy', 'ann-1');
    const [saved] = await received(first, firstAnn, 1);
    first.ack(firstAnn, present(saved, "ann's first delivery"));
    await flush();
    // The ack's checkpoints: the channel's board, and ann's.
    expect(at(first, 'state.promoted').map((e) => [e.fields['identity'], e.fields['generation']])).toEqual([
      ['main', 1],
      ['main/pair/ann', 1],
    ]);
    const original = first.input('do task 3', 'ivy', 'ann-1');
    await received(first, firstAnn, 2);
    const unsaved = (await record(first, ANN)).entries;
    expect(unsaved.map((e) => [e.messageId, e.text, e.attempts])).toEqual([[original.id, 'do task 3', 0]]);
    // This run: bea fails to start.
    const h = await harness({
      root: first.root,
      home: first.home,
      fs,
      daemonStartedAt: '2026-09-29T00:00:00.000Z',
      idPrefix: 'run2-',
    });
    let starts = 0;
    const onStart = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      starts += 1;
      if (starts === 2)
        queueMicrotask(() => {
          // What its container wrote before it exited: the launch's refusal carries it.
          writeFileSync(spec.logFile, 'bea could not start\n');
          h.runtime.exit(spec.name, 1);
        });
      else onStart(spec);
    };
    const failed = await h.supervisor.launchTeam('pair', h.main, h.teamSink).then(
      () => undefined,
      (error: unknown) => error,
    );
    const refusal = failed as TeamLaunchFailed;
    const [ann, bea] = [h.container(0), h.container(1)];
    const beaLog = join(h.home, 'logs', 'agents', `${bea}.log`);
    const detail = `container exited with code 1 before coming online; its log: ${beaLog}`;
    expect([
      failed instanceof TeamLaunchFailed,
      refusal.team,
      refusal.member,
      refusal.stillOnline,
      refusal.message,
      refusal.cause,
    ]).toEqual([
      true,
      'pair',
      'bea',
      [],
      `team pair: member "bea" did not start: agent ${bea} did not come online: ${detail}`,
      new AgentStartFailed(bea, detail, 'bea could not start'),
    ]);
    // The member that failed was killed; the one online was checkpointed (nothing in hand), then drained with 70 s.
    expect(h.runtime.stopRecords.map((s) => [s.name, s.mode, s.graceS])).toEqual([
      [bea, 'kill', undefined],
      [ann, 'drain', 70],
    ]);
    // The channel's file space was created before the first member started, its root read back (agent-files R10).
    expect(h.runtime.calls.filter((l) => l.startsWith('copyOut'))).toEqual([
      'copyOut asha-abcd1234-0123abcd-main-files /channel',
      `copyOut ${ann} /memory`,
      `copyOut ${ann} /workspace`,
    ]);
    // Checkpointed: a new generation promoted. And none of its saved messages discarded: the earlier run's entry
    // untouched, attempts still 0, nothing re-sent or removed.
    expect([
      at(h, 'state.promoted').map((e) => [e.fields['identity'], e.fields['generation']]),
      (await record(h, ANN)).entries,
      at(h, 'state.redelivered'),
      at(h, 'state.redelivery_failed'),
      h.reports.filter((r) => r.startsWith('team launched')),
    ]).toEqual([[['main/pair/ann', 2]], unsaved, [], [], []]);
    // Its next launch re-sends it, once.
    h.runtime.onStart = onStart;
    await h.supervisor.launchTeam('pair', h.main, h.teamSink);
    const [resent] = await received(h, h.container(2), 1);
    expect([present(resent, 'the re-send').message.redelivered, at(h, 'state.redelivered')]).toEqual([
      { savedAt: original.at, originalConversation: original.conversation, originalMessage: original.id },
      [
        {
          level: 'info',
          event: 'state.redelivered',
          fields: { identity: 'main/pair/ann', originalMessage: original.id },
        },
      ],
    ]);
  });
});

describe('where state is kept (R2; A2)', () => {
  // On the memory filesystem too: every write of the store goes through StateFs, so the calls it was handed are all
  // it did; the modes the real one gives what they make, 0700 and 0600, are state-fs.test.ts's.
  it('writes only under ASHA_HOME/state/ — on the home itself only the fsync that makes state/ last — through the state filesystem alone, and nothing of the state anywhere else in the home', async () => {
    const h = await harness({ fs });
    await launchKeeper(h);
    const c = h.container();
    holds(h, c, { 'a/f.json': '1' }, { 'n.md': 'n' });
    h.input('x');
    const [delivery] = await received(h, c, 1);
    await ackAndSave(h, c, present(delivery, 'the first delivery'));
    // Every distinct call, in the order each first came, its path relative to the home ('.' the home).
    const calls = fs.calls.map((line) => {
      const space = line.indexOf(' ');
      return `${line.slice(0, space)} ${relative(h.home, line.slice(space + 1)) || '.'}`;
    });
    const dir = 'state/agents/main/-/keeper';
    expect([...new Set(calls)]).toEqual([
      `mkdirp ${dir}`,
      'fsyncDir state/agents/main/-',
      'fsyncDir state/agents/main',
      'fsyncDir state/agents',
      'fsyncDir state',
      'fsyncDir .',
      `replace ${dir}/pending.json`,
      `fsyncDir ${dir}`,
      `mkdirExclusive ${dir}/gen-1`,
      `create ${dir}/gen-1/memory.tar`,
      `write ${dir}/gen-1/memory.tar`,
      `sync ${dir}/gen-1/memory.tar`,
      `create ${dir}/gen-1/workspace.tar`,
      `write ${dir}/gen-1/workspace.tar`,
      `sync ${dir}/gen-1/workspace.tar`,
      `fsyncDir ${dir}/gen-1`,
      `replace ${dir}/current.json`,
      `remove ${dir}/pending.json`,
    ]);
    // Nothing of the agent's state on the disk, in the home or under it: only logs/ and staging/ exist, beside the
    // licence agreement the test's home made before its launch (licence-agreement R7).
    expect((await readdir(h.home)).toSorted(byCodeUnit)).toEqual(['licence-agreement.json', 'logs', 'staging']);
  });
});
