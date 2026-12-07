// Cloud Connect 5's A16 with its three sessions (the web plan cloud-connect-sharing.md R12, R37, R38, R39, R40, R50):
// the owner's, stored id `alice`, and two operators' of two accounts, Bea and Cy, all subscribed to one channel. The
// other A16 cases, with one operator, are in cloud-channel-relay.test.ts; this file holds what needs the second.

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { channelHistory } from '../../src/daemon/cloud/channel-settings.js';
import { TranscriptFolder, nodeTranscriptFiles } from '../../src/daemon/transcripts/index.js';
import type { WatchEvent } from '../../src/shared/protocol.js';
import { message, world, type World } from '../helpers/channel-relay-world.js';

const CAL_HEX = 40;
const USER_HEX = 31;
const SHA_HEX = 64;
const SETTLE_MS = 100;
const DAYS = 2;
const ARGS_SEQ = 2;
/** The text of an empty list of frames. */
const NOTHING_SENT = '[]'.length;
/** The action ids each test sends; any distinct numbers serve. */
const ID = {
  list: 1,
  subscribe: 2,
  first: 10,
  second: 11,
  third: 12,
  own: 20,
  stop: 30,
  refused: 40,
  refusedNext: 41,
  acted: 50,
} as const;
const ALICE = 'alice';
const USER7 = 'user-7';
const BEA_CAL = 'b'.repeat(CAL_HEX);
const CY_CAL = 'd'.repeat(CAL_HEX);
const BEA = `c${'b'.repeat(USER_HEX)}`;
const CY = `c${'d'.repeat(USER_HEX)}`;
/** Session ids no frame text could hold by chance. */
const OWNER_SID = 'sid-owner-x1';
const BEA_SID = 'sid-bea-x2';
const CY_SID = 'sid-cy-x3';
const AT = '2026-11-28T11:00:00.000Z';
const HISTORY_MOST = 50;
const PER_USER_PER_DAY = 15;
const FIVE_SECONDS = 5_000;

/** Runs `each` over `items` one after another, as the relay would hear them. */
const inTurn = <T>(items: readonly T[], each: (item: T) => Promise<void>): Promise<void> =>
  items.reduce<Promise<void>>((before, item) => before.then(() => each(item)), Promise.resolve());
/** Emits every conversation's whole stream into the channel. */
const streamAll = (conversations: readonly Conversation[]): void => {
  conversations.forEach((conversation) => {
    stream(conversation).forEach((event) => {
      w.daemon.emit('chat', event);
    });
  });
};

/** Each conversation of the stream and its user: alice's, a local user's, and one started by each operator's `say`. */
const CONVERSATIONS = { ca: ALICE, c7: USER7, cb: BEA, cy: CY } as const;
type Conversation = keyof typeof CONVERSATIONS;
const ALL = Object.keys(CONVERSATIONS) as Conversation[];
/** What each session may see (R37): the owner the two that are not of the cloud form, each operator its own. */
const ALLOWED: Readonly<Record<string, readonly Conversation[]>> = {
  [OWNER_SID]: ['ca', 'c7'],
  [BEA_SID]: ['cb'],
  [CY_SID]: ['cy'],
};
const SIDS = [OWNER_SID, BEA_SID, CY_SID];
const allowed = (sid: string): readonly Conversation[] => {
  const own = ALLOWED[sid];
  if (own === undefined) throw new Error(`no session ${sid}`);
  return own;
};

let w: World;

/** Long enough for every queued frame at ch_event's 4 a second (relay-frames.ts), in steps shorter than R33's 30 s quiet. */
const DRAIN_MS = 60_000;
const DRAIN_STEP_MS = 10_000;
/** Lets the relay send all it holds, each tab heard at every step so none goes quiet. */
const drain = (): Promise<void> =>
  inTurn(
    Array.from({ length: DRAIN_MS / DRAIN_STEP_MS }, () => DRAIN_STEP_MS),
    async (ms) => {
      SIDS.forEach((sid) => {
        w.relay.heard(sid);
      });
      await w.clock.advance(ms);
    },
  );

/** Everything one conversation carries, each piece with its conversation's own marker. */
function stream(conversation: Conversation): WatchEvent[] {
  const user = CONVERSATIONS[conversation];
  const delta = (seq: number, part: 'text' | 'thinking'): WatchEvent => ({
    type: 'model_delta',
    handle: 'hewo-1',
    conversation,
    call: `k-${conversation}`,
    seq,
    part,
    text: `MARK-${conversation}-${part}`,
  });
  return [
    {
      type: 'message',
      message: message({
        id: `${conversation}-in`,
        conversation,
        user,
        text: `MARK-${conversation}-input`,
        attachments: [
          {
            path: `/channel/upload-0123456789abcdef/FILE-${conversation}-in.txt`,
            size: 1,
            sha256: '0'.repeat(SHA_HEX),
          },
        ],
      }) as never,
    },
    delta(0, 'text'),
    delta(1, 'thinking'),
    {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation,
      call: `k-${conversation}`,
      seq: ARGS_SEQ,
      part: 'tool_args',
      index: 0,
      name: 'search',
      text: `{"q":"MARK-${conversation}-args"}`,
    },
    {
      type: 'model_done',
      handle: 'hewo-1',
      conversation,
      call: `k-${conversation}`,
      outcome: 'ok',
      model: 'chat-model',
    },
    {
      type: 'tool_start',
      handle: 'hewo-1',
      conversation,
      call: `t-${conversation}`,
      module: 'm',
      tool: 'search',
      summary: `MARK-${conversation}-summary`,
      at: AT,
    },
    {
      type: 'tool_done',
      handle: 'hewo-1',
      conversation,
      call: `t-${conversation}`,
      module: 'm',
      tool: 'search',
      at: AT,
      durationMs: 1,
      outcome: 'ok',
    },
    {
      type: 'message',
      message: message({
        id: `${conversation}-out`,
        conversation,
        user,
        from: 'hewo-1',
        kind: 'output',
        text: `MARK-${conversation}-output`,
        files: [
          { id: `f-${conversation}`, name: `FILE-${conversation}-out.txt`, size: 1, sha256: '1'.repeat(SHA_HEX) },
        ],
      }) as never,
    },
  ];
}

/** The text of every frame a session was sent, and of those sent after `from` (an index into its frames). */
const sentText = (sid: string, from = 0): string => JSON.stringify(w.frames(sid).slice(from));

/** What of another session's a frame must not hold (R40): its conversations' markers, ids and file names, and its users' ids. */
function foreign(sid: string): string[] {
  const others = ALL.filter((each) => !allowed(sid).includes(each));
  const users = [...new Set(others.map((each) => CONVERSATIONS[each]))].filter(
    (user) => !allowed(sid).some((own) => CONVERSATIONS[own] === user),
  );
  return [
    ...others.flatMap((each) => [
      `MARK-${each}`,
      `"${each}-in"`,
      `"${each}-out"`,
      `FILE-${each}`,
      `"conversation":"${each}"`,
    ]),
    ...users.map((user) => `"${user}"`),
  ];
}

/** Two transcript day files of the channel, each with 15 messages of each of the four users (R38's fixture). */
async function historyFiles(): Promise<{ dir: string; lines: readonly unknown[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-operators-'));
  await mkdir(join(dir, 'chat'));
  const day = (date: string): string =>
    ALL.flatMap((conversation) =>
      Array.from({ length: PER_USER_PER_DAY }, (_, index) =>
        JSON.stringify({
          type: 'message',
          ...message({
            id: `h-${date}-${conversation}-${String(index)}`,
            conversation,
            user: CONVERSATIONS[conversation],
            text: `old ${conversation}`,
          }),
        }),
      ),
    ).join('\n') + '\n';
  await writeFile(join(dir, 'chat', '2026-11-27.jsonl'), day('27'));
  await writeFile(join(dir, 'chat', '2026-11-28.jsonl'), day('28'));
  const lines = await channelHistory(new TranscriptFolder({ dir, files: nodeTranscriptFiles }), 'chat');
  return { dir, lines };
}

let historyDir: string | undefined;

async function three(): Promise<void> {
  w = world();
  if (w.settings === undefined) throw new Error('the world has no settings');
  w.settings = { ...w.settings, user: ALICE };
  // Each operator's conversation is one its own `say` started, so the relay's record holds it (R46).
  w.started.saved.set('h', [
    { conversation: 'cb', user: BEA, at: AT },
    { conversation: 'cy', user: CY, at: AT },
  ]);
  w.grants = [
    { cal: BEA_CAL, role: 'operator', userName: 'Bea' },
    { cal: CY_CAL, role: 'operator', userName: 'Cy' },
  ];
  const { dir, lines } = await historyFiles();
  historyDir = dir;
  w.history.set('chat', [...lines]);
  await w.relay.start();
  w.open(OWNER_SID);
  w.open(BEA_SID, { role: 'operator', cal: BEA_CAL });
  w.open(CY_SID, { role: 'operator', cal: CY_CAL });
  await inTurn(SIDS, async (sid) => {
    await w.act(sid, ID.list, { a: 'list' });
    await w.act(sid, ID.subscribe, { a: 'subscribe', channel: 'chat', details: true });
  });
  await drain();
}

const messageEvents = (sid: string, history: boolean): Record<string, unknown>[] =>
  w
    .events(sid)
    .filter((each) => each['history'] === history && each['type'] === 'message')
    .map((each) => each['message'] as Record<string, unknown>);

beforeEach(async () => {
  await three();
});

afterEach(async () => {
  w.relay.stop();
  if (historyDir !== undefined) await rm(historyDir, { recursive: true });
  historyDir = undefined;
});

describe('three sessions on one channel (A16; R37, R40)', () => {
  it("sends each session exactly its own conversations' events, and no frame holds another's marker, id, file name or user", async () => {
    const before = new Map(SIDS.map((sid) => [sid, w.frames(sid).length]));
    streamAll(ALL);
    await drain();
    SIDS.forEach((sid) => {
      const live = messageEvents(sid, false);
      expect(new Set(live.map((each) => each['conversation'])), sid).toEqual(new Set(ALLOWED[sid]));
      const text = sentText(sid, before.get(sid));
      allowed(sid).forEach((own) => {
        expect(text, `${sid} gets ${own}`).toContain(`MARK-${own}-input`);
      });
      foreign(sid).forEach((other) => {
        expect(text, `${sid} must not hold ${other}`).not.toContain(other);
      });
    });
  });

  it('drops and counts an event of a conversation with no message yet seen, and sends it to nobody', async () => {
    const before = new Map(SIDS.map((sid) => [sid, w.frames(sid).length]));
    w.daemon.emit('chat', {
      type: 'model_delta',
      handle: 'hewo-1',
      conversation: 'unseen',
      call: 'k',
      seq: 0,
      part: 'text',
      text: 'MARK-unseen',
    });
    await drain();
    SIDS.forEach((sid) => {
      expect(sentText(sid, before.get(sid)), sid).not.toContain('MARK-unseen');
    });
    expect(w.relay.counts.get('unplaced-conversation')).toBe(1);
  });

  it('sends every session the same channel list, and an agent status that belongs to no conversation to all three', async () => {
    const lists = SIDS.map((sid) => w.frames(sid, 'ch_list'));
    expect(lists[0]).not.toEqual([]);
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[2]).toEqual(lists[0]);
    w.daemon.emit('chat', { type: 'agent_joined', agent: 'new-1' });
    await drain();
    SIDS.forEach((sid) => {
      expect(
        w.events(sid).filter((each) => each['type'] === 'agent_joined'),
        sid,
      ).toHaveLength(1);
    });
  });

  it("numbers each session's events with no gap, and sends no gap event, while the others' conversations stream", async () => {
    streamAll(ALL);
    await drain();
    SIDS.forEach((sid) => {
      const seqs = w.frames(sid, 'ch_event').map((each) => Number(each['seq']));
      expect(seqs.length, sid).toBeGreaterThan(0);
      // Each number is one more than the one before it.
      expect(new Set(seqs.map((seq, index) => seq - index)).size, sid).toBe(1);
      expect(
        w.events(sid).filter((each) => each['type'] === 'gap'),
        sid,
      ).toEqual([]);
    });
  });
});

describe("an owner's session never gets an operator's conversation, whatever its cal (A16; R37)", () => {
  it("sends nothing of Bea's to an owner's session that carries Bea's own cal", async () => {
    const twin = 'sid-owner-twin-x4';
    w.open(twin, { role: 'owner', cal: BEA_CAL });
    await w.act(twin, ID.subscribe, { a: 'subscribe', channel: 'chat', details: true });
    const before = w.frames(twin).length;
    streamAll(['cb']);
    await drain();
    expect(sentText(twin, before)).not.toContain('MARK-cb');
    expect(w.frames(BEA_SID).some((each) => JSON.stringify(each).includes('MARK-cb-input'))).toBe(true);
  });
});

describe("history from two day files of all three users' lines (A16; R38)", () => {
  it("holds only each session's own message lines, up to 50", () => {
    const owner = messageEvents(OWNER_SID, true);
    expect(owner).toHaveLength(HISTORY_MOST);
    expect(new Set(owner.map((each) => each['user']))).toEqual(new Set([ALICE, USER7]));
    // The newest 50 of the owner's 60: all of the second day's 30 and the last 20 of the first's.
    expect(owner.at(-1)?.['id']).toBe(`h-28-c7-${String(PER_USER_PER_DAY - 1)}`);
    (
      [
        [BEA_SID, BEA],
        [CY_SID, CY],
      ] as const
    ).forEach(([sid, user]) => {
      const lines = messageEvents(sid, true);
      expect(lines, sid).toHaveLength(PER_USER_PER_DAY * DAYS);
      expect(new Set(lines.map((each) => each['user'])), sid).toEqual(new Set([user]));
    });
  });
});

describe('answers across the three (A16; R39)', () => {
  const ask = (conversation: Conversation): void => {
    w.daemon.emit('chat', {
      type: 'message',
      message: message({
        id: `q-${conversation}`,
        conversation,
        user: CONVERSATIONS[conversation],
        from: 'hewo-1',
        kind: 'output',
        asks: true,
      }) as never,
    });
  };

  it("refuses each answer to another's question not_awaiting with no request, byte for byte as for no conversation, and posts each to its own", async () => {
    (['ca', 'cb', 'cy'] as const).forEach(ask);
    await w.clock.advance(SETTLE_MS);
    w.daemon.bodies.length = 0;
    const tries: readonly (readonly [string, number, string])[] = [
      [BEA_SID, ID.first, 'ca'],
      [BEA_SID, ID.second, 'cy'],
      [CY_SID, ID.first, 'cb'],
      [OWNER_SID, ID.first, 'cb'],
      [OWNER_SID, ID.second, 'cy'],
      [BEA_SID, ID.third, 'nowhere'],
    ];
    await inTurn(tries, ([sid, id, conversation]) =>
      w.act(sid, id, { a: 'answer', channel: 'chat', conversation, text: 'MARK-answer' }),
    );
    await drain();
    const refusal = (sid: string, id: number): Record<string, unknown> | undefined =>
      w.frames(sid, 'ch_reply').find((each) => each['id'] === id);
    tries.forEach(([sid, id]) => {
      expect(refusal(sid, id), `${sid} ${String(id)}`).toEqual({ k: 'ch_reply', id, ok: false, why: 'not_awaiting' });
    });
    expect(w.daemon.bodies).toEqual([]);
    await w.act(BEA_SID, ID.own, { a: 'answer', channel: 'chat', conversation: 'cb', text: 'bea own' });
    await w.act(CY_SID, ID.own, { a: 'answer', channel: 'chat', conversation: 'cy', text: 'cy own' });
    await w.act(OWNER_SID, ID.own, { a: 'answer', channel: 'chat', conversation: 'ca', text: 'alice own' });
    expect(w.daemon.bodies).toEqual([
      { channel: 'chat', user: BEA, message: 'bea own', conversation: 'cb' },
      { channel: 'chat', user: CY, message: 'cy own', conversation: 'cy' },
      { channel: 'chat', user: ALICE, message: 'alice own', conversation: 'ca' },
    ]);
  });
});

describe("one operator's stop, as the other two see it (A16; R40)", () => {
  it('leaves nothing of Bea, her cal, her session or her role in any frame the others get in the next 5 seconds', async () => {
    const before = new Map(SIDS.map((sid) => [sid, w.frames(sid).length]));
    await w.act(BEA_SID, ID.stop, { a: 'stop', channel: 'chat' });
    streamAll(['ca', 'cy']);
    w.daemon.emit('chat', { type: 'agent_left', agent: 'hewo-1', detail: 'stopped' });
    await w.clock.advance(FIVE_SECONDS);
    [OWNER_SID, CY_SID].forEach((sid) => {
      const text = sentText(sid, before.get(sid));
      expect(text.length, sid).toBeGreaterThan(NOTHING_SENT);
      [BEA, BEA_CAL, BEA_SID, 'Bea'].forEach((mark) => {
        expect(text, `${sid} must not hold ${mark}`).not.toContain(mark);
      });
    });
    // The owner's session is told of no role at all; Cy's frames name none either, so none can be Bea's.
    expect(sentText(OWNER_SID, before.get(OWNER_SID))).not.toContain('operator');
    expect(sentText(CY_SID, before.get(CY_SID))).not.toContain('operator');
  });
});

describe('the action log, acted on and refused (A16; R50)', () => {
  const lines = (): Record<string, unknown>[] =>
    w.logger.entries
      .filter((each) => each.event === 'cloud.channel_action' || each.event === 'cloud.channel_stop')
      .map((each) => each.fields);

  it("writes one line for each refused say, answer and stop, from the owner's session and an operator's, with the cloud id and no text", async () => {
    w.logger.entries.length = 0;
    await w.act(OWNER_SID, ID.refused, {
      a: 'answer',
      channel: 'chat',
      conversation: 'nowhere',
      text: 'MARK-refused-1',
    });
    await w.act(BEA_SID, ID.refused, { a: 'answer', channel: 'chat', conversation: 'ca', text: 'MARK-refused-2' });
    await w.act(BEA_SID, ID.refusedNext, { a: 'say', channel: 'chat', text: 'MARK-refused-3', to: 'no-such-agent' });
    await w.act(CY_SID, ID.refused, { a: 'say', channel: 'nowhere', text: 'MARK-refused-4' });
    await w.act(CY_SID, ID.refusedNext, { a: 'stop', channel: 'nowhere' });
    await drain();
    expect(lines()).toEqual([
      {
        action: 'answer',
        cal: `cal-${OWNER_SID}`,
        role: 'owner',
        user: ALICE,
        channel: 'chat',
        outcome: 'not_awaiting',
      },
      { action: 'answer', cal: BEA_CAL, role: 'operator', user: BEA, channel: 'chat', outcome: 'not_awaiting' },
      { action: 'say', cal: BEA_CAL, role: 'operator', user: BEA, channel: 'chat', outcome: 'unknown_channel' },
      { action: 'say', cal: CY_CAL, role: 'operator', user: CY, channel: 'nowhere', outcome: 'unknown_channel' },
      { action: 'stop', cal: CY_CAL, role: 'operator', user: CY, channel: 'nowhere', outcome: 'unknown_channel' },
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain('MARK-');
    expect(w.daemon.bodies).toEqual([]);
  });

  it('writes the line of an acted-on say, answer and stop with no text of any message', async () => {
    streamAll(ALL);
    await drain();
    w.logger.entries.length = 0;
    await w.act(OWNER_SID, ID.acted, { a: 'say', channel: 'chat', text: 'MARK-said' });
    w.daemon.posts.at(-1)?.onEvent({
      type: 'posted',
      message: message({ id: 'p-a', conversation: 'p-a', user: ALICE }) as never,
      working: [],
    });
    await w.act(CY_SID, ID.acted, { a: 'stop', channel: 'chat' });
    await drain();
    expect(lines()).toEqual([
      { action: 'say', cal: `cal-${OWNER_SID}`, role: 'owner', user: ALICE, channel: 'chat', outcome: 'posted' },
      { action: 'stop', cal: CY_CAL, role: 'operator', user: CY, channel: 'chat', outcome: 'asked' },
      { action: 'stop', cal: CY_CAL, role: 'operator', user: CY, channel: 'chat', outcome: 'ok' },
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain('MARK-');
  });
});
