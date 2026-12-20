// An erased thread leaves nothing the daemon would write back (docs/plans/chat.md, step 11; design 5.13; R61, R63, R64, R65): a
// persisted agent's record of unsaved deliveries (pending.json) keeps the user, the thread and the text of an input while its
// delivery is in hand or kept, and a restart re-sends it as a new conversation whose text and answer reach the transcripts.
// So `eraseThread` takes that user's entries of that thread out of the record of every persisted agent of the channel, on
// disk before it answers, with the textless entries of their conversations, and no restart re-sends them. An acknowledgement
// that comes later for an entry so removed follows what the newest acknowledged entry in the record would (R64), among those
// acknowledged when its checkpoint began: one acknowledged during the copy stays for the next (R65). What the
// erase covers is what existed when it was asked for (R63): a message sent while it runs is spared, and the erases of one
// channel run one after another, each waiting at most THREAD_ERASE_MAX_MS for the ones before it and none held back by
// one that failed, even where its failure could not be logged. A record whose write fails fails the erase, and its repeat writes it; the erase answers when
// all its parts are done, then tells the error. The same call makes the
// applications forget what they kept in memory of the thread: the prompts not sent and the re-sent inputs, and not the sends'
// keys. The real supervisor, channel and state store over an in-memory filesystem and a real transcript writer on a temporary
// folder; a restart is a second harness on the same store (as persistence.test.ts does).

import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PendingRecord, type AgentIdentity, type PendingEntry } from '../../src/daemon/state/index.js';
import { ThreadEraseIncomplete } from '../../src/daemon/agents/index.js';
import type { PersistedAgent } from '../../src/daemon/agents/persisted.js';
import { TranscriptWriter, nodeTranscriptFiles } from '../../src/daemon/transcripts/index.js';
import { present } from '../../src/shared/assert-present.js';
import { THREAD_ERASE_MAX_MS, type ConversationMessage, type Delivery } from '../../src/shared/protocol.js';
import { DISK_LOAD_TIMEOUT_MS, harness, until, type Harness } from '../helpers/persistence.js';
import { MemoryStateFs, SpyFs } from '../helpers/state-fakes.js';
import { diskFull, failingErrorRecord, unhandledRejections } from '../helpers/stream-cut.js';

// Real writes and fsyncs: the timeout of disk load (tests/helpers/persistence.ts).
vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const KEEPER: AgentIdentity = { channel: 'main', team: null, name: 'keeper' };
const THREAD = 'week-42';
const WORDS = 'my private plan for week 42';
const FIRST_RUN = '2026-12-15T00:00:00.000Z';
const SECOND_RUN = '2026-12-16T00:00:00.000Z';
const NOW = Date.parse('2026-12-15T12:00:00.000Z');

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

/** A real transcript writer on a temporary folder: the channels write to it, and an erase asks it. */
function writerAt(dir: string): TranscriptWriter {
  const writer = new TranscriptWriter({
    dir,
    files: nodeTranscriptFiles,
    clock: () => new Date(),
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    run: 'a1b2c3d4',
    secrets: () => [],
    fieldCapBytes: 262_144,
    fileCapBytes: 128 * 1024 * 1024,
    totalCapBytes: 1024 * 1024 * 1024,
  });
  writer.start();
  return writer;
}

interface Run {
  readonly h: Harness;
  readonly dir: string;
  readonly writer: TranscriptWriter;
}

/** One daemon run over the shared store, its transcripts in `dir`; `later` for the run after a restart. */
async function run(dir: string, earlier?: Harness, extra: Partial<Parameters<typeof harness>[0]> = {}): Promise<Run> {
  const writer = writerAt(dir);
  const h = await harness({
    ...(earlier === undefined
      ? {}
      : { root: earlier.root, home: earlier.home, idPrefix: 'run2-', daemonStartedAt: SECOND_RUN }),
    ...(earlier === undefined ? { daemonStartedAt: FIRST_RUN } : {}),
    fs,
    transcripts: writer,
    transcript: writer,
    ...extra,
  });
  return { h, dir, writer };
}

const newDir = async (): Promise<string> => join(await mkdtemp(join(tmpdir(), 'asha-erase-thread-')), 'transcripts');

/** `user`'s input in `thread` (when it has one) to everyone on main: its conversation. */
function ask(h: Harness, user: string, text: string, thread?: string): ConversationMessage {
  const claimed = h.main.claimUser(user);
  return h.main.postToConversation({
    from: claimed.id,
    kind: 'input',
    text,
    ...(thread === undefined ? {} : { thread }),
  });
}

/** Launches the keeper alone on main and waits until it is online: its token. */
async function launchKeeper(h: Harness): Promise<string> {
  await h.supervisor.launchNew('keeper', h.main, h.sink);
  await flush();
  return present(h.tokens.get(h.container()), 'the keeper token');
}

/** The deliveries a container has received once everything due has run. */
async function inbox(h: Harness, container: string): Promise<Delivery[]> {
  await flush();
  return present(h.inbox.get(container), `inbox for ${container}`);
}

/** The record of unsaved deliveries as the store has it on disk: what a restart would read. */
const onDisk = (h: Harness, identity: AgentIdentity = KEEPER): Promise<PendingRecord> =>
  PendingRecord.load({ fs: h.fs, dir: h.state.agentDir(identity) });

/** The texts of a record's input entries, in order. */
const textsOf = (record: PendingRecord): (string | undefined)[] => record.entries.map((e: PendingEntry) => e.text);

/** Whether any file of the in-memory store holds `words`, in any of its bytes: pending.json, a generation, a pointer. */
function storeHolds(words: string): boolean {
  return [...fs.files.values()].some((content) => Buffer.from(content).includes(words));
}

/** Every transcript line of the folder, as text, over all channels and days. */
async function transcriptText(dir: string): Promise<string> {
  const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const files = names.filter((n) => n.endsWith('.jsonl'));
  return (await Promise.all(files.map((n) => readFile(join(dir, n), 'utf8')))).join('\n');
}

/** Holds back every container's connection, its launch in progress, until `release(container)`. */
function holdConnections(h: Harness): { release(container: string): void } {
  const held = new Map<string, () => void>();
  const connect = h.runtime.onStart;
  h.runtime.onStart = (spec) => {
    held.set(spec.name, () => {
      connect(spec);
    });
  };
  return {
    release: (container) => {
      present(held.get(container), `the held connection of ${container}`)();
    },
  };
}

/** An erase run to its end, with the fake clock's timers let go meanwhile. */
async function erased(h: Harness, token: string, user: string, thread: string): Promise<void> {
  const done = h.supervisor.eraseThread(token, user, thread);
  const settled = done.then(
    () => undefined,
    () => undefined,
  );
  await flush();
  await settled;
  await done;
}

describe('a restart after an erase re-sends nothing of it (R61)', () => {
  it('with the delivery in hand: no re-send, no line in the transcripts, nothing of the text on disk', async () => {
    const dir = await newDir();
    const first = await run(dir);
    const token = await launchKeeper(first.h);
    const input = ask(first.h, 'ivy', WORDS, THREAD);
    expect((await inbox(first.h, first.h.container())).map((d) => d.message.text)).toEqual([WORDS]);
    // The words are in the record, and in the transcript, before the erase.
    expect(storeHolds(WORDS)).toBe(true);
    expect(await transcriptText(dir)).toContain(WORDS);
    await erased(first.h, token, 'ivy', THREAD);
    expect(storeHolds(WORDS)).toBe(false);
    expect((await onDisk(first.h)).entries).toEqual([]);
    expect(await transcriptText(dir)).not.toContain(WORDS);
    // The earlier run ends here, its delivery never acknowledged. The next run finds nothing to re-send.
    const second = await run(dir, first.h);
    const launch = second.h.sinks();
    await second.h.supervisor.launchNew('keeper', second.h.main, launch.sink);
    await flush();
    expect(launch.reports.filter((r) => r.startsWith('resent'))).toEqual([]);
    expect(await inbox(second.h, second.h.container())).toEqual([]);
    expect(await transcriptText(dir)).not.toContain(WORDS);
    expect(await transcriptText(dir)).not.toContain(input.conversation);
    expect(storeHolds(WORDS)).toBe(false);
  });

  it('with two persisted members of the channel, both holding an entry: both records are cleared', async () => {
    const dir = await newDir();
    const first = await run(dir);
    await first.h.supervisor.launchTeam('pair', first.h.main, first.h.teamSink);
    await flush();
    const [ann, bea] = [first.h.container(0), first.h.container(1)];
    ask(first.h, 'ivy', WORDS, THREAD);
    await flush();
    const identities: AgentIdentity[] = ['ann', 'bea'].map((name) => ({ channel: 'main', team: 'pair', name }));
    // Each member's record holds the input: one is in hand, the other's is queued behind nothing, as both hold their own.
    for (const identity of identities) expect(textsOf(await onDisk(first.h, identity))).toEqual([WORDS]);
    const token = present(first.h.tokens.get(ann), "ann's token");
    await erased(first.h, token, 'ivy', THREAD);
    for (const identity of identities) expect((await onDisk(first.h, identity)).entries).toEqual([]);
    expect(storeHolds(WORDS)).toBe(false);
    const second = await run(dir, first.h);
    const launch = second.h.sinks();
    await second.h.supervisor.launchTeam('pair', second.h.main, launch.teamSink);
    await flush();
    expect(launch.reports.filter((r) => r.startsWith('resent'))).toEqual([]);
    for (const container of [second.h.container(0), second.h.container(1)])
      expect(await inbox(second.h, container)).toEqual([]);
    expect(bea).not.toBe(ann);
  });

  it("another user's entry of the same thread, and the user's entry of another thread, stay and are re-sent", async () => {
    const dir = await newDir();
    const first = await run(dir);
    const token = await launchKeeper(first.h);
    ask(first.h, 'ivy', WORDS, THREAD);
    ask(first.h, 'ann', 'ann says hello in the same thread', THREAD);
    ask(first.h, 'ivy', 'ivy in another week', 'week-43');
    ask(first.h, 'ivy', 'ivy with no thread at all');
    await flush();
    expect(textsOf(await onDisk(first.h))).toEqual([
      WORDS,
      'ann says hello in the same thread',
      'ivy in another week',
      'ivy with no thread at all',
    ]);
    await erased(first.h, token, 'ivy', THREAD);
    expect(textsOf(await onDisk(first.h))).toEqual([
      'ann says hello in the same thread',
      'ivy in another week',
      'ivy with no thread at all',
    ]);
    const second = await run(dir, first.h);
    const launch = second.h.sinks();
    await second.h.supervisor.launchNew('keeper', second.h.main, launch.sink);
    await flush();
    expect(launch.reports.filter((r) => r.startsWith('resent'))).toHaveLength(3);
    expect((await inbox(second.h, second.h.container())).map((d) => d.message.text)).toEqual([
      expect.stringContaining('ann says hello in the same thread'),
    ]);
  });

  it('a record of an agent of the channel that is not online is cleared too', async () => {
    const dir = await newDir();
    const first = await run(dir);
    await launchKeeper(first.h);
    ask(first.h, 'ivy', WORDS, THREAD);
    await flush();
    expect(textsOf(await onDisk(first.h))).toEqual([WORDS]);
    // The next run has another persisted agent of the channel online, which holds a delivery of ivy: the keeper is not online.
    const second = await run(dir, first.h);
    await second.h.supervisor.launchTeam('solo', second.h.main, second.h.teamSink);
    await flush();
    ask(second.h, 'ivy', 'a later word of the same thread', THREAD);
    await flush();
    const kim: AgentIdentity = { channel: 'main', team: 'solo', name: 'kim' };
    expect(textsOf(await onDisk(second.h, kim))).toEqual(['a later word of the same thread']);
    expect(textsOf(await onDisk(second.h))).toEqual([WORDS]);
    const token = present(second.h.tokens.get(second.h.container()), "kim's token");
    await erased(second.h, token, 'ivy', THREAD);
    expect((await onDisk(second.h, kim)).entries).toEqual([]);
    expect((await onDisk(second.h)).entries).toEqual([]);
    expect(storeHolds(WORDS)).toBe(false);
  });
});

describe('the record an online agent writes is the one that is erased (R61)', () => {
  it('a delivery recorded after the erase writes the record without the erased entries', async () => {
    const dir = await newDir();
    const { h } = await run(dir);
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    await erased(h, token, 'ivy', THREAD);
    ask(h, 'ann', 'a word that comes after the erase');
    await flush();
    expect(textsOf(await onDisk(h))).toEqual(['a word that comes after the erase']);
    expect(storeHolds(WORDS)).toBe(false);
  });
});

describe('what a launch was about to re-send (R61)', () => {
  it('is dropped with the entry: an agent still coming online is sent nothing of the thread, and the transcripts get no line of it', async () => {
    const dir = await newDir();
    const first = await run(dir);
    await launchKeeper(first.h);
    ask(first.h, 'ivy', WORDS, THREAD);
    ask(first.h, 'ann', 'a word of another user', THREAD);
    await flush();
    // The next run: the greeter, which persists nothing, is online and handling a call of ivy's; the keeper's launch is
    // planned to re-send both entries, and its container has not connected.
    const second = await run(dir, first.h, { apiUsers: () => ['ivy'] });
    await second.h.supervisor.launchNew('greeter', second.h.main, second.h.sink);
    await flush();
    const greeterToken = present(second.h.tokens.get(second.h.container(0)), "the greeter's token");
    const connections = holdConnections(second.h);
    const sinks = second.h.sinks();
    const launching = second.h.supervisor.launchNew('keeper', second.h.main, sinks.sink);
    await until(() => {
      expect(second.h.runtime.starts).toHaveLength(2);
    });
    await erased(second.h, greeterToken, 'ivy', THREAD);
    const keeperContainer = second.h.container(1);
    connections.release(keeperContainer);
    await launching;
    // Only the other user's word is re-sent: the plan held ivy's no more.
    expect((await inbox(second.h, keeperContainer)).map((d) => d.message.text)).toEqual([
      expect.stringContaining('a word of another user'),
    ]);
    expect(await transcriptText(dir)).not.toContain(WORDS);
    expect(storeHolds(WORDS)).toBe(false);
  });
});

describe('the ids an erase leaves in a persisted agent (R61)', () => {
  /** The message ids each persisted agent of the supervisor holds as erased while a re-send of them could still come. */
  function erasedIds(h: Harness): string[] {
    const { records } = h.supervisor as unknown as { records: Map<string, { persisted?: { erased: Set<string> } }> };
    return [...records.values()].flatMap((record) => [...(record.persisted?.erased ?? [])]);
  }

  /** The next run: a greeter handling a call of ivy's, and the keeper launching with its plan to re-send the entries and no connection. */
  async function launchingKeeper(dir: string, first: Run) {
    const second = await run(dir, first.h, { apiUsers: () => ['ivy'] });
    await second.h.supervisor.launchNew('greeter', second.h.main, second.h.sink);
    await flush();
    const greeterToken = present(second.h.tokens.get(second.h.container(0)), "the greeter's token");
    const connections = holdConnections(second.h);
    const launching = second.h.supervisor.launchNew('keeper', second.h.main, second.h.sink);
    await until(() => {
      expect(second.h.runtime.starts).toHaveLength(2);
    });
    return { h: second.h, greeterToken, connections, launching, keeperContainer: second.h.container(1) };
  }

  it('holds none of an entry the launch was about to re-send and no longer will: no re-send of it can come', async () => {
    const dir = await newDir();
    const first = await run(dir);
    await launchKeeper(first.h);
    ask(first.h, 'ivy', WORDS, THREAD);
    await flush();
    const next = await launchingKeeper(dir, first);
    await erased(next.h, next.greeterToken, 'ivy', THREAD);
    expect(erasedIds(next.h)).toEqual([]);
    next.connections.release(next.keeperContainer);
    await next.launching;
    expect(await inbox(next.h, next.keeperContainer)).toEqual([]);
    expect(erasedIds(next.h)).toEqual([]);
  });
});

describe('an acknowledgement that comes after the erase (R61)', () => {
  it('is accepted, its checkpoint is promoted, and it clears nothing that was not its own', async () => {
    const dir = await newDir();
    const { h } = await run(dir);
    const token = await launchKeeper(h);
    const container = h.container();
    ask(h, 'ivy', WORDS, THREAD);
    ask(h, 'ann', 'a later message that waits its turn', 'week-43');
    const [held] = await inbox(h, container);
    await erased(h, token, 'ivy', THREAD);
    expect(textsOf(await onDisk(h))).toEqual(['a later message that waits its turn']);
    const promoted = (): number => h.logger.entries.filter((e) => e.event === 'state.promoted').length;
    const before = promoted();
    h.ack(container, present(held, 'the delivery in hand'));
    await flush();
    expect(promoted()).toBe(before + 1);
    // The later message's entry is still there: the ack of an entry that is gone names nobody else's.
    expect(textsOf(await onDisk(h))).toEqual(['a later message that waits its turn']);
    expect(h.logger.entries.filter((e) => e.level !== 'info')).toEqual([]);
  });
});

describe('a record whose write fails (R61)', () => {
  it('fails the erase, leaves the words where they are, and its repeat writes the record', async () => {
    const dir = await newDir();
    const home = await mkdtemp(join(tmpdir(), 'asha-erase-spy-'));
    const spy = new SpyFs(home, fs);
    const { h } = await run(dir, undefined, { home, fs: spy });
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    // A second entry, so the record is replaced, not removed.
    ask(h, 'ann', 'another entry', 'week-43');
    await flush();
    expect(textsOf(await onDisk(h))).toEqual([WORDS, 'another entry']);
    spy.faults.push({ op: 'replace', path: 'pending.json' });
    const failure = await erased(h, token, 'ivy', THREAD).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ThreadEraseIncomplete);
    // Counts only: neither the words, the user nor the thread, and the failed record is logged by its identity.
    const told = (failure as ThreadEraseIncomplete).message;
    expect([told.includes(WORDS), told.includes('ivy'), told.includes(THREAD)]).toEqual([false, false, false]);
    expect(
      h.logger.entries.filter((e) => e.event === 'state.pending_erase_failed').map((e) => e.fields['identity']),
    ).toEqual(['main/-/keeper']);
    // Still on disk: the erase did not answer as done, and no erase is logged that did not finish.
    expect(h.logger.events()).not.toContain('state.thread_erased');
    expect(storeHolds(WORDS)).toBe(true);
    spy.faults.length = 0;
    await erased(h, token, 'ivy', THREAD);
    expect(storeHolds(WORDS)).toBe(false);
    expect(textsOf(await onDisk(h))).toEqual(['another entry']);
  });
});

describe('an agent that has left (R61)', () => {
  it('writes nothing more of its record, though its last write failed: a removal that finds nothing is no write', async () => {
    const dir = await newDir();
    const home = await mkdtemp(join(tmpdir(), 'asha-erase-spy-'));
    const spy = new SpyFs(home, fs);
    const { h } = await run(dir, undefined, { home, fs: spy });
    await launchKeeper(h);
    const container = h.container();
    ask(h, 'ann', 'a message', 'week-43');
    const [delivery] = await inbox(h, container);
    // The checkpoint after the ack empties the record, and removing its file fails: the list is empty, the file is not.
    spy.faults.push({ op: 'remove', path: 'pending.json' });
    h.ack(container, present(delivery, 'the delivery'));
    await flush();
    expect(h.logger.entries.filter((e) => e.event === 'state.save_failed')).toHaveLength(1);
    spy.faults.length = 0;
    spy.calls.length = 0;
    h.runtime.exit(container, 1);
    await flush();
    expect(spy.calls.filter((call) => call.includes('pending.json'))).toEqual([]);
  });
});

/** A copy of /memory that fails: what a checkpoint's save is made to fail with. */
const failingCopy = (_name: string, path: string) =>
  Promise.resolve(path === '/memory' ? { ok: false, detail: 'the copy failed' } : undefined);

describe('a checkpoint clears only what was acknowledged when it began (R65)', () => {
  const FIRST = "ann's message, acknowledged while its checkpoint fails";
  const THIRD = "ivy's message of another thread, in hand while a save copies";

  /**
   * The first message acknowledged with its checkpoint failing, the third in hand, and a save that begins and follows the
   * first with its copy held; then, with `erase`, the first's thread erased during the copy, the third acknowledged
   * during it, and the copy let go: the save is promoted, and the third's own checkpoint fails.
   */
  async function acknowledgedDuringACopy(erase: boolean): Promise<{ readonly h: Harness; readonly dir: string }> {
    const dir = await newDir();
    const first = await run(dir, undefined, { apiUsers: () => ['ann', 'ivy'] });
    const { h } = first;
    const token = await launchKeeper(h);
    const container = h.container();
    ask(h, 'ann', FIRST, 'week-43');
    ask(h, 'ivy', THIRD, 'week-50');
    const [one] = await inbox(h, container);
    h.runtime.onCopy = failingCopy;
    h.ack(container, present(one, 'the first delivery'));
    await flush();
    expect(h.logger.events()).toContain('state.save_failed');
    const three = present((await inbox(h, container))[1], 'the third delivery');
    expect(three.message.text).toBe(THIRD);
    const gate = Promise.withResolvers<undefined>();
    let copies = 0;
    h.runtime.onCopy = async (_name, path) => {
      if (path !== '/memory') return undefined;
      copies += 1;
      if (copies === 1) await gate.promise;
      return copies === 1 ? undefined : { ok: false, detail: 'the copy failed again' };
    };
    const saving = h.supervisor.saveState(token);
    await flush();
    expect(copies).toBe(1);
    if (erase) await erased(h, token, 'ann', 'week-43');
    h.ack(container, three);
    await flush();
    gate.resolve(undefined);
    await saving;
    await flush();
    // The third's own checkpoint began after the save's and failed.
    expect(copies).toBe(2);
    return { h, dir };
  }

  it('keeps an entry acknowledged after the checkpoint began, when the entry it followed was erased during its copy: a restart re-sends it', async () => {
    const { h, dir } = await acknowledgedDuringACopy(true);
    expect(textsOf(await onDisk(h))).toEqual([THIRD]);
    const restart = await resentAfterRestart(dir, h);
    expect(restart.reports).toHaveLength(1);
    expect(restart.texts).toEqual([expect.stringContaining(THIRD)]);
  });

  it('control: with no erase the save clears the first entry and the third, acknowledged after it began, stays', async () => {
    const { h, dir } = await acknowledgedDuringACopy(false);
    expect(textsOf(await onDisk(h))).toEqual([THIRD]);
    const restart = await resentAfterRestart(dir, h);
    expect(restart.reports).toHaveLength(1);
  });

  it('clears the earlier entries when the one it followed is erased during the copy and nothing was acknowledged meanwhile: the one in hand stays', async () => {
    const dir = await newDir();
    const { h } = await run(dir, undefined, { apiUsers: () => ['ivy'] });
    const token = await launchKeeper(h);
    const container = h.container();
    ask(h, 'ann', FIRST, 'week-43');
    ask(h, 'ivy', WORDS, THREAD);
    ask(h, 'ann', THIRD, 'week-44');
    h.runtime.onCopy = failingCopy;
    h.ack(container, present((await inbox(h, container))[0], 'the first delivery'));
    await flush();
    h.ack(container, present((await inbox(h, container))[1], 'the second delivery'));
    await flush();
    expect(textsOf(await onDisk(h))).toEqual([FIRST, WORDS, THIRD]);
    const gate = Promise.withResolvers<undefined>();
    h.runtime.onCopy = async (_name, path) => {
      if (path === '/memory') await gate.promise;
      return undefined;
    };
    // The save follows the second, the newest acknowledged; the second's thread is erased while it copies.
    const saving = h.supervisor.saveState(token);
    await flush();
    await erased(h, token, 'ivy', THREAD);
    expect(textsOf(await onDisk(h))).toEqual([FIRST, THIRD]);
    gate.resolve(undefined);
    await saving;
    await flush();
    expect(textsOf(await onDisk(h))).toEqual([THIRD]);
  });
});

describe('an erase answers when all its parts are done (R61)', () => {
  it('a part that fails while another is still running is told after the other has ended', async () => {
    const dir = await newDir();
    const { h } = await run(dir);
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    const gate = Promise.withResolvers<undefined>();
    const listed = h.state.agentsOf.bind(h.state);
    let listing: 'held' | 'done' = 'held';
    vi.spyOn(h.state, 'agentsOf').mockImplementation(async (channel) => {
      await gate.promise;
      const found = await listed(channel);
      listing = 'done';
      return found;
    });
    const failure = new Error('the transcripts could not be read');
    vi.spyOn(h.state, 'eraseThreadTranscript').mockRejectedValue(failure);
    const outcome: { told?: unknown; listingWhenTold?: string } = {};
    const erasing = h.supervisor.eraseThread(token, 'ivy', THREAD).catch((error: unknown) => {
      outcome.told = error;
      outcome.listingWhenTold = listing;
    });
    await flush();
    // The transcripts' part has failed; the records' part is held at the listing: nothing is told yet.
    expect(outcome.told).toBeUndefined();
    gate.resolve(undefined);
    await erasing;
    expect(outcome).toEqual({ told: failure, listingWhenTold: 'done' });
  });
});

describe('an erase whose two parts both throw (R61)', () => {
  it('tells both, once both have ended', async () => {
    const dir = await newDir();
    const { h } = await run(dir);
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    const gate = Promise.withResolvers<undefined>();
    const records = new Error('the records could not be erased');
    // Every failure of a record is caught and counted, so a part throws only on a defect of its own: made so here.
    vi.spyOn(h.supervisor as unknown as { erasePending: () => Promise<never> }, 'erasePending').mockImplementation(
      async () => {
        await gate.promise;
        throw records;
      },
    );
    const transcripts = new Error('the transcripts could not be read');
    vi.spyOn(h.state, 'eraseThreadTranscript').mockRejectedValue(transcripts);
    const told: unknown[] = [];
    const erasing = h.supervisor.eraseThread(token, 'ivy', THREAD).catch((error: unknown) => told.push(error));
    await flush();
    expect(told).toEqual([]);
    gate.resolve(undefined);
    await erasing;
    expect(told).toEqual([expect.objectContaining({ name: 'AggregateError', errors: [records, transcripts] })]);
  });
});

describe('a store whose agents cannot be listed (R61)', () => {
  it('is told as a record that could not be erased, after the others are done: the online agent’s record and the transcripts are erased', async () => {
    const dir = await newDir();
    const { h } = await run(dir);
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    vi.spyOn(h.state, 'agentsOf').mockRejectedValueOnce(new Error('the store could not be read'));
    const failure = await erased(h, token, 'ivy', THREAD).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ThreadEraseIncomplete);
    expect((failure as ThreadEraseIncomplete).records).toEqual({ failed: 1, of: 2 });
    expect(storeHolds(WORDS)).toBe(false);
    expect(await transcriptText(dir)).not.toContain(WORDS);
    // The repeat lists them, and finds nothing left.
    await erased(h, token, 'ivy', THREAD);
  });
});

describe('what an erase asks the daemon to forget in memory (R61)', () => {
  it('asks for it once, with the channel, the user and the thread, and logs the counts, never the words', async () => {
    const dir = await newDir();
    const asked: string[] = [];
    const { h } = await run(dir, undefined, {
      forgetThread: (channel, user, thread) => {
        asked.push(`${channel} ${user} ${thread}`);
        return { prompts: 2 };
      },
    });
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    await erased(h, token, 'ivy', THREAD);
    expect(asked).toEqual([`main ivy ${THREAD}`]);
    const logged = h.logger.entries.filter((e) => e.event === 'state.thread_erased');
    expect(logged.map((e) => e.fields)).toEqual([
      {
        channel: 'main',
        lines: expect.any(Number) as number,
        bytes: expect.any(Number) as number,
        pending: 1,
        prompts: 2,
        resent: 0,
      },
    ]);
    expect(JSON.stringify(h.logger.entries)).not.toContain(WORDS);
  });
});

/** The deliveries a restart re-sends of an agent launched after `first`'s run: its launch's reports that say so. */
async function resentAfterRestart(
  dir: string,
  first: Harness,
): Promise<{ readonly reports: string[]; readonly texts: string[] }> {
  const second = await run(dir, first);
  const launch = second.h.sinks();
  await second.h.supervisor.launchNew('keeper', second.h.main, launch.sink);
  await flush();
  return {
    reports: launch.reports.filter((r) => r.startsWith('resent')),
    texts: (await inbox(second.h, second.h.container())).map((d) => d.message.text),
  };
}

describe('an acknowledgement of an erased delivery follows what the newest acknowledged entry would (R64)', () => {
  it("clears the earlier entry whose own checkpoint failed, so a restart sends no other person's message twice", async () => {
    const dir = await newDir();
    const first = await run(dir);
    const { h } = first;
    const token = await launchKeeper(h);
    const container = h.container();
    ask(h, 'ann', "ann's message, acknowledged while its checkpoint fails", 'week-43');
    ask(h, 'ivy', WORDS, THREAD);
    const [one] = await inbox(h, container);
    h.runtime.onCopy = (_name, path) =>
      Promise.resolve(path === '/memory' ? { ok: false, detail: 'the copy failed' } : undefined);
    h.ack(container, present(one, 'the first delivery'));
    await flush();
    expect(h.logger.events()).toContain('state.save_failed');
    // Its entry stays, acknowledged; the second delivery is in hand, and its thread is erased.
    const two = present((await inbox(h, container))[1], 'the second delivery');
    expect(two.message.text).toBe(WORDS);
    await erased(h, token, 'ivy', THREAD);
    h.runtime.onCopy = () => Promise.resolve(undefined);
    const promoted = (): number => h.logger.entries.filter((e) => e.event === 'state.promoted').length;
    const before = promoted();
    h.ack(container, two);
    await flush();
    expect(promoted()).toBe(before + 1);
    expect(textsOf(await onDisk(h))).toEqual([]);
    const restart = await resentAfterRestart(dir, h);
    expect(restart).toEqual({ reports: [], texts: [] });
  });
});

describe('a message sent after an erase was asked for is not of it (R63)', () => {
  it('while the erase waits to list the store: its entry, its line in the transcripts and its re-send after a restart stay', async () => {
    const dir = await newDir();
    const first = await run(dir);
    const { h } = first;
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    const gate = Promise.withResolvers<undefined>();
    const listed = h.state.agentsOf.bind(h.state);
    vi.spyOn(h.state, 'agentsOf').mockImplementation(async (channel) => {
      await gate.promise;
      return listed(channel);
    });
    const erasing = h.supervisor.eraseThread(token, 'ivy', THREAD);
    await flush();
    const later = 'a message of the same thread, sent after the erase was asked for';
    ask(h, 'ivy', later, THREAD);
    await flush();
    gate.resolve(undefined);
    await erasing;
    await flush();
    expect(textsOf(await onDisk(h))).toEqual([later]);
    const written = await transcriptText(dir);
    expect(written).toContain(later);
    expect(written).not.toContain(WORDS);
    const restart = await resentAfterRestart(dir, h);
    expect(restart.reports).toHaveLength(1);
    expect(restart.texts).toEqual([expect.stringContaining(later)]);
  });

  it('two erases of one channel at once run one after another: neither is told a record could not be erased, and both are done', async () => {
    const dir = await newDir();
    const first = await run(dir);
    await first.h.supervisor.launchTeam('pair', first.h.main, first.h.teamSink);
    await flush();
    ask(first.h, 'ivy', 'words of thread a', 'a');
    ask(first.h, 'ivy', 'words of thread b', 'b');
    await flush();
    const members: AgentIdentity[] = ['ann', 'bea'].map((name) => ({ channel: 'main', team: 'pair', name }));
    for (const member of members) expect(textsOf(await onDisk(first.h, member))).toHaveLength(2);
    // The next run has only solo's member online: the pair's records are the store's alone, and both erases reach them.
    const second = await run(dir, first.h, { apiUsers: () => ['ivy'] });
    await second.h.supervisor.launchTeam('solo', second.h.main, second.h.teamSink);
    await flush();
    const token = present(second.h.tokens.get(second.h.container()), "solo's token");
    const outcomes = await Promise.allSettled([
      erased(second.h, token, 'ivy', 'a'),
      erased(second.h, token, 'ivy', 'b'),
    ]);
    expect(outcomes.map((o) => o.status)).toEqual(['fulfilled', 'fulfilled']);
    for (const member of members) expect((await onDisk(second.h, member)).entries).toEqual([]);
  });
});

/** The erase of a thread told as an outcome: 'done' or the error it ended with. */
const outcomeOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => 'done',
    (error: unknown) => error,
  );

describe('an erase queued behind one whose offline part never ends (R63)', () => {
  /** One keeper holding ivy's input, and its first erase listing the store until `gate` opens (`listing` counts the listings). */
  async function hungErase() {
    const { h } = await run(await newDir(), undefined, { apiUsers: () => ['ivy'] });
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    const gate = Promise.withResolvers<undefined>();
    const listed = h.state.agentsOf.bind(h.state);
    const listing = vi.spyOn(h.state, 'agentsOf').mockImplementationOnce(async (channel) => {
      await gate.promise;
      return listed(channel);
    });
    const hung = outcomeOf(h.supervisor.eraseThread(token, 'ivy', THREAD));
    await flush();
    const another = (): Promise<unknown> => outcomeOf(h.supervisor.eraseThread(token, 'ivy', THREAD));
    return { h, gate, listing, hung, another };
  }

  const failedOnce = (outcome: unknown): void => {
    expect(outcome).toBeInstanceOf(ThreadEraseIncomplete);
    expect((outcome as ThreadEraseIncomplete).records).toEqual({ failed: 1, of: 2 });
  };

  it('waits THREAD_ERASE_MAX_MS for it and no longer: it is then told a record could not be erased, and an erase after it waits its own bound the same', async () => {
    const { h, gate, listing, hung, another } = await hungErase();
    const queued = another();
    let told = false;
    void queued.then(() => {
      told = true;
    });
    await vi.advanceTimersByTimeAsync(THREAD_ERASE_MAX_MS - 1);
    expect(told).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    failedOnce(await queued);
    expect(
      h.logger.entries.filter((e) => e.event === 'state.pending_erase_failed').map((e) => e.fields['identity']),
    ).toEqual(['main']);
    // The one after it is not let run beside the first either: it waits its own bound and fails the same.
    const next = another();
    await vi.advanceTimersByTimeAsync(THREAD_ERASE_MAX_MS);
    failedOnce(await next);
    expect(listing).toHaveBeenCalledTimes(1);
    // The first ends, and neither late erase runs afterwards.
    gate.resolve(undefined);
    expect(await hung).toBe('done');
    await flush();
    expect(listing).toHaveBeenCalledTimes(1);
    expect(storeHolds(WORDS)).toBe(false);
  });

  it('runs once the first has ended when that is within its own bound, and the one that gave up does not run then', async () => {
    const { gate, listing, hung, another } = await hungErase();
    const late = another();
    await vi.advanceTimersByTimeAsync(THREAD_ERASE_MAX_MS / 2);
    const waiting = another();
    await vi.advanceTimersByTimeAsync(THREAD_ERASE_MAX_MS / 2);
    failedOnce(await late);
    expect(listing).toHaveBeenCalledTimes(1);
    gate.resolve(undefined);
    expect(await hung).toBe('done');
    expect(await waiting).toBe('done');
    // The first's listing and the waiting one's: the late one never listed.
    expect(listing).toHaveBeenCalledTimes(2);
    expect(storeHolds(WORDS)).toBe(false);
  });

  it('is not held to the bound once it is running: an erase that has begun is waited for as long as it takes', async () => {
    const { gate, hung } = await hungErase();
    await vi.advanceTimersByTimeAsync(THREAD_ERASE_MAX_MS * 3);
    gate.resolve(undefined);
    expect(await hung).toBe('done');
  });

  it('leaves no timer running once it has nothing to wait for: the bound is cleared when the erase before it has ended', async () => {
    const { h } = await run(await newDir(), undefined, { apiUsers: () => ['ivy'] });
    const token = await launchKeeper(h);
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    const before = vi.getTimerCount();
    await erased(h, token, 'ivy', THREAD);
    expect(vi.getTimerCount()).toBe(before);
  });
});

describe('an erase whose offline part fails where the failure cannot be logged either (R63)', () => {
  it('is told to its own caller alone: nothing is left unhandled, and the next erase of the channel runs when it is asked, within its bound', async () => {
    const dir = await newDir();
    const first = await run(dir);
    await first.h.supervisor.launchTeam('pair', first.h.main, first.h.teamSink);
    await flush();
    ask(first.h, 'ivy', WORDS, THREAD);
    await flush();
    const members: AgentIdentity[] = ['ann', 'bea'].map((name) => ({ channel: 'main', team: 'pair', name }));
    for (const member of members) expect(textsOf(await onDisk(first.h, member))).toEqual([WORDS]);
    // The next run has only solo's member online: the pair's records are the store's alone, and only an offline part reaches them.
    const { h } = await run(dir, first.h, { apiUsers: () => ['ivy'] });
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    await flush();
    const token = present(h.tokens.get(h.container()), "solo's token");
    // A full disk: the store cannot be listed, and the log cannot say so (the daemon's logger throws when its append fails).
    const full = diskFull();
    const logging = failingErrorRecord(h.logger, 'state.pending_erase_failed', full);
    vi.spyOn(h.state, 'agentsOf').mockRejectedValueOnce(new Error('the store could not be read'));
    const rejections = unhandledRejections();
    try {
      const failed = outcomeOf(h.supervisor.eraseThread(token, 'ivy', THREAD));
      await flush();
      expect(await failed).toBe(full);
      expect(logging).toHaveBeenCalledTimes(1);
      // The pair's records still hold the words: the failed erase never reached them.
      for (const member of members) expect(textsOf(await onDisk(h, member))).toEqual([WORDS]);
      // Its repeat is not queued behind a failure: it lists the store and erases them, long before its bound.
      let answer: unknown;
      void outcomeOf(h.supervisor.eraseThread(token, 'ivy', THREAD)).then((outcome) => {
        answer = outcome;
      });
      await vi.advanceTimersByTimeAsync(THREAD_ERASE_MAX_MS - 1);
      expect(answer).toBe('done');
      for (const member of members) expect((await onDisk(h, member)).entries).toEqual([]);
      expect(storeHolds(WORDS)).toBe(false);
      await rejections.settled();
      expect(rejections.seen).toEqual([]);
    } finally {
      rejections.stop();
    }
  });
});

describe('what an erase leaves of a conversation (R61)', () => {
  it("removes the other members' entries of its conversations that hold no text, so a restart skips none and posts no notice", async () => {
    const dir = await newDir();
    const first = await run(dir);
    const { h } = first;
    await h.supervisor.launchTeam('pair', h.main, h.teamSink);
    await flush();
    const [annBox, beaBox] = [h.container(0), h.container(1)];
    ask(h, 'ivy', WORDS, THREAD);
    await flush();
    const [holder, other, otherHandle] =
      present(h.inbox.get(annBox), 'ann inbox').length > 0 ? [annBox, beaBox, 'bea-1'] : [beaBox, annBox, 'ann-1'];
    const delivery = present(h.inbox.get(holder), 'holder inbox')[0];
    h.supervisor.consult(
      present(h.tokens.get(holder), 'token'),
      present(delivery, 'delivery').deliveryId,
      [{ to: otherHandle, text: 'your word?' }],
      'b'.repeat(16),
    );
    await flush();
    expect(present(h.inbox.get(other), 'other inbox').length).toBeGreaterThan(0);
    const members: AgentIdentity[] = ['ann', 'bea'].map((name) => ({ channel: 'main', team: 'pair', name }));
    await erased(h, present(h.tokens.get(holder), 'token'), 'ivy', THREAD);
    for (const member of members) expect((await onDisk(h, member)).entries).toEqual([]);
    const second = await run(dir, h);
    const launch = second.h.sinks();
    await second.h.supervisor.launchTeam('pair', second.h.main, launch.teamSink);
    await flush();
    const told = second.h.logger.entries.filter(
      (e) => e.event.startsWith('state.redelivery') || e.event === 'channel.notice',
    );
    expect(told.map((e) => e.event)).toEqual([]);
    expect(launch.reports.filter((r) => r.startsWith('resent'))).toEqual([]);
  });
});

describe('what the agent remembers of an erased entry (R61)', () => {
  /** The persisted agents the supervisor holds records of, by identity. */
  const persistedOf = (h: Harness): PersistedAgent[] =>
    [...(h.supervisor as unknown as { records: Map<string, { persisted?: PersistedAgent }> }).records.values()].flatMap(
      (r) => (r.persisted === undefined ? [] : [r.persisted]),
    );

  it('holds no id of an entry of this run: nothing re-sends it, so its message is not remembered', async () => {
    const dir = await newDir();
    const { h } = await run(dir);
    const token = await launchKeeper(h);
    const input = ask(h, 'ivy', WORDS, THREAD);
    await flush();
    await erased(h, token, 'ivy', THREAD);
    expect(persistedOf(h)).toHaveLength(1);
    expect(inspect(persistedOf(h), { depth: 3, showHidden: true })).not.toContain(input.id);
  });

  it('holds the id of an entry an earlier run left until the re-send the channel had queued arrives, delivered with no entry, and no longer', async () => {
    const dir = await newDir();
    const first = await run(dir);
    await launchKeeper(first.h);
    ask(first.h, 'ann', 'ann asks first', 'week-43');
    const input = ask(first.h, 'ivy', WORDS, THREAD);
    await flush();
    const second = await run(dir, first.h, { apiUsers: () => ['ivy'] });
    await second.h.supervisor.launchNew('keeper', second.h.main, second.h.sink);
    await flush();
    const container = second.h.container();
    const token = present(second.h.tokens.get(container), 'the keeper token');
    // The first re-send is in hand; ivy's is queued behind it in the channel, its entry still in the record.
    const [held] = await inbox(second.h, container);
    expect(present(held, 'the delivery in hand').message.text).toContain('ann asks first');
    await erased(second.h, token, 'ivy', THREAD);
    expect(inspect(persistedOf(second.h), { depth: 3, showHidden: true })).toContain(input.id);
    second.h.ack(container, present(held, 'the delivery in hand'));
    await flush();
    // The queued re-send is delivered, as it was queued, and writes no entry; its message is no longer remembered.
    expect((await inbox(second.h, container)).map((d) => d.message.text)).toEqual([
      expect.stringContaining('ann asks first'),
      expect.stringContaining(WORDS),
    ]);
    expect(second.h.logger.events()).toContain('state.redelivery_erased');
    expect(textsOf(await onDisk(second.h))).toEqual([]);
    expect(inspect(persistedOf(second.h), { depth: 3, showHidden: true })).not.toContain(input.id);
  });

  it("is kept by each agent from its own launch's plan: the ones whose re-send was queued keep the id, the one whose plan dropped it keeps none", async () => {
    const dir = await newDir();
    const first = await run(dir);
    await first.h.supervisor.launchTeam('pair', first.h.main, first.h.teamSink);
    await first.h.supervisor.launchNew('keeper', first.h.main, first.h.sink);
    await flush();
    ask(first.h, 'ann', 'ann asks first', 'week-43');
    const input = ask(first.h, 'ivy', WORDS, THREAD);
    await flush();
    const { h } = await run(dir, first.h, { apiUsers: () => ['ivy'] });
    // The pair is online whole: each member's re-sends are queued in the channel, the first in hand.
    await h.supervisor.launchTeam('pair', h.main, h.teamSink);
    await flush();
    const [annBox, beaBox] = [h.container(0), h.container(1)];
    const [held] = await inbox(h, annBox);
    expect(present(held, "ann's delivery in hand").message.text).toContain('ann asks first');
    // The keeper has not connected: its re-sends are still in its launch's plan.
    const connections = holdConnections(h);
    const launching = h.supervisor.launchNew('keeper', h.main, h.sink);
    await until(() => {
      expect(h.runtime.starts).toHaveLength(3);
    });
    const keeperBox = h.container(2);
    await erased(h, present(h.tokens.get(annBox), "ann's token"), 'ivy', THREAD);
    const erasedBy = (key: string): string[] => {
      const { records } = h.supervisor as unknown as {
        records: Map<string, { identityKey: string | null; persisted?: { erased: Set<string> } }>;
      };
      const record = [...records.values()].find((r) => r.identityKey === key);
      return [...present(present(record, `${key}'s record`).persisted, `${key}'s persistence`).erased];
    };
    expect(erasedBy('main/pair/ann')).toEqual([input.id]);
    expect(erasedBy('main/pair/bea')).toEqual([input.id]);
    expect(erasedBy('main/-/keeper')).toEqual([]);
    h.ack(annBox, present(held, "ann's delivery in hand"));
    await flush();
    // Ann's queued re-send is delivered as it was queued, with no entry to write, and its id is let go.
    expect((await inbox(h, annBox)).map((d) => d.message.text)).toEqual([
      expect.stringContaining('ann asks first'),
      expect.stringContaining(WORDS),
    ]);
    expect(h.logger.events()).toContain('state.redelivery_erased');
    expect(erasedBy('main/pair/ann')).toEqual([]);
    expect(textsOf(await onDisk(h, { channel: 'main', team: 'pair', name: 'ann' }))).toEqual(['ann asks first']);
    // The keeper's launch is sent nothing of the thread, and keeps no id.
    connections.release(keeperBox);
    await launching;
    expect((await inbox(h, keeperBox)).map((d) => d.message.text)).toEqual([expect.stringContaining('ann asks first')]);
    expect(erasedBy('main/-/keeper')).toEqual([]);
    expect(beaBox).not.toBe(annBox);
  });
});
