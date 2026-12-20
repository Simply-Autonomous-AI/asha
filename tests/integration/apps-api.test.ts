// The framework of docs/plans/chat.md (steps 2 to 11) used together for the first time (step 12a): two test-only
// applications, each a team of one scripted member that answers from its own code and serves a REST API of its own through
// the SDK's `serveApi` (images/suite-app-counter, images/suite-app-notes), over a real daemon with the real agent SDK, each
// member a real `node` process (tests/helpers/child-process-runtime.ts) running the image's compiled agent, talking to
// the daemon over HTTP as a container does. The container runtime, the model server and the model store are the fakes the
// other integration tests use; there is no browser, no model and no Docker, and nothing is read or written of the real
// home: every daemon has a home of its own, removed with its tree, its children and its port when its test ends, also
// when the test fails (`AppsWorld.close()`, in `afterEach`).
//
// Each application's cases are written once for both (`KITS`), the operations that differ being each kit's own: a restart
// that keeps what was saved (R12, `saveState`), a container killed in the middle of a call, a stream that resumes after a
// drop and one whose container restarted, a prompt that starts a stopped team and is answered, the same key twice, a
// stop during a start, two people who never see each other's data, and an erased thread through the composed daemon
// (R53, R61; the wiring in compose.ts no other test composes). What is each application's alone follows: every
// operation, and every refusal, of its API. Notes' routes, state and feed share nothing with Counter's, and the framework
// serves both from one daemon without a line of either in `src/` or `tools/` (R59, design 5.15): the last cases have both
// running at once, and one application's key refused at the other's door.

import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { API_CALL_MAX_MS, type StateListResponse, type StatePending } from '../../src/shared/protocol.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  buildAgents,
  REMOVE_AGENTS_BUDGET_MS,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import { AppsWorld, isRecord, until, within, type Answer, type AppKey, type Frames } from '../helpers/apps-world.js';
import { imageOfTestApp, type TestApp } from '../helpers/test-apps.js';

let agents: BuiltAgents | undefined;
let world: AppsWorld | undefined;

// The compile has a budget of its own, past its bound, so that one that runs out is killed and its folder removed by
// `buildAgents` and not left running by a hook that gave up at the default 10 s.
beforeAll(async () => {
  agents = await buildAgents(KITS.map((kit) => imageOfTestApp(kit.app)));
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

afterEach(async () => {
  const closing = world;
  world = undefined;
  await closing?.close();
}, 60_000);

/** A world holding these applications, its daemon started. */
async function started(...apps: TestApp[]): Promise<AppsWorld> {
  world = await AppsWorld.make(present(agents, 'the built agents'), apps);
  await world.start();
  return world;
}

/** What one application's cases need of it, which is all that differs between the applications. */
interface Kit {
  readonly app: TestApp;
  readonly title: string;
  /** The application's one member, which answers a message and serves the API. */
  readonly member: string;
  /** The API's stream of the person's changes. */
  readonly feed: string;
  /** Makes one item of the person's, named `label`. */
  make(w: AppsWorld, key: AppKey, label: string): Promise<Answer>;
  /** The labels of the person's items, in the order the application lists them. */
  labels(w: AppsWorld, key: AppKey): Promise<string[]>;
  /** The labels as the application lists them, given as they were made: Counter's in the order made, Notes' by key. */
  listed(made: readonly string[]): string[];
  /** Whether an event of the feed tells that `label` was made. */
  tellsMade(label: string): (event: unknown) => boolean;
  /** The reply the application's own code gives to the person's `n`-th message `text`, when the person has `items` items. */
  reply(n: number, text: string, items: number): string;
  /** Erases the person's thread `thread` through the application's own route. */
  erase(w: AppsWorld, key: AppKey, thread: string): Promise<Answer>;
}

function words(text: string): number {
  return text.split(/\s+/u).filter((word) => word !== '').length;
}

const counter: Kit = {
  app: 'counter',
  title: 'Counter',
  member: 'counter',
  feed: '/changes',
  make: (w, key, label) => w.call('counter', key, 'POST', '/counters', { body: { name: label } }),
  listed: (made) => [...made],
  labels: async (w, key) => {
    const answer = await w.call('counter', key, 'GET', '/counters');
    expect(answer.status).toBe(200);
    return (present(answer.body, 'the list') as { counters: { name: string }[] }).counters.map((each) => each.name);
  },
  tellsMade: (label) => (event) => isRecord(event) && event['kind'] === 'created' && event['name'] === label,
  reply: (n, text, items) =>
    `Message ${String(n)}: ${String(words(text))} words, ${String(text.length)} characters; ${String(items)} counters.`,
  erase: (w, key, thread) => w.call('counter', key, 'DELETE', `/threads/${thread}`),
};

const notes: Kit = {
  app: 'notes',
  title: 'Notes',
  member: 'notes',
  feed: '/notes-feed',
  make: (w, key, label) =>
    w.call('notes', key, 'POST', `/notes/${label}`, { body: { text: `the text of ${label}`, tag: 'test' } }),
  listed: (made) => made.toSorted(byCodeUnit),
  labels: async (w, key) => {
    const answer = await w.call('notes', key, 'GET', '/notes');
    expect(answer.status).toBe(200);
    return (present(answer.body, 'the list') as { notes: { key: string }[] }).notes.map((each) => each.key);
  },
  tellsMade: (label) => (event) => isRecord(event) && event['op'] === 'saved' && event['key'] === label,
  reply: (n, text, items) =>
    `Noted message ${String(n)}: ${String(words(text))} words; ${String(items)} notes on file.`,
  // The label of the generic case is a path segment's; Notes takes the thread in a body, so it is decoded to the words.
  erase: (w, key, thread) => w.call('notes', key, 'POST', '/forget', { body: { thread: decodeURIComponent(thread) } }),
};

const KITS: readonly Kit[] = [counter, notes];

/** The frames of one kind from a stream of the API: its events, each with its position. */
function events(frames: Frames): { readonly at: string; readonly event: unknown }[] {
  return frames.ofType('event').map((frame) => ({ at: String(frame['at']), event: frame['event'] }));
}

/** A frame that is the agent's reply to a message: `message` of kind `output`, from the application's member. */
function isReply(member: string): (frame: unknown) => boolean {
  return (frame) => {
    if (!isRecord(frame) || frame['type'] !== 'message' || !isRecord(frame['message'])) return false;
    return frame['message']['kind'] === 'output' && String(frame['message']['from']).startsWith(`${member}-`);
  };
}

function messageOf(frame: unknown): Record<string, unknown> {
  return present(isRecord(frame) && isRecord(frame['message']) ? frame['message'] : undefined, 'a message frame');
}

/** The name of the container the daemon started last. */
function container(w: AppsWorld): string {
  return present(w.runtime.names.at(-1), 'a started container');
}

/** The JSON lines the agent of the container started last has written so far to its log file. */
async function agentLog(w: AppsWorld): Promise<Record<string, unknown>[]> {
  const name = container(w);
  const file = present(w.runtime.starts.find((spec) => spec.name === name)?.logFile, "the agent's log file");
  return (await readFile(file, 'utf8'))
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** How many checkpoints the daemon has promoted so far. */
function promotions(w: AppsWorld): number {
  return w.logger.entries.filter((entry) => entry.event === 'state.promoted').length;
}

/** How many checkpoints have failed so far. */
function savesFailed(w: AppsWorld): number {
  return w.logger.entries.filter((entry) => entry.event === 'state.save_failed').length;
}

/** The unsaved deliveries of the application's agents, as the daemon lists them (`GET /v1/state`). */
async function unsavedOf(w: AppsWorld, app: TestApp): Promise<StatePending[]> {
  const listed = (await (await w.controlFetch('/v1/state')).json()) as StateListResponse;
  return listed.pending.filter((entry) => entry.identity.startsWith(`app-${w.app(app).slug}/`));
}

/** The pointer and the generations the application's agents hold on disk, by name. */
async function generationsOf(w: AppsWorld, app: TestApp): Promise<string[]> {
  const found = await readdir(join(w.home, 'state', 'agents', `app-${w.app(app).slug}`), { recursive: true });
  return found
    .filter((path) => /(^|\/)(current\.json|gen-\d+)$/u.test(path))
    .map((path) => basename(path))
    .toSorted(byCodeUnit);
}

/** Waits until the application's team is not up, as the daemon's run state tells it. */
async function untilDown(w: AppsWorld, kit: Kit, key: AppKey): Promise<void> {
  await until('the team to be down', async () => {
    const state = await w.runState(kit.app, key);
    const run = state.body['run'];
    return isRecord(run) && run['up'] === false ? true : undefined;
  });
}

/**
 * A prompt sent with `start: true` while the runtime is not ready (the start is held there, its launch begun and no
 * container made), then the stop of the team: the stop cancels the start and the held prompt at once (R49), and ends once the
 * launch let go of its hold. The prompt's frames and the stop's.
 */
async function promptStoppedDuringStart(
  w: AppsWorld,
  kit: Kit,
  key: AppKey,
  prompt: { readonly message: string; readonly key: string; readonly thread?: string },
): Promise<{ readonly sent: Frames; readonly stop: Frames }> {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  w.runtime.onEnsureReady = () => gate;
  try {
    const sent = await w.say(kit.app, key, { ...prompt, start: true });
    await until('the start to be held', () => (w.runtime.readyPorts.length > 0 ? true : undefined));
    // The stop waits for the launch it ends, which is held: it is let go once the stop has cancelled the prompt.
    const stopping = w.stopTeam(kit.app, key);
    await until('the stop to have cancelled the prompt', () =>
      w.logger.entries.some((entry) => entry.event === 'apps.prompt_not_sent') ? true : undefined,
    );
    release();
    return { sent, stop: await stopping };
  } finally {
    release();
    w.runtime.onEnsureReady = () => Promise.resolve(undefined);
  }
}

/** Every file under `dir` that holds `needle`, by its path below `dir`. */
async function filesHolding(dir: string, needle: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    const entries = await readdir(folder, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && (await readFile(path)).includes(needle)) found.push(path.slice(dir.length + 1));
      }),
    );
  };
  await walk(dir);
  return found.toSorted(byCodeUnit);
}

describe.each(KITS)('$title over a real daemon, its member a real process', { timeout: 90_000 }, (kit) => {
  it("keeps what it saved: across a kill with no drain, and across the daemon's own restart (R12, saveState)", async () => {
    const w = await started(kit.app);
    let key = await w.keyOf(kit.app);
    await w.run(kit.app, key);
    expect((await kit.make(w, key, 'alpha')).status).toBe(200);
    expect((await kit.make(w, key, 'beta')).status).toBe(200);

    // Killed outright, as a crash: no drain, no last checkpoint. What each call saved before it was answered is all there is.
    const first = container(w);
    await w.runtime.signal(first, 'SIGKILL');
    await untilDown(w, kit, key);
    await w.run(kit.app, key);
    expect(container(w)).not.toBe(first);
    expect(await kit.labels(w, key)).toEqual(['alpha', 'beta']);
    expect((await kit.make(w, key, 'gamma')).status).toBe(200);

    // The daemon stopped and started again on the same home: every team drained, and the one that is started next restores.
    await w.restart();
    key = await w.keyOf(kit.app);
    expect((await w.runState(kit.app, key)).body['run']).toMatchObject({ up: false });
    await w.run(kit.app, key);
    expect(await kit.labels(w, key)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('answers agent_left at once to a call whose container is killed in the middle of its checkpoint, and the checkpoint the kill cut keeps nothing of the change (R12, R29)', async () => {
    const w = await started(kit.app);
    const key = await w.keyOf(kit.app);
    await w.run(kit.app, key);
    expect((await kit.make(w, key, 'alpha')).status).toBe(200);

    // The call is held in its `saveState`: the copy of the container's /workspace the daemon takes for it waits here.
    const held: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const name = container(w);
    // Only this container's copies are held: the team that is started again takes its own.
    w.runtime.onCopy = async (copied, path) => {
      if (copied !== name) return undefined;
      held.push(`${copied} ${path}`);
      await gate;
      return undefined;
    };
    try {
      const failed = savesFailed(w);
      const pending = kit.make(w, key, 'beta');
      await until('the call to be saving', () => (held.length > 0 ? true : undefined));
      await w.runtime.signal(name, 'SIGKILL');
      const answer = await within(pending, 'the call to be answered once its container was killed');
      expect([answer.status, answer.daemons, (answer.body as { code?: string }).code]).toEqual([
        503,
        true,
        'agent_left',
      ]);

      // The copy it was waiting on is let go once its container is gone, and a container is removed as it exits: `docker cp`
      // of it fails, so the checkpoint fails, and the generation it was writing is thrown away. The team is started again
      // from the last checkpoint that was promoted, which has alpha and not beta.
      release();
      await until('the checkpoint the kill cut to have failed', () => (savesFailed(w) > failed ? true : undefined));
      expect(w.logger.entries.filter((entry) => entry.event === 'state.save_failed').at(-1)?.fields).toMatchObject({
        reason: 'copy_failed',
      });
    } finally {
      release();
      w.runtime.onCopy = () => Promise.resolve(undefined);
    }
    await untilDown(w, kit, key);
    await w.run(kit.app, key);
    expect(await kit.labels(w, key)).toEqual(['alpha']);
    expect((await kit.make(w, key, 'beta')).status).toBe(200);
    expect(await kit.labels(w, key)).toEqual(['alpha', 'beta']);
  });

  it('keeps the change of a checkpoint whose copy was complete when its container was killed, though the call that waited for it was answered agent_left (R12, R29)', async () => {
    const w = await started(kit.app);
    const key = await w.keyOf(kit.app);
    await w.run(kit.app, key);
    expect((await kit.make(w, key, 'alpha')).status).toBe(200);

    // The copy has given the daemon every byte of /workspace, and its answer is held: the container dies at that moment.
    const held: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const name = container(w);
    w.runtime.afterCopy = async (copied, path) => {
      if (copied !== name) return;
      held.push(`${copied} ${path}`);
      await gate;
    };
    try {
      const promoted = promotions(w);
      const pending = kit.make(w, key, 'beta');
      await until('the copy to be complete', () => (held.length > 0 ? true : undefined));
      await w.runtime.signal(name, 'SIGKILL');
      const answer = await within(pending, 'the call to be answered once its container was killed');
      expect([answer.status, answer.daemons, (answer.body as { code?: string }).code]).toEqual([
        503,
        true,
        'agent_left',
      ]);
      // The call is told the agent left, and not that its change was kept or not: the checkpoint the daemon was writing is
      // not abandoned by the exit (persisted.ts: an agent that left ends the saves that wait, not the writing), so it is
      // promoted as soon as its copy is answered, and a team started after it has beta. A page that is told agent_left
      // reads the list again, and does not assume the change is lost.
      release();
      await until('the complete checkpoint to be promoted', () => (promotions(w) > promoted ? true : undefined));
    } finally {
      release();
      w.runtime.afterCopy = () => Promise.resolve();
    }
    await untilDown(w, kit, key);
    await w.run(kit.app, key);
    expect(await kit.labels(w, key)).toEqual(['alpha', 'beta']);
  });

  it('resumes a stream after a drop from the position it had reached, and says reset to one whose container restarted (R36)', async () => {
    const w = await started(kit.app);
    const key = await w.keyOf(kit.app);
    await w.run(kit.app, key);

    const first = await w.stream(kit.app, key, kit.feed);
    expect([first.status, first.headers.get('content-type')]).toEqual([200, 'text/event-stream']);
    expect((await kit.make(w, key, 'alpha')).status).toBe(200);
    const told = (await first.frame('the event of alpha', (frame) => isEventOf(frame, kit.tellsMade('alpha')))) as {
      at: string;
    };
    // The page leaves, and what happens while it is away is not lost: it asks again from the position it had.
    await first.close();
    expect((await kit.make(w, key, 'beta')).status).toBe(200);
    const second = await w.stream(kit.app, key, kit.feed, told.at);
    await second.frame('the event of beta', (frame) => isEventOf(frame, kit.tellsMade('beta')));
    expect(events(second).map((each) => kit.tellsMade('alpha')(each.event))).toEqual([false]);
    const reached = present(events(second).at(-1), 'the last event').at;
    await second.close();

    // The container is replaced: its events are its own and the position the page holds is of the one that was.
    await w.stopTeam(kit.app, key);
    await w.run(kit.app, key);
    const third = await w.stream(kit.app, key, kit.feed, reached);
    await third.frame('a reset', (frame) => isRecord(frame) && frame['type'] === 'reset');
    expect((await kit.make(w, key, 'gamma')).status).toBe(200);
    await third.frame('the event of gamma', (frame) => isEventOf(frame, kit.tellsMade('gamma')));
    // The reset comes first, and the page that goes on from it holds the application's list as it is now.
    expect(third.frames.map((frame) => (isRecord(frame) ? frame['type'] : frame)).slice(0, 2)).toEqual([
      'reset',
      'event',
    ]);
    expect(await kit.labels(w, key)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it("starts a stopped team with a prompt, and answers it from the member's own code; the same key twice is one message (R45, R17)", async () => {
    const w = await started(kit.app);
    const key = await w.keyOf(kit.app);
    const text = 'count these words please';
    expect((await w.runState(kit.app, key)).body['run']).toMatchObject({ up: false });

    const sent = await w.say(kit.app, key, { message: text, key: 'prompt-1', thread: 'first', start: true });
    expect(sent.status).toBe(200);
    const posted = await sent.frame('the prompt posted', (frame) => isRecord(frame) && frame['type'] === 'posted');
    // The steps of the start came first, each wrapped as the stream says, and the team is up.
    const steps = sent.ofType('start').map((frame) => (frame['event'] as { type: string }).type);
    expect(steps).toContain('team_launched');
    expect(sent.frames.indexOf(posted)).toBeGreaterThan(
      sent.frames.findIndex((frame) => isRecord(frame) && frame['type'] === 'start'),
    );
    const reply = messageOf(await sent.frame('the reply', isReply(kit.member)));
    expect([reply['text'], reply['thread'], reply['kind']]).toEqual([kit.reply(1, text, 0), 'first', 'output']);
    await sent.close();

    // The same key and the same words again: answered with the message that was posted, and the member hears nothing more.
    const repeat = await w.say(kit.app, key, { message: text, key: 'prompt-1', thread: 'first', start: true });
    const again = messageOf(
      await repeat.frame('the repeat posted', (frame) => isRecord(frame) && frame['type'] === 'posted'),
    );
    expect(again['id']).toBe(messageOf(posted)['id']);
    await repeat.close();
    // Another key, other words: the member counts this as its second message, so the repeat was never delivered.
    const next = await w.say(kit.app, key, { message: 'and now this', key: 'prompt-2', thread: 'second', start: true });
    const second = messageOf(await next.frame('the second reply', isReply(kit.member)));
    expect(second['text']).toBe(kit.reply(2, 'and now this', 0));
    await next.close();

    // The same key with other words is refused, and the member hears nothing of it.
    const reused = await w.say(kit.app, key, { message: 'other words', key: 'prompt-1', thread: 'first', start: true });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ reason: 'key_reused' });
  });

  it('a stop that comes while the team is being started cancels the start and its held prompt, and a prompt after it starts the team (R49)', async () => {
    const w = await started(kit.app);
    const key = await w.keyOf(kit.app);
    const { sent, stop } = await promptStoppedDuringStart(w, kit, key, { message: 'held words', key: 'held-1' });
    expect(stop.ofType('stopped')).toHaveLength(1);
    const notSent = await sent.frame('the prompt not sent', (frame) => isRecord(frame) && frame['type'] === 'not_sent');
    expect(notSent).toMatchObject({ type: 'not_sent', reason: 'stopped' });
    await sent.close();
    // Nothing was started, and the prompt is no longer held: the run lists it as not sent, and why (R47).
    expect(w.runtime.starts).toEqual([]);
    expect((await w.runState(kit.app, key)).body).toMatchObject({
      run: { up: false },
      prompts: [{ key: 'held-1', text: 'held words', state: 'not_sent', reason: 'stopped' }],
    });
    // A prompt after it starts the team, and the member's first message is that one.
    const next = await w.say(kit.app, key, { message: 'after the stop', key: 'after-1', start: true });
    const reply = messageOf(await next.frame('the reply', isReply(kit.member)));
    expect(reply['text']).toBe(kit.reply(1, 'after the stop', 0));
    await next.close();
  });

  it('keeps two people apart: their items, their messages, their feeds and their watches (R18, R30)', async () => {
    const w = await started(kit.app);
    const ann = await w.keyOf(kit.app);
    const bea = await w.keyOf(kit.app, 'bea');
    expect([ann.user === bea.user, bea.user]).toEqual([false, 'bea']);
    await w.run(kit.app, ann);

    const annFeed = await w.stream(kit.app, ann, kit.feed);
    const beaFeed = await w.stream(kit.app, bea, kit.feed);
    const annWatch = await w.watch(kit.app, ann);
    const beaWatch = await w.watch(kit.app, bea);
    await annWatch.frame('ann watching', (frame) => isRecord(frame) && frame['type'] === 'watching');
    await beaWatch.frame('bea watching', (frame) => isRecord(frame) && frame['type'] === 'watching');

    // Items: each sees their own, and a name one has is free for the other.
    expect((await kit.make(w, ann, 'alpha')).status).toBe(200);
    expect(await kit.labels(w, bea)).toEqual([]);
    expect((await kit.make(w, bea, 'alpha')).status).toBe(200);
    expect((await kit.make(w, bea, 'beta')).status).toBe(200);
    expect((await kit.make(w, ann, 'gamma')).status).toBe(200);

    // Feeds. What one person's feed must not hold is checked once the other's last event has come to the other's own, so a
    // leak of it has had its time to arrive: bea's delta is made after ann's gamma and ann's epsilon after bea's delta, and
    // each is awaited on its own person's feed before the other's feed is read.
    await annFeed.frame('the event of gamma', (frame) => isEventOf(frame, kit.tellsMade('gamma')));
    expect((await kit.make(w, bea, 'delta')).status).toBe(200);
    await beaFeed.frame('the event of delta', (frame) => isEventOf(frame, kit.tellsMade('delta')));
    expect(events(beaFeed).filter((each) => kit.tellsMade('gamma')(each.event))).toEqual([]);
    expect((await kit.make(w, ann, 'epsilon')).status).toBe(200);
    await annFeed.frame('the event of epsilon', (frame) => isEventOf(frame, kit.tellsMade('epsilon')));
    expect(
      events(annFeed).filter((each) => ['beta', 'delta'].some((label) => kit.tellsMade(label)(each.event))),
    ).toEqual([]);
    expect(await kit.labels(w, ann)).toEqual(kit.listed(['alpha', 'gamma', 'epsilon']));
    expect(await kit.labels(w, bea)).toEqual(kit.listed(['alpha', 'beta', 'delta']));

    // Messages: each person's count of what they sent is their own, and neither watch holds the other's words. Their words
    // differ in number, so that the reply to one is not word for word the reply to another (Notes counts words alone). The
    // last message of each person is a marker, as above: bea's is awaited on bea's watch after all of ann's but her last,
    // and ann's on ann's watch after all of bea's.
    const sent = async (key: AppKey, message: string, id: string, watch: Frames): Promise<string> => {
      const frames = await w.say(kit.app, key, { message, key: id });
      const reply = messageOf(await frames.frame(`the reply to ${id}`, isReply(kit.member)));
      const text = String(reply['text']);
      await watch.frame(
        `the reply to ${id} on the watch`,
        (frame) => isReply(kit.member)(frame) && messageOf(frame)['text'] === text,
      );
      await frames.close();
      return text;
    };
    const ann1 = await sent(ann, 'ann says one', 'ann-1', annWatch);
    const bea1 = await sent(bea, 'bea says this one', 'bea-1', beaWatch);
    const ann2 = await sent(ann, 'ann again', 'ann-2', annWatch);
    const bea2 = await sent(bea, 'bea last words here', 'bea-2', beaWatch);
    const ann3 = await sent(ann, 'ann last', 'ann-3', annWatch);
    expect([ann1, bea1, ann2, bea2, ann3]).toEqual([
      kit.reply(1, 'ann says one', 3),
      kit.reply(1, 'bea says this one', 3),
      kit.reply(2, 'ann again', 3),
      kit.reply(2, 'bea last words here', 3),
      kit.reply(3, 'ann last', 3),
    ]);
    const seenBy = (watch: Frames): string => JSON.stringify(watch.ofType('message'));
    const [annSees, beaSees] = [seenBy(annWatch), seenBy(beaWatch)];
    expect(['bea says this one', 'bea last words here', bea1, bea2].map((text) => annSees.includes(text))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect(['ann says one', 'ann again', ann1, ann2].map((text) => beaSees.includes(text))).toEqual([
      false,
      false,
      false,
      false,
    ]);
    expect([annSees.includes('ann again'), beaSees.includes('bea last words here')]).toEqual([true, true]);
  });

  it('is settled once the checkpoint a message needs is promoted and the generation it replaced is gone, and not before: held in its copy, it is not (R12)', async () => {
    const w = await started(kit.app);
    const key = await w.keyOf(kit.app);
    await w.run(kit.app, key);

    // The checkpoint the message's acknowledgement begins is held in its copy: the daemon holds the message as unsaved, and
    // the generation being written is beside none that is promoted.
    const held: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const name = container(w);
    w.runtime.onCopy = async (copied, path) => {
      if (copied !== name) return undefined;
      held.push(path);
      await gate;
      return undefined;
    };
    let released = false;
    let letGo: NodeJS.Timeout | undefined;
    try {
      const sent = await w.say(kit.app, key, { message: 'a message to be saved', key: 'settle-1' });
      await sent.frame('the reply', isReply(kit.member));
      await until('the checkpoint to be in its copy', () => (held.length > 0 ? true : undefined));
      expect(await unsavedOf(w, kit.app)).toHaveLength(1);

      // Let go after the wait began: a wait that returns before the checkpoint was promoted sees `released` still false.
      letGo = setTimeout(() => {
        released = true;
        release();
      }, 300);
      await w.settled(kit.app);
      expect(released).toBe(true);
    } finally {
      clearTimeout(letGo);
      release();
      w.runtime.onCopy = () => Promise.resolve(undefined);
    }
    expect(await unsavedOf(w, kit.app)).toEqual([]);
    expect(await generationsOf(w, kit.app)).toEqual(['current.json', 'gen-1']);
  });

  it("erases a thread through the composed daemon: its words are then in no file of the home, another thread's still are (R53, R55, R61)", async () => {
    const w = await started(kit.app);
    const key = await w.keyOf(kit.app);
    const gone = 'zebracornflake';
    const kept = 'giraffemarmalade';
    // A prompt of the thread that was not sent (its start was stopped): it is held in the daemon's memory alone, and an
    // erase of the thread makes the applications forget it (R61), through what compose.ts wires to the supervisor.
    const unsent = await promptStoppedDuringStart(w, kit, key, {
      message: 'the quincecobblestone words',
      key: 'erase-0',
      thread: 'erase-me',
    });
    await unsent.sent.close();
    const listed = async (): Promise<unknown[]> => (await w.runState(kit.app, key)).body['prompts'] as unknown[];
    expect(await listed()).toMatchObject([{ key: 'erase-0', text: 'the quincecobblestone words', state: 'not_sent' }]);
    const sentGone = await w.say(kit.app, key, {
      message: `the ${gone} words`,
      key: 'erase-1',
      thread: 'erase-me',
      start: true,
    });
    await sentGone.frame('the reply', isReply(kit.member));
    const sentKept = await w.say(kit.app, key, { message: `the ${kept} words`, key: 'keep-1', thread: 'keep-me' });
    await sentKept.frame('the other reply', isReply(kit.member));
    await Promise.all([sentGone.close(), sentKept.close()]);

    // The walk of the home waits for the home to be at rest: the checkpoints the two messages need promoted and the
    // generations they replaced removed, as the daemon says (`settled`). A walk made while one is being written reads a
    // generation that is removed before it is read (it failed so, ENOENT on `gen-1/workspace.tar`), and a file that went
    // may hold the words under its next name, so there is no telling what it proves.
    await w.settled(kit.app);
    // Both are in the home before: the test would prove nothing if the words were never written down.
    const before = await filesHolding(w.home, gone);
    expect(before.length).toBeGreaterThan(0);
    expect((await filesHolding(w.home, kept)).length).toBeGreaterThan(0);

    const erased = await kit.erase(w, key, 'erase-me');
    expect([erased.status, erased.body]).toEqual([200, { thread: 'erase-me' }]);
    await w.settled(kit.app);
    expect(await filesHolding(w.home, gone)).toEqual([]);
    expect((await filesHolding(w.home, kept)).length).toBeGreaterThan(0);
    expect(await listed()).toEqual([]);
    // A thread the person never had is erased all the same (nothing of it is anywhere), and a label that is none is refused.
    expect((await kit.erase(w, key, 'never-had')).status).toBe(200);
    const refused = await kit.erase(w, key, 'bad%20thread');
    expect([refused.status, (refused.body as { code?: string }).code]).toEqual([400, 'bad_thread']);
  });
});

function isEventOf(frame: unknown, tells: (event: unknown) => boolean): boolean {
  return isRecord(frame) && frame['type'] === 'event' && tells(frame['event']);
}

describe("Counter's API over a real daemon", { timeout: 90_000 }, () => {
  it('serves its document as the committed copy and every operation as the document says', async () => {
    const w = await started('counter');
    const key = await w.keyOf('counter');
    await w.run('counter', key);
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      options?: { body?: unknown; query?: Record<string, string> },
    ) => w.call('counter', key, method, path, options);

    const document = await call('GET', '/openapi.json');
    const committed = JSON.parse(
      await readFile(join(import.meta.dirname, '..', '..', 'images', 'suite-app-counter', 'openapi.json'), 'utf8'),
    ) as unknown;
    expect([document.status, document.body]).toEqual([200, committed]);

    // The stream tells of each change, one event of each kind (a read tells nothing), and is read at the end.
    const feed = await w.stream('counter', key, '/changes');
    expect(await call('GET', '/counters')).toMatchObject({ status: 200, body: { counters: [] } });
    expect(await call('POST', '/counters', { body: { name: 'alpha' } })).toMatchObject({
      status: 200,
      body: { id: 'c1', name: 'alpha', count: 0 },
    });
    expect(await call('POST', '/counters', { body: { name: 'beta' } })).toMatchObject({
      status: 200,
      body: { id: 'c2', name: 'beta', count: 0 },
    });
    expect(await call('GET', '/counters/c2')).toMatchObject({
      status: 200,
      body: { id: 'c2', name: 'beta', count: 0 },
    });
    expect(await call('PATCH', '/counters/c1', { body: { add: 5 } })).toMatchObject({
      status: 200,
      body: { id: 'c1', name: 'alpha', count: 5 },
    });
    expect(await call('PATCH', '/counters/c1', { body: { add: -2, name: 'alpha-2' } })).toMatchObject({
      status: 200,
      body: { id: 'c1', name: 'alpha-2', count: 3 },
    });
    expect((await call('GET', '/counters', { query: { limit: '1' } })).body).toEqual({
      counters: [{ id: 'c1', name: 'alpha-2', count: 3 }],
    });
    expect((await call('GET', '/counters')).body).toEqual({
      counters: [
        { id: 'c1', name: 'alpha-2', count: 3 },
        { id: 'c2', name: 'beta', count: 0 },
      ],
    });
    expect(await call('DELETE', '/counters/c1')).toMatchObject({ status: 200, body: { id: 'c1' } });
    expect((await call('GET', '/counters')).body).toEqual({ counters: [{ id: 'c2', name: 'beta', count: 0 }] });
    // An id is never made again for the person: the next counter is c3.
    expect(await call('POST', '/counters', { body: { name: 'alpha' } })).toMatchObject({
      status: 200,
      body: { id: 'c3' },
    });
    await feed.frame('the event of c3', (frame) =>
      isEventOf(frame, (event) => isRecord(event) && event['id'] === 'c3'),
    );
    expect(events(feed).map((each) => each.event)).toEqual([
      { kind: 'created', id: 'c1', name: 'alpha', count: 0 },
      { kind: 'created', id: 'c2', name: 'beta', count: 0 },
      { kind: 'changed', id: 'c1', name: 'alpha', count: 5 },
      { kind: 'changed', id: 'c1', name: 'alpha-2', count: 3 },
      { kind: 'deleted', id: 'c1' },
      { kind: 'created', id: 'c3', name: 'alpha', count: 0 },
    ]);
  });

  it("refuses what it refuses, each in design 5.11's form: the application's own with its own code, the daemon's marked as its own", async () => {
    const w = await started('counter');
    const key = await w.keyOf('counter');
    await w.run('counter', key);
    const call = (
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      options?: { body?: unknown; query?: Record<string, string> },
    ) => w.call('counter', key, method, path, options);
    expect((await call('POST', '/counters', { body: { name: 'alpha' } })).status).toBe(200);
    expect((await call('POST', '/counters', { body: { name: 'beta' } })).status).toBe(200);

    /** Each refusal: the call, then the status, the code, and whether the daemon wrote it. */
    const refusals: readonly [string, () => Promise<Answer>, number, string, boolean][] = [
      ['a counter that is not there, read', () => call('GET', '/counters/c9'), 404, 'unknown_counter', false],
      [
        'a counter that is not there, changed',
        () => call('PATCH', '/counters/c9', { body: { add: 1 } }),
        404,
        'unknown_counter',
        false,
      ],
      ['a counter that is not there, deleted', () => call('DELETE', '/counters/c9'), 404, 'unknown_counter', false],
      [
        'a name that is taken, made',
        () => call('POST', '/counters', { body: { name: 'alpha' } }),
        409,
        'name_taken',
        false,
      ],
      [
        'a name that is taken, renamed to',
        () => call('PATCH', '/counters/c2', { body: { name: 'alpha' } }),
        409,
        'name_taken',
        false,
      ],
      ['a change that changes nothing', () => call('PATCH', '/counters/c1', { body: {} }), 400, 'empty_change', false],
      ['a count below zero', () => call('PATCH', '/counters/c1', { body: { add: -1 } }), 409, 'below_zero', false],
      [
        'a count over the most',
        async () => {
          expect((await call('PATCH', '/counters/c1', { body: { add: 1_000_000 } })).status).toBe(200);
          return call('PATCH', '/counters/c1', { body: { add: 1 } });
        },
        409,
        'above_limit',
        false,
      ],
      ['a thread that is none', () => call('DELETE', '/threads/bad%20thread'), 400, 'bad_thread', false],
      ['a body with no name', () => call('POST', '/counters', { body: {} }), 400, 'bad_request', true],
      ['a name of no characters', () => call('POST', '/counters', { body: { name: '' } }), 400, 'bad_request', true],
      [
        'a name of 41 characters',
        () => call('POST', '/counters', { body: { name: 'x'.repeat(41) } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a field the document does not have',
        () => call('POST', '/counters', { body: { name: 'new', extra: 1 } }),
        400,
        'bad_request',
        true,
      ],
      [
        'an add that is not whole',
        () => call('PATCH', '/counters/c2', { body: { add: 1.5 } }),
        400,
        'bad_request',
        true,
      ],
      [
        "an add over the document's most",
        () => call('PATCH', '/counters/c2', { body: { add: 1_000_001 } }),
        400,
        'bad_request',
        true,
      ],
      ['a limit of none', () => call('GET', '/counters', { query: { limit: '0' } }), 400, 'bad_request', true],
      [
        "a limit over the document's most",
        () => call('GET', '/counters', { query: { limit: '6' } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a query the document does not have',
        () => call('GET', '/counters', { query: { sort: 'name' } }),
        400,
        'bad_request',
        true,
      ],
      ['a route the document does not have', () => call('GET', '/nothing'), 404, 'unknown_operation', true],
      ['a method the route does not have', () => call('DELETE', '/counters'), 404, 'unknown_operation', true],
    ];
    for (const [what, run, status, code, daemons] of refusals) {
      const answer = await run();
      expect([what, answer.status, (answer.body as { code?: string }).code, answer.daemons]).toEqual([
        what,
        status,
        code,
        daemons,
      ]);
      expect(answer.body).toMatchObject({ retryable: false });
    }

    // A person keeps at most five counters (the test image's bound, so that it is reached with few calls: each change
    // waits for its checkpoint, and a burst shares one).
    const made = await Promise.all(['c', 'd', 'e'].map((name) => call('POST', '/counters', { body: { name } })));
    expect(made.map((answer) => answer.status)).toEqual([200, 200, 200]);
    const sixth = await call('POST', '/counters', { body: { name: 'one-too-many' } });
    expect([sixth.status, (sixth.body as { code?: string }).code]).toEqual([409, 'too_many_counters']);

    // No key, a key that is not one: the daemon's own 401, whatever the route.
    const none = await fetch(`${w.base}/v1/apps/${w.app('counter').slug}/api/counters`);
    expect([none.status, none.headers.get('asha-failure')]).toEqual([401, '1']);
    const wrong = await fetch(`${w.base}/v1/apps/${w.app('counter').slug}/api/counters`, {
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    });
    expect([wrong.status, wrong.headers.get('asha-failure')]).toEqual([401, '1']);
  });

  it('is not running before its team is: the call is refused not_running, and answered once it is', async () => {
    const w = await started('counter');
    const key = await w.keyOf('counter');
    const before = await w.call('counter', key, 'GET', '/counters');
    expect([before.status, before.daemons, before.body]).toEqual([
      409,
      true,
      {
        code: 'not_running',
        message: `the application ${w.app('counter').slug}'s team is not running`,
        retryable: false,
      },
    ]);
    await w.run('counter', key);
    expect((await w.call('counter', key, 'GET', '/counters')).status).toBe(200);
  });
});

/** What Notes' `/notes-wait/status` answers. */
interface WaitCounts {
  readonly waiting: boolean;
  readonly started: number;
  readonly answered: number;
  readonly cancelled: number;
}

/**
 * A person's waits on Notes' `/notes-wait`: opened as the page would, with a call of their own that is not answered until a change
 * comes, so it is a fetch kept and read at the end; and `/notes-wait/status`, what the handler counts of them.
 */
function waitOf(w: AppsWorld, key: AppKey) {
  const base = `${w.base}/v1/apps/${w.app('notes').slug}/api`;
  const headers = { authorization: `Bearer ${key.secret}` };
  return {
    open: (caller?: AbortController): Promise<Response> =>
      fetch(`${base}/notes-wait`, { headers, ...(caller === undefined ? {} : { signal: caller.signal }) }),
    counts: async (): Promise<WaitCounts> =>
      (await w.call('notes', key, 'GET', '/notes-wait/status')).body as WaitCounts,
  };
}

describe("Notes' API over a real daemon", { timeout: 90_000 }, () => {
  type Method = 'GET' | 'POST' | 'DELETE';
  const callOf =
    (w: AppsWorld, key: AppKey) =>
    (method: Method, path: string, options?: { body?: unknown; query?: Record<string, string> }) =>
      w.call('notes', key, method, path, options);

  it('serves its document as the committed copy and every operation as the document says', async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    await w.run('notes', key);
    const call = callOf(w, key);

    const document = await call('GET', '/openapi.json');
    const committed = JSON.parse(
      await readFile(join(import.meta.dirname, '..', '..', 'images', 'suite-app-notes', 'openapi.json'), 'utf8'),
    ) as unknown;
    expect([document.status, document.body]).toEqual([200, committed]);

    // The feed tells of each save and each removal (a read tells nothing), and is read at the end.
    const feed = await w.stream('notes', key, '/notes-feed');
    expect(await call('GET', '/notes')).toMatchObject({ status: 200, body: { notes: [] } });
    expect(await call('GET', '/tags')).toMatchObject({ status: 200, body: { tags: [] } });
    expect(await call('POST', '/notes/beta', { body: { text: 'second' } })).toMatchObject({
      status: 200,
      body: { note: { key: 'beta', text: 'second', revision: 1 }, created: true },
    });
    expect(await call('POST', '/notes/alpha', { body: { text: 'first', tag: 'work' } })).toMatchObject({
      status: 200,
      body: { note: { key: 'alpha', text: 'first', tag: 'work', revision: 1 }, created: true },
    });
    // A save over a note that names the revision it saw is the note's next; the one that does not is too.
    expect(
      await call('POST', '/notes/alpha', { body: { text: 'first, again', tag: 'work', revision: 1 } }),
    ).toMatchObject({
      status: 200,
      body: { note: { key: 'alpha', text: 'first, again', tag: 'work', revision: 2 }, created: false },
    });
    expect(await call('POST', '/notes/beta', { body: { text: 'second, again', tag: 'home' } })).toMatchObject({
      body: { note: { revision: 2 }, created: false },
    });
    expect(await call('GET', '/notes/alpha')).toMatchObject({
      status: 200,
      body: { key: 'alpha', text: 'first, again', tag: 'work', revision: 2 },
    });
    // By key, whatever the order they were saved in; one tag's; the first few.
    expect((await call('GET', '/notes')).body).toEqual({
      notes: [
        { key: 'alpha', text: 'first, again', tag: 'work', revision: 2 },
        { key: 'beta', text: 'second, again', tag: 'home', revision: 2 },
      ],
    });
    expect((await call('GET', '/notes', { query: { tag: 'home' } })).body).toEqual({
      notes: [{ key: 'beta', text: 'second, again', tag: 'home', revision: 2 }],
    });
    expect(((await call('GET', '/notes', { query: { limit: '1' } })).body as { notes: unknown[] }).notes).toHaveLength(
      1,
    );
    expect((await call('GET', '/tags')).body).toEqual({
      tags: [
        { tag: 'home', count: 1 },
        { tag: 'work', count: 1 },
      ],
    });
    expect(await call('DELETE', '/notes/alpha')).toMatchObject({ status: 200, body: { key: 'alpha' } });
    expect(await call('GET', '/notes/alpha')).toMatchObject({ status: 404, body: { code: 'unknown_note' } });
    expect((await call('GET', '/tags')).body).toEqual({ tags: [{ tag: 'home', count: 1 }] });
    // A note saved again after its removal starts over.
    expect(await call('POST', '/notes/alpha', { body: { text: 'third' } })).toMatchObject({
      body: { note: { revision: 1 }, created: true },
    });
    await feed.frame('the last save', (frame) =>
      isEventOf(
        frame,
        (event) => isRecord(event) && event['op'] === 'saved' && !('tag' in event) && event['key'] === 'alpha',
      ),
    );
    expect(events(feed).map((each) => each.event)).toEqual([
      { op: 'saved', key: 'beta' },
      { op: 'saved', key: 'alpha', tag: 'work' },
      { op: 'saved', key: 'alpha', tag: 'work' },
      { op: 'saved', key: 'beta', tag: 'home' },
      { op: 'removed', key: 'alpha' },
      { op: 'saved', key: 'alpha' },
    ]);
  });

  it("refuses what it refuses, each in design 5.11's form: the application's own with its own code, the daemon's marked as its own", async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    await w.run('notes', key);
    const call = callOf(w, key);
    expect((await call('POST', '/notes/alpha', { body: { text: 'first' } })).status).toBe(200);
    expect((await call('POST', '/notes/beta', { body: { text: 'second', tag: 'work' } })).status).toBe(200);

    /** Each refusal: the call, then the status, the code, and whether the daemon wrote it. */
    const refusals: readonly [string, () => Promise<Answer>, number, string, boolean][] = [
      ['a note that is not there, read', () => call('GET', '/notes/zeta'), 404, 'unknown_note', false],
      ['a note that is not there, removed', () => call('DELETE', '/notes/zeta'), 404, 'unknown_note', false],
      ['a key with a capital, read', () => call('GET', '/notes/Alpha'), 400, 'bad_key', false],
      [
        'a key with a capital, saved',
        () => call('POST', '/notes/Alpha', { body: { text: 'x' } }),
        400,
        'bad_key',
        false,
      ],
      [
        'a key of 33 characters',
        () => call('POST', `/notes/${'a'.repeat(33)}`, { body: { text: 'x' } }),
        400,
        'bad_key',
        false,
      ],
      [
        'a revision that is behind',
        () => call('POST', '/notes/alpha', { body: { text: 'x', revision: 0 } }),
        409,
        'stale_revision',
        false,
      ],
      [
        'a revision that is ahead',
        () => call('POST', '/notes/alpha', { body: { text: 'x', revision: 2 } }),
        409,
        'stale_revision',
        false,
      ],
      [
        'a revision for a note that is not there',
        () => call('POST', '/notes/new', { body: { text: 'x', revision: 1 } }),
        409,
        'stale_revision',
        false,
      ],
      [
        'a thread that is none',
        () => call('POST', '/forget', { body: { thread: 'bad thread' } }),
        400,
        'bad_thread',
        false,
      ],
      ['a body with no text', () => call('POST', '/notes/alpha', { body: {} }), 400, 'bad_request', true],
      ['a text of no characters', () => call('POST', '/notes/alpha', { body: { text: '' } }), 400, 'bad_request', true],
      [
        'a text of 201 characters',
        () => call('POST', '/notes/alpha', { body: { text: 'x'.repeat(201) } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a tag of 21 characters',
        () => call('POST', '/notes/alpha', { body: { text: 'x', tag: 't'.repeat(21) } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a field the document does not have',
        () => call('POST', '/notes/alpha', { body: { text: 'x', colour: 'red' } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a revision below zero',
        () => call('POST', '/notes/alpha', { body: { text: 'x', revision: -1 } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a revision that is not whole',
        () => call('POST', '/notes/alpha', { body: { text: 'x', revision: 1.5 } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a key of 65 characters, past the document',
        () => call('GET', `/notes/${'a'.repeat(65)}`),
        400,
        'bad_request',
        true,
      ],
      ['a limit of none', () => call('GET', '/notes', { query: { limit: '0' } }), 400, 'bad_request', true],
      [
        "a limit over the document's most",
        () => call('GET', '/notes', { query: { limit: '6' } }),
        400,
        'bad_request',
        true,
      ],
      [
        'a query the document does not have',
        () => call('GET', '/notes', { query: { sort: 'key' } }),
        400,
        'bad_request',
        true,
      ],
      ['a route the document does not have', () => call('GET', '/counters'), 404, 'unknown_operation', true],
      ['a method the route does not have', () => call('DELETE', '/notes'), 404, 'unknown_operation', true],
    ];
    for (const [what, run, status, code, daemons] of refusals) {
      const answer = await run();
      expect([what, answer.status, (answer.body as { code?: string }).code, answer.daemons]).toEqual([
        what,
        status,
        code,
        daemons,
      ]);
      expect(answer.body).toMatchObject({ retryable: false });
    }
    // Nothing a refusal answered changed: the two notes are as they were.
    expect(((await call('GET', '/notes')).body as { notes: { key: string; revision: number }[] }).notes).toMatchObject([
      { key: 'alpha', revision: 1 },
      { key: 'beta', revision: 1 },
    ]);

    // A person keeps at most five notes (the test image's bound, so that it is reached with few calls: each save waits for
    // its checkpoint, and a burst shares one); saving over one that is there is no new note.
    const made = await Promise.all(
      ['c', 'd', 'e'].map((name) => call('POST', `/notes/${name}`, { body: { text: name } })),
    );
    expect(made.map((answer) => answer.status)).toEqual([200, 200, 200]);
    const sixth = await call('POST', '/notes/one-too-many', { body: { text: 'x' } });
    expect([sixth.status, (sixth.body as { code?: string }).code]).toEqual([409, 'too_many_notes']);
    expect((await call('POST', '/notes/c', { body: { text: 'over c' } })).status).toBe(200);

    // No key, a key that is not one: the daemon's own 401, whatever the route.
    const none = await fetch(`${w.base}/v1/apps/${w.app('notes').slug}/api/notes`);
    expect([none.status, none.headers.get('asha-failure')]).toEqual([401, '1']);
    const wrong = await fetch(`${w.base}/v1/apps/${w.app('notes').slug}/api/notes`, {
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    });
    expect([wrong.status, wrong.headers.get('asha-failure')]).toEqual([401, '1']);
  });

  it("serves a path of two parameters: each is the route's own, checked by the document, and the tag must be the note's (R112)", async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    await w.run('notes', key);
    const call = callOf(w, key);
    expect((await call('POST', '/notes/alpha', { body: { text: 'first', tag: 'work' } })).status).toBe(200);
    expect((await call('POST', '/notes/beta', { body: { text: 'second' } })).status).toBe(200);
    expect(await call('GET', '/tags/work/notes/alpha')).toMatchObject({
      status: 200,
      body: { key: 'alpha', text: 'first', tag: 'work', revision: 1 },
    });

    const refusals: readonly [string, () => Promise<Answer>, number, string, boolean][] = [
      ['a tag the note does not carry', () => call('GET', '/tags/play/notes/alpha'), 404, 'unknown_note', false],
      ['a note with no tag', () => call('GET', '/tags/work/notes/beta'), 404, 'unknown_note', false],
      ['a note that is not there', () => call('GET', '/tags/work/notes/zeta'), 404, 'unknown_note', false],
      ['a key with a capital', () => call('GET', '/tags/work/notes/Alpha'), 400, 'bad_key', false],
      ['a tag of 21 characters', () => call('GET', `/tags/${'t'.repeat(21)}/notes/alpha`), 400, 'bad_request', true],
      ['a key of 65 characters', () => call('GET', `/tags/work/notes/${'a'.repeat(65)}`), 400, 'bad_request', true],
      // A key the page made safe for a path (encodeURIComponent) is read as the key it was, never as another route or a
      // query: a `/` in it is no route of the document, and a `?` is a key that is none.
      ['a key with an encoded slash', () => call('GET', '/tags/work/notes/a%2Fb'), 404, 'unknown_operation', true],
      ['a key with an encoded question mark', () => call('GET', '/notes/a%3Fb'), 400, 'bad_key', false],
      ['a path one segment short', () => call('GET', '/tags/work/notes'), 404, 'unknown_operation', true],
      [
        'a method the route does not have',
        () => call('DELETE', '/tags/work/notes/alpha'),
        404,
        'unknown_operation',
        true,
      ],
    ];
    for (const [what, run, status, code, daemons] of refusals) {
      const answer = await run();
      expect([what, answer.status, (answer.body as { code?: string }).code, answer.daemons]).toEqual([
        what,
        status,
        code,
        daemons,
      ]);
    }

    // Another person has no such note: the route reads the caller's own notes (R18).
    const bea = await w.keyOf('notes', 'bea');
    expect((await w.call('notes', bea, 'GET', '/tags/work/notes/alpha')).status).toBe(404);
  });

  it("holds a call that waits for the next change and answers it with that change, and a second wait is the application's own failure, marked retryable (R112)", async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    await w.run('notes', key);
    const call = callOf(w, key);
    const waiting = waitOf(w, key);

    // A wait is held open: nothing answers it until a change comes.
    const first = waiting.open();
    await until('the wait to be held', async () => ((await waiting.counts()).waiting ? true : undefined));
    expect(await waiting.counts()).toEqual({ waiting: true, started: 1, answered: 0, cancelled: 0 });

    // A second one of the person's, while that is held: refused by the application, retryable, in design 5.11's form.
    const second = await call('GET', '/notes-wait');
    expect([second.status, second.daemons, second.body]).toEqual([
      409,
      false,
      {
        code: 'already_waiting',
        message: 'a call of yours is already waiting for the next change; try again when it has ended',
        retryable: true,
      },
    ]);
    expect((await waiting.counts()).waiting).toBe(true);

    // Another person's wait is theirs: it is not refused, and their change does not answer this person's.
    const bea = await w.keyOf('notes', 'bea');
    const beas = waitOf(w, bea);
    const beaFirst = beas.open();
    await until("bea's wait to be held", async () => ((await beas.counts()).waiting ? true : undefined));
    expect((await w.call('notes', bea, 'POST', '/notes/alpha', { body: { text: 'bea says' } })).status).toBe(200);
    expect(
      await within(
        beaFirst.then((response) => response.json()),
        "bea's wait to be answered",
      ),
    ).toEqual({
      op: 'saved',
      key: 'alpha',
    });
    expect((await waiting.counts()).waiting).toBe(true);

    // A change of the person's own answers theirs, once its save has reached the checkpoint.
    expect((await call('POST', '/notes/alpha', { body: { text: 'first', tag: 'work' } })).status).toBe(200);
    const answered = await within(first, "the person's wait to be answered");
    expect([answered.status, await answered.json()]).toEqual([200, { op: 'saved', key: 'alpha', tag: 'work' }]);
    expect(await waiting.counts()).toEqual({ waiting: false, started: 1, answered: 1, cancelled: 0 });

    // The place is free again: a wait is held, and a removal answers it.
    const third = waiting.open();
    await until('the third wait to be held', async () => ((await waiting.counts()).waiting ? true : undefined));
    expect((await call('DELETE', '/notes/alpha')).status).toBe(200);
    expect([(await within(third, 'the third wait to be answered')).status]).toEqual([200]);
  });

  it('ends a wait when its caller goes away: the handler is told, counts it, and the person may wait again (R9, R29, R112)', async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    await w.run('notes', key);
    const waiting = waitOf(w, key);

    const caller = new AbortController();
    const gone = waiting.open(caller);
    await until('the wait to be held', async () => ((await waiting.counts()).waiting ? true : undefined));
    caller.abort();
    await expect(gone).rejects.toThrow();
    // The daemon told the agent the caller was gone: its handler ended, and nothing of it is held.
    await until('the handler to have seen the caller go', async () =>
      (await waiting.counts()).cancelled === 1 ? true : undefined,
    );
    expect(await waiting.counts()).toEqual({ waiting: false, started: 1, answered: 0, cancelled: 1 });
    // The agent logged the end of the call as the daemon's cancel, and nothing of it as a failure of the handler.
    const logged = await agentLog(w);
    expect(logged.filter((line) => line['event'] === 'api.call_cut')).toMatchObject([
      { operation: 'waitForChange', why: 'cancel' },
    ]);
    expect(logged.filter((line) => line['event'] === 'api.late_failure')).toEqual([]);

    // The caller that went was no failure of the application: another wait is held, and a save answers it.
    const again = waiting.open();
    await until('the new wait to be held', async () => ((await waiting.counts()).waiting ? true : undefined));
    expect((await w.call('notes', key, 'POST', '/notes/alpha', { body: { text: 'x' } })).status).toBe(200);
    expect((await within(again, 'the new wait to be answered')).status).toBe(200);
    expect(await waiting.counts()).toEqual({ waiting: false, started: 2, answered: 1, cancelled: 1 });
  });

  it('cancels a wait in the container when the 15 seconds are up: the page is answered timeout, the handler is told, and the person may wait again (R9, R29, R112)', async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    await w.run('notes', key);
    const waiting = waitOf(w, key);

    const held = waiting.open();
    await until('the wait to be held', async () => ((await waiting.counts()).waiting ? true : undefined));
    // The daemon's timer for the call is the one of API_CALL_MAX_MS; the test runs it, so the 15 seconds are not waited.
    expect(w.timers.pending().filter((ms) => ms === API_CALL_MAX_MS)).toHaveLength(1);
    w.timers.fire(API_CALL_MAX_MS);
    const answer = await within(held, 'the wait to be answered timeout');
    expect([answer.status, answer.headers.get('asha-failure'), await answer.json()]).toEqual([
      504,
      '1',
      { code: 'timeout', message: 'the agent did not answer within 15000 ms', retryable: true },
    ]);

    // The agent was told to cancel it: its handler ended and counted it, and logged the end as the daemon's cancel.
    await until('the handler to have been cancelled', async () =>
      (await waiting.counts()).cancelled === 1 ? true : undefined,
    );
    expect(await waiting.counts()).toEqual({ waiting: false, started: 1, answered: 0, cancelled: 1 });
    const logged = await agentLog(w);
    expect(logged.filter((line) => line['event'] === 'api.call_cut')).toMatchObject([
      { operation: 'waitForChange', why: 'cancel' },
    ]);
    expect(logged.filter((line) => line['event'] === 'api.late_failure')).toEqual([]);

    // A call of the time-out is no failure of the application: another wait is held, and a save answers it.
    const again = waiting.open();
    await until('the new wait to be held', async () => ((await waiting.counts()).waiting ? true : undefined));
    expect((await w.call('notes', key, 'POST', '/notes/alpha', { body: { text: 'x' } })).status).toBe(200);
    expect((await within(again, 'the new wait to be answered')).status).toBe(200);
    expect(await waiting.counts()).toEqual({ waiting: false, started: 2, answered: 1, cancelled: 1 });
  });

  it("answers a handler that throws a plain error api_failed, with an id and no detail, finds it by that id in the agent's log, and goes on serving (R112)", async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    await w.run('notes', key);
    const call = callOf(w, key);
    const spoiled = await call('POST', '/import', { body: { text: 'this is not JSON' } });
    expect([spoiled.status, spoiled.daemons, (spoiled.body as { code?: string }).code]).toEqual([
      500,
      false,
      'api_failed',
    ]);
    const { message, retryable } = spoiled.body as { message: string; retryable: boolean };
    expect(retryable).toBe(false);
    expect(message).toMatch(/^the call failed unexpectedly; its id is \S+$/u);
    expect(message).not.toMatch(/JSON|Unexpected|token/u);
    // Never swallowed: the agent logged the failure under that id, with the kind of error and no message of it.
    const id = present(/its id is (\S+)$/u.exec(message)?.[1], 'the id in the failure');
    const failure = await until("the agent's log to hold the failure", async () =>
      (await agentLog(w)).find((line) => line['event'] === 'api.call_failed' && line['failure'] === id),
    );
    expect(failure).toMatchObject({ operation: 'importNotes', thrown: 'SyntaxError' });
    expect(JSON.stringify(failure)).not.toMatch(/Unexpected token|this is not JSON/u);

    // The agent serves on, and the same route does what it is for with a text that is JSON.
    expect(await call('GET', '/notes')).toMatchObject({ status: 200, body: { notes: [] } });
    const text = JSON.stringify([
      { key: 'a', text: 'x' },
      { key: 'b', text: 'y', tag: 't' },
    ]);
    expect(await call('POST', '/import', { body: { text } })).toMatchObject({ status: 200, body: { imported: 2 } });
    expect(((await call('GET', '/notes')).body as { notes: { key: string }[] }).notes.map((each) => each.key)).toEqual([
      'a',
      'b',
    ]);
    // What the application can say of a text it was given is its own failure: not a list, a key that is none (the notes
    // before it are kept, as the route says), and one past the bound.
    expect(await call('POST', '/import', { body: { text: '{"key":"a"}' } })).toMatchObject({
      status: 400,
      body: { code: 'bad_import' },
    });
    const half = JSON.stringify([
      { key: 'c', text: 'z' },
      { key: 'Bad', text: 'w' },
    ]);
    expect(await call('POST', '/import', { body: { text: half } })).toMatchObject({
      status: 400,
      body: { code: 'bad_key' },
    });
    expect(((await call('GET', '/notes')).body as { notes: { key: string }[] }).notes.map((each) => each.key)).toEqual([
      'a',
      'b',
      'c',
    ]);
    const many = JSON.stringify(['d', 'e', 'f'].map((name) => ({ key: name, text: name })));
    expect(await call('POST', '/import', { body: { text: many } })).toMatchObject({
      status: 409,
      body: { code: 'too_many_notes' },
    });
  });

  it('is not running before its team is: the call is refused not_running, and answered once it is', async () => {
    const w = await started('notes');
    const key = await w.keyOf('notes');
    const before = await w.call('notes', key, 'GET', '/notes');
    expect([before.status, before.daemons, before.body]).toEqual([
      409,
      true,
      {
        code: 'not_running',
        message: `the application ${w.app('notes').slug}'s team is not running`,
        retryable: false,
      },
    ]);
    await w.run('notes', key);
    expect((await w.call('notes', key, 'GET', '/notes')).status).toBe(200);
  });
});

describe('Counter and Notes in one daemon', { timeout: 90_000 }, () => {
  it('tells a call in flight 503 not_running and a prompt held for a start not_sent stopped when the daemon stops, as its stop is composed, while the server still answers (design 5.11, 5.16, R49)', async () => {
    const w = await started('counter', 'notes');
    const notesKey = await w.keyOf('notes');
    const counterKey = await w.keyOf('counter');
    await w.run('notes', notesKey);
    // A call in flight: Notes' wait is held open until a change comes, and none does.
    const waiting = waitOf(w, notesKey);
    const inFlight = waiting.open();
    await until('the wait to be held', async () => ((await waiting.counts()).waiting ? true : undefined));

    let startGate: () => void = () => undefined;
    let drainGate: () => void = () => undefined;
    const startHeld = new Promise<void>((resolve) => {
      startGate = resolve;
    });
    const drainHeld = new Promise<void>((resolve) => {
      drainGate = resolve;
    });
    const drain = w.runtime.onStop;
    const startsBefore = w.runtime.readyPorts.length;
    // A prompt held for a start: Counter's team is down, and its start waits in the runtime. Notes' drain is held too, so the
    // daemon's stop stays before its server's close: what the two pages read then is the daemon's own word, and not the drop of
    // their sockets that `closeAllConnections` would make of a stop whose lines were gone.
    w.runtime.onEnsureReady = () => startHeld;
    w.runtime.onStop = async (name, mode) => {
      await drainHeld;
      await drain(name, mode);
    };
    try {
      const sent = await w.say('counter', counterKey, { message: 'held words', key: 'held-1', start: true });
      await until('the start to be held', () => (w.runtime.readyPorts.length > startsBefore ? true : undefined));
      const stopping = w.stop({ pagesStay: true });

      const answered = await within(inFlight, 'the call in flight to be answered by the daemon', 5_000);
      expect([answered.status, answered.headers.get('asha-failure'), await answered.json()]).toEqual([
        503,
        '1',
        { code: 'not_running', message: 'the daemon is stopping', retryable: false },
      ]);
      const notSent = await sent.frame(
        'the held prompt told not_sent',
        (frame) => isRecord(frame) && frame['type'] === 'not_sent',
        0,
        5_000,
      );
      expect(notSent).toMatchObject({ type: 'not_sent', reason: 'stopped' });

      startGate();
      drainGate();
      await stopping;
    } finally {
      startGate();
      drainGate();
      w.runtime.onEnsureReady = () => Promise.resolve(undefined);
      w.runtime.onStop = drain;
    }
  });

  it('serve their own routes, keep their own state and tell their own feeds, each team its own process (R59, design 5.15)', async () => {
    const w = await started('counter', 'notes');
    const counterKey = await w.keyOf('counter');
    const notesKey = await w.keyOf('notes');
    await Promise.all([w.run('counter', counterKey), w.run('notes', notesKey)]);
    expect(w.runtime.names).toHaveLength(2);

    const counterFeed = await w.stream('counter', counterKey, '/changes');
    const notesFeed = await w.stream('notes', notesKey, '/notes-feed');
    expect((await counter.make(w, counterKey, 'alpha')).status).toBe(200);
    expect((await notes.make(w, notesKey, 'alpha')).status).toBe(200);
    await counterFeed.frame('the counter feed', (frame) => isEventOf(frame, counter.tellsMade('alpha')));
    await notesFeed.frame('the notes feed', (frame) => isEventOf(frame, notes.tellsMade('alpha')));
    // Each feed tells of its own application alone, and each application's list holds its own item.
    expect(events(counterFeed)).toHaveLength(1);
    expect(events(notesFeed)).toHaveLength(1);
    expect([await counter.labels(w, counterKey), await notes.labels(w, notesKey)]).toEqual([['alpha'], ['alpha']]);

    // One application's route is not the other's: its names are unknown to it.
    expect((await w.call('counter', counterKey, 'GET', '/notes')).body).toMatchObject({ code: 'unknown_operation' });
    expect((await w.call('notes', notesKey, 'GET', '/counters')).body).toMatchObject({ code: 'unknown_operation' });

    // Each answers a message with its own code, over its own channel.
    const toCounter = await w.say('counter', counterKey, { message: 'one two three', key: 'm-1' });
    const toNotes = await w.say('notes', notesKey, { message: 'one two three', key: 'm-1' });
    expect(messageOf(await toCounter.frame('the counter reply', isReply('counter')))['text']).toBe(
      counter.reply(1, 'one two three', 1),
    );
    expect(messageOf(await toNotes.frame('the notes reply', isReply('notes')))['text']).toBe(
      notes.reply(1, 'one two three', 1),
    );
    await Promise.all([toCounter.close(), toNotes.close()]);
  });

  it("refuses a key of one application at the other's door, at its API, its conversations, its run and its watch (R1, R2)", async () => {
    const w = await started('counter', 'notes');
    const counterKey = await w.keyOf('counter');
    const notesKey = await w.keyOf('notes');
    await Promise.all([w.run('counter', counterKey), w.run('notes', notesKey)]);
    expect((await counter.make(w, counterKey, 'alpha')).status).toBe(200);

    // Counter's key at Notes' door, and Notes' at Counter's: refused with the daemon's own answer, whatever the route.
    const api = await w.call('notes', counterKey, 'GET', '/notes');
    const reverse = await w.call('counter', notesKey, 'GET', '/counters');
    const answers = [api, reverse].map((answer) => [
      answer.status,
      answer.daemons,
      (answer.body as { code?: string }).code,
    ]);
    expect(answers).toEqual([
      [403, true, 'forbidden'],
      [403, true, 'forbidden'],
    ]);
    const spoken = await w.say('notes', counterKey, { message: 'not yours', key: 'cross-1' });
    expect(spoken.status).toBe(403);
    expect((await w.runState('notes', counterKey)).status).toBe(403);
    expect((await w.watch('notes', counterKey)).status).toBe(403);
    // Nothing of it reached Notes: it has no note of that person, and no held prompt, and the message that was refused was
    // never counted: the person's first real message is Notes' first (a refused say that still posted would make it the second).
    expect(await notes.labels(w, notesKey)).toEqual([]);
    expect((await w.runState('notes', notesKey)).body['prompts']).toEqual([]);
    const real = await w.say('notes', notesKey, { message: 'one real word', key: 'real-1' });
    const heard = messageOf(await real.frame('the first reply', isReply(notes.member)));
    expect(heard['text']).toBe(notes.reply(1, 'one real word', 0));
    await real.close();
  });
});
