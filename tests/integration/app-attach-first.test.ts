// An image attached on the website before the application's team runs, which is the usual order: attach first, Generate
// second (docs/plans/archive/applications.md R81a; the owner, 2026-12-11: "Uploading files, whether in the image application or
// wherever should NOT require that any team is running."). A real daemon over real sockets, the relay's own direct uploads
// and loopback client, and a persisted team of two whose agents are the real SDK in-process; FakeRuntime stands in for
// docker and keeps each space's bytes. An image of 10,000,003 bytes is attached with nobody online, the team launched, the
// message sent, and the member that edits reads the whole file and answers with its edit.
//
// The cases from "the team's saved pictures" on are what the first design broke (263fe7c18, e6c614777), each found by its
// review or by us, and red there: it made the channel's space for the file, before the launch.

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  AgentTelemetry,
  HarnessClient,
  TRACE_LIMITS,
  serveAgent,
  type DeliveryHandler,
} from '../../src/agent-sdk/index.js';
import { AppRequests, type AppAnswer } from '../../src/daemon/cloud/app-requests.js';
import { DirectUploads, readUpS3 } from '../../src/daemon/cloud/app-uploads-s3.js';
import { LoopbackControl } from '../../src/daemon/cloud/channel-control.js';
import { DiskSpool } from '../../src/daemon/cloud/spool.js';
import type { RunningDaemon } from '../../src/daemon/compose.js';
import type { ContainerSpec } from '../../src/daemon/container-runtime/index.js';
import { timerSchedule } from '../../src/daemon/refusal-log/index.js';
import { present } from '../../src/shared/assert-present.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { Routes, type ConversationEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { startDaemon } from '../helpers/agreed-daemon.js';
import { putApp } from '../helpers/apps-root.js';
import {
  FAKE_VM,
  FakeModelServer,
  FakeRuntime,
  FakeStore,
  NO_DATASET_HOST,
  REAL_PROCESSES,
  REAL_STATE,
  TEST_LIFETIME,
  asContainer,
  assertNoAgentFailed,
} from '../helpers/daemon-fakes.js';
import { ManualSchedule, RecordingAgentLog, RecordingLogger } from '../helpers/fakes.js';
import { KEEPER, KEEPER_MANIFEST, persistenceRoot } from '../helpers/persistence.js';
import { builtPortal } from '../helpers/portal-folders.js';

const APP = 'image-generation';
const CHANNEL = 'app-image-generation';
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';
const SIZE = 10_000_003;

/** The team as the pack's is where it matters here: its files persisted, its entry asking another member to edit. */
const TEAM = {
  'teams/image_generation/team.json': JSON.stringify({
    id: 'image_generation',
    description: 'A fixture team standing in for the image generation pack.',
    persist: ['files'],
    evict: 'oldest',
    entry: 'director',
    members: ['director', 'artist'].map((name) => ({ name, recipe: `${name}.json` })),
  }),
  'teams/image_generation/director.json': JSON.stringify({ ...KEEPER, id: 'director', persist: [] }),
  'teams/image_generation/artist.json': JSON.stringify({
    ...KEEPER,
    id: 'artist',
    persist: [],
    tools: ['reply_with_files'],
  }),
};

/** A PNG of SIZE bytes, its filler `fill`: each attach its own picture. */
function image(fill: number): Buffer {
  const bytes = Buffer.alloc(SIZE, fill);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  return bytes;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface Server {
  /** Whose turn the next started agent is: 0 the director's, 1 the artist's. */
  readonly turn: (next: 0 | 1) => void;
  readonly daemon: RunningDaemon;
  readonly credential: string;
  readonly control: LoopbackControl;
  readonly runtime: FakeRuntime;
  readonly logger: RecordingLogger;
}

const running: Server[] = [];
const agentsDone: Promise<unknown>[] = [];
const agentFailures: unknown[] = [];

afterEach(async () => {
  for (const server of running.splice(0)) await server.daemon.stop();
  await Promise.all(agentsDone.splice(0));
  assertNoAgentFailed(agentFailures.splice(0));
});

/** The entries of the application channel's one volume. */
function space(runtime: FakeRuntime) {
  const found = [...runtime.volumes.entries()].filter(([name]) => name.endsWith(`-${CHANNEL}`));
  expect(found).toHaveLength(1);
  return present(found[0], "the application channel's volume")[1].entries;
}

/** What the artist draws from an image: small, and its own. */
const editOf = (image: Buffer): Buffer => Buffer.from(`the edit of ${sha256(image)}`);

/**
 * The director hands the attachment's path to the artist; the artist reads the file, draws its edit into the space and
 * answers with it, naming the size and sha256 of what it read.
 */
function handlerOf(runtime: FakeRuntime): DeliveryHandler {
  return async (delivery, context) => {
    const { conversation, attachments, text } = delivery.message;
    if (attachments !== undefined) {
      const path = present(attachments[0], 'the attachment').path;
      await context.post({
        conversation,
        kind: 'internal',
        // Its message names the artist: the two handles' numbers differ after a launch that failed half way.
        to: present(text.split(' ').at(-1), "the artist's handle"),
        text: path,
      });
      return;
    }
    const entries = space(runtime);
    const entry = entries.get(text.slice('/channel/'.length));
    const bytes = entry?.type === 'file' ? entry.content : Buffer.alloc(0);
    const name = `edit-${sha256(bytes).slice(0, 8)}.png`;
    entries.set(name, { type: 'file', content: editOf(bytes), owner: '1000:1000', mode: 0o644 });
    await context.post({
      conversation,
      kind: 'output',
      text: `edited ${String(bytes.length)} ${sha256(bytes)}`,
      files: [`/channel/${name}`],
    });
  };
}

async function server(root: string, home: string): Promise<Server> {
  const paths = harnessPaths({ ASHA_HOME: home });
  const logger = new RecordingLogger();
  const runtime = new FakeRuntime('127.0.0.1');
  const workspace = await mkdtemp(join(tmpdir(), 'asha-int-attach-ws-'));
  let started = 0;
  runtime.onStart = (spec: ContainerSpec) => {
    // The team's members start in its order, twice a server at most: the director, then the artist.
    const name = started % 2 === 0 ? 'director' : 'artist';
    started += 1;
    const telemetry = new AgentTelemetry({
      exporter: new InMemorySpanExporter(),
      writeLine: () => undefined,
      maxQueueSize: TRACE_LIMITS.maxQueueSize,
      maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
    });
    const client = new HarnessClient({
      environment: {
        harnessUrl: present(spec.env['ASHA_URL'], "spec.env['ASHA_URL']"),
        agentToken: present(spec.env['ASHA_AGENT_TOKEN'], "spec.env['ASHA_AGENT_TOKEN']"),
      },
      chatTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 5_000,
      fetch: globalThis.fetch,
      telemetry,
    });
    agentsDone.push(
      asContainer(
        serveAgent({
          client,
          telemetry,
          name,
          handler: handlerOf(runtime),
          process: runtime.processOf(spec.name),
          imageTools: { manifest: { ...KEEPER_MANIFEST, answerTools: [] }, handlers: {} },
          workspace,
          channelSpace: null,
          log: new RecordingAgentLog(),
          drainMs: 5_000,
        }),
        runtime,
        spec.name,
        agentFailures,
      ),
    );
  };
  const daemon = await startDaemon({
    paths,
    root,
    version: 't',
    build: 'test-build-1',
    pid: process.pid,
    logger,
    dependencies: {
      ...REAL_PROCESSES,
      datasetHost: NO_DATASET_HOST,
      runtime,
      modelServer: new FakeModelServer('http://127.0.0.1:9'),
      store: new FakeStore(),
      ...REAL_STATE,
      ...FAKE_VM,
      fetch: globalThis.fetch,
    },
    heartbeatMs: 50,
    chatTimeoutMs: 5_000,
    schedule: new ManualSchedule().schedule,
    lifetime: TEST_LIFETIME,
    portal: builtPortal(),
  });
  const { credential } = JSON.parse(await readFile(paths.daemonFile, 'utf8')) as { credential: string };
  const control = new LoopbackControl({ port: () => daemon.port, credential, fetch: globalThis.fetch });
  const turn = (next: 0 | 1): void => {
    started = next;
  };
  const made = { daemon, credential, control, runtime, logger, turn };
  running.push(made);
  return made;
}

/** The page's attach as the relay takes it: the bucket's object fetched whole and posted to the daemon. */
async function attach(to: Server, image: Buffer, uid: string): Promise<AppAnswer> {
  const uploads = new DirectUploads({
    logger: to.logger,
    schedule: timerSchedule,
    elapsed: () => performance.now(),
    control: to.control,
    spool: new DiskSpool(join(await mkdtemp(join(tmpdir(), 'asha-int-attach-')), 'spool')),
    cloud: {
      fetch: (upload) =>
        Promise.resolve({ kind: 'granted', url: `https://${BUCKET}/connect/a/hosts/h/uploads/${upload}`, bytes: SIZE }),
    },
    get: {
      get: (_url, sink) => {
        sink(image);
        return Promise.resolve({ kind: 'complete' });
      },
    },
    bucket: () => BUCKET,
  });
  const ready = readUpS3({
    k: 'up_s3',
    uid,
    form: 'ready',
    upload: sha256(Buffer.from(uid)).slice(0, 32),
    app: APP,
    name: 'phone.png',
    size: SIZE,
    sha256: sha256(image),
  });
  return new Promise((resolve) => {
    uploads.frame(
      { sid: 's1', cal: 'cal-1', role: 'owner', user: 'ivy', relayOn: true },
      present(ready, 'the ready frame'),
      (answer) => {
        resolve(answer);
        return true;
      },
    );
  });
}

/** Generate's first half: the website's launch of the application. */
async function launch(on: Server): Promise<AppAnswer> {
  const requests = new AppRequests({
    logger: on.logger,
    now: Date.now,
    control: on.control,
    launchOn: () => Promise.resolve(true),
    granted: () => Promise.resolve([]),
    apiOn: () => false,
  });
  return new Promise((resolve) => {
    void requests.handle({ cal: 'cal-1', role: 'owner' }, { rid: 'r1', op: 'launch', app: APP }, resolve);
  });
}

interface Said {
  readonly text: string;
  /** The returned edit's id, where there is one. */
  readonly picture: string | undefined;
}

/** Generate's second half: the message with its upload, to the director, read to the artist's answer. */
async function say(on: Server, upload: string): Promise<Said> {
  const hangUp = new AbortController();
  const team = await online(on);
  const handle = (member: string): string =>
    present(
      team.find((each) => each.startsWith(member)),
      `the ${member}`,
    );
  const response = await fetch(`http://127.0.0.1:${String(on.daemon.port)}${Routes.conversations}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${on.credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      channel: CHANNEL,
      user: 'ivy',
      to: handle('director'),
      message: `make it red ${handle('artist')}`,
      attachments: upload,
    }),
    signal: hangUp.signal,
  });
  const none = (text: string): Said => ({ text, picture: undefined });
  if (response.status !== 200) return none(`${String(response.status)} ${await response.text()}`);
  const sse = new SseDecoder();
  const decoder = new TextDecoder();
  try {
    for await (const chunk of present<ReadableStream<Uint8Array>>(response.body, 'the conversation'))
      for (const event of sse.push(decoder.decode(chunk, { stream: true })) as ConversationEvent[]) {
        if (event.type === 'error') return none(`${event.reason}: ${event.detail}`);
        if (event.type === 'message' && event.message.kind === 'output')
          return { text: event.message.text, picture: event.message.files?.[0]?.id };
      }
    return none('the stream ended with no answer');
  } finally {
    hangUp.abort();
  }
}

/** An image attached with nobody online: its upload's id. */
async function attached(on: Server, image: Buffer, uid: string): Promise<string> {
  const answer = await attach(on, image, uid);
  if (!('upload' in answer)) throw new Error(`not attached: ${JSON.stringify(answer)}`);
  expect(answer).toEqual({
    rid: uid,
    ok: true,
    upload: expect.stringMatching(/^[0-9a-f]{32}$/) as string,
    name: 'phone.png',
  });
  return answer.upload;
}

const online = async (on: Server): Promise<readonly string[]> =>
  (await on.control.health()).filter((agent) => agent.channel === CHANNEL).map((agent) => agent.handle);

/** Generate: the team launched if it is down, the message sent with its upload, the whole image read; the edit's id. */
async function generate(on: Server, upload: string, image: Buffer): Promise<string> {
  const launched = await launch(on);
  if (!('run' in launched)) throw new Error(`not launched: ${JSON.stringify(launched)}`);
  expect(launched.run.up).toBe(true);
  const said = await say(on, upload);
  expect(said.text).toBe(`edited ${String(SIZE)} ${sha256(image)}`);
  return present(said.picture, 'the edit');
}

/** The team stopped, and the stop over. */
async function stopped(on: Server): Promise<void> {
  const before = on.logger.entries.length;
  expect(await on.control.stop(CHANNEL)).toEqual({ ok: true });
  await vi.waitFor(
    () => {
      const since = on.logger.entries.slice(before);
      expect(since.filter((entry) => entry.event === 'agent.channel_stopped')).toHaveLength(1);
    },
    { timeout: 30_000 },
  );
}

/** The daemon stopped, and a new one on the same home. */
async function restarted(on: Server, root: string, home: string): Promise<Server> {
  await on.daemon.stop();
  running.splice(running.indexOf(on), 1);
  return server(root, home);
}

/** A returned picture as its route answers it: its status, and its bytes as text. */
async function picture(on: Server, id: string, method = 'GET'): Promise<readonly [number, string]> {
  const response = await fetch(`http://127.0.0.1:${String(on.daemon.port)}${Routes.channelFiles}/${id}`, {
    method,
    headers: { authorization: `Bearer ${on.credential}` },
  });
  return [response.status, await response.text()];
}

/** A tree with the application and its team, and a home of its own. */
async function place(): Promise<{ readonly root: string; readonly home: string }> {
  const root = await persistenceRoot(TEAM);
  await mkdir(join(root, 'modules'), { recursive: true });
  await putApp(root);
  return { root, home: await mkdtemp(join(tmpdir(), 'asha-int-attach-home-')) };
}

/** Nothing above info in a daemon's log. */
function quiet(...servers: readonly Server[]): void {
  const loud = servers.flatMap((each) => each.logger.entries).filter((entry) => entry.level !== 'info');
  expect(loud.map((entry) => [entry.event, entry.fields['detail'] ?? entry.fields['error']])).toEqual([]);
}

const [ONE, TWO, THREE] = [1, 2, 3].map(image) as [Buffer, Buffer, Buffer];
const EDIT = (of: Buffer): readonly [number, string] => [200, editOf(of).toString('utf8')];

describe('an image attached before the team runs (R81a)', () => {
  it('reaches the member that edits whole: on a fresh server, after the team stopped, and after the server restarted', async () => {
    const { root, home } = await place();
    const one = await server(root, home);
    const first = await attached(one, ONE, 'u1');
    // Nothing is made for it: no container, no volume, no image.
    expect([await online(one), one.runtime.calls, [...one.runtime.volumes.keys()]]).toEqual([
      [],
      // The daemon's own start, alone.
      ['reclaim', 'pruneImages'],
      [],
    ]);
    await generate(one, first, ONE);
    await stopped(one);
    expect([...one.runtime.volumes.keys()]).toEqual([]);
    await generate(one, await attached(one, TWO, 'u2'), TWO);
    const two = await restarted(one, root, home);
    await generate(two, await attached(two, THREE, 'u3'), THREE);
    quiet(one, two);
  }, 120_000);

  it('waits through a stop of the team and a restart of the server, and one attached as the team stops too; then each goes with any number of messages', async () => {
    const { root, home } = await place();
    const one = await server(root, home);
    await generate(one, await attached(one, ONE, 'u1'), ONE);
    const waiting = await attached(one, TWO, 'u2');
    const stopping = stopped(one);
    const late = await attached(one, THREE, 'u3');
    await stopping;
    const two = await restarted(one, root, home);
    expect(await online(two)).toEqual([]);
    for (const [upload, sent] of [
      [waiting, TWO],
      [late, THREE],
      [waiting, TWO],
    ] as const)
      await generate(two, upload, sent);
    quiet(one, two);
  }, 120_000);
});

describe("the team's saved pictures (R81a)", () => {
  it('open, with the team down, after the stop, after an image is attached, and after the next Generate; and can be deleted then', async () => {
    const { root, home } = await place();
    const one = await server(root, home);
    const kept = await generate(one, await attached(one, ONE, 'u1'), ONE);
    const gone = await generate(one, await attached(one, TWO, 'u2'), TWO);
    // One more, unsent, as the page that uploads again after every message leaves one at nearly every stop.
    const waiting = await attached(one, THREE, 'u3');
    await stopped(one);
    expect(await picture(one, kept)).toEqual(EDIT(ONE));
    await attached(one, ONE, 'u4');
    expect([await picture(one, kept), (await picture(one, kept, 'HEAD'))[0]]).toEqual([EDIT(ONE), 200]);
    expect(await picture(one, gone, 'DELETE')).toEqual([200, JSON.stringify({ deleted: [gone], bytes: 'saved' })]);
    await generate(one, waiting, THREE);
    expect([await picture(one, kept), (await picture(one, gone))[0]]).toEqual([EDIT(ONE), 404]);
    quiet(one);
  }, 120_000);

  it.each(['the team', 'the server'])(
    'are still saved when an image is attached as the team starts, and %s is stopped before its first member is up',
    async (what) => {
      const { root, home } = await place();
      const one = await server(root, home);
      const kept = await generate(one, await attached(one, ONE, 'u1'), ONE);
      const two = await restarted(one, root, home);
      // The first member's start waits for its container runtime, as on a cold server.
      let start = (): void => undefined;
      two.runtime.onEnsureReady = () =>
        new Promise((resolve) => {
          start = () => {
            resolve(undefined);
          };
        });
      const launching = launch(two);
      await vi.waitFor(() => {
        expect(two.runtime.calls.filter((call) => call.startsWith('ensureReady'))).not.toEqual([]);
      });
      // Only the attach itself may not wait for the runtime.
      two.runtime.onEnsureReady = () => Promise.resolve();
      const upload = await attached(two, TWO, 'u2');
      const ending = what === 'the team' ? stopped(two) : two.daemon.stop();
      await vi.waitFor(() => {
        const events = two.logger.entries.map((entry) => entry.event);
        expect(events.filter((event) => event === 'daemon.stopping' || event === 'state.save_failed')).not.toEqual([]);
      });
      start();
      await Promise.all([ending, launching]);
      const three = await (what === 'the team' ? restarted(two, root, home) : server(root, home));
      if (what === 'the server') running.splice(running.indexOf(two), 1);
      expect(await picture(three, kept)).toEqual(EDIT(ONE));
      await generate(three, upload, TWO);
      expect(await picture(three, kept)).toEqual(EDIT(ONE));
      quiet(one, three);
    },
    120_000,
  );
});

describe('a launch that fails (R81a)', () => {
  it.each(['its first member', 'its second member, the first already up'])(
    'at %s leaves the next one able to: the saved pictures, the waiting image and the edit are all there',
    async (which) => {
      const { root, home } = await place();
      const one = await server(root, home);
      const kept = await generate(one, await attached(one, ONE, 'u1'), ONE);
      const two = await restarted(one, root, home);
      const upload = await attached(two, TWO, 'u2');
      const { onStart } = two.runtime;
      let starts = 0;
      two.runtime.onStart = (spec) => {
        starts += 1;
        if (which === 'its first member' || starts === 2) two.runtime.exit(spec.name, 1);
        else onStart(spec);
      };
      expect(await launch(two)).toMatchObject({ ok: false, reason: 'failed' });
      two.runtime.onStart = onStart;
      expect(await online(two)).toEqual([]);
      // The stand-in names its agents by turns: the failed launch's first one took a turn.
      two.turn(0);
      await generate(two, upload, TWO);
      expect(await picture(two, kept)).toEqual(EDIT(ONE));
    },
    120_000,
  );
});
