// The daemon's shell and its host (src/app-shell/; docs/plans/applications.md, Version 1, "The shell" and contract
// 1.0's LocalHost column) against a scripted client (tests/helpers/fake-daemon-client.ts) whose getRun and postRun are
// the real DaemonClient's over its scripted json and stream: each host call's exact request, its answer as contract
// 1.0 gives it, each refusal, the watch's history then live events with its gap and retry, the shell's R10 refusals,
// and the daemon's copies of the contract's constants held equal to src/app-kit/contract.ts's.

import { describe, expect, it, vi } from 'vitest';

import { CAPABILITIES, CONTRACT, type RunEvent } from '../../src/app-kit/contract.js';
import { LocalHost, OTHER_CHANNEL, WATCH_RETRY_MS, type LocalHostProps } from '../../src/app-shell/local-host.js';
import { SAVE_REVOKE_MS, capabilitiesOf, refusalOf, saveBlob, slugOf } from '../../src/app-shell/shell.js';
import { APPS_CONTRACT, LOCAL_CAPABILITIES } from '../../src/daemon/apps/run.js';
import { DaemonClient, PortalFailure } from '../../src/portal/client.js';
import type {
  AgreementOffer,
  AppHistoryMessage,
  AppRunState,
  AppsResponse,
  ConversationMessage,
} from '../../src/shared/protocol.js';
import { FakeDaemonClient, LiveStream, streamOf } from '../helpers/fake-daemon-client.js';
import { until } from '../helpers/until.js';
import { present } from '../../src/shared/assert-present.js';

/**
 * A DaemonClient whose requests are the scripted client's: its own getRun and postRun, the real ones, read the
 * scripted json and stream.
 */
function clientOver(fake: FakeDaemonClient): DaemonClient {
  return Object.assign(Object.create(DaemonClient.prototype) as DaemonClient, {
    json: fake.json,
    stream: fake.stream,
    report: fake.report,
    download: fake.download,
    upload: fake.upload,
    cut: (path: string) => fake.cut(path),
  });
}

const RUN_PATH = '/v1/apps/run?app=image-generation';

const RUN: AppRunState = {
  app: 'image-generation',
  team: 'image_generation',
  channel: 'app-image-generation',
  up: true,
  roster: [
    { member: 'director', entry: true, model: 'qwen3-vl-8b-instruct-q4_k_m' },
    { member: 'critic', entry: false, model: 'qwen3-vl-8b-instruct-q4_k_m' },
  ],
  tools: [{ module: 'image_generation', tool: 'generate', model: 'hidream-i1-fast', rungs: ['hidream-i1-fast'] }],
  agents: [
    { handle: 'director-1', member: 'director' },
    { handle: 'critic-1', member: 'critic' },
  ],
};

const HISTORY: readonly AppHistoryMessage[] = [
  {
    id: 'm1',
    from: 'user-1',
    to: 'director-1',
    kind: 'input',
    text: 'a blue mug',
    at: '2026-12-03T10:00:00.000Z',
    conversation: 'c1',
    user: 'user-1',
    asks: false,
    files: [],
  },
  {
    id: 'p1',
    from: 'director-1',
    to: null,
    kind: 'status',
    text: 'online',
    at: '2026-12-03T10:00:01.000Z',
    conversation: null,
    user: null,
    asks: false,
    files: [],
  },
  {
    id: 'm2',
    from: 'director-1',
    to: 'user-1',
    kind: 'output',
    text: 'Here it is.',
    at: '2026-12-03T10:01:00.000Z',
    conversation: 'c1',
    user: 'user-1',
    asks: false,
    files: [{ id: 'f1', name: 'b1.png', size: 10, sha256: 'a'.repeat(64) }],
  },
];

const OFFER: AgreementOffer = {
  licences: [
    { id: 'Apache-2.0', models: [{ id: 'hidream-i1-fast', source: 'https://example.org/l', fingerprint: 'x' }] },
  ],
  notices: [{ pack: 'image_generation', text: 'It screens nothing.', fingerprint: 'y' }],
  digest: 'd',
};

function host(capabilities: LocalHostProps['capabilities'] = CAPABILITIES) {
  const client = new FakeDaemonClient();
  const timers: { handler: () => void; ms: number }[] = [];
  const objectUrl = vi.fn<(blob: Blob) => string>(() => 'blob:shown');
  const saveBlob = vi.fn<(blob: Blob, name: string) => void>();
  const local = new LocalHost({
    client: clientOver(client),
    app: 'image-generation',
    user: 'user-1',
    capabilities,
    objectUrl,
    saveBlob,
    setTimeout: (handler, ms) => timers.push({ handler, ms }),
  });
  return { client, local, timers, objectUrl, saveBlob };
}

describe('the daemon keeps contract 1.1 (R58, R61, R114)', () => {
  it("serves the contract's version and all six capabilities, equal to src/app-kit/contract.ts's", () => {
    expect(APPS_CONTRACT).toEqual(CONTRACT);
    expect(LOCAL_CAPABILITIES).toEqual(CAPABILITIES);
  });
});

describe('LocalHost (contract 1.0)', () => {
  it('states the contract, its place, its user and the capabilities it was given', () => {
    const { local } = host(['channels.watch']);
    expect({
      contract: local.contract,
      place: local.place,
      user: local.user,
      capabilities: local.capabilities,
    }).toEqual({ contract: { major: 1, minor: 3 }, place: 'local', user: 'user-1', capabilities: ['channels.watch'] });
  });

  it('run() reads GET /v1/apps/run and gives its RunState', async () => {
    const { client, local } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: HISTORY } });
    expect(await local.run()).toEqual({ ok: true, run: RUN });
    expect(client.json.mock.calls).toEqual([['GET', RUN_PATH, undefined, [200, 404, 409]]]);
  });

  it('run(), say() and launch() refuse a run the server names on another channel, sending nothing to it (R87)', async () => {
    const { client, local } = host();
    const other = { ...RUN, channel: 'main' };
    client.answers.set(RUN_PATH, { body: { run: other, history: HISTORY } });
    const refusal = { ok: false, reason: 'refused', detail: 'the server named another channel' };
    expect(await local.run()).toEqual(refusal);
    expect(await local.say('a blue mug')).toEqual(refusal);
    expect(client.stream.mock.calls).toEqual([]);
    client.streams.push(
      streamOf([
        { type: 'member', name: 'director', recipe: 'image-generation-director' },
        { type: 'run', run: other },
      ]),
    );
    expect(await local.launch()).toEqual(refusal);
    expect(OTHER_CHANNEL).toBe('the server named another channel');
  });

  it("run() gives a 409's error as refused", async () => {
    const { client, local } = host();
    client.json.mockResolvedValueOnce({ status: 409, body: { error: 'team image_generation not installed' } });
    expect(await local.run()).toEqual({ ok: false, reason: 'refused', detail: 'team image_generation not installed' });
  });

  it('run() gives a timeout as timeout, and reports it', async () => {
    const { client, local } = host();
    client.json.mockRejectedValueOnce(
      new PortalFailure('report', '✗ timeout: /v1/apps/run did not answer in time\n', 'timeout', '/v1/apps/run'),
    );
    expect(await local.run()).toEqual({
      ok: false,
      reason: 'timeout',
      detail: '✗ timeout: /v1/apps/run did not answer in time',
    });
    expect(client.report.mock.calls).toEqual([['timeout', '/v1/apps/run']]);
  });

  it("launch() posts { app } and gives each member's phase to progress, then the run", async () => {
    const { client, local } = host();
    client.streams.push(
      streamOf([
        { type: 'member', name: 'director', recipe: 'image-generation-director' },
        { type: 'phase', phase: 'starting', detail: '' },
        { type: 'member', name: 'critic', recipe: 'image-generation-critic' },
        { type: 'phase', phase: 'loading', detail: '' },
        { type: 'run', run: RUN },
      ]),
    );
    const progress = vi.fn();
    expect(await local.launch(progress)).toEqual({ ok: true, run: RUN });
    expect(client.streamCalls).toEqual([
      {
        path: '/v1/apps/run',
        init: { method: 'POST', body: { app: 'image-generation' } },
        signal: undefined,
        answers: [404, 409],
      },
    ]);
    expect(progress.mock.calls).toEqual([
      [{ member: 'director', phase: 'starting' }],
      [{ member: 'critic', phase: 'loading' }],
    ]);
  });

  it("launch() gives licences_not_agreed as the licences refusal, its lists as text and the daemon's offer as token", async () => {
    const { client, local } = host();
    client.streams.push(
      streamOf([{ type: 'error', reason: 'licences_not_agreed', detail: 'agree first', agreement: OFFER }]),
    );
    expect(await local.launch()).toEqual({
      ok: false,
      reason: 'licences',
      detail: 'agree first',
      offer: {
        licences: [{ title: 'Apache-2.0', text: 'hidream-i1-fast: https://example.org/l' }],
        notices: [{ title: "The image_generation pack's notice", text: 'It screens nothing.' }],
        token: OFFER,
      },
    });
  });

  it('launch() gives partly_up as partly-up, another error as failed, and an early end as failed', async () => {
    const { client, local } = host();
    client.streams.push(
      streamOf([{ type: 'error', reason: 'partly_up', detail: '2 of 4 members are online' }]),
      streamOf([{ type: 'error', reason: 'agent_unavailable', detail: 'no image' }]),
      streamOf([{ type: 'member', name: 'director', recipe: 'r' }]),
    );
    expect(await local.launch()).toEqual({ ok: false, reason: 'partly-up', detail: '2 of 4 members are online' });
    expect(await local.launch()).toEqual({ ok: false, reason: 'failed', detail: 'no image' });
    expect(await local.launch()).toEqual({
      ok: false,
      reason: 'failed',
      detail: 'the launch stream ended before the team was up',
    });
  });

  it("launch() gives a 409's error as refused", async () => {
    const { client, local } = host();
    client.streams.push(() =>
      Promise.resolve({ status: 409, text: '{"error":"files changed","reason":"files changed"}' }),
    );
    expect(await local.launch()).toEqual({ ok: false, reason: 'refused', detail: 'files changed' });
  });

  it('launch() without run.launch refuses and calls nothing', async () => {
    const { client, local } = host(['channels.watch']);
    expect(await local.launch()).toEqual({
      ok: false,
      reason: 'no-capability',
      detail: 'this server does not offer run.launch',
    });
    expect(client.streamCalls).toEqual([]);
  });

  it('agree() posts the offer back as the portal does', async () => {
    const { client, local } = host();
    client.answers.set('/v1/licences', { body: {} });
    const offer = { licences: [], notices: [], token: OFFER };
    expect(await local.agree(offer)).toEqual({ ok: true });
    expect(client.json.mock.calls).toEqual([['POST', '/v1/licences', { how: 'portal', agreement: OFFER }, [200, 409]]]);
  });

  it("say() sends to the entry's handle on the run's channel, done once posted", async () => {
    const { client, local } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
    client.streams.push(streamOf([{ type: 'posted', message: {}, working: [] }]));
    expect(await local.say('a blue mug', { upload: 'u1', name: 'mug.png' })).toEqual({ ok: true });
    expect(client.streamCalls).toEqual([
      {
        path: '/v1/conversations',
        init: {
          method: 'POST',
          body: {
            channel: 'app-image-generation',
            user: 'user-1',
            to: 'director-1',
            message: 'a blue mug',
            attachments: 'u1',
          },
        },
        signal: undefined,
        answers: [400, 409],
      },
    ]);
  });

  it('say() refuses while the entry is not online, sending nothing', async () => {
    const { client, local } = host();
    client.answers.set(RUN_PATH, { body: { run: { ...RUN, up: false, agents: [] }, history: [] } });
    expect(await local.say('a blue mug')).toEqual({
      ok: false,
      reason: 'refused',
      detail: "the team's entry is not online on app-image-generation",
    });
    expect(client.streamCalls).toEqual([]);
  });

  it("stop() stops the run's channel, and a 404 (nothing on it) is done", async () => {
    const { client, local } = host();
    client.streams.push(
      streamOf([
        { type: 'stopping', channel: 'app-image-generation', handles: [] },
        { type: 'stopped', channel: 'app-image-generation', handles: [], modelServers: [] },
      ]),
      () => Promise.resolve({ status: 404, text: '{"error":"no agent"}' }),
    );
    expect(await local.stop()).toEqual({ ok: true });
    expect(await local.stop()).toEqual({ ok: true });
    expect(client.streamCalls.map((c) => [c.path, c.init.body, c.answers])).toEqual([
      ['/v1/channel/stop', { channel: 'app-image-generation', source: 'portal' }, [404]],
      ['/v1/channel/stop', { channel: 'app-image-generation', source: 'portal' }, [404]],
    ]);
  });

  it("show() sets the checked bytes' blob address on the image", async () => {
    const { client, local, objectUrl } = host();
    const blob = new Blob(['x']);
    client.download.mockResolvedValueOnce({ ok: true, blob });
    const image = { src: '' } as HTMLImageElement;
    expect(await local.show(image, { id: 'f1', name: 'b1.png', size: 10, sha256: 'a'.repeat(64) })).toBe('shown');
    expect(client.download.mock.calls).toEqual([[{ id: 'f1', size: 10, sha256: 'a'.repeat(64) }]]);
    expect(objectUrl.mock.calls).toEqual([[blob]]);
    expect(image.src).toBe('blob:shown');
  });

  it('show() of a file with no id, or one the daemon refuses, is gone', async () => {
    const { client, local } = host();
    const image = { src: '' } as HTMLImageElement;
    expect(await local.show(image, { name: 'b1.png', size: 10, sha256: 'a'.repeat(64) })).toBe('gone');
    expect(client.download.mock.calls).toEqual([]);
    client.download.mockResolvedValueOnce({
      ok: false,
      rule: 'the daemon answered HTTP 404',
      report: { reason: 'bad_status', detail: '/v1/channel/files 404' },
    });
    expect(await local.show(image, { id: 'f9', name: 'b9.png', size: 10, sha256: 'a'.repeat(64) })).toBe('gone');
    expect(client.report.mock.calls).toEqual([['bad_status', '/v1/channel/files 404']]);
    expect(image.src).toBe('');
  });

  it('save() saves the checked bytes under the file name, and makes no address for an image (R112)', async () => {
    const { client, local, objectUrl, saveBlob } = host();
    const blob = new Blob(['x']);
    client.download.mockResolvedValueOnce({ ok: true, blob });
    expect(await local.save({ id: 'f1', name: 'b1e.png', size: 10, sha256: 'a'.repeat(64) })).toEqual({ ok: true });
    expect(client.download.mock.calls).toEqual([[{ id: 'f1', size: 10, sha256: 'a'.repeat(64) }]]);
    expect(saveBlob.mock.calls).toEqual([[blob, 'b1e.png']]);
    expect(objectUrl.mock.calls).toEqual([]);
  });

  it('save() refuses without files.view, a file with no id and one the daemon refuses, saving nothing', async () => {
    const file = { id: 'f9', name: 'b9.png', size: 10, sha256: 'a'.repeat(64) };
    const without = host(['channels.watch']);
    expect(await without.local.save(file)).toEqual({
      ok: false,
      reason: 'no-capability',
      detail: 'this server does not offer files.view',
    });
    const { client, local, saveBlob } = host();
    expect(await local.save({ name: 'b9.png', size: 10, sha256: 'a'.repeat(64) })).toEqual({
      ok: false,
      reason: 'refused',
      detail: 'the file is not this server’s',
    });
    client.download.mockResolvedValueOnce({
      ok: false,
      rule: 'the daemon answered HTTP 404',
      report: { reason: 'bad_status', detail: '/v1/channel/files 404' },
    });
    expect(await local.save(file)).toEqual({
      ok: false,
      reason: 'refused',
      detail: 'the server no longer has this file',
    });
    expect(client.report.mock.calls).toEqual([['bad_status', '/v1/channel/files 404']]);
    expect([without.client.download.mock.calls, saveBlob.mock.calls]).toEqual([[], []]);
  });

  it('attach() refuses a file the deny list names before any request', async () => {
    const { client, local } = host();
    const done = await local.attach(new Blob(['k']), '.env');
    expect(done).toEqual({
      ok: false,
      reason: 'refused',
      detail: '✗ .env: on the credential deny list (a file named .env)',
    });
    expect(client.streamCalls).toEqual([]);
    expect(client.upload.mock.calls).toEqual([]);
  });

  const SPACE_READY = { type: 'space_ready', channel: 'app-image-generation', bytes: 0, entries: 0, cloudAgents: [] };

  it('attach() makes the space, uploads once with its signal, and tells progress 0 then the whole (R79)', async () => {
    const { client, local } = host();
    client.streams.push(streamOf([SPACE_READY]));
    client.upload.mockResolvedValueOnce({
      ok: true,
      answer: {
        upload: 'a'.repeat(32),
        files: [{ name: 'mug.png', path: '/channel/upload-1/mug.png', size: 3, sha256: 'b'.repeat(64) }],
      },
    });
    const progress = vi.fn();
    const controller = new AbortController();
    const file = new Blob([new Uint8Array([1, 2, 3])]);
    expect(await local.attach(file, 'mug.png', progress, controller.signal)).toEqual({
      ok: true,
      attached: { upload: 'a'.repeat(32), name: 'mug.png' },
    });
    expect(progress.mock.calls).toEqual([
      [0, 3],
      [3, 3],
    ]);
    expect(client.streamCalls.map((c) => [c.path, c.init.body, c.signal])).toEqual([
      ['/v1/channel/space', { channel: 'app-image-generation' }, controller.signal],
    ]);
    expect(client.upload.mock.calls.map((c) => [c[0], c[1], c[4]])).toEqual([
      ['app-image-generation', 'user-1', controller.signal],
    ]);
    // No largest file (2026-12-07): the daemon takes any size its VM's disk can hold.
    expect(local.attachMaxBytes).toBe(Number.POSITIVE_INFINITY);
  });

  it('attach() resolves cancelled when its signal aborts, before it starts or during the upload', async () => {
    const { client, local } = host();
    const before = new AbortController();
    before.abort();
    expect(await local.attach(new Blob(['x']), 'mug.png', undefined, before.signal)).toEqual({
      ok: false,
      reason: 'refused',
      detail: 'cancelled',
    });
    expect(client.streamCalls).toEqual([]);
    const during = new AbortController();
    client.streams.push(streamOf([SPACE_READY]));
    client.upload.mockImplementationOnce(() => {
      during.abort();
      return Promise.reject(new DOMException('aborted', 'AbortError'));
    });
    expect(await local.attach(new Blob(['x']), 'mug.png', undefined, during.signal)).toEqual({
      ok: false,
      reason: 'refused',
      detail: 'cancelled',
    });
    expect(client.report.mock.calls).toEqual([]);
  });

  it('watch() gives the history marked, then held and live events once each, then a gap and a retry', async () => {
    const { client, local, timers } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: HISTORY } });
    const live = new LiveStream();
    client.streams.push(live.script);
    const events: RunEvent[] = [];
    const end = local.watch((e) => events.push(e));
    await until(() => {
      expect(live.call).toBeDefined();
    });
    const again: ConversationMessage = {
      id: 'm2',
      channel: 'app-image-generation',
      from: 'director-1',
      to: 'user-1',
      kind: 'output',
      text: 'Here it is.',
      at: '2026-12-03T10:01:00.000Z',
      conversation: 'c1',
      user: 'user-1',
    };
    live.emit({ type: 'watching', channel: 'app-image-generation', agents: ['director-1'] });
    live.emit({ type: 'message', message: again });
    await until(() => {
      expect(events.length).toBeGreaterThanOrEqual(2);
    });
    live.emit({
      type: 'tool_start',
      handle: 'director-1',
      conversation: 'c2',
      call: 't1',
      module: 'image_generation',
      tool: 'generate',
      summary: 'a red mug',
      at: '2026-12-03T10:02:00.000Z',
    });
    // A laddered call names its rung, whole (image-generation R42): the local host passes it as the relay does.
    live.emit({
      type: 'tool_start',
      handle: 'director-1',
      conversation: 'c2',
      call: 't2',
      module: 'image_generation',
      tool: 'edit',
      summary: 'pipeline joyai-image-edit, prompt make it red',
      at: '2026-12-03T10:02:30.000Z',
      rung: 'joyai-image-edit',
    });
    // A model call begun (applications R125): its agent and call alone reach the bundle.
    live.emit({ type: 'model_start', handle: 'analyst-1', conversation: 'c2', call: 'k1', model: 'chat-model' });
    // Its end names the model too (R45 (a): both events; short review 2026-12-06 M3).
    live.emit({
      type: 'model_done',
      handle: 'analyst-1',
      conversation: 'c2',
      call: 'k1',
      outcome: 'ok',
      model: 'chat-model',
    });
    live.end('ended');
    await until(() => {
      expect(timers).toHaveLength(1);
    });
    expect([live.call?.path, live.call?.init, live.call?.answers]).toEqual([
      '/v1/channel?name=app-image-generation',
      { method: 'GET' },
      [],
    ]);
    expect(live.call?.signal).toBeInstanceOf(AbortSignal);
    expect(events).toEqual([
      {
        type: 'message',
        id: 'm1',
        from: 'user-1',
        to: 'director-1',
        kind: 'input',
        text: 'a blue mug',
        at: '2026-12-03T10:00:00.000Z',
        conversation: 'c1',
        user: 'user-1',
        asks: false,
        files: [],
        history: true,
      },
      {
        type: 'message',
        id: 'm2',
        from: 'director-1',
        to: 'user-1',
        kind: 'output',
        text: 'Here it is.',
        at: '2026-12-03T10:01:00.000Z',
        conversation: 'c1',
        user: 'user-1',
        asks: false,
        files: [{ id: 'f1', name: 'b1.png', size: 10, sha256: 'a'.repeat(64) }],
        history: true,
      },
      {
        type: 'tool_start',
        handle: 'director-1',
        call: 't1',
        module: 'image_generation',
        tool: 'generate',
        summary: 'a red mug',
        at: '2026-12-03T10:02:00.000Z',
      },
      {
        type: 'tool_start',
        handle: 'director-1',
        call: 't2',
        module: 'image_generation',
        tool: 'edit',
        summary: 'pipeline joyai-image-edit, prompt make it red',
        at: '2026-12-03T10:02:30.000Z',
        rung: 'joyai-image-edit',
      },
      // image-generation R45: the model the server named, passed on.
      { type: 'model_start', handle: 'analyst-1', call: 'k1', model: 'chat-model' },
      { type: 'model_done', handle: 'analyst-1', call: 'k1', outcome: 'ok', model: 'chat-model' },
      { type: 'gap' },
    ]);
    expect(timers.map((t) => t.ms)).toEqual([WATCH_RETRY_MS]);
    expect(WATCH_RETRY_MS).toBe(2_000);
    end();
  });

  it('watch() ends with an error on a refused credential, and its end function aborts the stream', async () => {
    const { client, local, timers } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
    client.streams.push(() => Promise.reject(new PortalFailure('unauthorized', '✗ run asha --app again\n')));
    const events: RunEvent[] = [];
    local.watch((e) => events.push(e));
    await until(() => {
      expect(events).toHaveLength(1);
    });
    expect(events).toEqual([{ type: 'error', reason: 'failed', detail: '✗ run asha --app again' }]);
    expect(timers).toEqual([]);
    const live = new LiveStream();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
    client.streams.push(live.script);
    const end = local.watch(() => undefined);
    await until(() => {
      expect(live.call).toBeDefined();
    });
    end();
    expect(live.call?.signal?.aborted).toBe(true);
  });
});

describe('the shell (R10)', () => {
  const ANSWER: AppsResponse = {
    contract: { major: 1, minor: 0 },
    capabilities: ['channels.say', 'channels.watch', 'files.view', 'run.launch', 'something.new'],
    version: '0.2.9',
    build: 'b',
    apps: [
      {
        slug: 'image-generation',
        title: 'Image Generation',
        summary: 's',
        version: '0.1.0',
        bundle: 'b'.repeat(64),
        contract: { major: 1, minMinor: 0 },
        teams: ['image_generation'],
        state: 'ready',
      },
    ],
  };
  const withApp = (change: Partial<AppsResponse['apps'][number]>): AppsResponse => ({
    ...ANSWER,
    apps: [{ ...present(ANSWER.apps[0], "the answer's application"), ...change }],
  });

  it('saves a file by a hidden link with its name, clicked once in the page and taken out, its address let go a minute later (R112)', () => {
    const steps: string[] = [];
    const link = {
      href: '',
      download: '',
      hidden: false,
      click: () => steps.push(`click ${link.href} ${link.download} hidden=${String(link.hidden)}`),
      remove: () => steps.push('remove'),
    };
    const page = {
      createElement: (tag: string) => {
        steps.push(`create ${tag}`);
        return link;
      },
      body: { append: () => steps.push('append') },
    } as unknown as Document;
    const timers: { handler: () => void; ms: number }[] = [];
    const revoked: string[] = [];
    const blob = new Blob(['x']);
    saveBlob(
      {
        document: page,
        createUrl: (given) => (given === blob ? 'blob:saved' : 'blob:other'),
        revokeUrl: (address) => revoked.push(address),
        setTimeout: (handler, ms) => timers.push({ handler, ms }),
      },
      blob,
      'b1e.png',
    );
    expect(steps).toEqual(['create a', 'append', 'click blob:saved b1e.png hidden=true', 'remove']);
    expect([timers.map((each) => each.ms), revoked]).toEqual([[60_000], []]);
    timers[0]?.handler();
    expect([SAVE_REVOKE_MS, revoked]).toEqual([60_000, ['blob:saved']]);
  });

  it('reads the slug from the page path alone', () => {
    expect(slugOf('/apps/image-generation/')).toBe('image-generation');
    expect(slugOf('/apps/image-generation/ui/app.js')).toBeUndefined();
    expect(slugOf('/apps/Bad/')).toBeUndefined();
  });

  it('mounts a ready application of this contract, and refuses each other by its sentence', () => {
    expect(refusalOf(ANSWER, 'image-generation')).toBeUndefined();
    expect(refusalOf(ANSWER, 'nope')).toBe('This server has no application nope.');
    expect(refusalOf(withApp({ state: 'files changed' }), 'image-generation')).toBe(
      'Image Generation cannot open here: files changed.',
    );
    expect(refusalOf(withApp({ contract: { major: 2, minMinor: 0 } }), 'image-generation')).toBe(
      'Image Generation needs contract 2, which this page cannot speak: update asha.',
    );
    expect(refusalOf(withApp({ contract: { major: 1, minMinor: 1 } }), 'image-generation')).toBe(
      'Image Generation needs a newer asha than this server: update asha.',
    );
  });

  it("hands the host only contract 1.0's capabilities, in its order", () => {
    expect(capabilitiesOf(ANSWER)).toEqual(['channels.say', 'channels.watch', 'files.view', 'run.launch']);
  });
});
