// Cloud Connect 3's channel relay against a fake daemon that records each request (the web plan
// cloud-connect-live-channels.md; R2, R3, R5, R8–R14, R27, R29–R33, R37; A1, A3–A6, A13, A14).

import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import {
  CONTROL_ROUTES,
  LoopbackControl,
  type ChannelOnline,
  type ControlApi,
  type PostEnd,
  type SayBody,
} from '../../src/daemon/cloud/channel-control.js';
import { ChannelRelay, HOLD_MS, MAX_STREAMS, QUIET_MS, type FilesHook } from '../../src/daemon/cloud/channel-relay.js';
import { Uploader } from '../../src/daemon/cloud/artifacts.js';
import { FILES_AGREEMENT_NUMBER } from '../../src/daemon/cloud/artifacts-settings.js';
import type { UploadRequest } from '../../src/daemon/cloud/artifacts-cloud.js';
import { readFile } from 'node:fs/promises';
import {
  ChannelFiles,
  channelHistory,
  HISTORY_TAIL_BYTES,
  sayUserProblem,
  type ChannelSettings,
} from '../../src/daemon/cloud/channel-settings.js';
import { RelayFileCorrupt } from '../../src/daemon/cloud/relay-settings.js';
import { TranscriptFolder, nodeTranscriptFiles } from '../../src/daemon/transcripts/index.js';
import { readChannelFrame, type ActionFrame, type ChannelAction } from '../../src/daemon/cloud/channel-frames.js';
import type { HostFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { Grant } from '../../src/daemon/cloud/relay-api.js';
import { uploadWho, type Role } from '../../src/daemon/cloud/channel-content.js';
import type { AgentSummary, ConversationEvent, WatchEvent } from '../../src/shared/protocol.js';
import { sseEvent } from '../../src/shared/sse.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { MemoryStarted } from '../helpers/channel-relay-world.js';

class FakeClock {
  at = Date.parse('2026-11-28T12:00:00.000Z');
  private timers: { at: number; run: () => void; cancelled: boolean; seq: number }[] = [];
  private seq = 0;
  readonly now = (): number => this.at;
  readonly elapsed = (): number => this.at;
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
  /** Each channel's default agent as the telemetry names it; a channel not here has none. */
  readonly entries = new Map<string, string>();
  readonly requests: string[] = [];
  readonly bodies: SayBody[] = [];
  readonly watches = new Map<
    string,
    { onEvent: (event: WatchEvent) => void; onEnd: ((error?: unknown) => void) | undefined; open: boolean }
  >();
  readonly posts: { onEvent: (event: ConversationEvent) => void; onEnd: (end: PostEnd) => void; open: boolean }[] = [];
  stopAnswer: { ok: true } | { ok: false; detail: string } = { ok: true };
  /** A list read held unanswered until the test settles `until`: the security review's M2 race. */
  hold: { readonly route: 'health' | 'telemetry'; readonly until: Promise<void> } | undefined;

  health(): Promise<readonly AgentSummary[]> {
    this.requests.push('health');
    return this.held('health').then(() => this.agents);
  }

  online(channel: string): Promise<ChannelOnline> {
    this.requests.push(`telemetry ${channel}`);
    return this.held('telemetry').then(() => ({ working: this.busy, entry: this.entries.get(channel) ?? null }));
  }

  private held(route: 'health' | 'telemetry'): Promise<void> {
    return this.hold?.route === route ? this.hold.until : Promise.resolve();
  }

  watch(channel: string, onEvent: (event: WatchEvent) => void, onEnd?: (error?: unknown) => void): () => void {
    this.requests.push(`watch ${channel}`);
    const held = { onEvent, onEnd, open: true };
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

  /** The daemon's stream of `channel` ends, as a dropped connection does: the relay is told, and reopens it later. */
  end(channel: string, error?: unknown): void {
    const held = this.watches.get(channel);
    if (held === undefined || !held.open) throw new Error(`no watch on ${channel}`);
    held.open = false;
    held.onEnd?.(error);
  }
}

function message(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'm-1',
    channel: 'chat',
    from: 'alice',
    to: null,
    kind: 'input',
    text: 'hello',
    at: '2026-11-28T11:00:00.000Z',
    conversation: 'm-1',
    user: 'alice',
    ...over,
  };
}

const AGREED: ChannelSettings = {
  hostId: 'h',
  mode: 'on',
  agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
  user: 'alice',
};

interface World {
  clock: FakeClock;
  daemon: FakeDaemon;
  logger: RecordingLogger;
  relay: ChannelRelay;
  settings: ChannelSettings | undefined;
  /** Reads the settings in place of `settings` when set: a test gives the real file's reader. */
  read: (() => Promise<ChannelSettings | undefined>) | undefined;
  stage: boolean;
  grants: Grant[];
  files: FilesHook | undefined;
  history: Map<string, unknown[]>;
  historyReads: string[];
  sent: Map<string, Record<string, unknown>[]>;
  open: (sid: string, who?: { role: Role; cal: string }) => void;
  act: (sid: string, id: number, action: ChannelAction, n?: number) => Promise<void>;
  frames: (sid: string, kind?: string) => Record<string, unknown>[];
  events: (sid: string) => Record<string, unknown>[];
  started: MemoryStarted;
  /** R29's hook, as the daemon's supervisor answers it: by channel, handle and tool. */
  consequential: (channel: string, handle: string, tool: string) => boolean;
}

function world(): World {
  const clock = new FakeClock();
  const daemon = new FakeDaemon();
  const logger = new RecordingLogger();
  const history = new Map<string, unknown[]>();
  const historyReads: string[] = [];
  const sent = new Map<string, Record<string, unknown>[]>();
  let counter = 0;
  const w: World = {
    clock,
    daemon,
    logger,
    settings: AGREED,
    read: undefined,
    stage: true,
    grants: [],
    files: undefined,
    history,
    historyReads,
    sent,
    started: new MemoryStarted(),
    consequential: (_channel, _handle, tool) => tool === 'pay',
    relay: undefined as unknown as ChannelRelay,
    open: (sid, who) => {
      sent.set(sid, []);
      w.relay.opened({
        sid,
        cal: who?.cal ?? `cal-${sid}`,
        role: who?.role ?? 'owner',
        waiting: () => 0,
        reads: () => new Set(),
        send: (frame: HostFrame) => {
          if (!('body' in frame)) throw new Error('not a channel frame');
          sent.get(sid)?.push({ k: frame.kind, ...frame.body });
          return true;
        },
      });
    },
    act: async (sid, id, action, n) => {
      const frame: { readonly kind: 'ch_action' } & ActionFrame = { kind: 'ch_action', id, action };
      w.relay.heard(sid);
      counter = Math.max(counter + 1, n ?? 0);
      w.relay.frame(sid, frame, n ?? counter);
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
    readSettings: () => (w.read === undefined ? Promise.resolve(w.settings) : w.read()),
    stageAllows: () => w.stage,
    grants: () => w.grants,
    access: {
      loginUser: 'local-user',
      hasApi: () => false,
      minted: () => [],
      changed: () => undefined,
      left: () => undefined,
      sharing: () => true,
      writes: () => undefined,
    },
    files: {
      returned: (channel, relayed, files) => w.files?.returned(channel, relayed, files) ?? Promise.resolve(),
      recall: (channel, records) => w.files?.recall(channel, records) ?? Promise.resolve(),
      find: (viewer, rid) => w.files?.find(viewer, rid) ?? Promise.resolve(undefined),
      request: (viewer, request, room, answer, forget) => {
        if (w.files !== undefined) return w.files.request(viewer, request, room, answer, forget);
        answer({ why: 'off' });
        return Promise.resolve();
      },
    },
    history: (channel) => {
      historyReads.push(channel);
      return Promise.resolve(history.get(channel) ?? []);
    },
    secrets: () => [SECRET],
    consequential: (channel, handle, tool) => w.consequential(channel, handle, tool),
    started: w.started,
    lastAt: () => null,
    telemetry: () => true,
    apps: { list: () => [], jobs: () => () => undefined },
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

/** An operator's account (CC5): its `cal`, and the stored user its own `say` made (R46). */
const OPERATOR_CAL = 'b'.repeat(40);
const OPERATOR_USER = `c${'b'.repeat(31)}`;

describe('relay off (R2, A1)', () => {
  it.each([
    ['the mode off', { ...AGREED, mode: 'off' as const }, true, 'off'],
    ['no agreement', { ...AGREED, agreement: null }, true, 'not_agreed'],
    [
      'an agreement for an older text',
      {
        ...AGREED,
        agreement: { number: storedAgreement(0), at: '2026-11-28T10:00:00.000Z', how: 'terminal' as const },
      },
      true,
      'not_agreed',
    ],
    [
      'text 1, agreed before it named applications and their jobs',
      {
        ...AGREED,
        agreement: { number: storedAgreement(1), at: '2026-11-28T10:00:00.000Z', how: 'terminal' as const },
      },
      true,
      'not_agreed',
    ],
    [
      'text 2, agreed before it named CPU use and GPU use (host-facts R12)',
      {
        ...AGREED,
        agreement: { number: storedAgreement(2), at: '2026-12-02T10:00:00.000Z', how: 'terminal' as const },
      },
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

  it('closes when channels.json becomes unreadable under a running relay, says so once, and opens again when the file is whole', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-channels-'));
    try {
      const files = new ChannelFiles(dir);
      const file = join(dir, 'channels.json');
      await files.write(AGREED);
      const w = world();
      // The relay reads the real file; a poll of its mode ends when the read has, which no fake clock can tell.
      let reads = 0;
      w.read = async () => {
        try {
          return await files.settings('h', 'alice');
        } finally {
          reads += 1;
        }
      };
      const poll = async (): Promise<void> => {
        const before = reads;
        await w.clock.advance(2_000);
        await vi.waitFor(() => {
          expect(reads).toBe(before + 1);
        });
        await w.clock.advance(0);
      };
      const unreadable = () => w.logger.entries.filter((entry) => entry.event === 'cloud.channel_settings_unreadable');
      const modes = () => w.logger.entries.filter((entry) => entry.event === 'cloud.channel_mode').map((e) => e.fields);
      await w.relay.start();
      w.open('s1');
      await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });

      // The file is damaged while the relay runs: the next read closes it, as a mode of off does.
      await writeFile(file, '{"hostId":');
      await poll();
      expect(w.frames('s1', 'ch_list')).toEqual([{ k: 'ch_list', mode: 'off', reason: 'off', channels: [] }]);
      expect(w.daemon.requests.at(-1)).toBe('unwatch chat');
      await w.act('s1', 2, { a: 'say', channel: 'chat', text: 'hi' });
      expect(w.frames('s1', 'ch_reply').at(-1)).toEqual({
        k: 'ch_reply',
        id: 2,
        ok: false,
        why: 'relay_off',
        reason: 'off',
      });
      // Said once, with its cause, however many reads follow; and it is no failure of the poll's own.
      await poll();
      await poll();
      expect(unreadable().map((entry) => [entry.level, entry.fields['error']])).toEqual([
        ['error', new RelayFileCorrupt(file)],
      ]);
      expect(w.logger.entries.filter((entry) => entry.event === 'cloud.channel_relay_failed')).toEqual([]);

      // The file made whole again opens it; damaged again, it closes and says so again.
      await files.write(AGREED);
      await poll();
      await writeFile(file, 'not json');
      await poll();
      expect([unreadable().length, modes()]).toEqual([
        2,
        [{ mode: 'on' }, { mode: 'off', reason: 'off' }, { mode: 'on' }, { mode: 'off', reason: 'off' }],
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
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

// The security review of 2026-11-30, M2: an action waiting on the list's loopback reads when the mode drops (channels
// off, watch, or the stage's withdrawal at a token renewal) must not subscribe, open a watch, post or stop afterwards,
// and nothing of a channel may reach the session while the mode is off.
describe.each(['health', 'telemetry'] as const)('the mode dropped while the list waits on %s (M2)', (route) => {
  const DROPS = [
    ['subscribe', { a: 'subscribe', channel: 'chat', details: true }, 'off', 'relay_off'],
    ['subscribe', { a: 'subscribe', channel: 'chat', details: true }, 'stage', 'relay_off'],
    ['say', { a: 'say', channel: 'chat', text: 'hi' }, 'off', 'relay_off'],
    ['stop', { a: 'stop', channel: 'chat' }, 'stage', 'relay_off'],
    ['say', { a: 'say', channel: 'chat', text: 'hi' }, 'watch', 'input_off'],
    ['stop', { a: 'stop', channel: 'chat' }, 'watch', 'input_off'],
  ] as const;

  async function raced(action: ChannelAction, drop: 'off' | 'stage' | 'watch'): Promise<World> {
    const w = world();
    w.history.set('chat', [{ type: 'message', ...message({ id: 'old', text: 'MARK-history' }) }]);
    await w.relay.start();
    w.open('s1');
    let release: () => void = () => undefined;
    w.daemon.hold = {
      route,
      until: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    await w.act('s1', 1, action);
    if (drop === 'stage') w.stage = false;
    else w.settings = { ...AGREED, mode: drop };
    // The mode is read every 2 s: the drop lands while the list's read is still unanswered.
    await w.clock.advance(2_000);
    w.daemon.hold = undefined;
    release();
    await w.clock.advance(0);
    return w;
  }

  it.each(DROPS)(
    'a %s (%j) dropped to %s is refused with %s, and nothing reaches the daemon after the list',
    async (_name, action, drop, why) => {
      const w = await raced(action, drop);
      const reason = drop === 'watch' ? {} : { reason: drop };
      expect(w.frames('s1')).toEqual([
        ...(drop === 'watch' ? [] : [{ k: 'ch_list', mode: 'off', ...reason, channels: [] }]),
        { k: 'ch_reply', id: 1, ok: false, why, ...reason },
      ]);
      expect(w.daemon.requests).toEqual(['health', 'telemetry chat', 'telemetry work']);
      expect(w.historyReads).toEqual([]);
    },
  );

  it.each(['off', 'stage'] as const)(
    'nothing of the channel reaches the session once the mode is %s, live events and model output included',
    async (drop) => {
      const w = await raced({ a: 'subscribe', channel: 'chat', details: true }, drop);
      // Only where a watch was opened despite the drop can the daemon emit on it; either way nothing may be sent.
      if (w.daemon.watches.get('chat')?.open === true) {
        w.daemon.emit('chat', { type: 'message', message: message({ id: 'live', text: 'MARK-live' }) as never });
        w.daemon.emit('chat', {
          type: 'model_delta',
          handle: 'hewo-1',
          conversation: 'm-1',
          call: 'k',
          seq: 0,
          part: 'thinking',
          text: 'MARK-thinking',
        });
        w.daemon.emit('chat', {
          type: 'model_done',
          handle: 'hewo-1',
          conversation: 'm-1',
          call: 'k',
          outcome: 'ok',
          model: 'chat-model',
        });
      }
      await w.clock.advance(5_000);
      expect(w.frames('s1', 'ch_event')).toEqual([]);
      expect(w.frames('s1', 'ch_delta')).toEqual([]);
      expect(JSON.stringify(w.frames('s1'))).not.toContain('MARK-');
    },
  );
});

describe('the list (R8, A4)', () => {
  it("names each channel's default agent, and none where the telemetry's is not on the channel (team-default-recipient R9)", async () => {
    const w = world();
    w.daemon.agents = [
      { handle: 'director-1', channel: 'chat', recipe: 'director', image: 'i' },
      { handle: 'painter-1', channel: 'chat', recipe: 'painter', image: 'i' },
      { handle: 'bot-1', channel: 'work', recipe: 'coder', image: 'i' },
    ];
    w.daemon.busy = new Set();
    // `work`'s telemetry names an agent of another channel: the list never names one it does not hold.
    w.daemon.entries.set('chat', 'director-1').set('work', 'director-1');
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'list' });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_list')).toEqual([
      {
        k: 'ch_list',
        mode: 'on',
        channels: [
          {
            name: 'chat',
            agents: [
              { handle: 'director-1', recipe: 'director', working: false },
              { handle: 'painter-1', recipe: 'painter', working: false },
            ],
            lastAt: null,
            entry: 'director-1',
          },
          { name: 'work', agents: [{ handle: 'bot-1', recipe: 'coder', working: false }], lastAt: null, entry: null },
        ],
      },
    ]);
    // The default agent leaves: the next list names none.
    w.daemon.entries.delete('chat');
    w.daemon.agents = w.daemon.agents.filter((each) => each.handle !== 'director-1');
    await w.clock.advance(6_000);
    expect(
      w.frames('s1', 'ch_list').map((each) => (each['channels'] as { entry: unknown }[]).map((c) => c.entry)),
    ).toEqual([
      ['director-1', null],
      [null, null],
    ]);
  });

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
          {
            name: 'chat',
            agents: [{ handle: 'hewo-1', recipe: 'hello-world', working: true }],
            lastAt: null,
            entry: null,
          },
          {
            name: 'work',
            agents: [{ handle: 'bot-1', recipe: 'coder', working: false }],
            lastAt: null,
            entry: null,
          },
        ],
      },
    ]);
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'ch_list')).toHaveLength(1);
    w.daemon.agents = [...w.daemon.agents, { handle: 'new-1', channel: 'chat', recipe: 'x', image: 'i' }];
    await w.clock.advance(5_000);
    expect(w.frames('s1', 'ch_list')).toHaveLength(2);
  });

  it("keeps the newer of two reads when an action's older read lands last, so a list sent after names the launched channel (R30)", async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'list' });
    const before = [...w.daemon.agents];
    const health = w.daemon.health.bind(w.daemon);
    let release: () => void = () => undefined;
    // The say's read waits on its health answer, which is the agents of before the launch.
    w.daemon.health = () => {
      w.daemon.health = health;
      w.daemon.requests.push('health');
      return new Promise((resolve) => {
        release = () => {
          resolve(before);
        };
      });
    };
    await w.act('s1', 2, { a: 'say', channel: 'chat', text: 'hi' });
    w.daemon.agents = [...before, { handle: 'artist-1', channel: 'art', recipe: 'a', image: 'i' }];
    // The list's next read begins after the say's and lands first, naming the launched channel.
    await w.clock.advance(5_000);
    release();
    await w.clock.advance(0);
    w.open('s2');
    await w.act('s2', 3, { a: 'list' });
    const names = (frame: Record<string, unknown> | undefined): string[] =>
      ((frame?.['channels'] ?? []) as { name: string }[]).map((each) => each.name);
    expect(names(w.frames('s1', 'ch_list').at(-1))).toEqual(['art', 'chat', 'work']);
    expect(names(w.frames('s2', 'ch_list').at(-1))).toEqual(['art', 'chat', 'work']);
    expect(w.daemon.bodies.map((each) => each.message)).toEqual(['hi']);
    // The first list's, the say's, the 5 s list's, and s2's list served from that newest read.
    expect(w.daemon.requests.filter((each) => each === 'health')).toEqual(['health', 'health', 'health']);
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
      user: 'alice',
      request: { messages: ['secret prompt'] },
    });
    lines.push({ type: 'module_call', conversation: 'm-1', user: 'alice', arguments: { a: 1 } });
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

  it("sends a tab that subscribes to a watched channel each open tool call's start and newest progress after the history, and none once it is done (live-reconnect R7)", async () => {
    const w = world();
    w.history.set('chat', [{ type: 'message', ...message({ id: 'm-1' }) }]);
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    const ids = { handle: 'hewo-1', conversation: 'm-1', module: 'image', tool: 'generate' };
    const start = {
      type: 'tool_start',
      ...ids,
      call: 't1',
      summary: 'a cat',
      at: '2026-11-28T12:00:01.000Z',
      rung: 'r1',
    };
    const progress = (step: number): WatchEvent => ({
      type: 'tool_progress',
      ...ids,
      call: 't1',
      step,
      total: 9,
      elapsedMs: step * 1_000,
      at: '2026-11-28T12:00:02.000Z',
    });
    w.daemon.emit('chat', start as WatchEvent);
    w.daemon.emit('chat', progress(1));
    w.daemon.emit('chat', progress(2));
    // An ended call is not open: its start is not sent to a tab that comes later.
    w.daemon.emit('chat', { ...start, call: 't0' } as WatchEvent);
    w.daemon.emit('chat', { type: 'tool_done', ...ids, call: 't0', at: 'x', durationMs: 5, outcome: 'ok' });
    await w.clock.advance(5_000);
    // The tab's new session subscribes while its old one, not yet ended at the host, still holds the watch.
    w.open('s2');
    await w.act('s2', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(5_000);
    expect(w.daemon.requests.filter((each) => each.startsWith('watch'))).toEqual(['watch chat']);
    expect(
      w.events('s2').map((each) => [each['type'], each['call'] ?? null, each['step'] ?? null, each['history']]),
    ).toEqual([
      ['message', null, null, true],
      ['tool_start', 't1', null, false],
      ['tool_progress', 't1', 2, false],
    ]);
    // Each sent whole, as the daemon published it: live, after the history's one event.
    expect(w.events('s2').slice(1)).toEqual([
      { ...start, history: false, seq: 1 },
      { ...progress(2), history: false, seq: 2 },
    ]);
    w.daemon.emit('chat', { type: 'tool_done', ...ids, call: 't1', at: 'x', durationMs: 9_000, outcome: 'ok' });
    await w.clock.advance(5_000);
    w.open('s3');
    await w.act('s3', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(5_000);
    expect(w.events('s3').map((each) => each['type'])).toEqual(['message']);
    expect(w.events('s2').at(-1)).toMatchObject({ type: 'tool_done', call: 't1' });
  });

  it('sends a running call only to a session that may see its conversation, and none of an unknown one (live-reconnect R7; R37)', async () => {
    const w = world();
    w.grants = [{ cal: OPERATOR_CAL, role: 'operator', userName: 'Bea' }];
    w.started.saved.set('h', [{ conversation: 'm-bea', user: OPERATOR_USER, at: '2026-11-28T11:00:00.000Z' }]);
    w.history.set('chat', [
      { type: 'message', ...message({ id: 'm-1' }) },
      { type: 'message', ...message({ id: 'm-bea', conversation: 'm-bea', user: OPERATOR_USER, from: 'Bea' }) },
    ]);
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    const call = (conversation: string, id: string): WatchEvent => ({
      type: 'tool_start',
      handle: 'hewo-1',
      conversation,
      call: id,
      module: 'image',
      tool: 'generate',
      summary: `for ${conversation}`,
      at: '2026-11-28T12:00:01.000Z',
    });
    // The owner's local conversation, the operator's own, and one the relay never heard of.
    w.daemon.emit('chat', call('m-1', 't-owner'));
    w.daemon.emit('chat', call('m-bea', 't-bea'));
    w.daemon.emit('chat', call('m-unknown', 't-unknown'));
    await w.clock.advance(1_000);
    w.open('s2');
    await w.act('s2', 1, { a: 'subscribe', channel: 'chat', details: false });
    w.open('s3', { role: 'operator', cal: OPERATOR_CAL });
    await w.act('s3', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(5_000);
    const running = (sid: string): unknown[] =>
      w
        .events(sid)
        .filter((each) => each['type'] === 'tool_start')
        .map((each) => each['call']);
    expect(running('s2')).toEqual(['t-owner']);
    expect(running('s3')).toEqual(['t-bea']);
  });

  it("forgets the running calls when the daemon's stream ends, so a call that ended meanwhile is never sent as running (live-reconnect R7)", async () => {
    const w = world();
    w.history.set('chat', [{ type: 'message', ...message({ id: 'm-1' }) }]);
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    const start = {
      type: 'tool_start',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 't1',
      module: 'image',
      tool: 'generate',
      summary: 'a cat',
      at: '2026-11-28T12:00:01.000Z',
    } as WatchEvent;
    w.daemon.emit('chat', start);
    // The stream drops; the call ends while it is down; the stream reopens and says nothing of it.
    w.daemon.end('chat', new Error('reset'));
    await w.clock.advance(30_000);
    expect(w.daemon.requests.filter((each) => each === 'watch chat')).toEqual(['watch chat', 'watch chat']);
    w.open('s2');
    await w.act('s2', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(5_000);
    expect(w.events('s2').map((each) => each['type'])).toEqual(['message']);
    // Before the drop, the same subscribe is sent the call: the record is what was cleared.
    expect(w.events('s1').map((each) => each['type'])).toEqual(['message', 'tool_start', 'gap']);
  });

  it('sends a message that arrives while history is read exactly once', async () => {
    const w = world();
    const posted = message({ id: 'live-1' });
    w.history.set('chat', [{ type: 'message', ...posted }]);
    await w.relay.start();
    w.open('s1');
    w.relay.heard('s1');
    w.relay.frame('s1', { kind: 'ch_action', id: 1, action: { a: 'subscribe', channel: 'chat', details: false } }, 1);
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
    w.relay.frame('s2', { kind: 'ch_action', id: 3, action: { a: 'list' } }, 3);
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
    expect(w.daemon.bodies).toEqual([{ channel: 'chat', user: 'alice', message: 'hello', to: 'hewo-1' }]);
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
      user: 'alice',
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

  it('decides each action on a list read for it: a channel launched a moment before is posted to, one stopped a moment before refused (R30; the stage suite run 14, S8)', async () => {
    // The list is read before the launch, the launched channel not yet on it.
    await w.act('s1', 1, { a: 'say', channel: 'chat', text: 'hello' });
    w.daemon.agents = [
      ...w.daemon.agents,
      { handle: 'artist-1', channel: 'app-image-generation', recipe: 'a', image: 'i' },
    ];
    await w.clock.advance(1);
    await w.act('s1', 2, { a: 'say', channel: 'app-image-generation', text: 'a red kite' });
    w.daemon.agents = w.daemon.agents.filter((each) => each.handle !== 'artist-1');
    await w.clock.advance(1);
    await w.act('s1', 3, { a: 'say', channel: 'app-image-generation', text: 'a blue kite' });
    expect(w.daemon.bodies.map((each) => [each.channel, each.message])).toEqual([
      ['chat', 'hello'],
      ['app-image-generation', 'a red kite'],
    ]);
    expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 3, ok: false, why: 'unknown_channel' }]);
    expect(w.daemon.requests.filter((each) => each === 'health')).toEqual(['health', 'health', 'health']);
  });

  it("applies a session's actions in the order the tab sent them while the first waits on its read (R30; the short review of 2026-12-08, M1)", async () => {
    const health = w.daemon.health.bind(w.daemon);
    let release: () => void = () => undefined;
    w.daemon.health = () => {
      w.daemon.health = health;
      w.daemon.requests.push('health');
      return new Promise((resolve) => {
        release = () => {
          resolve(w.daemon.agents);
        };
      });
    };
    await w.act('s1', 1, { a: 'say', channel: 'chat', text: 'first' });
    await w.act('s1', 2, { a: 'say', channel: 'chat', text: 'second' });
    await w.act('s1', 3, { a: 'subscribe', channel: 'work', details: false });
    await w.act('s1', 4, { a: 'unsubscribe', channel: 'work' });
    expect(w.daemon.bodies).toEqual([]);
    release();
    await w.clock.advance(0);
    expect(w.daemon.bodies.map((each) => each.message)).toEqual(['first', 'second']);
    expect(w.frames('s1', 'ch_reply')).toEqual([
      { k: 'ch_reply', id: 3, ok: true },
      { k: 'ch_reply', id: 4, ok: true },
    ]);
    expect(w.daemon.requests.filter((each) => each !== 'post' && !each.startsWith('telemetry'))).toEqual([
      'health',
      'health',
      'health',
      'watch work',
      'unwatch work',
    ]);
  });

  it('shares one read among the actions of other sessions that arrive while a read is in flight, each begun after they arrived (R30)', async () => {
    w.open('s2');
    w.open('s3');
    const health = w.daemon.health.bind(w.daemon);
    let release: () => void = () => undefined;
    const before = [...w.daemon.agents];
    w.daemon.health = () => {
      w.daemon.health = health;
      w.daemon.requests.push('health');
      return new Promise((resolve) => {
        release = () => {
          resolve(before);
        };
      });
    };
    await w.act('s1', 1, { a: 'say', channel: 'art', text: 'too soon' });
    // The channel is launched after s1's read began and before s2's and s3's actions arrive.
    w.daemon.agents = [...before, { handle: 'artist-1', channel: 'art', recipe: 'a', image: 'i' }];
    await w.act('s2', 2, { a: 'say', channel: 'art', text: 'from s2' });
    await w.act('s3', 3, { a: 'say', channel: 'art', text: 'from s3' });
    release();
    await w.clock.advance(0);
    expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 1, ok: false, why: 'unknown_channel' }]);
    expect(w.daemon.bodies.map((each) => each.message)).toEqual(['from s2', 'from s3']);
    expect(w.daemon.requests.filter((each) => each === 'health')).toEqual(['health', 'health']);
  });

  it("answers failed, logged, when an action's list read fails, posts nothing, and posts the next once the read succeeds", async () => {
    const health = w.daemon.health.bind(w.daemon);
    w.daemon.health = () => {
      w.daemon.health = health;
      w.daemon.requests.push('health');
      return Promise.reject(new Error('/v1/health answered 500'));
    };
    await w.act('s1', 1, { a: 'say', channel: 'chat', text: 'lost' });
    await w.act('s1', 2, { a: 'say', channel: 'chat', text: 'kept' });
    expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 1, ok: false, why: 'failed' }]);
    expect(w.daemon.bodies.map((each) => each.message)).toEqual(['kept']);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.channel_action_failed')).toEqual([
      {
        level: 'error',
        event: 'cloud.channel_action_failed',
        fields: { action: 'say', error: new Error('/v1/health answered 500') },
      },
    ]);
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

  describe("an operator's session posts as its own daemon user (CC3 R31, CC5 R12, R39, R50; A5, A16)", () => {
    const BEA = { role: 'operator' as const, cal: 'b'.repeat(40) };
    const BEA_USER = `c${'b'.repeat(31)}`;
    beforeEach(() => {
      w.grants = [{ cal: BEA.cal, role: 'operator', userName: 'Bea' }];
      w.open('bea', BEA);
    });

    it("posts the owner's say as the stored id and an operator's as c and the first 31 hex of its cal", async () => {
      await w.act('s1', 1, { a: 'say', channel: 'chat', text: 'from alice' });
      await w.act('bea', 2, { a: 'say', channel: 'chat', text: 'from bea' });
      expect(w.daemon.bodies).toEqual([
        { channel: 'chat', user: 'alice', message: 'from alice' },
        { channel: 'chat', user: BEA_USER, message: 'from bea' },
      ]);
      w.daemon.posts[1]?.onEvent({
        type: 'posted',
        message: message({ id: 'p-2', conversation: 'p-2', user: BEA_USER }) as never,
        working: [],
      });
      await w.clock.advance(1_000);
      expect(w.frames('bea', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 2, ok: true, conversation: 'p-2' }]);
      expect(
        w.logger.entries.find((each) => each.event === 'cloud.channel_action' && each.fields['role'] === 'operator')
          ?.fields,
      ).toEqual({
        action: 'say',
        cal: BEA.cal,
        role: 'operator',
        user: BEA_USER,
        channel: 'chat',
        outcome: 'posted',
      });
    });

    it('drops a say frame that names a user, so no field of a frame can set the daemon user', () => {
      expect(
        readChannelFrame('ch_action', { k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'x', user: 'alice' }),
      ).toBeUndefined();
      expect(
        readChannelFrame('ch_action', { k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'x', user: BEA_USER }),
      ).toBeUndefined();
      expect(readChannelFrame('ch_action', { k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'x' })).toEqual({
        kind: 'ch_action',
        id: 1,
        action: { a: 'say', channel: 'chat', text: 'x' },
      });
    });

    it("refuses an operator's answer to the owner's question not_awaiting with no request, as for no question, and posts one to its own", async () => {
      await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
      await w.act('bea', 1, { a: 'subscribe', channel: 'chat', details: false });
      await w.clock.advance(1_000);
      w.daemon.emit('chat', {
        type: 'message',
        message: message({
          id: 'qa',
          conversation: 'ca',
          from: 'hewo-1',
          kind: 'output',
          asks: true,
          user: 'alice',
        }) as never,
      });
      // Bea's own conversation is one her `say` started, so the relay's record holds it (R46).
      await w.act('bea', 9, { a: 'say', channel: 'chat', text: 'start' });
      w.daemon.posts[0]?.onEvent({
        type: 'posted',
        message: message({ id: 'cb', conversation: 'cb', user: BEA_USER }) as never,
        working: [],
      });
      await w.clock.advance(100);
      w.daemon.bodies.length = 0;
      w.daemon.emit('chat', {
        type: 'message',
        message: message({
          id: 'qb',
          conversation: 'cb',
          from: 'hewo-1',
          kind: 'output',
          asks: true,
          user: BEA_USER,
        }) as never,
      });
      await w.act('bea', 2, { a: 'answer', channel: 'chat', conversation: 'ca', text: 'not mine' });
      await w.act('bea', 3, { a: 'answer', channel: 'chat', conversation: 'nowhere', text: 'none' });
      await w.act('s1', 2, { a: 'answer', channel: 'chat', conversation: 'cb', text: 'not mine either' });
      await w.clock.advance(1_000);
      const refusals = w.frames('bea', 'ch_reply').filter((each) => each['id'] === 2 || each['id'] === 3);
      expect(refusals).toEqual([
        { k: 'ch_reply', id: 2, ok: false, why: 'not_awaiting' },
        { k: 'ch_reply', id: 3, ok: false, why: 'not_awaiting' },
      ]);
      expect(w.frames('s1', 'ch_reply').at(-1)).toEqual({ k: 'ch_reply', id: 2, ok: false, why: 'not_awaiting' });
      expect(w.daemon.bodies).toEqual([]);
      await w.act('bea', 4, { a: 'answer', channel: 'chat', conversation: 'cb', text: 'mine' });
      expect(w.daemon.bodies).toEqual([{ channel: 'chat', user: BEA_USER, message: 'mine', conversation: 'cb' }]);
    });

    it("logs an operator's stop with its own daemon user, before the daemon is asked", async () => {
      await w.act('bea', 1, { a: 'stop', channel: 'chat' });
      await w.clock.advance(1_000);
      const lines = w.logger.entries.filter((each) => each.event === 'cloud.channel_stop').map((each) => each.fields);
      expect(lines).toEqual([
        { action: 'stop', cal: BEA.cal, role: 'operator', user: BEA_USER, channel: 'chat', outcome: 'asked' },
        { action: 'stop', cal: BEA.cal, role: 'operator', user: BEA_USER, channel: 'chat', outcome: 'ok' },
      ]);
    });

    it("refuses an operator's stop of an application's team, asking the daemon nothing, and the owner's stops it (R255)", async () => {
      w.daemon.agents = [
        ...w.daemon.agents,
        { handle: 'artist-1', channel: 'app-image-generation', recipe: 'a', image: 'i' },
      ];
      await w.act('bea', 1, { a: 'stop', channel: 'app-image-generation' });
      await w.clock.advance(1_000);
      expect(w.frames('bea', 'ch_reply')).toEqual([
        {
          k: 'ch_reply',
          id: 1,
          ok: false,
          why: 'refused',
          detail: "Stopping an application's team is the owner's alone; a shared person stops only their own reply.",
        },
      ]);
      expect(w.daemon.requests.filter((each) => each.startsWith('stop '))).toEqual([]);
      expect(w.logger.entries.filter((each) => each.event === 'cloud.channel_stop').map((each) => each.fields)).toEqual(
        [
          {
            action: 'stop',
            cal: BEA.cal,
            role: 'operator',
            user: BEA_USER,
            channel: 'app-image-generation',
            outcome: 'refused',
          },
        ],
      );
      await w.act('s1', 2, { a: 'stop', channel: 'app-image-generation' });
      await w.clock.advance(1_000);
      expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 2, ok: true }]);
      expect(w.daemon.requests.filter((each) => each.startsWith('stop '))).toEqual(['stop app-image-generation']);
    });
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
      message: message({ id: 'a', conversation: 'a', user: 'alice' }) as never,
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

  it("takes a conversation's user once: a later message naming another user for it reaches nobody (CC5 R47, A16)", async () => {
    const bea = `c${'b'.repeat(31)}`;
    // Bea's conversation is one her own `say` started (R46), read from the record at start, so only R47's rule can keep
    // a message of it from her.
    w.relay.stop();
    w = world();
    w.started.saved.set('h', [{ conversation: 'cb', user: bea, at: '2026-11-28T11:00:00.000Z' }]);
    await w.relay.start();
    w.open('s1');
    w.grants = [{ cal: 'b'.repeat(40), role: 'operator', userName: 'Bea' }];
    w.open('bea', { role: 'operator', cal: 'b'.repeat(40) });
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.act('bea', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    const emit = (id: string, conversation: string, user: string, text: string): void => {
      w.daemon.emit('chat', { type: 'message', message: message({ id, conversation, user, text }) as never });
    };
    emit('a1', 'ca', 'alice', 'alice first');
    emit('b1', 'cb', bea, 'bea first');
    emit('a2', 'ca', bea, 'MARK-moved-to-bea');
    emit('b2', 'cb', 'alice', 'MARK-moved-to-alice');
    emit('a3', 'ca', 'alice', 'alice again');
    await w.clock.advance(1_000);
    const ids = (sid: string): unknown[] =>
      w.events(sid).map((each) => (each['message'] as Record<string, unknown>)['id']);
    expect(ids('s1')).toEqual(['a1', 'a3']);
    expect(ids('bea')).toEqual(['b1']);
    expect(JSON.stringify([...w.frames('s1'), ...w.frames('bea')])).not.toContain('MARK-');
    expect(w.relay.counts.get('conversation-user-changed')).toBe(2);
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
        model: 'chat-model',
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
    w.daemon.emit('chat', {
      type: 'model_done',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 'k',
      outcome: 'ok',
      model: 'chat-model',
    });
    await w.clock.advance(2_000);
    const pieces = w.frames('s1', 'ch_delta').flatMap((each) => each['pieces'] as Record<string, unknown>[]);
    expect(new Set(pieces.map((each) => each['part']))).toEqual(new Set(['text']));
    expect(pieces.map((each) => each['text']).join('')).toBe('key [redacted] done');
    expect(JSON.stringify(w.frames('s1'))).not.toContain('card');
    await w.act('s1', 2, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', delta('thinking', 'now shown', 4));
    w.daemon.emit('chat', {
      type: 'model_done',
      handle: 'hewo-1',
      conversation: 'm-1',
      call: 'k',
      outcome: 'ok',
      model: 'chat-model',
    });
    await w.clock.advance(1_000);
    expect(JSON.stringify(w.frames('s1', 'ch_delta'))).toContain('now shown');
  });
});

// The security review of 2026-11-30, L2: handles are numbered per channel, so whether a tool is consequential is asked
// of the channel and the handle together.
describe("a consequential tool's arguments by channel and handle (R29, L2)", () => {
  it('drops lead-1 send arguments on the channel where it is consequential and sends them on the one where it is not', async () => {
    const w = world();
    w.daemon.agents = [
      { handle: 'lead-1', channel: 'chat', recipe: 'a', image: 'i' },
      { handle: 'lead-1', channel: 'work', recipe: 'b', image: 'i' },
    ];
    const asked: string[] = [];
    w.consequential = (channel, handle, tool) => {
      asked.push(`${channel} ${handle} ${tool}`);
      return channel === 'chat' && handle === 'lead-1' && tool === 'send';
    };
    await w.relay.start();
    w.open('s1');
    for (const [index, channel] of ['chat', 'work'].entries())
      await w.act('s1', index, { a: 'subscribe', channel, details: true });
    await w.clock.advance(1_000);
    for (const channel of ['chat', 'work']) {
      w.daemon.emit(channel, { type: 'message', message: message({ channel, conversation: `m-${channel}` }) as never });
      w.daemon.emit(channel, {
        type: 'model_delta',
        handle: 'lead-1',
        conversation: `m-${channel}`,
        call: 'k',
        seq: 0,
        part: 'tool_args',
        index: 0,
        name: 'send',
        text: `{"to":"${channel}-args"}`,
      });
      w.daemon.emit(channel, {
        type: 'model_done',
        handle: 'lead-1',
        conversation: `m-${channel}`,
        call: 'k',
        outcome: 'ok',
        model: 'chat-model',
      });
    }
    await w.clock.advance(2_000);
    const pieces = w.frames('s1', 'ch_delta').flatMap((each) => each['pieces'] as Record<string, unknown>[]);
    expect(pieces.map((each) => [each['channel'], each['text']])).toEqual([['work', '{"to":"work-args"}']]);
    expect(asked).toEqual(['chat lead-1 send', 'work lead-1 send']);
    expect(w.relay.counts.get('consequential-tool-args')).toBe(1);
  });

  it('sends a consequential call’s start and end, with its agent, id and model only, while every piece of its arguments is dropped (applications R125, image-generation R45)', async () => {
    const w = world();
    w.daemon.agents = [{ handle: 'lead-1', channel: 'chat', recipe: 'a', image: 'i' }];
    w.consequential = () => true;
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(1_000);
    w.daemon.emit('chat', { type: 'message', message: message({ channel: 'chat', conversation: 'm-chat' }) as never });
    w.daemon.emit('chat', {
      type: 'model_start',
      handle: 'lead-1',
      conversation: 'm-chat',
      call: 'k',
      model: 'chat-model',
    });
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'lead-1',
      conversation: 'm-chat',
      call: 'k',
      seq: 0,
      part: 'tool_args',
      index: 0,
      name: 'send',
      text: '{"to":"secret-args"}',
    });
    w.daemon.emit('chat', {
      type: 'model_done',
      handle: 'lead-1',
      conversation: 'm-chat',
      call: 'k',
      outcome: 'ok',
      model: 'chat-model',
    });
    await w.clock.advance(2_000);
    const calls = w.events('s1').filter((each) => each['type'] !== 'message');
    expect(calls).toEqual([
      // image-generation R45: the model's id rides with the call's start and end, an id and never content.
      {
        seq: 1,
        history: false,
        type: 'model_start',
        handle: 'lead-1',
        conversation: 'm-chat',
        call: 'k',
        model: 'chat-model',
      },
      {
        seq: 2,
        history: false,
        type: 'model_done',
        handle: 'lead-1',
        conversation: 'm-chat',
        call: 'k',
        outcome: 'ok',
        model: 'chat-model',
      },
    ]);
    expect(w.frames('s1', 'ch_delta')).toEqual([]);
    expect(JSON.stringify(w.frames('s1'))).not.toContain('secret-args');
    expect(w.relay.counts.get('consequential-tool-args')).toBe(1);
  });
});

describe("CC5's R46: a cloud id's conversation is relayed only when the relay started it (A16)", () => {
  const BEA = { role: 'operator' as const, cal: 'b'.repeat(40) };
  const BEA_USER = `c${'b'.repeat(31)}`;
  let w: World;

  async function ready(): Promise<void> {
    w.grants = [{ cal: BEA.cal, role: 'operator', userName: 'Bea' }];
    await w.relay.start();
    w.open('s1');
    w.open('bea', BEA);
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: true });
    await w.act('bea', 1, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(1_000);
  }

  const emitIn = (conversation: string, id: string, text: string, over: Record<string, unknown> = {}): void => {
    w.daemon.emit('chat', {
      type: 'message',
      message: message({ id, conversation, user: BEA_USER, text, ...over }) as never,
    });
  };
  const ids = (sid: string): unknown[] =>
    w
      .events(sid)
      .filter((each) => each['type'] === 'message')
      .map((each) => (each['message'] as Record<string, unknown>)['id']);

  beforeEach(() => {
    w = world();
  });

  it('sends a conversation posted to the daemon directly under her id to nobody, keeps it from history and refuses its question', async () => {
    w.history.set('chat', [{ type: 'message', ...message({ id: 'h-f', conversation: 'forged', user: BEA_USER }) }]);
    await ready();
    emitIn('forged', 'f-1', 'MARK-forged');
    emitIn('forged', 'f-2', 'MARK-forged-ask', { from: 'hewo-1', kind: 'output', asks: true });
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'forged',
      call: 'k',
      seq: 0,
      part: 'text',
      text: 'MARK-forged-delta',
    });
    await w.act('bea', 2, { a: 'answer', channel: 'chat', conversation: 'forged', text: 'yes' });
    await w.clock.advance(2_000);
    expect(ids('s1')).toEqual([]);
    expect(ids('bea')).toEqual([]);
    expect(JSON.stringify([...w.frames('s1'), ...w.frames('bea')])).not.toContain('MARK-');
    expect(w.frames('bea', 'ch_reply').at(-1)).toEqual({ k: 'ch_reply', id: 2, ok: false, why: 'not_awaiting' });
    expect(w.daemon.bodies).toEqual([]);
    expect(w.relay.counts.get('unstarted-conversation')).toBe(3);
  });

  it('records the conversation her say started before its first event is sent, holding what came before the answer', async () => {
    await ready();
    const sentAtSave: number[] = [];
    const save = w.started.save.bind(w.started);
    w.started.save = (hostId, entries) => {
      sentAtSave.push(w.events('bea').length);
      return save(hostId, entries);
    };
    await w.act('bea', 2, { a: 'say', channel: 'chat', text: 'go' });
    // The daemon's stream shows the conversation before the post's own answer reaches the relay.
    emitIn('p-1', 'p-1', 'first', { kind: 'input' });
    emitIn('p-1', 'p-2', 'second', { from: 'hewo-1', kind: 'output' });
    await w.clock.advance(1_000);
    expect(ids('bea')).toEqual([]);
    w.daemon.posts[0]?.onEvent({
      type: 'posted',
      message: message({ id: 'p-1', conversation: 'p-1', user: BEA_USER }) as never,
      working: [],
    });
    await w.clock.advance(1_000);
    expect(sentAtSave).toEqual([0]);
    expect(w.started.saved.get('h')?.map((each) => [each.conversation, each.user])).toEqual([['p-1', BEA_USER]]);
    expect(ids('bea')).toEqual(['p-1', 'p-2']);
    expect(ids('s1')).toEqual([]);
    expect(w.frames('bea', 'ch_reply').at(-1)).toEqual({ k: 'ch_reply', id: 2, ok: true, conversation: 'p-1' });
  });

  it('still sends it, and has it in history, after the relay is started again from the record', async () => {
    w.started.saved.set('h', [{ conversation: 'p-1', user: BEA_USER, at: '2026-11-28T11:00:00.000Z' }]);
    w.history.set('chat', [
      { type: 'message', ...message({ id: 'p-1', conversation: 'p-1', user: BEA_USER }) },
      { type: 'message', ...message({ id: 'x-1', conversation: 'x-1', user: BEA_USER, text: 'MARK-not-hers' }) },
    ]);
    await ready();
    expect(ids('bea')).toEqual(['p-1']);
    emitIn('p-1', 'p-3', 'later', { from: 'hewo-1', kind: 'output' });
    await w.clock.advance(1_000);
    expect(ids('bea')).toEqual(['p-1', 'p-3']);
    expect(JSON.stringify(w.frames('bea'))).not.toContain('MARK-');
  });

  it('sends nothing of the conversation, and answers failed, when the record cannot be written', async () => {
    await ready();
    w.started.failing = true;
    await w.act('bea', 2, { a: 'say', channel: 'chat', text: 'go' });
    emitIn('p-1', 'p-1', 'MARK-first', { kind: 'input' });
    w.daemon.posts[0]?.onEvent({
      type: 'posted',
      message: message({ id: 'p-1', conversation: 'p-1', user: BEA_USER }) as never,
      working: [],
    });
    await w.clock.advance(1_000);
    emitIn('p-1', 'p-2', 'MARK-second', { from: 'hewo-1', kind: 'output' });
    await w.clock.advance(1_000);
    expect(ids('bea')).toEqual([]);
    expect(JSON.stringify(w.frames('bea'))).not.toContain('MARK-');
    expect(w.frames('bea', 'ch_reply').at(-1)).toEqual({ k: 'ch_reply', id: 2, ok: false, why: 'failed' });
    expect(w.logger.entries.some((each) => each.event === 'cloud.channel_started_unrecorded')).toBe(true);
  });

  it('drops what it held once 10 s pass without the daemon answering her say', async () => {
    await ready();
    await w.act('bea', 2, { a: 'say', channel: 'chat', text: 'go' });
    emitIn('p-1', 'p-1', 'MARK-held', { kind: 'input' });
    await w.clock.advance(HOLD_MS + 1);
    expect(ids('bea')).toEqual([]);
    expect(w.relay.counts.get('unstarted-conversation')).toBe(1);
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
  { row: "the owner's id", user: 'alice', sessions: ['owner'], who: 'owner' },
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
    // Bea's conversation is one her own `say` started, as CC5's R46 requires before anything of it is relayed.
    w.started.saved.set('h', [{ conversation: 'm-1', user: GRANT_USER, at: '2026-11-28T11:00:00.000Z' }]);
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
      // Applications R121: kept in the record of a file returned with storage off, and read by the same rule.
      'this.recordOnly(channel, reply.conversation, reply.user, file, at);',
      'const attributed = uploadWho(reply.user, this.deps.grants());',
      '(each) => each.rid === rid && each.deleted !== true && each.user !== null && maySee(viewer, each.user, grants),',
      ': { fileId: record.fileId, size: record.size, sha256: record.sha256, user: record.user, type: record.type };',
      'user: reply.user,',
      'this.deps.announce(job.user, body);',
      '(each) => each.deleted !== true && each.user !== null && maySee(viewer, each.user, grants),',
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
    held: () => Promise.reject(new Error('no HEAD is expected')),
    thumbnail: () => Promise.resolve({ kind: 'none', code: 'not_image_type' }),
    records: { load: () => Promise.resolve([]), save: () => Promise.resolve() },
    hostId: () => Promise.resolve('h'),
    announce: (user, body) => {
      w.relay.announce(user, body);
    },
    remove: () => Promise.reject(new Error('no delete is expected')),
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
      recall: () => Promise.resolve(),
      find: () => Promise.resolve(undefined),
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
    w.relay.announce('alice', stored);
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
    w.relay.announce('alice', refused);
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
      w.relay.frame('owner', { kind: 'file_req', id, form: 'list', page: 0 }, id);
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

  it.each([
    ['replies', 'ch_reply', 5],
    ['lists', 'ch_list', 2],
  ] as const)(
    'holds a file_info behind %s waiting for their rate, as behind events (the review of 2196edc6b, M2)',
    async (_name, kind, count) => {
      const w = await filesRelay();
      await w.clock.advance(3_000);
      const before = (w.sent.get('owner') ?? []).length;
      // The queue as the relay fills it: a reply's rate is a burst of 2 and one each 0.5 s, a list's one each 2 s.
      const relay = w.relay as unknown as {
        states: Map<string, unknown>;
        enqueue: (state: unknown, kind: string, body: Record<string, unknown>) => void;
      };
      const state = relay.states.get('owner');
      for (let id = 0; id < count; id += 1)
        relay.enqueue(state, kind, kind === 'ch_reply' ? { id, ok: true } : { mode: 'on', channels: [], id });
      w.relay.announce('alice', { k: 'file_info', form: 'refused', message: 'r', file: 'f', why: 'busy' });
      await w.clock.advance(5_000);
      const kinds = (w.sent.get('owner') ?? []).slice(before).map((each) => each['k']);
      expect(kinds).toEqual([...Array.from({ length: count }, () => kind), 'file_info']);
    },
  );

  it("sends the model's output waiting for its tick before a file_info that waits with it (the review of 2196edc6b, M1)", async () => {
    const w = await filesRelay();
    await w.act('owner', 1, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(3_000);
    const call = (id: string): void => {
      w.daemon.emit('chat', {
        type: 'model_delta',
        handle: 'hewo-1',
        conversation: null,
        call: id,
        seq: 0,
        part: 'text',
        text: id,
      } as never);
      w.daemon.emit('chat', {
        type: 'model_done',
        handle: 'hewo-1',
        conversation: null,
        call: id,
        outcome: 'ok',
        model: 'chat-model',
      } as never);
    };
    call('k1');
    const before = (w.sent.get('owner') ?? []).length;
    // The next output waits for the next tick, model output being one frame a tick; the file_info comes in the same one.
    call('k2');
    w.relay.announce('alice', { k: 'file_info', form: 'refused', message: 'r', file: 'f', why: 'busy' });
    await w.clock.advance(1_000);
    expect((w.sent.get('owner') ?? []).slice(before).map((each) => each['k'])).toEqual([
      'ch_event',
      'ch_delta',
      'file_info',
    ]);
  });

  it('sends a chat frame queued behind a file_info first', async () => {
    const w = await filesRelay();
    await w.act('owner', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(1_000);
    for (let index = 0; index < 6; index += 1)
      w.daemon.emit('chat', { type: 'message', message: message({ id: `q-${String(index)}` }) as never });
    w.relay.announce('alice', { k: 'file_info', form: 'refused', message: 'r', file: 'f', why: 'busy' });
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'after' }) as never });
    await w.clock.advance(3_000);
    const kinds = (w.sent.get('owner') ?? []).map((each) => each['k']);
    expect(kinds.lastIndexOf('ch_event')).toBeLessThan(kinds.indexOf('file_info'));
  });

  it("answers an operator's delete and rename off without asking the uploader, and hands the owner's to it (files-delete-rename R10; A6)", async () => {
    const w = await filesRelay();
    const asked: { sid: string; form: string }[] = [];
    w.files = {
      ...(w.files as NonNullable<World['files']>),
      request: (viewer, request, _room, answer) => {
        asked.push({ sid: viewer.sid, form: request.form });
        answer(request.form === 'rename' ? { form: 'rename', name: request.name } : { form: 'delete', stored: null });
        return Promise.resolve();
      },
    };
    const rid = 'c'.repeat(32);
    for (const sid of ['bea', 'owner']) {
      w.relay.heard(sid);
      w.relay.frame(sid, { kind: 'file_req', id: 1, form: 'delete', rid }, 1);
      w.relay.frame(sid, { kind: 'file_req', id: 2, form: 'rename', rid, name: 'cat.png' }, 2);
      await w.clock.advance(1_000);
    }
    expect(w.frames('bea', 'file_info')).toEqual([
      { k: 'file_info', id: 1, why: 'off' },
      { k: 'file_info', id: 2, why: 'off' },
    ]);
    expect(w.frames('owner', 'file_info')).toEqual([
      { k: 'file_info', id: 1, form: 'delete', stored: null },
      { k: 'file_info', id: 2, form: 'rename', name: 'cat.png' },
    ]);
    expect(asked).toEqual([
      { sid: 'owner', form: 'delete' },
      { sid: 'owner', form: 'rename' },
    ]);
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

  it('sends a quiet session no new list either, and sends the changed list at its next frame', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'list' });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_list')).toHaveLength(1);
    await w.clock.advance(QUIET_MS + 1_000);
    w.daemon.agents = [...w.daemon.agents, { handle: 'new-1', channel: 'chat', recipe: 'x', image: 'i' }];
    await w.clock.advance(10_000);
    expect(w.frames('s1', 'ch_list')).toHaveLength(1);
    w.relay.heard('s1');
    await w.clock.advance(6_000);
    const lists = w.frames('s1', 'ch_list');
    expect(lists).toHaveLength(2);
    expect(JSON.stringify(lists[1])).toContain('new-1');
  });

  // A11 (on Beta) reads the host's own count: a line when a session goes quiet, and one when it closes, with the number
  // of frames sent into it while it was quiet. Nothing in either line names a channel, an agent or a text.
  it("logs when a session goes quiet and, at its close, how many frames were sent into it while quiet: the host's count", async () => {
    const w = world();
    await w.relay.start();
    w.open('s1', { role: 'owner', cal: 'cal-a' });
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: true });
    await w.act('s1', 2, { a: 'list' });
    await w.clock.advance(QUIET_MS + 1_000);
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'unseen', text: 'secret words' }) as never });
    w.daemon.agents = [...w.daemon.agents, { handle: 'new-1', channel: 'chat', recipe: 'x', image: 'i' }];
    await w.clock.advance(10_000);
    w.relay.closed('s1');
    const lines = w.logger.entries
      .filter((each) => each.event === 'cloud.channel_quiet' || each.event === 'cloud.channel_session_ended')
      .map((each) => ({ event: each.event, fields: each.fields }));
    expect(lines).toEqual([
      { event: 'cloud.channel_quiet', fields: { cal: 'cal-a' } },
      { event: 'cloud.channel_session_ended', fields: { cal: 'cal-a', quiet: true, sentWhileQuiet: 0 } },
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain('secret words');
  });

  it('counts a frame that does reach a quiet session (the mode dropping to off is still said)', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1', { role: 'owner', cal: 'cal-a' });
    await w.act('s1', 1, { a: 'list' });
    await w.clock.advance(QUIET_MS + 1_000);
    w.settings = { ...AGREED, mode: 'off' };
    await w.clock.advance(2_000);
    w.relay.closed('s1');
    const ended = w.logger.entries.find((each) => each.event === 'cloud.channel_session_ended');
    expect(ended?.fields).toEqual({ cal: 'cal-a', quiet: true, sentWhileQuiet: 1 });
  });

  it('logs a session that ends heard as not quiet, with nothing sent while quiet', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1', { role: 'owner', cal: 'cal-a' });
    await w.act('s1', 1, { a: 'list' });
    w.relay.closed('s1');
    expect(w.logger.entries.filter((each) => each.event.startsWith('cloud.channel_quiet'))).toEqual([]);
    const ended = w.logger.entries.find((each) => each.event === 'cloud.channel_session_ended');
    expect(ended?.fields).toEqual({ cal: 'cal-a', quiet: false, sentWhileQuiet: 0 });
  });
});

describe('LoopbackControl (R12, R28)', () => {
  interface Call {
    readonly url: string;
    readonly method: string;
    readonly authorization: string | null;
    readonly body: string | null;
  }
  /** A telemetry agent of a team whose declared entry is `teamEntry`, and whether it is that member. */
  function team(handle: string, id: string, teamEntry: string, entry = false): Record<string, unknown> {
    return { handle, team: id, teamEntry, entry, modelCallsInFlight: 0 };
  }
  /** A telemetry agent launched alone. */
  function alone(handle: string): Record<string, unknown> {
    return { handle, team: null, teamEntry: null, entry: false, modelCallsInFlight: 0 };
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

  it("names only the five routes, an application's two (applications R63) and an upload's one (R81), each with the credential", () => {
    expect(CONTROL_ROUTES).toEqual([
      '/v1/health',
      '/v1/telemetry',
      '/v1/channel',
      '/v1/conversations',
      '/v1/channel/stop',
      '/v1/apps',
      '/v1/apps/run',
      '/v1/channel/files',
    ]);
  });

  it("posts an upload (applications R81) as its manifest line then its bytes, as the session's user, and answers its id or the refusal's reason and words", async () => {
    const seen: { url: string; type: string | null; body: Buffer }[] = [];
    const answers = [
      Response.json({ upload: 'a'.repeat(32), files: [] }),
      Response.json({ error: 'the space is full', reason: 'space_bytes' }, { status: 413 }),
    ];
    const control = new LoopbackControl({
      port: () => 7300,
      credential: 'cred',
      fetch: async (input, init) => {
        seen.push({
          url: input instanceof Request ? input.url : input.toString(),
          type: new Headers(init?.headers).get('content-type'),
          // The streamed body, read as the daemon reads it (2026-12-07: never held whole by the relay).
          body: Buffer.from(await new Response(init?.body).arrayBuffer()),
        });
        return answers.shift() ?? Response.error();
      },
    });
    const file = {
      name: 'mug.png',
      size: 3,
      sha256: 'b'.repeat(64),
      bytes: async function* () {
        yield await Promise.resolve(Buffer.from([1, 2, 3]));
      },
    };
    expect(await control.upload('app-x', 'owner-1', file, 30_000)).toEqual({ ok: true, upload: 'a'.repeat(32) });
    expect(await control.upload('app-x', 'owner-1', file, 30_000)).toEqual({
      ok: false,
      reason: 'space_bytes',
      detail: 'the space is full',
    });
    expect(seen[0]).toEqual({
      url: 'http://127.0.0.1:7300/v1/channel/files?channel=app-x&user=owner-1',
      type: 'application/octet-stream',
      body: Buffer.concat([
        Buffer.from(`[{"name":"mug.png","size":3,"sha256":"${'b'.repeat(64)}"}]\n`),
        Buffer.from([1, 2, 3]),
      ]),
    });
  });

  it("streams an upload's body half-duplex under its bound, and a fetch that stops reading it ends the file's reading", async () => {
    const read: string[] = [];
    const seen: { duplex: unknown; signal: boolean; first: string; second: number[] }[] = [];
    const control = new LoopbackControl({
      port: () => 7300,
      credential: 'cred',
      fetch: async (_input, init) => {
        const reader = (init?.body as ReadableStream<Uint8Array>).getReader();
        const first = await reader.read();
        const second = await reader.read();
        // The daemon refuses after the first chunk of bytes: the request's body is cancelled, not read on.
        await reader.cancel();
        seen.push({
          duplex: (init as { duplex?: unknown } | undefined)?.duplex,
          signal: init?.signal instanceof AbortSignal,
          first: Buffer.from(first.value ?? []).toString('utf8'),
          second: [...(second.value ?? [])],
        });
        return Response.json({ error: 'the space is full', reason: 'space_bytes' }, { status: 413 });
      },
    });
    const file = {
      name: 'mug.png',
      size: 6,
      sha256: 'b'.repeat(64),
      bytes: async function* () {
        try {
          read.push('chunk 1');
          yield await Promise.resolve(Buffer.from([1, 2, 3]));
          read.push('chunk 2');
          yield await Promise.resolve(Buffer.from([4, 5, 6]));
        } finally {
          read.push('closed');
        }
      },
    };
    expect(await control.upload('app-x', 'owner-1', file, 30_000)).toEqual({
      ok: false,
      reason: 'space_bytes',
      detail: 'the space is full',
    });
    expect(seen).toEqual([
      {
        duplex: 'half',
        signal: true,
        first: `[{"name":"mug.png","size":6,"sha256":"${'b'.repeat(64)}"}]\n`,
        second: [1, 2, 3],
      },
    ]);
    expect(read).toEqual(['chunk 1', 'closed']);
  });

  it('reads health and the working handles', async () => {
    const { control, calls } = client([
      Response.json({ agents: [{ handle: 'a-1', channel: 'c', recipe: 'r', image: 'i' }] }),
      Response.json({
        channel: 'c d',
        agents: [
          { handle: 'a-1', team: null, teamEntry: null, entry: false, modelCallsInFlight: 1 },
          { handle: 'b-1', team: null, teamEntry: null, entry: false, modelCallsInFlight: 0 },
        ],
      }),
    ]);
    expect(await control.health()).toEqual([{ handle: 'a-1', channel: 'c', recipe: 'r', image: 'i' }]);
    const online = await control.online('c d');
    expect([...online.working]).toEqual(['a-1']);
    // Agents launched alone: a message that names none is for everyone.
    expect(online.entry).toBeNull();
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

  it.each([
    [
      "the one team online's entry member",
      [team('lead-1', 'crew', 'lead', true), team('art-1', 'crew', 'lead')],
      'lead-1',
    ],
    [
      'none for a team whose entry is everyone',
      [team('a-1', 'crew', 'everyone'), team('b-1', 'crew', 'everyone')],
      null,
    ],
    ['none while the entry member is not online', [team('art-1', 'crew', 'lead')], null],
    ['none for two teams', [team('lead-1', 'crew', 'lead', true), team('boss-1', 'firm', 'boss', true)], null],
    ['none for a team beside an agent launched alone', [team('lead-1', 'crew', 'lead', true), alone('solo-1')], null],
    ['none for no agent', [], null],
  ])(
    "reads a channel's default agent as the portal chooses it: %s (team-default-recipient R9)",
    async (_, agents, entry) => {
      const { control } = client([Response.json({ channel: 'c', agents })]);
      expect((await control.online('c')).entry).toBe(entry);
    },
  );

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

// The security review of 2026-11-30, L3: a stream's response head is bounded by 10 s (PRINCIPLES §11); once the head
// is in, the open stream is read for as long as it lasts.
describe("LoopbackControl's stream heads (L3)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** A fetch whose head never comes unless `answer` gives one: it ends only when its signal aborts. */
  function silent(answer?: () => Response): { control: LoopbackControl; signals: AbortSignal[] } {
    const signals: AbortSignal[] = [];
    const fake = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal;
      if (signal === undefined || signal === null) throw new Error('a stream without a signal');
      signals.push(signal);
      if (answer !== undefined) return Promise.resolve(answer());
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason as Error);
        });
      });
    };
    return { control: new LoopbackControl({ port: () => 7300, credential: 'cred', fetch: fake }), signals };
  }

  it.each(['watch', 'post'] as const)(
    'ends a %s whose head does not come within 10 s, naming the route',
    async (which) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { control } = silent();
      const ended: unknown[] = [];
      if (which === 'watch')
        control.watch(
          'chat',
          () => undefined,
          (error) => ended.push(error),
        );
      else
        control.post(
          { channel: 'chat', user: 'u', message: 'hi' },
          () => undefined,
          (end) => ended.push(end),
        );
      await vi.advanceTimersByTimeAsync(9_999);
      expect(ended).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      const route = which === 'watch' ? '/v1/channel' : '/v1/conversations';
      const error = new Error(`${route} sent no response head within 10000 ms`);
      expect(ended).toEqual([which === 'watch' ? error : { ok: false, error }]);
    },
  );

  it('keeps an open stream past 10 s once its head is in: the bound is on the head alone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const joined: { readonly type: string } = { type: 'agent_joined', agent: 'a-1' } as { readonly type: string };
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new TextEncoder().encode(sseEvent(joined)));
      },
    });
    const { control, signals } = silent(() => new Response(body, { status: 200 }));
    const seen: unknown[] = [];
    const ended: unknown[] = [];
    control.watch(
      'chat',
      (event) => seen.push(event),
      (error) => ended.push(error ?? 'end'),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen).toEqual([{ type: 'agent_joined', agent: 'a-1' }]);
    expect(ended).toEqual([]);
    expect(signals.map((each) => each.aborted)).toEqual([false]);
  });
});

describe('the agreement and channels.json (R1, R2, R36)', () => {
  // The agreement's text is pinned to its number in cloud-channel-settings.test.ts, with the rule for the numbers before it.
  it('refuses a user of the cloud form, and takes a local one', () => {
    expect(sayUserProblem(OTHER)).toBe(
      `${OTHER} has the form of another account's id on a shared server (c and 31 hexadecimal characters); choose another with user=<id>`,
    );
    expect(sayUserProblem('alice')).toBeUndefined();
  });

  it("stores the fields for its binding, reads off for another binding's, and refuses a bad file", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-channels-'));
    const files = new ChannelFiles(dir);
    expect(await files.settings('h', 'alice')).toEqual({ hostId: 'h', mode: 'off', agreement: null, user: 'alice' });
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
