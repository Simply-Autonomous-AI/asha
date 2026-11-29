// Cloud Connect 3's channel relay against a fake daemon that records each request (the web plan
// cloud-connect-live-channels.md; R2, R3, R5, R8–R14, R27, R29–R33, R37; A1, A3–A6, A13, A14).

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  CONTROL_ROUTES,
  LoopbackControl,
  type ControlApi,
  type PostEnd,
  type SayBody,
} from '../../src/daemon/cloud/channel-control.js';
import { ChannelRelay, MAX_STREAMS, QUIET_MS, type FilesHook } from '../../src/daemon/cloud/channel-relay.js';
import { Uploader } from '../../src/daemon/cloud/artifacts.js';
import { FILES_AGREEMENT_NUMBER } from '../../src/daemon/cloud/artifacts-settings.js';
import type { UploadRequest } from '../../src/daemon/cloud/artifacts-cloud.js';
import { readFile } from 'node:fs/promises';
import {
  AGREEMENT_NUMBER,
  ChannelFiles,
  agreementText,
  channelHistory,
  HISTORY_TAIL_BYTES,
  sayUserProblem,
  type ChannelSettings,
} from '../../src/daemon/cloud/channel-settings.js';
import { RelayFileCorrupt } from '../../src/daemon/cloud/relay-settings.js';
import { TranscriptFolder, nodeTranscriptFiles } from '../../src/daemon/transcripts/index.js';
import type { ActionFrame, ChannelAction } from '../../src/daemon/cloud/channel-frames.js';
import type { HostFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { Grant } from '../../src/daemon/cloud/relay-api.js';
import { uploadWho, type Role } from '../../src/daemon/cloud/channel-content.js';
import type { AgentSummary, ConversationEvent, WatchEvent } from '../../src/shared/protocol.js';
import { sseEvent } from '../../src/shared/sse.js';
import { RecordingLogger } from '../helpers/fakes.js';

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    this.seq += 1;
    const timer = { at: this.at + ms, run, cancelled: false, seq: this.seq };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    const due = this.timers
      .filter((each) => !each.cancelled && each.at <= until)
      .sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
    if (due === undefined) {
      this.at = until;
      await settle();
      return;
    }
    this.timers = this.timers.filter((each) => each !== due);
    this.at = due.at;
    due.run();
    await settle();
    await this.advance(until - this.at);
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

// A made-up secret: the redaction under test matches this exact text, whatever its shape, so it is plain and low in
// entropy (3.1 bits a character) rather than a key-like string, which a secret scanner would report as a leaked key.
const SECRET = 'fake-secret-fake-secret-0';
const OTHER = 'c0123456789abcdef0123456789abcde';

/** A fake daemon: its agents, its watch streams and every request it was sent, in order. */
class FakeDaemon implements ControlApi {
  agents: AgentSummary[] = [
    { handle: 'hewo-1', channel: 'chat', recipe: 'hello-world', image: 'i' },
    { handle: 'bot-1', channel: 'work', recipe: 'coder', image: 'i' },
  ];
  busy = new Set<string>(['hewo-1']);
  readonly requests: string[] = [];
  readonly bodies: SayBody[] = [];
  readonly watches = new Map<string, { onEvent: (event: WatchEvent) => void; open: boolean }>();
  readonly posts: { onEvent: (event: ConversationEvent) => void; onEnd: (end: PostEnd) => void; open: boolean }[] = [];
  stopAnswer: { ok: true } | { ok: false; detail: string } = { ok: true };

  health(): Promise<readonly AgentSummary[]> {
    this.requests.push('health');
    return Promise.resolve(this.agents);
  }

  working(channel: string): Promise<ReadonlySet<string>> {
    this.requests.push(`telemetry ${channel}`);
    return Promise.resolve(this.busy);
  }

  watch(channel: string, onEvent: (event: WatchEvent) => void): () => void {
    this.requests.push(`watch ${channel}`);
    const held = { onEvent, open: true };
    this.watches.set(channel, held);
    return () => {
      held.open = false;
      this.requests.push(`unwatch ${channel}`);
    };
  }

  post(body: SayBody, onEvent: (event: ConversationEvent) => void, onEnd: (end: PostEnd) => void): () => void {
    this.requests.push('post');
    this.bodies.push(body);
    const held = { onEvent, onEnd, open: true };
    this.posts.push(held);
    return () => {
      held.open = false;
    };
  }

  stop(channel: string): Promise<{ ok: true } | { ok: false; detail: string }> {
    this.requests.push(`stop ${channel}`);
    return Promise.resolve(this.stopAnswer);
  }

  emit(channel: string, event: WatchEvent): void {
    const held = this.watches.get(channel);
    if (held === undefined || !held.open) throw new Error(`no watch on ${channel}`);
    held.onEvent(event);
  }
}

function message(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'm-1',
    channel: 'chat',
    from: 'andrew',
    to: null,
    kind: 'input',
    text: 'hello',
    at: '2026-11-28T11:00:00.000Z',
    conversation: 'm-1',
    user: 'andrew',
    ...over,
  };
}

const AGREED: ChannelSettings = {
  hostId: 'h',
  mode: 'on',
  agreement: { number: AGREEMENT_NUMBER, at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
  user: 'andrew',
};

interface World {
  clock: FakeClock;
  daemon: FakeDaemon;
  logger: RecordingLogger;
  relay: ChannelRelay;
  settings: ChannelSettings | undefined;
  stage: boolean;
  grants: Grant[];
  files: FilesHook | undefined;
  history: Map<string, unknown[]>;
  historyReads: string[];
  sent: Map<string, Record<string, unknown>[]>;
  open: (sid: string, who?: { role: Role; cal: string }) => void;
  act: (sid: string, id: number, action: ChannelAction) => Promise<void>;
  frames: (sid: string, kind?: string) => Record<string, unknown>[];
  events: (sid: string) => Record<string, unknown>[];
}

function world(): World {
  const clock = new FakeClock();
  const daemon = new FakeDaemon();
  const logger = new RecordingLogger();
  const history = new Map<string, unknown[]>();
  const historyReads: string[] = [];
  const sent = new Map<string, Record<string, unknown>[]>();
  const w: World = {
    clock,
    daemon,
    logger,
    settings: AGREED,
    stage: true,
    grants: [],
    files: undefined,
    history,
    historyReads,
    sent,
    relay: undefined as unknown as ChannelRelay,
    open: (sid, who) => {
      sent.set(sid, []);
      w.relay.opened({
        sid,
        cal: who?.cal ?? `cal-${sid}`,
        role: who?.role ?? 'owner',
        send: (frame: HostFrame) => {
          if (!('body' in frame)) throw new Error('not a channel frame');
          sent.get(sid)?.push({ k: frame.kind, ...frame.body });
          return true;
        },
      });
    },
    act: async (sid, id, action) => {
      const frame: { readonly kind: 'ch_action' } & ActionFrame = { kind: 'ch_action', id, action };
      w.relay.heard(sid);
      w.relay.frame(sid, frame);
      await clock.advance(0);
    },
    frames: (sid, kind) => (sent.get(sid) ?? []).filter((each) => kind === undefined || each['k'] === kind),
    events: (sid) =>
      w.frames(sid, 'ch_event').map((each) => ({
        seq: each['seq'],
        history: each['history'],
        ...(JSON.parse(String(each['body'])) as Record<string, unknown>),
      })),
  };
  w.relay = new ChannelRelay({
    clock,
    logger,
    api: daemon,
    readSettings: () => Promise.resolve(w.settings),
    stageAllows: () => w.stage,
    grants: () => w.grants,
    files: {
      returned: (channel, relayed, files) => w.files?.returned(channel, relayed, files) ?? Promise.resolve(),
      request: (viewer, request, room, answer) => {
        if (w.files !== undefined) return w.files.request(viewer, request, room, answer);
        answer({ why: 'off' });
        return Promise.resolve();
      },
    },
    history: (channel) => {
      historyReads.push(channel);
      return Promise.resolve(history.get(channel) ?? []);
    },
    secrets: () => [SECRET],
    consequential: (_handle, tool) => tool === 'pay',
  });
  return w;
}

const ACTIONS: ChannelAction[] = [
  { a: 'list' },
  { a: 'subscribe', channel: 'chat', details: false },
  { a: 'unsubscribe', channel: 'chat' },
  { a: 'say', channel: 'chat', text: 'hi' },
  { a: 'answer', channel: 'chat', conversation: 'm-1', text: 'yes' },
  { a: 'stop', channel: 'chat' },
];

describe('relay off (R2, A1)', () => {
  it.each([
    ['the mode off', { ...AGREED, mode: 'off' as const }, true, 'off'],
    ['no agreement', { ...AGREED, agreement: null }, true, 'not_agreed'],
    [
      'an agreement for an older text',
      { ...AGREED, agreement: { number: 0, at: '2026-11-28T10:00:00.000Z', how: 'terminal' as const } },
      true,
      'not_agreed',
    ],
    ['no channels from the mint', AGREED, false, 'stage'],
  ])('with %s each action answers relay_off and nothing reaches the daemon', async (_name, settings, stage, reason) => {
    const w = world();
    w.settings = settings;
    w.stage = stage;
    await w.relay.start();
    w.open('s1');
    for (const [index, action] of ACTIONS.entries()) await w.act('s1', index, action);
    await w.clock.advance(5_000);
    expect(w.frames('s1')).toEqual(
      ACTIONS.map((_action, index) => ({ k: 'ch_reply', id: index, ok: false, why: 'relay_off', reason })),
    );
    expect(w.daemon.requests).toEqual([]);
  });

  it('sends a list of mode off and no channels at once when the mode drops, and drops every subscription', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    w.settings = { ...AGREED, mode: 'off' };
    await w.clock.advance(2_000);
    expect(w.frames('s1', 'ch_list')).toEqual([{ k: 'ch_list', mode: 'off', reason: 'off', channels: [] }]);
    expect(w.daemon.requests.at(-1)).toBe('unwatch chat');
  });
});

describe('the list (R8, A4)', () => {
  it('lists channels with agents, their recipes and working marks, and sends it again only when it changes', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'list' });
    await w.clock.advance(1_000);
    expect(w.frames('s1')).toEqual([
      { k: 'ch_reply', id: 1, ok: true },
      {
        k: 'ch_list',
        mode: 'on',
        channels: [
          { name: 'chat', agents: [{ handle: 'hewo-1', recipe: 'hello-world', working: true }] },
          { name: 'work', agents: [{ handle: 'bot-1', recipe: 'coder', working: false }] },
        ],
      },
    ]);
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'ch_list')).toHaveLength(1);
    w.daemon.agents = [...w.daemon.agents, { handle: 'new-1', channel: 'chat', recipe: 'x', image: 'i' }];
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'ch_list')).toHaveLength(2);
  });
});

describe('subscribing and history (R5, R9, R10, R11, A3, A4)', () => {
  it('opens the watch, sends 50 messages of history and no other line, then the live ones without repeats', async () => {
    const w = world();
    const lines: unknown[] = [];
    for (let i = 0; i < 60; i += 1)
      lines.push({ type: 'message', run: 'r', ...message({ id: `h-${String(i)}`, text: `old ${String(i)}` }) });
    lines.push({
      type: 'model_exchange',
      conversation: 'm-1',
      user: 'andrew',
      request: { messages: ['secret prompt'] },
    });
    lines.push({ type: 'module_call', conversation: 'm-1', user: 'andrew', arguments: { a: 1 } });
    w.history.set('chat', lines);
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    expect(w.daemon.requests).toEqual(['health', 'telemetry chat', 'telemetry work', 'watch chat']);
    await w.clock.advance(30_000);
    const events = w.events('s1');
    expect(events).toHaveLength(50);
    expect(events.map((each) => each['seq'])).toEqual([...Array(50).keys()]);
    expect(events.every((each) => each['history'] === true && each['type'] === 'message')).toBe(true);
    expect((events[0]?.['message'] as Record<string, unknown>)['id']).toBe('h-10');
    expect(JSON.stringify(w.frames('s1'))).not.toContain('secret prompt');
  });

  it('sends a message that arrives while history is read exactly once', async () => {
    const w = world();
    const posted = message({ id: 'live-1' });
    w.history.set('chat', [{ type: 'message', ...posted }]);
    await w.relay.start();
    w.open('s1');
    w.relay.heard('s1');
    w.relay.frame('s1', { kind: 'ch_action', id: 1, action: { a: 'subscribe', channel: 'chat', details: false } });
    await settle();
    w.daemon.emit('chat', { type: 'message', message: posted as never });
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'live-2' }) as never });
    await w.clock.advance(5_000);
    expect(w.events('s1').map((each) => [(each['message'] as Record<string, unknown>)['id'], each['history']])).toEqual(
      [
        ['live-1', true],
        ['live-2', false],
      ],
    );
  });

  it('refuses a fifth channel, and an unlisted one with no request, so the daemon gains no channel', async () => {
    const w = world();
    w.daemon.agents = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
      handle: `${name}-1`,
      channel: name,
      recipe: 'r',
      image: 'i',
    }));
    await w.relay.start();
    w.open('s1');
    for (const [index, name] of ['a', 'b', 'c', 'd', 'e'].entries())
      await w.act('s1', index, { a: 'subscribe', channel: name, details: false });
    await w.act('s1', 9, { a: 'subscribe', channel: 'nowhere', details: false });
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'ch_reply').slice(-2)).toEqual([
      { k: 'ch_reply', id: 4, ok: false, why: 'too_many_channels' },
      { k: 'ch_reply', id: 9, ok: false, why: 'unknown_channel' },
    ]);
    expect(w.daemon.requests.filter((each) => each.startsWith('watch'))).toEqual([
      'watch a',
      'watch b',
      'watch c',
      'watch d',
    ]);
  });

  it('closes the watch with the last unsubscribe and with a closed session, and sends nothing after', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    w.open('s2');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.act('s2', 1, { a: 'subscribe', channel: 'work', details: false });
    await w.act('s1', 2, { a: 'unsubscribe', channel: 'chat' });
    w.relay.closed('s2');
    await w.clock.advance(1_000);
    expect(w.daemon.requests.filter((each) => each.includes('watch'))).toEqual([
      'watch chat',
      'watch work',
      'unwatch chat',
      'unwatch work',
    ]);
    const before = w.frames('s2').length;
    w.relay.frame('s2', { kind: 'ch_action', id: 3, action: { a: 'list' } });
    await w.clock.advance(5_000);
    expect(w.frames('s2')).toHaveLength(before);
  });

  it('keeps each session to its own channels', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    w.open('s2');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.act('s2', 1, { a: 'subscribe', channel: 'work', details: false });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'x-1' }) as never });
    await w.clock.advance(1_000);
    expect(w.events('s1')).toHaveLength(1);
    expect(w.events('s2')).toEqual([]);
  });
});

describe('say, answer and stop (R12, R13, R27, R30, R31, A5, A13)', () => {
  let w: World;
  beforeEach(async () => {
    w = world();
    await w.relay.start();
    w.open('s1');
  });

  it('posts a say with exactly channel, user and message, the stored user, and replies with the conversation', async () => {
    await w.act('s1', 7, { a: 'say', channel: 'chat', text: 'hello', to: 'hewo-1' });
    expect(w.daemon.bodies).toEqual([{ channel: 'chat', user: 'andrew', message: 'hello', to: 'hewo-1' }]);
    w.daemon.posts[0]?.onEvent({
      type: 'posted',
      message: message({ id: 'p-1', conversation: 'p-1' }) as never,
      working: ['hewo-1'],
    });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 7, ok: true, conversation: 'p-1' }]);
    const line = w.logger.entries.find((each) => each.event === 'cloud.channel_action');
    expect(line?.fields).toEqual({
      action: 'say',
      cal: 'cal-s1',
      role: 'owner',
      user: 'andrew',
      channel: 'chat',
      outcome: 'posted',
    });
    expect(JSON.stringify(w.logger.entries)).not.toContain('hello');
  });

  it('refuses a to not on the channel, an unlisted channel and a text over 64 KB with no request', async () => {
    await w.act('s1', 1, { a: 'say', channel: 'chat', text: 'x', to: 'bot-1' });
    await w.act('s1', 2, { a: 'say', channel: 'nowhere', text: 'x' });
    await w.act('s1', 3, { a: 'say', channel: 'chat', text: 'x'.repeat(65_537) });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply')).toEqual([
      { k: 'ch_reply', id: 1, ok: false, why: 'unknown_channel' },
      { k: 'ch_reply', id: 2, ok: false, why: 'unknown_channel' },
      { k: 'ch_reply', id: 3, ok: false, why: 'too_long' },
    ]);
    expect(w.daemon.bodies).toEqual([]);
  });

  it('answers as the asker the relay saw, and refuses a conversation with no question on record', async () => {
    await w.act('s1', 1, { a: 'answer', channel: 'chat', conversation: 'm-1', text: 'yes' });
    await w.act('s1', 2, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', {
      type: 'message',
      message: message({ id: 'q-1', from: 'hewo-1', kind: 'output', asks: true, user: 'term-user' }) as never,
    });
    await w.act('s1', 3, { a: 'answer', channel: 'chat', conversation: 'm-1', text: 'yes' });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply').slice(0, 1)).toEqual([{ k: 'ch_reply', id: 1, ok: false, why: 'not_awaiting' }]);
    expect(w.daemon.bodies).toEqual([{ channel: 'chat', user: 'term-user', message: 'yes', conversation: 'm-1' }]);
  });

  it("writes a stop's log line before the daemon is asked", async () => {
    w.daemon.stop = (channel: string) => {
      w.daemon.requests.push(
        `stop ${channel} after ${String(w.logger.entries.filter((each) => each.event === 'cloud.channel_stop').length)} lines`,
      );
      return Promise.resolve({ ok: true as const });
    };
    await w.act('s1', 1, { a: 'stop', channel: 'chat' });
    await w.clock.advance(1_000);
    expect(w.daemon.requests.at(-1)).toBe('stop chat after 1 lines');
    expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 1, ok: true }]);
  });

  it('refuses the ninth open conversation with busy, and hangs up a settled one', async () => {
    for (let i = 0; i < MAX_STREAMS + 1; i += 1) {
      await w.act('s1', i, { a: 'say', channel: 'chat', text: 'go' });
      await w.clock.advance(600);
    }
    expect(w.daemon.bodies).toHaveLength(MAX_STREAMS);
    expect(w.frames('s1', 'ch_reply').at(-1)).toEqual({ k: 'ch_reply', id: 8, ok: false, why: 'busy' });
    const first = w.daemon.posts[0];
    first?.onEvent({ type: 'posted', message: message({}) as never, working: [] });
    first?.onEvent({
      type: 'message',
      message: message({ id: 'r', from: 'hewo-1', kind: 'output' }) as never,
      working: [],
    });
    expect(first?.open).toBe(false);
  });

  it('in watch mode forwards events and answers say, answer and stop input_off', async () => {
    w.settings = { ...AGREED, mode: 'watch' };
    await w.clock.advance(2_000);
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.act('s1', 2, { a: 'say', channel: 'chat', text: 'x' });
    await w.act('s1', 3, { a: 'answer', channel: 'chat', conversation: 'm', text: 'x' });
    await w.act('s1', 4, { a: 'stop', channel: 'chat' });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'w-1' }) as never });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply').slice(1)).toEqual(
      [2, 3, 4].map((id) => ({ k: 'ch_reply', id, ok: false, why: 'input_off' })),
    );
    expect(w.events('s1')).toHaveLength(1);
    expect(w.daemon.bodies).toEqual([]);
  });
});

describe('whose conversations and what of them (R29, R37, A6, A14)', () => {
  let w: World;
  beforeEach(async () => {
    w = world();
    await w.relay.start();
    w.open('s1');
  });

  it("sends two local users' conversations and nothing of another account's, nor answers it", async () => {
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', {
      type: 'message',
      message: message({ id: 'a', conversation: 'a', user: 'andrew' }) as never,
    });
    w.daemon.emit('chat', {
      type: 'message',
      message: message({ id: 'b', conversation: 'b', user: 'term-user' }) as never,
    });
    w.daemon.emit('chat', {
      type: 'message',
      message: message({
        id: 'c',
        conversation: 'c',
        user: OTHER,
        kind: 'output',
        asks: true,
        from: 'hewo-1',
      }) as never,
    });
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'c',
      call: 'k',
      seq: 0,
      part: 'text',
      text: 'theirs',
    });
    w.daemon.emit('chat', {
      type: 'tool_start',
      handle: 'hewo-1',
      conversation: 'c',
      call: 't',
      module: 'm',
      tool: 't',
      summary: 'theirs',
      at: 'x',
    });
    await w.act('s1', 2, { a: 'answer', channel: 'chat', conversation: 'c', text: 'mine' });
    await w.clock.advance(2_000);
    expect(w.events('s1').map((each) => (each['message'] as Record<string, unknown> | undefined)?.['id'])).toEqual([
      'a',
      'b',
    ]);
    expect(JSON.stringify(w.frames('s1'))).not.toContain('theirs');
    expect(w.frames('s1', 'ch_reply').at(-1)).toEqual({ k: 'ch_reply', id: 2, ok: false, why: 'not_awaiting' });
    expect(w.daemon.bodies).toEqual([]);
  });

  it('drops and counts a piece whose conversation it cannot place, and forwards one placed by the transcript', async () => {
    w.history.set('chat', [{ type: 'message', ...message({ id: 'old', conversation: 'old', at: 't' }) }]);
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    w.history.set('chat', [
      { type: 'message', ...message({ id: 'old', conversation: 'old' }) },
      { type: 'message', ...message({ id: 'later', conversation: 'later' }) },
    ]);
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'nowhere',
      call: 'k1',
      seq: 0,
      part: 'text',
      text: 'lost',
    });
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'later',
      call: 'k2',
      seq: 0,
      part: 'text',
      text: 'found',
    });
    ['k1', 'k2'].forEach((call) => {
      w.daemon.emit('chat', {
        type: 'model_done',
        handle: 'hewo-1',
        conversation: call === 'k1' ? 'nowhere' : 'later',
        call,
        outcome: 'ok',
      });
    });
    await w.clock.advance(2_000);
    const pieces = w.frames('s1', 'ch_delta').flatMap((each) => each['pieces'] as Record<string, unknown>[]);
    expect(pieces.map((each) => each['text'])).toEqual(['found']);
    // The lost conversation's piece and its model_done.
    expect(w.relay.counts.get('unplaced-conversation')).toBe(2);
  });

  it("sends thinking only with details, never a consequential tool's arguments, and redacts a split secret", async () => {
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', { type: 'message', message: message({}) as never });
    const delta = (part: 'thinking' | 'text', text: string, seq: number): WatchEvent => ({
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 'k',
      seq,
      part,
      text,
    });
    w.daemon.emit('chat', delta('thinking', 'hmm', 0));
    w.daemon.emit('chat', delta('text', `key ${SECRET.slice(0, 10)}`, 1));
    w.daemon.emit('chat', delta('text', `${SECRET.slice(10)} done`, 2));
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 'k',
      seq: 3,
      part: 'tool_args',
      index: 0,
      name: 'pay',
      text: '{"card"',
    });
    w.daemon.emit('chat', { type: 'model_done', handle: 'hewo-1', conversation: 'm-1', call: 'k', outcome: 'ok' });
    await w.clock.advance(2_000);
    const pieces = w.frames('s1', 'ch_delta').flatMap((each) => each['pieces'] as Record<string, unknown>[]);
    expect(new Set(pieces.map((each) => each['part']))).toEqual(new Set(['text']));
    expect(pieces.map((each) => each['text']).join('')).toBe('key [redacted] done');
    expect(JSON.stringify(w.frames('s1'))).not.toContain('card');
    await w.act('s1', 2, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', delta('thinking', 'now shown', 4));
    w.daemon.emit('chat', { type: 'model_done', handle: 'hewo-1', conversation: 'm-1', call: 'k', outcome: 'ok' });
    await w.clock.advance(1_000);
    expect(JSON.stringify(w.frames('s1', 'ch_delta'))).toContain('now shown');
  });
});

/** A16's grant: an invited person's account, and the daemon user its conversations carry ('c' and its first 31). */
const GRANT: Grant = { cal: 'b'.repeat(40), role: 'operator', userName: 'Bea' };
const GRANT_USER = `c${'b'.repeat(31)}`;
const NO_GRANT_USER = `c${'d'.repeat(31)}`;

/**
 * A16 (the files plan cloud-connect-artifacts R37, R4): one table of `user` values, each run through the relay's
 * routing and through the upload's attribution. For each row the person a file is stored for is the person whose
 * sessions get the message, and nobody when nobody does; the two rows of no `user` and an empty one are R4's stated
 * exception (the lead's call, 2026-11-28): relayed, never uploaded.
 */
const WHO_TABLE: readonly {
  readonly row: string;
  readonly user: string | undefined;
  readonly sessions: readonly string[];
  readonly who: string | null;
}[] = [
  { row: "the owner's id", user: 'andrew', sessions: ['owner'], who: 'owner' },
  { row: 'c and 31 hex matching a current grant', user: GRANT_USER, sessions: ['bea'], who: GRANT.cal },
  { row: 'the same form matching no grant', user: NO_GRANT_USER, sessions: [], who: null },
  {
    row: 'missing (R4: relayed to every session, never uploaded)',
    user: undefined,
    sessions: ['owner', 'bea'],
    who: null,
  },
  { row: 'empty (R4: relayed to the owner, never uploaded)', user: '', sessions: ['owner'], who: null },
  { row: 'an arbitrary string', user: 'x y\u0000z', sessions: ['owner'], who: 'owner' },
];

describe("A16: whose a returned file is, by the relay's own rule (files plan R37)", () => {
  it.each(WHO_TABLE)('$row', async ({ user, sessions, who }) => {
    const w = world();
    w.grants = [GRANT];
    await w.relay.start();
    w.open('owner', { role: 'owner', cal: 'a'.repeat(40) });
    w.open('bea', { role: 'operator', cal: GRANT.cal });
    await w.act('owner', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.act('bea', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    const reply = message({
      id: 'r-1',
      from: 'hewo-1',
      kind: 'output',
      files: [{ id: 'f'.repeat(32), name: 'out.png', size: 3, sha256: 'e'.repeat(64) }],
      ...(user === undefined ? { conversation: null, user: undefined } : { user }),
    });
    const uploads = filesWorld(w);
    await w.clock.advance(1_000);
    w.daemon.emit('chat', { type: 'message', message: reply as never });
    await w.clock.advance(1_000);
    const got = ['owner', 'bea'].filter((sid) => w.events(sid).some((each) => each['type'] === 'message'));
    expect(got).toEqual(sessions);
    expect(uploadWho(user ?? null, w.grants).who).toBe(who);
    expect(uploads.map((each) => each.who)).toEqual(who === null ? [] : [who]);
  });

  it('the uploader reads the user field only to hand it to that function, or to keep it in its record', async () => {
    const source = await readFile(new URL('../../src/daemon/cloud/artifacts.ts', import.meta.url), 'utf8');
    const uses = source
      .split('\n')
      .filter((line) => /[.]user\b|\[.user.\]/.test(line) && !/^\s*(\/\/|\*|\/\*\*)/.test(line))
      .map((line) => line.trim());
    expect(uses).toEqual([
      'const attributed = uploadWho(reply.user, this.deps.grants());',
      'user: reply.user,',
      'this.deps.announce(job.user, body);',
      'const own = this.records.filter((each) => each.user !== null && maySee(viewer, each.user, grants));',
      'const attributed = uploadWho(record.user, this.deps.grants());',
      'user: attributed.user,',
    ]);
  });
});

/** A real uploader on the relay, against a fake cloud that answers every upload `exists`: its requests, recorded. */
function filesWorld(w: World): UploadRequest[] {
  const uploads: UploadRequest[] = [];
  const uploader = new Uploader({
    clock: w.clock,
    logger: w.logger,
    random: (size) => Buffer.alloc(size, 1),
    cloud: {
      upload: (request) => {
        uploads.push(request);
        return Promise.resolve({ kind: 'exists', id: 'e'.repeat(32), leavesAt: '2026-12-01T00:00:00.000Z' });
      },
      done: () => Promise.resolve({ kind: 'stored', thumb: false }),
    },
    put: { put: () => Promise.reject(new Error('no PUT is expected')) },
    bucket: () => undefined,
    inputs: () =>
      Promise.resolve({
        stageArtifacts: true,
        stageChannels: true,
        channels: AGREED,
        artifacts: {
          hostId: 'h',
          on: true,
          agreement: { number: FILES_AGREEMENT_NUMBER, at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
        },
      }),
    grants: () => w.grants,
    read: () => {
      throw new Error('no read is expected');
    },
    thumbnail: () => Promise.resolve({ kind: 'none', code: 'not_image_type' }),
    records: { load: () => Promise.resolve([]), save: () => Promise.resolve() },
    hostId: () => Promise.resolve('h'),
    announce: (user, body) => {
      w.relay.announce(user, body);
    },
  });
  w.files = uploader;
  void uploader.start();
  return uploads;
}

/** A list page of about 58 KB, as the uploader would answer it. */
const PAGE = {
  form: 'list',
  entries: Array.from({ length: 100 }, (_each, index) => ({
    rid: index.toString(16).padStart(32, '0'),
    stored: null,
    name: 'n'.repeat(340),
    type: 'text/plain',
    size: 3,
    sha256: 'e'.repeat(64),
    channel: 'chat',
    at: '2026-11-28T11:00:00.000Z',
    state: 'server',
  })),
  more: false,
};

describe("CC4's file_info in a session (files plan R7, R29, R39, A5)", () => {
  async function filesRelay(): Promise<World> {
    const w = world();
    w.grants = [GRANT];
    w.files = {
      returned: () => Promise.resolve(),
      request: (_viewer, _request, room, answer) => {
        answer(room ? PAGE : { why: 'busy' });
        return Promise.resolve();
      },
    };
    await w.relay.start();
    w.open('owner', { role: 'owner', cal: 'a'.repeat(40) });
    w.open('bea', { role: 'operator', cal: GRANT.cal });
    return w;
  }

  it("sends a stored file's file_info only to its user's sessions", async () => {
    const w = await filesRelay();
    const stored = {
      k: 'file_info',
      form: 'stored',
      message: 'r',
      file: 'f',
      id: 'e'.repeat(32),
      sha256: 's',
      thumb: false,
    };
    w.relay.announce('andrew', stored);
    w.relay.announce(GRANT_USER, { ...stored, message: 'r-2' });
    await w.clock.advance(1_000);
    expect(w.frames('owner', 'file_info').map((each) => each['message'])).toEqual(['r']);
    expect(w.frames('bea', 'file_info').map((each) => each['message'])).toEqual(['r-2']);
  });

  it.each([
    ['over_quota', 'over_quota', 'account_limit'],
    ['upload_limit', 'upload_limit', 'account_limit'],
    ['stage_limit', 'stage_limit', 'stage_limit'],
    ['not_agreed', 'not_agreed', 'not_agreed'],
  ])("names %s %s to the owner's session and %s to an operator's", async (why, ownerWhy, operatorWhy) => {
    const w = await filesRelay();
    const refused = { k: 'file_info', form: 'refused', message: 'r', file: 'f', why };
    w.relay.announce('andrew', refused);
    w.relay.announce(GRANT_USER, refused);
    await w.clock.advance(1_000);
    expect(w.frames('owner', 'file_info').map((each) => each['why'])).toEqual([ownerWhy]);
    expect(w.frames('bea', 'file_info').map((each) => each['why'])).toEqual([operatorWhy]);
  });

  it('sends a list page only with 256 KB of the minute unused, taking its size from the budget, else busy in 1 KB', async () => {
    const w = await filesRelay();
    await w.act('owner', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    for (let index = 0; index < 7; index += 1)
      w.daemon.emit('chat', {
        type: 'message',
        message: message({ id: `b-${String(index)}`, text: 'x'.repeat(100_000) }) as never,
      });
    await w.clock.advance(2_000);
    expect(w.events('owner').filter((each) => each['type'] === 'message')).toHaveLength(7);
    const ask = async (id: number): Promise<void> => {
      w.relay.heard('owner');
      w.relay.frame('owner', { kind: 'file_req', id, form: 'list', page: 0 });
      await w.clock.advance(1_000);
    };
    await ask(1);
    await ask(2);
    await ask(3);
    const infos = w.frames('owner', 'file_info');
    expect(infos.map((each) => each['why'] ?? each['form'])).toEqual(['list', 'list', 'busy']);
    expect(Buffer.byteLength(JSON.stringify(infos[0]), 'utf8')).toBeLessThanOrEqual(61_440);
    expect(Buffer.byteLength(JSON.stringify(infos[0]), 'utf8')).toBeGreaterThan(57_344);
    expect(Buffer.byteLength(JSON.stringify(infos[2]), 'utf8')).toBeLessThanOrEqual(1_024);
  });

  it('sends a chat frame queued behind a file_info first', async () => {
    const w = await filesRelay();
    await w.act('owner', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    for (let index = 0; index < 6; index += 1)
      w.daemon.emit('chat', { type: 'message', message: message({ id: `q-${String(index)}` }) as never });
    w.relay.announce('andrew', { k: 'file_info', form: 'refused', message: 'r', file: 'f', why: 'busy' });
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'after' }) as never });
    await w.clock.advance(3_000);
    const kinds = (w.sent.get('owner') ?? []).map((each) => each['k']);
    expect(kinds.lastIndexOf('ch_event')).toBeLessThan(kinds.indexOf('file_info'));
  });
});

describe('a tab gone quiet (R33)', () => {
  it('stops forwarding after 30 s without a frame, and sends a gap at the next', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(QUIET_MS + 1_000);
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'unseen' }) as never });
    await w.clock.advance(1_000);
    expect(w.events('s1')).toEqual([]);
    w.relay.heard('s1');
    await w.clock.advance(1_000);
    expect(w.events('s1')).toEqual([{ seq: 0, history: false, type: 'gap' }]);
  });
});

describe('LoopbackControl (R12, R28)', () => {
  interface Call {
    readonly url: string;
    readonly method: string;
    readonly authorization: string | null;
    readonly body: string | null;
  }
  function client(answers: Response[]): { control: LoopbackControl; calls: Call[] } {
    const calls: Call[] = [];
    const fake = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: input instanceof Request ? input.url : input.toString(),
        method: init?.method ?? 'GET',
        authorization: headers.get('authorization'),
        body: typeof init?.body === 'string' ? init.body : null,
      });
      const next = answers.shift();
      if (next === undefined) throw new Error('no answer left');
      return Promise.resolve(next);
    };
    return {
      control: new LoopbackControl({ port: () => 7300, credential: 'cred', fetch: fake }),
      calls,
    };
  }
  const sse = (...events: readonly ({ readonly type: string } & Record<string, unknown>)[]): Response =>
    new Response(events.map((each) => sseEvent(each)).join(''), { status: 200 });

  it('names only the five routes, each with the credential', () => {
    expect(CONTROL_ROUTES).toEqual([
      '/v1/health',
      '/v1/telemetry',
      '/v1/channel',
      '/v1/conversations',
      '/v1/channel/stop',
    ]);
  });

  it('reads health and the working handles', async () => {
    const { control, calls } = client([
      Response.json({ agents: [{ handle: 'a-1', channel: 'c', recipe: 'r', image: 'i' }] }),
      Response.json({
        channel: 'c d',
        agents: [
          { handle: 'a-1', modelCallsInFlight: 1 },
          { handle: 'b-1', modelCallsInFlight: 0 },
        ],
      }),
    ]);
    expect(await control.health()).toEqual([{ handle: 'a-1', channel: 'c', recipe: 'r', image: 'i' }]);
    expect([...(await control.working('c d'))]).toEqual(['a-1']);
    expect(calls).toEqual([
      { url: 'http://127.0.0.1:7300/v1/health', method: 'GET', authorization: 'Bearer cred', body: null },
      {
        url: 'http://127.0.0.1:7300/v1/telemetry?channel=c%20d',
        method: 'GET',
        authorization: 'Bearer cred',
        body: null,
      },
    ]);
  });

  it("stops with the source portal, and reports the daemon's reason when refused", async () => {
    const { control, calls } = client([
      new Response('', { status: 200 }),
      Response.json({ error: 'no agent', reason: 'unknown_channel' }, { status: 404 }),
    ]);
    expect(await control.stop('chat')).toEqual({ ok: true });
    expect(await control.stop('chat')).toEqual({ ok: false, detail: 'unknown_channel' });
    expect(calls[0]).toEqual({
      url: 'http://127.0.0.1:7300/v1/channel/stop',
      method: 'POST',
      authorization: 'Bearer cred',
      body: '{"channel":"chat","source":"portal"}',
    });
  });

  it('reads a watch stream to its end, and a conversation stream or its refusal', async () => {
    const { control, calls } = client([
      sse({ type: 'agent_joined', agent: 'a-1' }),
      sse({ type: 'posted', message: { id: 'p' }, working: [] }),
      Response.json({ error: 'not awaiting', reason: 'not_awaiting' }, { status: 409 }),
    ]);
    const seen: unknown[] = [];
    // Each of the three concurrent reads ends in its own time, which Node's version decides (Node 24 ended the refusal
    // first, 22 the stream): each records its end under its own name, so no order of them is asserted.
    const ended: Record<string, unknown> = {};
    control.watch(
      'chat',
      (event) => seen.push(event),
      (error) => {
        ended['watch'] = error ?? 'end';
      },
    );
    control.post(
      { channel: 'chat', user: 'u', message: 'hi' },
      (event) => seen.push(event),
      (end) => {
        ended['post'] = end;
      },
    );
    control.post(
      { channel: 'chat', user: 'u', message: 'a', conversation: 'k' },
      (event) => seen.push(event),
      (end) => {
        ended['conversation'] = end;
      },
    );
    await settle();
    expect(seen).toEqual([
      { type: 'agent_joined', agent: 'a-1' },
      { type: 'posted', message: { id: 'p' }, working: [] },
    ]);
    expect(ended).toEqual({ watch: 'end', post: { ok: true }, conversation: { ok: false, detail: 'not_awaiting' } });
    expect(calls.map((each) => [each.url, each.body])).toEqual([
      ['http://127.0.0.1:7300/v1/channel?name=chat', null],
      ['http://127.0.0.1:7300/v1/conversations', '{"channel":"chat","user":"u","message":"hi"}'],
      ['http://127.0.0.1:7300/v1/conversations', '{"channel":"chat","user":"u","message":"a","conversation":"k"}'],
    ]);
  });
});

describe('the agreement and channels.json (R1, R2, R36)', () => {
  it("pins the agreement's text to its number", () => {
    expect([AGREEMENT_NUMBER, createHash('sha256').update(agreementText('<id>')).digest('hex')]).toEqual([
      1,
      '0d42016e60ef0739fbeb8c8a01a7a2da645d24b7e3611c73ec6f3f9920b105e9',
    ]);
    expect(agreementText('andrew')).toContain('Messages from the website are posted as the user andrew.');
  });

  it('refuses a user of the cloud form, and takes a local one', () => {
    expect(sayUserProblem(OTHER)).toBe(
      `${OTHER} has the form of another account's id on a shared server (c and 31 hexadecimal characters); choose another with user=<id>`,
    );
    expect(sayUserProblem('andrew')).toBeUndefined();
  });

  it("stores the fields for its binding, reads off for another binding's, and refuses a bad file", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-channels-'));
    const files = new ChannelFiles(dir);
    expect(await files.settings('h', 'andrew')).toEqual({ hostId: 'h', mode: 'off', agreement: null, user: 'andrew' });
    await files.write(AGREED);
    expect(await files.settings('h', 'x')).toEqual(AGREED);
    expect(await files.settings('other', 'x')).toEqual({ hostId: 'other', mode: 'off', agreement: null, user: 'x' });
    expect(((await stat(join(dir, 'channels.json'))).mode & 0o777).toString(8)).toBe('600');
    await writeFile(join(dir, 'channels.json'), JSON.stringify({ ...AGREED, extra: 1 }));
    await expect(files.settings('h', 'x')).rejects.toThrow(RelayFileCorrupt);
    await rm(dir, { recursive: true });
  });
});

describe('channelHistory (R10)', () => {
  it("reads the two newest day files' records, oldest first, an unreadable line as null and a long file's tail", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-history-'));
    await mkdir(join(dir, 'chat'));
    await writeFile(join(dir, 'chat', '2026-11-26.jsonl'), '{"n":0}\n');
    await writeFile(join(dir, 'chat', '2026-11-27.jsonl'), '{"n":1}\nnot json\n');
    await writeFile(join(dir, 'chat', 'notes.txt'), '{"n":9}\n');
    const filler = `{"pad":"${'p'.repeat(HISTORY_TAIL_BYTES)}"}\n`;
    await writeFile(join(dir, 'chat', '2026-11-28.jsonl'), `${filler}{"n":2}\n{"n":3`);
    const folder = new TranscriptFolder({ dir, files: nodeTranscriptFiles });
    expect(await channelHistory(folder, 'chat')).toEqual([{ n: 1 }, null, { n: 2 }, null]);
    expect(await channelHistory(folder, 'none')).toEqual([]);
    await rm(dir, { recursive: true });
  });
});
