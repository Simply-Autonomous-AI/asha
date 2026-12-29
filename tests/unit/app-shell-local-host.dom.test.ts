// The daemon's shell and its host (src/app-shell/; docs/plans/archive/applications.md, Version 1, "The shell" and contract
// 1.0's LocalHost column) against a scripted client (tests/helpers/fake-daemon-client.ts) whose getRun and postRun are
// the real DaemonClient's over its scripted json and stream: each host call's exact request, its answer as contract
// 1.0 gives it, each refusal, the watch's history then live events with its gap and retry, the shell's R10 refusals,
// and the daemon's copies of the contract's constants held equal to src/app-kit/contract.ts's. Contract 1.5 (docs/plans/chat.md
// step 9; R40, R41): a reply's text for the part `text` alone; `host.api` only with `api.call` and for an application with an
// API (the shell's capabilitiesOf), its describe and request (the path checked in the page, the body held to 32,768 bytes,
// a container's own answer a success whatever its status and the daemon's marked failure the refusal with its code, a marked
// 401 alone asking to be opened again, an abort never an exception) and its stream (the position as `last-event-id`, none twice
// or skipped over a reconnect, the wait of the watch and at least `retryAfterMs`, `onEnd` once for a failure that is not
// retryable, closing it at any point leaving no timer, request or listener, an `onEvent` that throws ending it loudly).
// Chat step 10 (R45 to R48): `say` with `start: true` posts to the application's own channel with no `to` and no read of the
// run, tells `onStart` each step of the team's start, is done when the prompt is posted and otherwise is the refusal of the
// reason it was not sent (`notSent`; licences with the agreement the start offered), and `run()` carries the person's own
// `prompts` (each with `attached` when it had an attachment, R57); the run, the watch and the API's describe, request and
// stream start no team; and the contract's list of reasons is the daemon's. Fix round 1 (R56): a prompt sent again under its
// key after its stream dropped, while the team starts for longer than the stream's idle bound, shows the steps and ends
// posted with nothing reported, over the real client and the daemon's heartbeats. A say without `start` whose read of the run
// fails is the refusal that the message was not sent (R231); the API's describe of an answer that is not 200 and has no mark is
// the refusal `api_failed`; and a watch closed in its wait leaves no timer (the page's `clearTimeout` is told that wait alone).

import { describe, expect, it, vi } from 'vitest';

import { CAPABILITIES, CONTRACT, NOT_SENT, SEND_LABEL, type RunEvent } from '../../src/app-kit/contract.js';
import { LocalHost, OTHER_CHANNEL, WATCH_RETRY_MS, type LocalHostProps } from '../../src/app-shell/local-host.js';
import { SAVE_REVOKE_MS, capabilitiesOf, refusalOf, saveBlob, slugOf } from '../../src/app-shell/shell.js';
import { APPS_CONTRACT, LOCAL_CAPABILITIES } from '../../src/daemon/apps/run.js';
import { DaemonClient, PortalFailure, type ApiAnswer, type Leaving } from '../../src/portal/client.js';
import { NOT_SENT_REASONS, Routes, SEND_LABEL as DAEMON_SEND_LABEL } from '../../src/shared/protocol.js';
import { SSE_HEARTBEAT, SseProtocolError, sseEvent } from '../../src/shared/sse.js';
import { STREAM_IDLE_MS } from '../../src/shared/timing.js';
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
    apiCall: fake.apiCall,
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

function host(capabilities: LocalHostProps['capabilities'] = CAPABILITIES, serverMinor: number = CONTRACT.minor) {
  const client = new FakeDaemonClient();
  const timers: { handler: () => void; ms: number; ran?: boolean }[] = [];
  /** The timers the host let go before they ran, as the page's own `clearTimeout` is told them: each timer's number. */
  const cleared: unknown[] = [];
  const objectUrl = vi.fn<(blob: Blob) => string>(() => 'blob:shown');
  const saveBlob = vi.fn<(blob: Blob, name: string) => void>();
  const local = new LocalHost({
    client: clientOver(client),
    app: 'image-generation',
    user: 'user-1',
    capabilities,
    serverMinor,
    objectUrl,
    saveBlob,
    setTimeout: (handler, ms) => timers.push({ handler, ms }),
    clearTimeout: (timer) => cleared.push(timer),
  });
  return { client, local, timers, cleared, objectUrl, saveBlob };
}

describe('the daemon keeps contract 1.5 (R58, R61, R114; chat step 9)', () => {
  it("serves the contract's version and all seven capabilities, equal to src/app-kit/contract.ts's", () => {
    expect(APPS_CONTRACT).toEqual(CONTRACT);
    expect(LOCAL_CAPABILITIES).toEqual(CAPABILITIES);
  });

  // R42: one rule for a send's thread and key, written in the contract (copied into the website, which imports nothing) and
  // in the protocol the daemon and the pending record share; the two are held equal here, as the constants above are.
  it("checks a send's thread and key by the one rule in the contract and in the protocol the daemon shares", () => {
    expect(SEND_LABEL.source).toBe(DAEMON_SEND_LABEL.source);
    expect(SEND_LABEL.flags).toBe(DAEMON_SEND_LABEL.flags);
    expect(SEND_LABEL.source).toBe('^[A-Za-z0-9_-]{1,64}$');
  });

  // chat step 10 (R45, R48): the reasons a prompt was not sent, as the daemon gives them and as the contract names them
  // for the page and the website, which copies the contract: one list, in one order.
  it('names the reasons a prompt was not sent as the daemon gives them, in the same order', () => {
    expect([...NOT_SENT]).toEqual([...NOT_SENT_REASONS]);
    expect(NOT_SENT).toHaveLength(9);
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
    }).toEqual({ contract: { major: 1, minor: 7 }, place: 'local', user: 'user-1', capabilities: ['channels.watch'] });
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
    // A say whose read of the run is refused was not sent (R231): the same words, and the failure that says so.
    const unsent = {
      ok: false,
      reason: 'failed',
      detail: 'the message was not sent: the server named another channel',
      failure: {
        code: 'not_sent',
        message: 'the message was not sent: the server named another channel',
        retryable: true,
      },
    };
    expect(await local.run()).toEqual(refusal);
    expect(await local.say('a blue mug')).toEqual(unsent);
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

  it("launch() goes on past the team's own step before any member, the model ladder chosen, and tells it to no member (the browser cases' Could not start, 2026-12-19)", async () => {
    const { client, local } = host();
    client.streams.push(
      streamOf([
        { type: 'phase', phase: 'model_ladder', detail: 'qwen3.8-27b-q4_k_m' },
        { type: 'member', name: 'director', recipe: 'image-generation-director' },
        { type: 'phase', phase: 'starting', detail: '' },
        { type: 'run', run: RUN },
      ]),
    );
    const progress = vi.fn();
    expect(await local.launch(progress)).toEqual({ ok: true, run: RUN });
    expect(progress.mock.calls).toEqual([[{ member: 'director', phase: 'starting' }]]);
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

  it('say() says upload-gone when the server keeps the upload no more, and refuses any other 400 by its words (R82)', async () => {
    const { client, local } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
    const refusal = (body: object) => () => Promise.resolve({ status: 400, text: JSON.stringify(body) });
    client.streams.push(
      refusal({ error: 'attachments u1 is no file this server keeps', reason: 'upload_gone' }),
      refusal({ error: 'message must be text' }),
    );
    const attached = { upload: 'u1', name: 'mug.png', reusable: true } as const;
    expect([await local.say('a blue mug', attached), await local.say('a blue mug', attached)]).toEqual([
      { ok: false, reason: 'upload-gone', detail: 'The server no longer keeps that image. Attach it again.' },
      { ok: false, reason: 'refused', detail: 'message must be text' },
    ]);
  });

  // chat step 9 (R5, R17, R42): `say`'s third argument. A thread and a key go in the body only when given, so a say of
  // contract 1.4 sends exactly what it did; a label that breaks the rule is refused here, with nothing sent; the daemon's
  // 409 `key_reused` is a refusal by its words; `start: true` is its own describe below (chat step 10).
  describe('say() with options (chat step 9)', () => {
    const entry = () => {
      const t = host();
      t.client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
      t.client.streams.push(streamOf([{ type: 'posted', message: {}, working: [] }]));
      return t;
    };
    const bodyOf = (client: FakeDaemonClient) => client.streamCalls.map((c) => c.init.body);
    const BASE = { channel: 'app-image-generation', user: 'user-1', to: 'director-1', message: 'a blue mug' };

    it('sends the thread and the key in the body when given, beside the upload, and nothing of them when not', async () => {
      const { client, local } = entry();
      expect(
        await local.say('a blue mug', { upload: 'u1', name: 'mug.png' }, { thread: 'week-42', key: 'send-7' }),
      ).toEqual({
        ok: true,
      });
      expect(bodyOf(client)).toEqual([{ ...BASE, attachments: 'u1', thread: 'week-42', key: 'send-7' }]);
      const again = entry();
      expect(await again.local.say('a blue mug', undefined, {})).toEqual({ ok: true });
      expect(await entry().local.say('a blue mug')).toEqual({ ok: true });
      expect(bodyOf(again.client)).toEqual([BASE]);
      expect('thread' in (bodyOf(again.client)[0] as object) || 'key' in (bodyOf(again.client)[0] as object)).toBe(
        false,
      );
    });

    it.each([
      ['thread', ''],
      ['thread', 'a b'],
      ['thread', 'a'.repeat(65)],
      ['thread', 'week/42'],
      ['key', ''],
      ['key', 'é'],
      ['key', 'k'.repeat(65)],
      ['key', 'a\nb'],
    ])('refuses a %s of %j, naming the place and not the value, sending nothing', async (name, value) => {
      const { client, local } = entry();
      const refusal = await local.say('a blue mug', undefined, { [name]: value });
      expect(refusal).toEqual({
        ok: false,
        reason: 'refused',
        detail: `/${name}: must be 1 to 64 of A-Z a-z 0-9 _ -`,
      });
      expect(client.streamCalls).toEqual([]);
    });

    it('gives the largest thread and key there are as any other', async () => {
      const { client, local } = entry();
      const longest = 'Aa0_-'.repeat(12) + 'Aa0_';
      expect(longest).toHaveLength(64);
      expect(await local.say('a blue mug', undefined, { thread: longest, key: longest })).toEqual({ ok: true });
      expect(bodyOf(client)).toEqual([{ ...BASE, thread: longest, key: longest }]);
    });

    // chat-vera R3, A3 (contract 1.7): the person's zone goes in the body, as given, only to a server that speaks 1.7.
    describe('timeZone (contract 1.7)', () => {
      const withZone = (minor: number) => {
        const t = host(CAPABILITIES, minor);
        t.client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
        t.client.streams.push(streamOf([{ type: 'posted', message: {}, working: [] }]));
        return t;
      };

      it('puts timeZone in the body of a server of contract 1.7, passed on as given', async () => {
        const { client, local } = withZone(7);
        expect(local.contract).toEqual({ major: 1, minor: 7 });
        expect(await local.say('a blue mug', undefined, { timeZone: 'America/Chicago' })).toEqual({ ok: true });
        expect(bodyOf(client)).toEqual([{ ...BASE, timeZone: 'America/Chicago' }]);
      });

      it('puts none in the body of a server of contract 1.6, and states 1.6 as its own contract', async () => {
        const { client, local } = withZone(6);
        expect(local.contract).toEqual({ major: 1, minor: 6 });
        expect(await local.say('a blue mug', undefined, { timeZone: 'America/Chicago' })).toEqual({ ok: true });
        expect(bodyOf(client)).toEqual([BASE]);
      });

      it('leaves out a zone of 65 characters and one that is no string, and the send goes on', async () => {
        const longest = `A/${'b'.repeat(62)}`;
        const over = `A/${'b'.repeat(63)}`;
        expect([longest.length, over.length]).toEqual([64, 65]);
        const kept = withZone(7);
        expect(await kept.local.say('a blue mug', undefined, { timeZone: longest })).toEqual({ ok: true });
        expect(bodyOf(kept.client)).toEqual([{ ...BASE, timeZone: longest }]);
        for (const value of [over, 7, null, {}]) {
          const { client, local } = withZone(7);
          expect(await local.say('a blue mug', undefined, { timeZone: value as unknown as string })).toEqual({
            ok: true,
          });
          expect(bodyOf(client)).toEqual([BASE]);
        }
      });

      it('sends it beside a prompt that starts the team, too', async () => {
        const { client, local } = host(CAPABILITIES, 7);
        client.streams.push(streamOf([{ type: 'posted', message: {}, working: [] }]));
        expect(
          await local.say('a blue mug', undefined, { start: true, key: 'send-7', timeZone: 'Asia/Tokyo' }),
        ).toEqual({ ok: true });
        expect(bodyOf(client)).toEqual([
          {
            channel: 'app-image-generation',
            user: 'user-1',
            message: 'a blue mug',
            key: 'send-7',
            start: true,
            timeZone: 'Asia/Tokyo',
          },
        ]);
      });
    });

    it("gives the daemon's 409 key_reused as a refusal by its words, naming neither the key nor the text", async () => {
      const { client, local } = host();
      client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
      client.streams.push(() =>
        Promise.resolve({
          status: 409,
          text: JSON.stringify({ error: 'key: this key posted another message', reason: 'key_reused' }),
        }),
      );
      expect(await local.say('a blue mug', undefined, { key: 'send-7' })).toEqual({
        ok: false,
        reason: 'refused',
        detail: 'key: this key posted another message',
      });
    });
  });

  // chat step 10 (R45, R48): a prompt that starts the team. The page sends it to the application's own channel with no
  // `to` and no read of the run (the team may be stopped), is told each step of the start by `onStart`, and is answered
  // when the daemon has posted the prompt, or said why it did not.
  describe('say() with start: true (chat step 10)', () => {
    const START = { start: true, key: 'send-7' } as const;
    const BASE = { channel: 'app-image-generation', user: 'user-1', message: 'a blue mug', key: 'send-7', start: true };
    const posted = { type: 'posted', message: {}, working: [] };
    const starting = [
      { type: 'start', event: { type: 'member', name: 'director', recipe: 'image-generation-director' } },
      { type: 'start', event: { type: 'phase', phase: 'starting', detail: '' } },
      { type: 'start', event: { type: 'member', name: 'critic', recipe: 'image-generation-critic' } },
      { type: 'start', event: { type: 'phase', phase: 'loading', detail: '' } },
      { type: 'start', event: { type: 'run', run: { ...RUN, up: true } } },
    ];

    it("posts to the application's own channel with start: true and no `to`, reading nothing of the run, done once posted", async () => {
      const { client, local } = host();
      client.streams.push(streamOf([...starting, posted]));
      expect(await local.say('a blue mug', undefined, START)).toEqual({ ok: true });
      expect(client.streamCalls).toEqual([
        {
          path: '/v1/conversations',
          init: { method: 'POST', body: BASE },
          signal: undefined,
          answers: [400, 409, 404],
        },
      ]);
      expect('to' in (client.streamCalls[0]?.init.body as object)).toBe(false);
      expect(client.json).not.toHaveBeenCalled();
    });

    it('carries the thread and the upload beside start, and tells onStart each step of the start, in launch’s own form', async () => {
      const { client, local } = host();
      client.streams.push(streamOf([...starting, posted]));
      const onStart = vi.fn();
      expect(
        await local.say('a blue mug', { upload: 'u1', name: 'mug.png' }, { ...START, thread: 'week-42', onStart }),
      ).toEqual({ ok: true });
      expect(client.streamCalls.map((c) => c.init.body)).toEqual([{ ...BASE, attachments: 'u1', thread: 'week-42' }]);
      expect(onStart.mock.calls).toEqual([
        [{ member: 'director', phase: 'starting' }],
        [{ member: 'critic', phase: 'loading' }],
      ]);
    });

    it('starts nothing the page did not ask for with a say that has no start, and an onStart given to it is never called', async () => {
      const { client, local } = host();
      client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
      client.streams.push(streamOf([posted]));
      const onStart = vi.fn();
      expect(await local.say('a blue mug', undefined, { key: 'send-7', onStart })).toEqual({ ok: true });
      const body = client.streamCalls.map((c) => c.init.body)[0] as object;
      expect('start' in body).toBe(false);
      expect(client.streamCalls.map((c) => c.answers)).toEqual([[400, 409]]);
      expect(onStart).not.toHaveBeenCalled();
    });

    it('is refused no-capability by a host without run.launch, sending nothing', async () => {
      const { client, local } = host(['channels.say', 'channels.watch']);
      expect(await local.say('a blue mug', undefined, START)).toEqual({
        ok: false,
        reason: 'no-capability',
        detail: 'this server does not offer run.launch',
      });
      expect(client.streamCalls).toEqual([]);
      expect(client.json).not.toHaveBeenCalled();
    });

    it('still holds a thread and a key to the one rule, sending nothing', async () => {
      const { client, local } = host();
      expect(await local.say('a blue mug', undefined, { start: true, key: 'a b' })).toEqual({
        ok: false,
        reason: 'refused',
        detail: '/key: must be 1 to 64 of A-Z a-z 0-9 _ -',
      });
      expect(client.streamCalls).toEqual([]);
    });

    it.each([
      ['switch_off', 'failed'],
      ['module_off', 'failed'],
      ['no_memory', 'failed'],
      ['stopped', 'failed'],
      ['failed', 'failed'],
      ['too_many', 'refused'],
      ['partly_up', 'partly-up'],
      ['timeout', 'timeout'],
    ])('gives not_sent %s as the refusal %s, with the reason in notSent and the daemon’s words', async (reason, as) => {
      const { client, local } = host();
      client.streams.push(
        streamOf([...starting.slice(0, 2), { type: 'not_sent', reason, detail: 'the daemon says why' }]),
      );
      expect(await local.say('a blue mug', undefined, START)).toEqual({
        ok: false,
        reason: as,
        detail: 'the daemon says why',
        notSent: reason,
      });
    });

    it('gives not_sent licences as the licences refusal with the agreement the start offered, as launch does', async () => {
      const { client, local } = host();
      client.streams.push(
        streamOf([
          {
            type: 'start',
            event: { type: 'error', reason: 'licences_not_agreed', detail: 'agree first', agreement: OFFER },
          },
          { type: 'not_sent', reason: 'licences', detail: 'the prompt was not sent: agree first' },
        ]),
      );
      expect(await local.say('a blue mug', undefined, START)).toEqual({
        ok: false,
        reason: 'licences',
        detail: 'the prompt was not sent: agree first',
        notSent: 'licences',
        offer: {
          licences: [{ title: 'Apache-2.0', text: 'hidream-i1-fast: https://example.org/l' }],
          notices: [{ title: "The image_generation pack's notice", text: 'It screens nothing.' }],
          token: OFFER,
        },
      });
    });

    it('says a licences refusal that came with no agreement as failed, never as a dialog with nothing to show', async () => {
      const { client, local } = host();
      client.streams.push(streamOf([{ type: 'not_sent', reason: 'licences', detail: 'agree first' }]));
      expect(await local.say('a blue mug', undefined, START)).toEqual({
        ok: false,
        reason: 'failed',
        detail: 'agree first',
        notSent: 'licences',
      });
    });

    it.each([
      [404, { error: 'unknown application', reason: 'unknown_app' }, 'unknown application'],
      [409, { error: 'files changed', reason: 'files changed' }, 'files changed'],
      [400, { error: 'key: required with start' }, 'key: required with start'],
    ])('gives the daemon’s %s before any stream as a refusal by its words', async (status, body, detail) => {
      const { client, local } = host();
      client.streams.push(() => Promise.resolve({ status, text: JSON.stringify(body) }));
      expect(await local.say('a blue mug', undefined, START)).toEqual({ ok: false, reason: 'refused', detail });
    });

    it('says failed when the stream ends with neither the post nor a reason, and when the daemon’s own error comes', async () => {
      const { client, local } = host();
      client.streams.push(
        streamOf(starting.slice(0, 2)),
        streamOf([{ type: 'error', reason: 'conversation_failed', detail: 'the post failed' }]),
      );
      expect(await local.say('a blue mug', undefined, START)).toEqual({
        ok: false,
        reason: 'failed',
        detail: 'the message stream ended before the message was posted',
      });
      expect(await local.say('a blue mug', undefined, START)).toEqual({
        ok: false,
        reason: 'failed',
        detail: 'the post failed',
      });
    });
  });

  // chat step 10 (R47): a reloaded page is shown the person's own prompts that are held or were not sent, by `run()`.
  describe('run() with the daemon’s prompts (chat step 10)', () => {
    const PROMPTS = [
      { key: 'send-7', thread: 'week-42', text: 'a blue mug', attached: true, state: 'held' },
      { key: 'send-8', text: 'a red mug', state: 'not_sent', reason: 'timeout', detail: 'the team was not up in time' },
    ] as const;

    it('gives them as the run’s prompts, field by field, and nothing of the daemon’s beyond them', async () => {
      const { client, local } = host();
      const given = PROMPTS.map((prompt) => ({ ...prompt, notOfTheContract: 'x' }));
      client.answers.set(RUN_PATH, { body: { run: RUN, history: [], prompts: given } });
      expect(await local.run()).toEqual({ ok: true, run: { ...RUN, prompts: PROMPTS } });
    });

    it('gives none when the daemon gives none, and an empty list when it gives one', async () => {
      const { client, local } = host();
      client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
      expect(await local.run()).toEqual({ ok: true, run: RUN });
      client.answers.set(RUN_PATH, { body: { run: RUN, history: [], prompts: [] } });
      expect(await local.run()).toEqual({ ok: true, run: { ...RUN, prompts: [] } });
    });

    it('does not give them to what launch answers, whose run is the daemon’s event alone', async () => {
      const { client, local } = host();
      client.streams.push(streamOf([{ type: 'run', run: RUN }]));
      expect(await local.launch()).toEqual({ ok: true, run: RUN });
    });
  });

  // chat step 10: only a say with `start: true` starts a team. Mounting a page reads the run; the run, the watch and the
  // application's API (describe, request, stream) start nothing: no POST of the run, no conversation.
  describe('what starts nothing (chat step 10)', () => {
    const startsOf = (client: FakeDaemonClient): string[] => [
      ...client.streamCalls.filter((c) => c.init.method === 'POST').map((c) => c.path),
      ...client.json.mock.calls.filter((c) => c[0] === 'POST').map((c) => c[1]),
    ];

    it('run(), watch() and the API’s describe(), request() and stream() make no POST to /v1/apps/run or /v1/conversations', async () => {
      const t = host();
      const { client, local } = t;
      client.answers.set(RUN_PATH, { body: { run: { ...RUN, up: false, agents: [] }, history: [] } });
      const live = new LiveStream();
      client.streams.push(live.script);
      const opened = new LiveStream();
      client.streams.push(opened.script);
      client.apiCall.mockResolvedValue({ marked: false, status: 200, body: { openapi: '3.2.0', paths: {} } });
      const api = present(local.api, 'the host’s api');
      await local.run();
      const end = local.watch(() => undefined);
      await until(() => {
        expect(live.call).toBeDefined();
      });
      await api.describe();
      await api.request('GET', '/counters');
      const close = api.stream('/events', {}, () => undefined);
      await until(() => {
        expect(opened.call).toBeDefined();
      });
      close();
      end();
      expect(startsOf(client)).toEqual([]);
      expect(client.streamCalls.map((c) => c.path)).toEqual([
        '/v1/channel?name=app-image-generation',
        '/v1/apps/image-generation/api/events',
      ]);
    });

    it('a say with start: true is the one call that does', async () => {
      const { client, local } = host();
      client.streams.push(streamOf([{ type: 'posted', message: {}, working: [] }]));
      await local.say('a blue mug', undefined, { start: true, key: 'send-7' });
      expect(startsOf(client)).toEqual(['/v1/conversations']);
    });
  });

  it('say() refuses a run that is answered in text that is no JSON as not sent, reporting the exception by its name alone, and throws any other error the read throws (R231)', async () => {
    const { client, local } = host();
    client.answers.set(RUN_PATH, { error: new SyntaxError('Unexpected token h in JSON at position 1') });
    const words = 'the message was not sent: the daemon answered the read of the run with text that is not JSON';
    expect(await local.say('a blue mug')).toEqual({
      ok: false,
      reason: 'failed',
      detail: words,
      failure: { code: 'not_sent', message: words, retryable: true },
    });
    expect(client.report.mock.calls).toEqual([['exception', 'SyntaxError']]);
    expect(client.stream.mock.calls).toEqual([]);
    // Anything else the read throws is a defect: it is not told to the page as a message that was not sent.
    client.answers.set(RUN_PATH, { error: new TypeError('a defect') });
    await expect(local.say('a blue mug')).rejects.toThrow('a defect');
    expect(client.report.mock.calls).toEqual([['exception', 'SyntaxError']]);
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
        files: [{ name: 'mug.png', size: 3, sha256: 'b'.repeat(64) }],
      },
    });
    const progress = vi.fn();
    const controller = new AbortController();
    const file = new Blob([new Uint8Array([1, 2, 3])]);
    expect(await local.attach(file, 'mug.png', progress, controller.signal)).toEqual({
      ok: true,
      attached: { upload: 'a'.repeat(32), name: 'mug.png', reusable: true },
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

  it('watch() closed in the wait after a gap lets that wait go and no other, however often it has retried, and begins no round', async () => {
    const { client, local, timers, cleared } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
    const first = new LiveStream();
    const second = new LiveStream();
    client.streams.push(first.script, second.script);
    const events: RunEvent[] = [];
    const end = local.watch((e) => events.push(e));
    await until(() => {
      expect(first.call).toBeDefined();
    });
    first.end('ended');
    await until(() => {
      expect(timers).toHaveLength(1);
    });
    // The first wait runs, as it does when it is over: nothing is let go, and the next round opens its stream.
    present(timers[0], 'the first wait').handler();
    await until(() => {
      expect(second.call).toBeDefined();
    });
    second.end('ended');
    await until(() => {
      expect(timers).toHaveLength(2);
    });
    expect(cleared).toEqual([]);
    end();
    // Only the wait the watch is in is told to the page's clearTimeout, by the number setTimeout gave it.
    expect(cleared).toEqual([2]);
    expect(events).toEqual([{ type: 'gap' }, { type: 'gap' }]);
    expect(client.streamCalls).toHaveLength(2);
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

  it('hands the host only the capabilities the contract knows, in its order, and api.call only for an application that has an API (chat step 9)', () => {
    expect(capabilitiesOf(ANSWER, 'image-generation')).toEqual([
      'channels.say',
      'channels.watch',
      'files.view',
      'run.launch',
    ]);
    const stated: AppsResponse = {
      ...ANSWER,
      capabilities: ['api.call', ...ANSWER.capabilities],
      apps: [
        present(ANSWER.apps[0], "the answer's application"),
        { ...present(ANSWER.apps[0], "the answer's application"), slug: 'chat', api: { member: 'chat', major: 1 } },
      ],
    };
    expect(capabilitiesOf(stated, 'image-generation')).toEqual(capabilitiesOf(ANSWER, 'image-generation'));
    expect(capabilitiesOf(stated, 'chat')).toEqual([
      'api.call',
      'channels.say',
      'channels.watch',
      'files.view',
      'run.launch',
    ]);
    // A server that does not state it gives it to nobody, an application with an API or not.
    expect(capabilitiesOf({ ...stated, capabilities: ANSWER.capabilities }, 'chat')).not.toContain('api.call');
  });
});

/** design 5.11's failure as the daemon gives it, in the words these tests use. */
const failureOf = (
  code: string,
  retryable: boolean,
  retryAfterMs?: number,
): { code: string; message: string; retryable: boolean; retryAfterMs?: number } => ({
  code,
  message: `the daemon says ${code}`,
  retryable,
  ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
});

describe('LocalHost, contract 1.5: text of a model’s reply (chat step 9)', () => {
  const delta = { type: 'model_delta', handle: 'director-1', conversation: 'c1', call: 'k1', seq: 0 } as const;

  it('gives the text of a piece whose part is text, and no text of any other part', async () => {
    const { client, local } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
    const live = new LiveStream();
    client.streams.push(live.script);
    const events: RunEvent[] = [];
    const end = local.watch((e) => events.push(e));
    await until(() => {
      expect(live.call).toBeDefined();
    });
    live.emit({ type: 'watching', channel: 'app-image-generation', agents: ['director-1'] });
    live.emit({ ...delta, part: 'text', text: 'Here it ' });
    live.emit({ ...delta, seq: 1, part: 'thinking', text: 'the person wants a mug' });
    live.emit({ ...delta, seq: 2, part: 'tool_args', index: 0, name: 'generate', text: '{"prompt":"a blue mug"}' });
    live.emit({ ...delta, seq: 3, part: 'text', text: 'is.' });
    await until(() => {
      expect(events).toHaveLength(4);
    });
    // Strictly: a piece that is not text has no `text` at all, not one that is undefined or empty.
    expect(events).toStrictEqual([
      { type: 'model_delta', handle: 'director-1', call: 'k1', part: 'text', text: 'Here it ' },
      { type: 'model_delta', handle: 'director-1', call: 'k1', part: 'thinking' },
      { type: 'model_delta', handle: 'director-1', call: 'k1', part: 'tool_args' },
      { type: 'model_delta', handle: 'director-1', call: 'k1', part: 'text', text: 'is.' },
    ]);
    expect(JSON.stringify(events)).not.toContain('the person wants');
    expect(JSON.stringify(events)).not.toContain('a blue mug');
    end();
  });
});

describe("LocalHost, contract 1.5: a conversation's thread on what the page is given (chat step 9; R17)", () => {
  const ids = { handle: 'director-1', conversation: 'c1', call: 'k1' };
  const message = {
    id: 'm9',
    channel: 'app-image-generation',
    conversation: 'c1',
    user: 'user-1',
    from: 'director-1',
    to: 'user-1',
    kind: 'output',
    text: 'Here it is.',
    at: '2026-12-16T10:00:00.000Z',
  } as const;

  /** What the page is given of the wire's events, in order, over a scripted watch. */
  async function given(wire: readonly object[]): Promise<RunEvent[]> {
    const { client, local } = host();
    client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
    const live = new LiveStream();
    client.streams.push(live.script);
    const events: RunEvent[] = [];
    const end = local.watch((e) => events.push(e));
    await until(() => {
      expect(live.call).toBeDefined();
    });
    live.emit({ type: 'watching', channel: 'app-image-generation', agents: ['director-1'] });
    wire.forEach((event) => live.emit(event));
    await until(() => {
      expect(events.length).toBeGreaterThanOrEqual(wire.length);
    });
    end();
    return events;
  }

  const wire = (thread: object): object[] => [
    { type: 'message', message: { ...message, ...thread } },
    { type: 'model_start', ...ids, model: 'm', ...thread },
    { type: 'model_delta', ...ids, seq: 0, part: 'text', text: 'Here', ...thread },
    { type: 'model_done', ...ids, outcome: 'ok', model: 'm', ...thread },
    { type: 'tool_start', ...ids, module: 'm', tool: 'generate', summary: 's', at: 'now', ...thread },
    {
      type: 'tool_progress',
      ...ids,
      module: 'm',
      tool: 'generate',
      step: 1,
      total: 2,
      elapsedMs: 1,
      at: 'now',
      ...thread,
    },
    { type: 'tool_done', ...ids, module: 'm', tool: 'generate', at: 'now', durationMs: 1, outcome: 'ok', ...thread },
  ];

  it('gives the thread on a message and on every event of a call that the daemon sent it with, as the daemon named it', async () => {
    const events = await given(wire({ thread: 'week-42' }));
    expect(events.map((e) => [e.type, 'thread' in e ? e.thread : 'none'])).toEqual([
      ['message', 'week-42'],
      ['model_start', 'week-42'],
      ['model_delta', 'week-42'],
      ['model_done', 'week-42'],
      ['tool_start', 'week-42'],
      ['tool_progress', 'week-42'],
      ['tool_done', 'week-42'],
    ]);
  });

  it('gives none where the daemon sent none, no field at all: what a page of contract 1.4 was given', async () => {
    const events = await given(wire({}));
    expect(events.map((e) => 'thread' in e)).toEqual(Array<boolean>(7).fill(false));
  });

  it('gives the thread of a message of the history, and none for a history message that has none', async () => {
    const { client, local } = host();
    const history = [{ ...HISTORY[0], thread: 'week-42' }, { ...HISTORY[2] }] as readonly AppHistoryMessage[];
    client.answers.set(RUN_PATH, { body: { run: RUN, history } });
    client.streams.push(new LiveStream().script);
    const events: RunEvent[] = [];
    const end = local.watch((e) => events.push(e));
    await until(() => {
      expect(events.filter((e) => e.type === 'message')).toHaveLength(2);
    });
    end();
    const messages = events.filter((e) => e.type === 'message');
    expect(messages.map((e) => ('thread' in e ? e.thread : 'none'))).toEqual(['week-42', 'none']);
  });
});

describe('LocalHost, contract 1.5: host.api (chat step 9; R40, R41)', () => {
  const API = '/v1/apps/image-generation/api';
  const answered = (status: number, body: unknown, marked = false): ApiAnswer => ({ marked, status, body });
  const apiOf = (local: LocalHost): NonNullable<LocalHost['api']> => present(local.api, 'the host’s api');

  it('exists only with api.call: a host without it, which is every host of 1.4, has none', () => {
    expect(
      host(['channels.say', 'channels.watch', 'files.attach', 'files.view', 'run.launch']).local.api,
    ).toBeUndefined();
    expect(host(['api.call']).local.api).toBeDefined();
  });

  describe('describe()', () => {
    it('reads the checked copy of the API’s document, and gives it whole', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValueOnce(answered(200, { openapi: '3.2.0', paths: {} }));
      expect(await apiOf(local).describe()).toEqual({ ok: true, document: { openapi: '3.2.0', paths: {} } });
      expect(client.apiCall.mock.calls).toEqual([['GET', `${API}/openapi.json`, {}]]);
    });

    it('is refused api_failed, and does not reject, when the daemon answers its own document with anything but 200 and no failure', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValueOnce(answered(404, { not: 'a document' }));
      const words = "the daemon answered the API's document with HTTP 404";
      expect(await apiOf(local).describe()).toEqual({
        ok: false,
        reason: 'failed',
        detail: words,
        failure: { code: 'api_failed', message: words, retryable: false },
      });
    });

    it('is refused as the daemon refused it, its failure in design 5.11’s form beside the words', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValueOnce(answered(409, failureOf('not_running', false), true));
      expect(await apiOf(local).describe()).toEqual({
        ok: false,
        reason: 'refused',
        detail: 'the daemon says not_running',
        failure: failureOf('not_running', false),
      });
    });
  });

  describe('request()', () => {
    it('sends the method, the path under the application’s API, the query as text and the body as JSON', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValueOnce(answered(201, { id: 'c1' })).mockResolvedValueOnce(answered(200, []));
      expect(
        await apiOf(local).request('POST', '/counters', { query: { dry: '1', name: 'a b' }, body: { name: 'beans' } }),
      ).toEqual({ ok: true, status: 201, body: { id: 'c1' } });
      expect(await apiOf(local).request('GET', '/counters/c1')).toEqual({ ok: true, status: 200, body: [] });
      expect(client.apiCall.mock.calls).toEqual([
        ['POST', `${API}/counters?dry=1&name=a+b`, { body: '{"name":"beans"}' }],
        ['GET', `${API}/counters/c1`, {}],
      ]);
    });

    it('gives a container’s answer, whatever its status, as a success: a 401 and a 403 of its own, a 404, a 500, no body', async () => {
      const { client, local } = host();
      const its = failureOf('mine', false);
      client.apiCall
        .mockResolvedValueOnce(answered(401, its))
        .mockResolvedValueOnce(answered(403, its))
        .mockResolvedValueOnce(answered(404, its))
        .mockResolvedValueOnce(answered(500, its))
        .mockResolvedValueOnce(answered(204, undefined));
      const given = [];
      for (const path of ['/a', '/b', '/c', '/d', '/e']) given.push(await apiOf(local).request('GET', path));
      expect(given).toEqual([
        { ok: true, status: 401, body: its },
        { ok: true, status: 403, body: its },
        { ok: true, status: 404, body: its },
        { ok: true, status: 500, body: its },
        { ok: true, status: 204, body: undefined },
      ]);
      expect(client.report.mock.calls).toEqual([]);
    });

    it.each<readonly [string, number, boolean, 'refused' | 'failed' | 'timeout']>([
      ['unknown_app', 404, false, 'refused'],
      ['no_api', 404, false, 'refused'],
      ['unknown_operation', 404, false, 'refused'],
      ['not_running', 409, false, 'refused'],
      ['bad_request', 400, false, 'refused'],
      ['too_large', 413, false, 'refused'],
      ['forbidden', 403, false, 'refused'],
      ['busy', 429, true, 'refused'],
      ['timeout', 504, true, 'timeout'],
      ['agent_left', 503, true, 'failed'],
      ['api_failed', 502, false, 'failed'],
    ])(
      'gives the daemon’s own failure %s (%i) as the refusal of Done, with its code',
      async (code, status, retry, reason) => {
        const { client, local } = host();
        const given = { ...failureOf(code, retry, retry ? 3_000 : undefined), extra: 'never passed on' };
        client.apiCall.mockResolvedValueOnce(answered(status, given, true));
        expect(await apiOf(local).request('GET', '/counters/c1')).toEqual({
          ok: false,
          reason,
          detail: `the daemon says ${code}`,
          failure: failureOf(code, retry, retry ? 3_000 : undefined),
        });
        expect(client.report.mock.calls).toEqual([]);
      },
    );

    it('is a defect, thrown, when the daemon marks an answer that is no failure', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValueOnce(answered(500, { oops: true }, true));
      await expect(apiOf(local).request('GET', '/counters/c1')).rejects.toThrow(
        'the daemon marked an answer as its failure that is none',
      );
    });

    it('asks to be opened again when the key ended (a marked 401), as the other calls do, with the failure in 5.11’s form', async () => {
      const { client, local } = host();
      client.apiCall.mockRejectedValueOnce(new PortalFailure('unauthorized', '✗ run asha --app again\n'));
      expect(await apiOf(local).request('GET', '/counters/c1')).toEqual({
        ok: false,
        reason: 'failed',
        detail: '✗ run asha --app again',
        failure: { code: 'unauthenticated', message: '✗ run asha --app again', retryable: false },
      });
      expect(client.report.mock.calls).toEqual([]);
    });

    it('reports a request that could not be sent or timed out, as every call does, and gives the refusal', async () => {
      const { client, local } = host();
      client.apiCall
        .mockRejectedValueOnce(
          new PortalFailure('report', '✗ request_failed: x\n', 'request_failed', `${API} TypeError`),
        )
        .mockRejectedValueOnce(new PortalFailure('report', '✗ timeout: x\n', 'timeout', API));
      expect(await apiOf(local).request('GET', '/a')).toEqual({
        ok: false,
        reason: 'failed',
        detail: '✗ request_failed: x',
      });
      expect(await apiOf(local).request('GET', '/a')).toEqual({ ok: false, reason: 'timeout', detail: '✗ timeout: x' });
      expect(client.report.mock.calls).toEqual([
        ['request_failed', `${API} TypeError`],
        ['timeout', API],
      ]);
    });

    it.each([
      ['a path that climbs', '/counters/../run'],
      ['a path that climbs first', '/../run'],
      ['a dot segment', '/counters/./c1'],
      ['a dot segment spelled in percent', '/counters/%2e%2E/run'],
      ['a climb spelled in percent', '/%2e%2e/%2e%2e/run'],
      ['an empty segment', '/counters//c1'],
      ['a doubled slash first', '//evil.example/x'],
      ['a trailing slash', '/counters/'],
      ['a scheme', 'https://evil.example/x'],
      ['a scheme with one slash', 'http:/x'],
      ['no leading slash', 'counters/c1'],
      ['no path', ''],
      ['a query in the path', '/counters?limit=1'],
      ['a fragment', '/counters#top'],
      ['a backslash', '/counters\\c1'],
      ['a space', '/counters/a b'],
      ['a control character', '/counters/a\nb'],
      ['a letter beyond ASCII', '/counters/é'],
      ['a percent that is no escape', '/counters/100%'],
    ])('refuses %s in the page, before anything is sent: bad_request, no address made', async (_name, path) => {
      const { client, local } = host();
      const refusal = await apiOf(local).request('GET', path);
      expect(refusal).toMatchObject({
        ok: false,
        reason: 'refused',
        failure: { code: 'bad_request', retryable: false },
      });
      expect(JSON.stringify(refusal)).not.toContain('evil.example');
      expect(client.apiCall.mock.calls).toEqual([]);
      expect(client.stream.mock.calls).toEqual([]);
    });

    it('takes the paths of an API: the root, a segment with the characters an address allows, an escape', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValue(answered(200, null));
      for (const path of ['/', '/a.b/c_d-e~f/g%20h/i:j@k,l;m=n+o!p$q&r(s)t*u', '/counters/%C3%A9'])
        expect(await apiOf(local).request('GET', path)).toEqual({ ok: true, status: 200, body: null });
      expect(client.apiCall.mock.calls.map((call) => call[1])).toEqual([
        `${API}/`,
        `${API}/a.b/c_d-e~f/g%20h/i:j@k,l;m=n+o!p$q&r(s)t*u`,
        `${API}/counters/%C3%A9`,
      ]);
    });

    it('holds a query only in `query`, encoded: a name or a value with the characters of an address cannot leave it', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValueOnce(answered(200, null));
      await apiOf(local).request('GET', '/counters', { query: { 'a&b=c': '../x#y?z' } });
      expect(client.apiCall.mock.calls).toEqual([['GET', `${API}/counters?a%26b%3Dc=..%2Fx%23y%3Fz`, {}]]);
    });

    it('sends 32,768 bytes of body and refuses one byte more, too_large, nothing sent; bytes, not characters', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValue(answered(200, null));
      // `{"n":""}` is 8 bytes of JSON around the string.
      const exactly = { n: 'x'.repeat(32_768 - 8) };
      expect(await apiOf(local).request('POST', '/counters', { body: exactly })).toEqual({
        ok: true,
        status: 200,
        body: null,
      });
      expect(client.apiCall.mock.calls).toHaveLength(1);
      const over = { n: 'x'.repeat(32_768 - 8 + 1) };
      const refusal = await apiOf(local).request('POST', '/counters', { body: over });
      expect(refusal).toMatchObject({ ok: false, reason: 'refused', failure: { code: 'too_large', retryable: false } });
      // 16,380 two-byte letters and a string of 8 bytes of JSON around them: 32,768 bytes, then one letter more.
      const wide = { n: 'é'.repeat((32_768 - 8) / 2) };
      expect((await apiOf(local).request('POST', '/counters', { body: wide })).ok).toBe(true);
      const wider = { n: `${'é'.repeat((32_768 - 8) / 2)}é` };
      expect(await apiOf(local).request('POST', '/counters', { body: wider })).toMatchObject({ ok: false });
      expect(client.apiCall.mock.calls).toHaveLength(2);
    });

    it('refuses a body that is no JSON, bad_request, nothing sent: not an exception', async () => {
      const { client, local } = host();
      const loop: Record<string, unknown> = {};
      loop['self'] = loop;
      for (const body of [loop, 1n, () => 1, Symbol('s')]) {
        expect(await apiOf(local).request('POST', '/counters', { body })).toMatchObject({
          ok: false,
          reason: 'refused',
          failure: { code: 'bad_request' },
        });
      }
      expect(client.apiCall.mock.calls).toEqual([]);
    });

    it('resolves cancelled, never an exception, when its signal aborts: before it starts, or while it waits', async () => {
      const { client, local } = host();
      const before = new AbortController();
      before.abort();
      expect(await apiOf(local).request('GET', '/counters/c1', { signal: before.signal })).toEqual({
        ok: false,
        reason: 'refused',
        detail: 'cancelled',
      });
      expect(client.apiCall.mock.calls).toEqual([]);
      const during = new AbortController();
      client.apiCall.mockImplementationOnce((_method, _path, options) => {
        during.abort();
        expect(options?.signal).toBe(during.signal);
        return Promise.resolve('aborted');
      });
      expect(await apiOf(local).request('GET', '/counters/c1', { signal: during.signal })).toEqual({
        ok: false,
        reason: 'refused',
        detail: 'cancelled',
      });
      expect(client.report.mock.calls).toEqual([]);
    });
  });
});

describe('LocalHost, contract 1.5: host.api.stream (chat step 9; R36, R41)', () => {
  const API = '/v1/apps/image-generation/api';
  /** What the daemon answers a stream with before it is one: each status a refusal of design 5.11's form can have. */
  const REFUSALS = [400, 403, 404, 409, 413, 429, 500, 502, 503, 504];
  type Position = { readonly at: string; readonly event: unknown } | { readonly at: string; readonly reset: true };
  type Failure = ReturnType<typeof failureOf>;

  /** A host with a stream the test can follow: what it was handed, how it ended, and the connections it asks for. */
  function streaming() {
    const h = host();
    const api = present(h.local.api, 'the host’s api');
    const seen: Position[] = [];
    const ended: Failure[] = [];
    const lives: LiveStream[] = [];
    /** Queues one connection the stream will find open when it asks for it. */
    const connection = (): LiveStream => {
      const next = new LiveStream();
      lives.push(next);
      h.client.streams.push(next.script);
      return next;
    };
    const open = (
      path: string,
      options: Parameters<typeof api.stream>[1] = {},
      onEvent: (event: Position) => void = (event) => seen.push(event),
    ): (() => void) => api.stream(path, options, onEvent, (failure) => ended.push(failure));
    /** The timers still waiting: those set and neither run nor let go. */
    const waiting = (): number[] =>
      h.timers.flatMap((timer, at) => (timer.ran === true || h.cleared.includes(at + 1) ? [] : [timer.ms]));
    return { ...h, api, seen, ended, lives, connection, open, waiting };
  }

  /** Runs the timer the host set, as the page's clock would. */
  const fire = (s: ReturnType<typeof streaming>, at: number): void => {
    const timer = present(s.timers[at], `timer ${String(at)}`);
    timer.ran = true;
    timer.handler();
  };

  it('opens GET <the API>/<path>?<query> with the position as last-event-id, and no header when it has none', async () => {
    const s = streaming();
    const first = s.connection();
    const second = s.connection();
    s.open('/changes', { query: { limit: '5' }, after: 'p0' });
    await until(() => {
      expect(first.call).toBeDefined();
    });
    expect([first.call?.path, first.call?.init, first.call?.answers]).toEqual([
      `${API}/changes?limit=5`,
      { method: 'GET', headers: { 'last-event-id': 'p0' } },
      REFUSALS,
    ]);
    expect(first.call?.signal).toBeInstanceOf(AbortSignal);
    s.open('/changes');
    await until(() => {
      expect(second.call).toBeDefined();
    });
    expect([second.call?.path, second.call?.init]).toEqual([`${API}/changes`, { method: 'GET' }]);
  });

  it('hands over each event and each reset at its position, once, in order, and the event may be null', async () => {
    const s = streaming();
    const live = s.connection();
    s.open('/changes');
    await until(() => {
      expect(live.call).toBeDefined();
    });
    live.emit({ type: 'event', at: 'p1', event: { n: 1 } });
    live.emit({ type: 'reset', at: 'p2' });
    live.emit({ type: 'event', at: 'p3', event: null });
    expect(s.seen).toStrictEqual([
      { at: 'p1', event: { n: 1 } },
      { at: 'p2', reset: true },
      { at: 'p3', event: null },
    ]);
    expect(s.ended).toEqual([]);
  });

  it('connects again after an end with no failure, a dropped connection and a cut, with the last position handed over, none twice or skipped', async () => {
    const s = streaming();
    const first = s.connection();
    const second = s.connection();
    const third = s.connection();
    const fourth = s.connection();
    s.open('/changes', { after: 'p0' });
    await until(() => {
      expect(first.call).toBeDefined();
    });
    first.emit({ type: 'event', at: 'p1', event: 1 });
    first.emit({ type: 'event', at: 'p2', event: 2 });
    first.emit({ type: 'end' });
    // It waits as the watch does, and only then asks again.
    await until(() => {
      expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
    });
    expect(second.call).toBeUndefined();
    fire(s, 0);
    await until(() => {
      expect(second.call).toBeDefined();
    });
    expect(second.call?.init).toEqual({ method: 'GET', headers: { 'last-event-id': 'p2' } });
    second.emit({ type: 'reset', at: 'p3' });
    second.end('ended');
    await until(() => {
      expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
    });
    fire(s, 1);
    await until(() => {
      expect(third.call).toBeDefined();
    });
    expect(third.call?.init).toEqual({ method: 'GET', headers: { 'last-event-id': 'p3' } });
    third.emit({ type: 'event', at: 'p4', event: 4 });
    third.throw(new PortalFailure('report', '✗ stream_cut: x\n', 'stream_cut', API));
    await until(() => {
      expect(s.client.report.mock.calls).toEqual([['stream_cut', API]]);
      expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
    });
    fire(s, 2);
    await until(() => {
      expect(fourth.call).toBeDefined();
    });
    expect(fourth.call?.init).toEqual({ method: 'GET', headers: { 'last-event-id': 'p4' } });
    expect(s.seen).toEqual([
      { at: 'p1', event: 1 },
      { at: 'p2', event: 2 },
      { at: 'p3', reset: true },
      { at: 'p4', event: 4 },
    ]);
    expect(s.ended).toEqual([]);
  });

  it('waits at least the failure’s retryAfterMs, from its last frame or from its refusal, and the watch’s wait when that is longer', async () => {
    const s = streaming();
    const first = s.connection();
    const second = s.connection();
    const third = s.connection();
    s.connection();
    s.open('/changes');
    await until(() => {
      expect(first.call).toBeDefined();
    });
    first.emit({ type: 'end', failure: failureOf('busy', true, 5_000) });
    await until(() => {
      expect(s.waiting()).toEqual([5_000]);
    });
    fire(s, 0);
    await until(() => {
      expect(second.call).toBeDefined();
    });
    second.emit({ type: 'end', failure: failureOf('busy', true, 100) });
    await until(() => {
      expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
    });
    fire(s, 1);
    await until(() => {
      expect(third.call).toBeDefined();
    });
    third.end({ status: 429, text: JSON.stringify(failureOf('busy', true, 7_000)) });
    await until(() => {
      expect(s.waiting()).toEqual([7_000]);
    });
    expect(s.ended).toEqual([]);
  });

  it('stops for good on a failure that is not retryable, at the end frame or before the stream: onEnd once, no timer, no new connection', async () => {
    const s = streaming();
    const first = s.connection();
    s.open('/changes');
    await until(() => {
      expect(first.call).toBeDefined();
    });
    first.emit({ type: 'event', at: 'p1', event: 1 });
    first.emit({ type: 'end', failure: { ...failureOf('api_failed', false), extra: 'not passed on' } });
    await until(() => {
      expect(s.ended).toEqual([failureOf('api_failed', false)]);
    });
    expect([s.timers, s.client.streamCalls.length]).toEqual([[], 1]);
    const refused = streaming();
    const only = refused.connection();
    refused.open('/changes');
    await until(() => {
      expect(only.call).toBeDefined();
    });
    only.end({ status: 409, text: JSON.stringify(failureOf('not_running', false)) });
    await until(() => {
      expect(refused.ended).toEqual([failureOf('not_running', false)]);
    });
    expect([refused.timers, refused.client.streamCalls.length]).toEqual([[], 1]);
  });

  it('tries again after a refusal before the stream that is retryable, with no position it was not given', async () => {
    const s = streaming();
    const first = s.connection();
    const second = s.connection();
    s.open('/changes');
    await until(() => {
      expect(first.call).toBeDefined();
    });
    first.end({ status: 503, text: JSON.stringify(failureOf('agent_left', true)) });
    await until(() => {
      expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
    });
    fire(s, 0);
    await until(() => {
      expect(second.call).toBeDefined();
    });
    expect(second.call?.init).toEqual({ method: 'GET' });
  });

  it('stops for good, asking to be opened again, when its key ended: the failure unauthenticated, in the daemon’s line', async () => {
    const s = streaming();
    s.client.streams.push(() => Promise.reject(new PortalFailure('unauthorized', '✗ run asha --app again\n')));
    s.open('/changes');
    await until(() => {
      expect(s.ended).toEqual([{ code: 'unauthenticated', message: '✗ run asha --app again', retryable: false }]);
    });
    expect([s.timers, s.client.streamCalls.length, s.client.report.mock.calls]).toEqual([[], 1, []]);
  });

  it('stops for good, reporting it, on a status the daemon does not answer a stream with or an answer that is no failure', async () => {
    const s = streaming();
    s.client.streams.push(() =>
      Promise.reject(
        new PortalFailure('report', `✗ bad_status: ${API} answered HTTP 431\n`, 'bad_status', `${API} 431`),
      ),
    );
    s.open('/changes');
    await until(() => {
      expect(s.ended).toEqual([
        { code: 'api_failed', message: `✗ bad_status: ${API} answered HTTP 431`, retryable: false },
      ]);
    });
    expect(s.client.report.mock.calls).toEqual([['bad_status', `${API} 431`]]);
    const garbage = streaming();
    garbage.client.streams.push(() => Promise.resolve({ status: 404, text: 'not a failure' }));
    garbage.open('/changes');
    await until(() => {
      expect(garbage.ended).toEqual([
        {
          code: 'api_failed',
          message: 'the daemon answered the stream with HTTP 404 and no failure',
          retryable: false,
        },
      ]);
    });
    expect([garbage.client.report.mock.calls, garbage.timers]).toEqual([[['bad_status', `${API} 404`]], []]);
  });

  describe('what a container can make it do (fix round 1; R43, R44)', () => {
    const answered = (status: number, body: unknown, marked = false): ApiAnswer => ({ marked, status, body });
    const apiOf = (local: LocalHost): NonNullable<LocalHost['api']> => present(local.api, 'the host’s api');

    it.each([
      ['1e300', 1e300, 60_000],
      ['2^31', 2 ** 31, 60_000],
      ['60,001', 60_001, 60_000],
      ['60,000', 60_000, 60_000],
      ['59,999', 59_999, 59_999],
    ])(
      'waits a minute at most, whatever retryAfterMs of %s the failure holds, from its last frame and from its refusal',
      async (_name, given, wait) => {
        const s = streaming();
        const first = s.connection();
        const second = s.connection();
        s.open('/changes');
        await until(() => {
          expect(first.call).toBeDefined();
        });
        first.emit({ type: 'end', failure: failureOf('busy', true, given) });
        await until(() => {
          expect(s.waiting()).toEqual([wait]);
        });
        fire(s, 0);
        await until(() => {
          expect(second.call).toBeDefined();
        });
        second.end({ status: 429, text: JSON.stringify(failureOf('busy', true, given)) });
        await until(() => {
          expect(s.waiting()).toEqual([wait]);
        });
        expect(s.ended).toEqual([]);
      },
    );

    it('gives the page a failure with no wait beyond a minute, on any call', async () => {
      const { client, local } = host();
      client.apiCall.mockResolvedValueOnce(answered(429, failureOf('busy', true, 1e300), true));
      expect(await apiOf(local).request('GET', '/counters/c1')).toMatchObject({
        ok: false,
        failure: { code: 'busy', retryAfterMs: 60_000 },
      });
    });

    it('takes an end frame of unauthenticated as a dropped connection: it asks again after the usual wait, and the marked 401 decides', async () => {
      const s = streaming();
      const first = s.connection();
      s.open('/changes');
      await until(() => {
        expect(first.call).toBeDefined();
      });
      first.emit({ type: 'end', failure: failureOf('unauthenticated', false) });
      await until(() => {
        expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
      });
      expect(s.ended).toEqual([]);
      s.client.streams.push(() => Promise.reject(new PortalFailure('unauthorized', '✗ run asha --app again\n')));
      fire(s, 0);
      await until(() => {
        expect(s.ended).toEqual([{ code: 'unauthenticated', message: '✗ run asha --app again', retryable: false }]);
      });
      expect([s.waiting(), s.client.streamCalls.length, s.client.report.mock.calls]).toEqual([[], 2, []]);
    });

    it('does not let an end frame of unauthenticated that says retryable or a long wait change the usual wait', async () => {
      const s = streaming();
      const first = s.connection();
      s.open('/changes');
      await until(() => {
        expect(first.call).toBeDefined();
      });
      first.emit({ type: 'end', failure: failureOf('unauthenticated', true, 30_000) });
      await until(() => {
        expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
      });
      expect(s.ended).toEqual([]);
    });

    it('never calls onEvent for a frame that comes in the same chunk as the close', async () => {
      const s = streaming();
      const first = s.connection();
      const close = s.open('/changes');
      await until(() => {
        expect(first.call).toBeDefined();
      });
      first.emit({ type: 'event', at: 'p1', event: 1 });
      close();
      // The rest of the chunk the page's close came in the middle of: told to stop, and the page hears nothing of it.
      expect(first.emit({ type: 'event', at: 'p2', event: 2 })).toBe(true);
      expect(first.emit({ type: 'reset', at: 'p3' })).toBe(true);
      expect(first.emit({ type: 'end', failure: failureOf('forbidden', false) })).toBe(true);
      expect(s.seen).toEqual([{ at: 'p1', event: 1 }]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([s.ended, s.timers, s.client.streamCalls.length]).toEqual([[], [], 1]);
    });

    it('ends the stream api_failed, not retryable, at a protocol error in it, and never asks again: reported by its path and the kind of error, no unhandled rejection (R122)', async () => {
      const s = streaming();
      const first = s.connection();
      s.connection();
      const unhandled: unknown[] = [];
      const saved = process.listeners('unhandledRejection');
      process.removeAllListeners('unhandledRejection');
      process.on('unhandledRejection', (reason) => unhandled.push(reason));
      try {
        s.open('/changes', { after: 'p0' });
        await until(() => {
          expect(first.call).toBeDefined();
        });
        first.emit({ type: 'event', at: 'p1', event: 1 });
        first.throw(new SseProtocolError('an unexpected line in the daemon’s event stream: a secret line'));
        await until(() => {
          expect(s.ended).toHaveLength(1);
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
      } finally {
        process.removeAllListeners('unhandledRejection');
        saved.forEach((listener) => process.on('unhandledRejection', listener));
      }
      expect(unhandled).toEqual([]);
      // Told once, in words that hold no line of the stream; nothing waits and nothing is asked again.
      expect(s.ended).toEqual([
        {
          code: 'api_failed',
          message: 'the stream held a line this page cannot read (SseProtocolError)',
          retryable: false,
        },
      ]);
      expect([s.client.streamCalls.length, s.timers]).toEqual([1, []]);
      // What is reported is the path and the kind of error, never the line the daemon sent.
      expect(s.client.report.mock.calls).toEqual([['stream_cut', `${API} SseProtocolError`]]);
    });

    it('still surfaces a defect that is not the page’s: nothing left, and the page is told it ended, api_failed, once', async () => {
      const s = streaming();
      const live = s.connection();
      s.connection();
      const unhandled: unknown[] = [];
      const saved = process.listeners('unhandledRejection');
      process.removeAllListeners('unhandledRejection');
      process.on('unhandledRejection', (reason) => unhandled.push(reason));
      try {
        s.open('/changes');
        await until(() => {
          expect(live.call).toBeDefined();
        });
        live.throw(new RangeError('a defect of the client’s own'));
        await until(() => {
          expect(unhandled).toHaveLength(1);
        });
      } finally {
        process.removeAllListeners('unhandledRejection');
        saved.forEach((listener) => process.on('unhandledRejection', listener));
      }
      expect(unhandled[0]).toBeInstanceOf(RangeError);
      expect(s.ended).toEqual([
        { code: 'api_failed', message: 'the stream ended on a defect (RangeError)', retryable: false },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([s.client.streamCalls.length, s.timers]).toEqual([1, []]);
    });

    it('refuses an address over 8,192 bytes before anything is sent, as too_large, and takes exactly 8,192', async () => {
      const room = 8_192 - API.length;
      const exactly = `/${'a'.repeat(room - 1)}`;
      const over = `/${'a'.repeat(room)}`;
      const { client, local } = host();
      client.apiCall.mockResolvedValue(answered(200, null));
      expect(await apiOf(local).request('GET', exactly)).toEqual({ ok: true, status: 200, body: null });
      expect(await apiOf(local).request('GET', over)).toMatchObject({
        ok: false,
        reason: 'refused',
        failure: { code: 'too_large', retryable: false },
      });
      // The query counts, as it is encoded.
      expect(await apiOf(local).request('GET', '/a', { query: { q: 'é'.repeat(room) } })).toMatchObject({
        ok: false,
        failure: { code: 'too_large' },
      });
      expect(client.apiCall.mock.calls).toHaveLength(1);
      expect(JSON.stringify(await apiOf(local).request('GET', over))).not.toContain('aaaa');
      const s = streaming();
      const live = s.connection();
      s.open(exactly);
      await until(() => {
        expect(live.call).toBeDefined();
      });
      const refused = streaming();
      refused.open(over);
      await until(() => {
        expect(refused.ended).toHaveLength(1);
      });
      expect(refused.ended[0]).toMatchObject({ code: 'too_large', retryable: false });
      expect([refused.client.streamCalls, refused.timers]).toEqual([[], []]);
    });

    it.each([
      ['a path that is a number', 7],
      ['a path that is undefined', undefined],
      ['a path that is null', null],
      ['a path that is an object', { toString: () => '/a' }],
    ])('refuses %s as bad_request, for a call and for a stream, and throws nothing', async (_name, path) => {
      const { client, local } = host();
      const api = apiOf(local);
      expect(await api.request('GET', path as never)).toMatchObject({
        ok: false,
        reason: 'refused',
        failure: { code: 'bad_request', retryable: false },
      });
      expect(client.apiCall.mock.calls).toEqual([]);
      const s = streaming();
      s.open(path as never);
      expect(s.ended).toEqual([]);
      await until(() => {
        expect(s.ended).toHaveLength(1);
      });
      expect(s.ended[0]).toMatchObject({ code: 'bad_request', retryable: false });
      expect(s.client.streamCalls).toEqual([]);
    });

    it.each([['TRACE'], ['get'], [''], ['PUT'], ['CONNECT']])(
      'refuses the method %s as bad_request, nothing sent',
      async (method) => {
        const { client, local } = host();
        expect(await apiOf(local).request(method as never, '/counters')).toMatchObject({
          ok: false,
          reason: 'refused',
          failure: { code: 'bad_request', retryable: false },
        });
        expect(client.apiCall.mock.calls).toEqual([]);
      },
    );
  });

  describe('closing it', () => {
    it('during the wait lets the timer go, calls no onEnd, and asks for nothing when the timer’s handler is run anyway', async () => {
      const s = streaming();
      const first = s.connection();
      const close = s.open('/changes');
      await until(() => {
        expect(first.call).toBeDefined();
      });
      first.emit({ type: 'end' });
      await until(() => {
        expect(s.waiting()).toEqual([WATCH_RETRY_MS]);
      });
      close();
      expect([s.waiting(), s.cleared]).toEqual([[], [1]]);
      fire(s, 0);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([s.client.streamCalls.length, s.ended, s.waiting()]).toEqual([1, [], []]);
    });

    it('during a read aborts the request at once, calls no onEnd and leaves no timer, nor asks again', async () => {
      const s = streaming();
      const first = s.connection();
      const close = s.open('/changes');
      await until(() => {
        expect(first.call).toBeDefined();
      });
      close();
      expect(first.call?.signal?.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([s.client.streamCalls.length, s.ended, s.timers, s.cleared]).toEqual([1, [], [], []]);
      // Closing again is no more than closing once.
      close();
      expect([s.ended, s.timers]).toEqual([[], []]);
    });

    it('while a failure is being reported sets no timer once the report is done, and asks for nothing', async () => {
      const s = streaming();
      const first = s.connection();
      s.connection();
      let release: () => void = () => undefined;
      s.client.report.mockImplementationOnce(
        () =>
          new Promise<'reported'>((resolve) => {
            release = () => {
              resolve('reported');
            };
          }),
      );
      const close = s.open('/changes');
      await until(() => {
        expect(first.call).toBeDefined();
      });
      first.throw(new PortalFailure('report', '✗ stream_cut: x\n', 'stream_cut', API));
      await until(() => {
        expect(s.client.report.mock.calls).toEqual([['stream_cut', API]]);
      });
      close();
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([s.client.streamCalls.length, s.ended, s.timers]).toEqual([1, [], []]);
    });

    it('while the daemon’s refusal with no failure is being reported sets no timer and calls no onEnd once closed', async () => {
      const s = streaming();
      const first = s.connection();
      let release: () => void = () => undefined;
      s.client.report.mockImplementationOnce(
        () =>
          new Promise<'reported'>((resolve) => {
            release = () => {
              resolve('reported');
            };
          }),
      );
      const close = s.open('/changes');
      await until(() => {
        expect(first.call).toBeDefined();
      });
      first.end({ status: 404, text: 'not json' });
      await until(() => {
        expect(s.client.report.mock.calls).toHaveLength(1);
      });
      close();
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([s.client.streamCalls.length, s.ended, s.timers]).toEqual([1, [], []]);
    });

    it('inside onEvent ends the stream there: the request aborted, no timer, no onEnd, no new connection', async () => {
      const s = streaming();
      const first = s.connection();
      s.connection();
      const closer: { close?: () => void } = {};
      closer.close = s.open('/changes', {}, (event) => {
        s.seen.push(event);
        closer.close?.();
      });
      await until(() => {
        expect(first.call).toBeDefined();
      });
      expect(first.emit({ type: 'event', at: 'p1', event: 1 })).toBe(true);
      expect(first.call?.signal?.aborted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([s.seen, s.client.streamCalls.length, s.ended, s.timers]).toEqual([[{ at: 'p1', event: 1 }], 1, [], []]);
    });

    it('by the signal it was given, during a read and during a wait, as by the function; an aborted signal opens nothing', async () => {
      const read = streaming();
      const reading = read.connection();
      const during = new AbortController();
      read.open('/changes', { signal: during.signal });
      await until(() => {
        expect(reading.call).toBeDefined();
      });
      during.abort();
      expect([reading.call?.signal?.aborted, read.ended]).toEqual([true, []]);
      const wait = streaming();
      const waiting = wait.connection();
      const later = new AbortController();
      wait.open('/changes', { signal: later.signal });
      await until(() => {
        expect(waiting.call).toBeDefined();
      });
      waiting.end('ended');
      await until(() => {
        expect(wait.waiting()).toEqual([WATCH_RETRY_MS]);
      });
      later.abort();
      expect([wait.waiting(), wait.cleared, wait.ended]).toEqual([[], [1], []]);
      const aborted = streaming();
      const before = new AbortController();
      before.abort();
      aborted.open('/changes', { signal: before.signal });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect([aborted.client.streamCalls, aborted.ended, aborted.timers]).toEqual([[], [], []]);
    });
  });

  it('ends it at once and loudly when onEvent throws: nothing left, no onEnd, and the throw is an unhandled rejection as the watch’s is', async () => {
    const s = streaming();
    const live = s.connection();
    s.connection();
    const unhandled: unknown[] = [];
    const saved = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    process.on('unhandledRejection', (reason) => unhandled.push(reason));
    try {
      s.open('/changes', {}, (event) => {
        s.seen.push(event);
        throw new RangeError('the page’s own bug');
      });
      await until(() => {
        expect(live.call).toBeDefined();
      });
      live.emit({ type: 'event', at: 'p1', event: 1 });
      await until(() => {
        expect(unhandled).toHaveLength(1);
      });
    } finally {
      process.removeAllListeners('unhandledRejection');
      saved.forEach((listener) => process.on('unhandledRejection', listener));
    }
    expect(unhandled[0]).toBeInstanceOf(RangeError);
    expect(live.call?.signal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([s.seen, s.client.streamCalls.length, s.ended, s.timers]).toEqual([[{ at: 'p1', event: 1 }], 1, [], []]);
  });

  it('asks no more once onEvent closed it in the call of its second event: the position is the one of an event it returned from', async () => {
    const s = streaming();
    const first = s.connection();
    s.connection();
    let calls = 0;
    const closer: { close?: () => void } = {};
    closer.close = s.open('/changes', {}, (event) => {
      s.seen.push(event);
      calls += 1;
      if (calls === 2) closer.close?.();
    });
    await until(() => {
      expect(first.call).toBeDefined();
    });
    first.emit({ type: 'event', at: 'p1', event: 1 });
    first.emit({ type: 'event', at: 'p2', event: 2 });
    expect(s.seen.map((event) => event.at)).toEqual(['p1', 'p2']);
    expect([s.waiting(), s.client.streamCalls.length]).toEqual([[], 1]);
  });

  it('refuses in the page, before any request, a path that leaves the API, a query that is no query, and a position that is none: onEnd bad_request, once, after it returns', async () => {
    for (const [path, options] of [
      ['/changes/../run', {}],
      ['https://evil.example/x', {}],
      ['/changes?x=1', {}],
      ['/changes', { after: '' }],
      ['/changes', { after: 'p'.repeat(129) }],
      ['/changes', { after: 'café' }],
    ] as const) {
      const s = streaming();
      s.open(path, options);
      // `onEnd` is not called before `stream` has returned the function that closes it.
      expect(s.ended).toEqual([]);
      await until(() => {
        expect(s.ended).toHaveLength(1);
      });
      expect(s.ended[0]).toMatchObject({ code: 'bad_request', retryable: false });
      expect(JSON.stringify(s.ended)).not.toContain('evil.example');
      expect([s.client.streamCalls, s.timers]).toEqual([[], []]);
    }
    const closed = streaming();
    closed.open('/changes/../run')();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed.ended).toEqual([]);
  });

  it('is kept by the page without an onEnd: a stream that stops for good then stops silently', async () => {
    const s = streaming();
    const live = s.connection();
    present(s.local.api, 'api').stream('/changes', {}, (event) => s.seen.push(event));
    await until(() => {
      expect(live.call).toBeDefined();
    });
    live.emit({ type: 'end', failure: failureOf('forbidden', false) });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([s.seen, s.timers, s.client.streamCalls.length]).toEqual([[], [], 1]);
  });

  it('reads two streams at once, each with its own position and its own end', async () => {
    const s = streaming();
    const a = s.connection();
    const b = s.connection();
    const aSeen: Position[] = [];
    const bSeen: Position[] = [];
    s.open('/changes', {}, (event) => aSeen.push(event));
    s.open('/other', {}, (event) => bSeen.push(event));
    await until(() => {
      expect(a.call).toBeDefined();
      expect(b.call).toBeDefined();
    });
    a.emit({ type: 'event', at: 'a1', event: 'a' });
    b.emit({ type: 'event', at: 'b1', event: 'b' });
    expect([aSeen, bSeen]).toEqual([[{ at: 'a1', event: 'a' }], [{ at: 'b1', event: 'b' }]]);
  });
});

// chat step 10, fix round 1 (R56): a page whose stream dropped sends its prompt again under the same key while the team
// is still starting, longer than the stream's idle bound. The daemon answers a repeat of a held key with its head at
// once and its heartbeats (tests/unit/apps-held-route.test.ts), so the page's client, which gives up on a stream that says
// nothing for STREAM_IDLE_MS, keeps it: the real client over a stubbed fetch, the repeat shows the steps it was given and
// ends posted, one message is posted by the daemon, and no report is filed.
describe('LocalHost.say with start: true, sent again with its key after its stream dropped (chat step 10, R56)', () => {
  const STAYING: Leaving = { stayed: () => Promise.resolve(undefined) };
  const HEARTBEAT_MS = 10_000;
  const LONG_START_MS = STREAM_IDLE_MS + 10_000;
  const encoder = new TextEncoder();
  const frame = (event: { readonly type: string } & Record<string, unknown>): Uint8Array =>
    encoder.encode(sseEvent(event));

  it('shows the steps of the start it follows, past one idle bound, and ends posted with nothing reported', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const requests: string[] = [];
      const daemon = { posted: 0, repeat: undefined as ReadableStreamDefaultController<Uint8Array> | undefined };
      const stub = ((input: string | URL | Request, init?: RequestInit) => {
        const path = input instanceof Request ? input.url : String(input);
        requests.push(`${init?.method ?? 'GET'} ${path}`);
        const first = requests.filter((each) => each === `POST ${Routes.conversations}`).length === 1;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(frame({ type: 'start', event: { type: 'member', name: 'director', recipe: 'r' } }));
            // The first page's stream is cut after its first step; the repeat's is held open by the daemon.
            if (first) controller.close();
            else daemon.repeat = controller;
            // As the browser's does when the client gives up on the request.
            init?.signal?.addEventListener('abort', () => {
              if (!first) controller.error(new DOMException('The operation was aborted.', 'AbortError'));
            });
          },
        });
        return Promise.resolve(new Response(body, { status: 200 }));
      }) as typeof fetch;
      vi.stubGlobal('fetch', stub);
      const local = new LocalHost({
        client: new DaemonClient({ credential: 'credential-for-the-test', leaving: STAYING }),
        app: 'image-generation',
        user: 'user-1',
        capabilities: CAPABILITIES,
        serverMinor: CONTRACT.minor,
        objectUrl: () => 'blob:shown',
        saveBlob: () => undefined,
        setTimeout: (handler, ms) => setTimeout(handler, ms),
        clearTimeout: (timer) => {
          clearTimeout(timer as ReturnType<typeof setTimeout>);
        },
      });
      const options = { start: true, key: 'send-7' } as const;
      const steps: unknown[] = [];
      const dropped = await local.say('a blue mug', undefined, options);
      expect(dropped).toMatchObject({ ok: false, reason: 'failed' });
      const sending = local.say('a blue mug', undefined, {
        ...options,
        onStart: (step) => steps.push(step),
      });
      const outcome = { value: undefined as unknown };
      void sending.then((value) => {
        outcome.value = value;
      });
      await vi.advanceTimersByTimeAsync(0);
      const live = present(daemon.repeat, 'the repeat’s stream');
      // Heartbeats every 10 s, a step now and then, for longer than the idle bound; the start is then up and the prompt posted.
      for (let at = HEARTBEAT_MS; at <= LONG_START_MS; at += HEARTBEAT_MS) {
        live.enqueue(encoder.encode(SSE_HEARTBEAT));
        if (at === 2 * HEARTBEAT_MS)
          live.enqueue(frame({ type: 'start', event: { type: 'phase', phase: 'container_runtime', detail: 'x' } }));
        await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
        expect(outcome.value).toBeUndefined();
      }
      daemon.posted += 1;
      live.enqueue(frame({ type: 'posted', message: {}, working: [] }));
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome.value).toEqual({ ok: true });
      expect(steps).toEqual([{ member: 'director', phase: 'container_runtime' }]);
      expect(daemon.posted).toBe(1);
      expect(requests).toEqual([`POST ${Routes.conversations}`, `POST ${Routes.conversations}`]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe('LocalHost: a refused sign-in is told as one on every call, not as a failure that a repeat could mend (chat part 3, T17 fix round 1)', () => {
  const LINE = '✗ run asha --app again';
  const ended = (): PortalFailure => new PortalFailure('unauthorized', `${LINE}\n`);
  const SIGNED_OUT = {
    ok: false,
    reason: 'failed',
    detail: LINE,
    failure: { code: 'unauthenticated', message: LINE, retryable: false },
  };
  const calls: readonly [string, (client: FakeDaemonClient) => void, (local: LocalHost) => Promise<unknown>][] = [
    [
      'say() with start: true',
      (client) => client.streams.push(() => Promise.reject(ended())),
      (local) => local.say('hello', undefined, { start: true, key: 'send-7' }),
    ],
    [
      'say() that reads the run first',
      (client) => client.json.mockRejectedValueOnce(ended()),
      (local) => local.say('hello'),
    ],
    [
      'say() whose stream the key ended in the middle of',
      (client) => client.streams.push(() => Promise.reject(ended())),
      (local) => local.say('hello', undefined, { thread: 'chat-1', key: 'send-8' }),
    ],
    ['run()', (client) => client.json.mockRejectedValueOnce(ended()), (local) => local.run()],
    ['launch()', (client) => client.streams.push(() => Promise.reject(ended())), (local) => local.launch()],
    ['stop()', (client) => client.streams.push(() => Promise.reject(ended())), (local) => local.stop()],
    [
      'agree()',
      (client) => client.json.mockRejectedValueOnce(ended()),
      (local) => local.agree({ licences: [], notices: [], token: OFFER }),
    ],
    [
      'save()',
      (client) => client.download.mockRejectedValueOnce(ended()),
      (local) => local.save({ id: 'f9', name: 'b9.png', size: 10, sha256: 'a'.repeat(64) }),
    ],
  ];

  it.each(calls)(
    '%s gives the failure unauthenticated, in the daemon’s line, and reports nothing',
    async (_name, arrange, call) => {
      const { client, local } = host();
      client.answers.set(RUN_PATH, { body: { run: RUN, history: [] } });
      arrange(client);
      expect(await call(local)).toEqual(SIGNED_OUT);
      expect(client.report.mock.calls).toEqual([]);
    },
  );

  it('still gives a request that could not be sent or timed out as a plain failure, reported, with no code', async () => {
    const { client, local } = host();
    client.streams.push(() =>
      Promise.reject(new PortalFailure('report', '✗ timeout: x\n', 'timeout', '/v1/conversations')),
    );
    const refusal = await local.say('hello', undefined, { start: true, key: 'send-9' });
    expect(refusal).toEqual({ ok: false, reason: 'timeout', detail: '✗ timeout: x' });
    expect(client.report.mock.calls).toEqual([['timeout', '/v1/conversations']]);
  });
});
