// The clauses of the web plan cloud-connect-live-channels's acceptance criteria that no earlier test names, found when
// each criterion was read clause by clause against the tests (2026-11-29): A1's agreement text, its tab frames that try
// to set the mode and its status lines' source, A3's relay that sends no heartbeat and asks for no token, A4's history
// with no file, A5's operator session and its log lines, A6's pieces (a tool's arguments, a secret in thinking and in a
// tool's arguments, 100 pieces in a second, a full queue, a slow session, the minute's megabyte, a 300 KB event), A13's
// five routes and A14's history lines of another account. The relay is driven as
// tests/unit/cloud-channel-relay.test.ts drives it, by the shared world in tests/helpers/channel-relay-world.ts.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { EVENT_FRAME_BYTES } from '../../src/daemon/cloud/channel-content.js';
import { CONTROL_ROUTES } from '../../src/daemon/cloud/channel-control.js';
import { agreementText } from '../../src/daemon/cloud/channel-settings.js';
import { readTabFrame } from '../../src/daemon/cloud/relay-frames.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { WatchEvent } from '../../src/shared/protocol.js';
import { OTHER, SECRET, message, world, type World } from '../helpers/channel-relay-world.js';

const CLOUD_DIR = join(__dirname, '..', '..', 'src', 'daemon', 'cloud');
const SECOND = 1_000;
const TWO_SECONDS = 2_000;
const FIVE_SECONDS = 5_000;
const TEN_SECONDS = 10_000;
const MINUTE_MS = 60_000;
const TWO_MINUTES = 120_000;
const FIVE_MINUTES = 300_000;
const MEGABYTE = 1_048_576;
const CAL_HEX = 40;
const DAEMON_USER_HEX = 31;
const QUARTER_SECOND = 250;
const TENTH_OF_A_SECOND = 10;
const THREE_HUNDRED_MS = 300;
const PIECES_A_SECOND = 100;
const MAX_DELTA_FRAMES_A_SECOND = 4;
const QUEUE_BURST = 300;
const SLOW_BURST = 20;
const BIG_FRAMES = 280;
const BIG_TEXT = 90_000;
const LONG_TEXT = 300_000;
const CUT_TEXT = 262_144;
const THREE_PARTS = 3;
const SIX_ACTIONS = 6;
const SPLIT_AT = 10;
const SPLIT_AT_ARGS = 7;
const FIRST_FRAMES_MIN = 10;

const TOKEN_OR_HEARTBEAT = ['requestToken', 'relayTokenRequest', 'relay-token', 'heartbeat'];
const COMMENT_STARTS = ['//', '*', '/*'];
const ROUTE_START = '/v1/';
const QUOTES = ["'", '"', '`'];

/** Whether `name` is one of the channel relay's own modules, "channel-relay.ts" and not "relay.ts". */
function isChannelFile(name: string): boolean {
  return name.startsWith('channel-') && name.endsWith('.ts');
}

/** Runs `step(index)` for each of `count` one after the other, each awaited. */
function times(count: number, step: (index: number) => Promise<void>): Promise<void> {
  return Array.from({ length: count }).reduce<Promise<void>>(async (before, _each, index) => {
    await before;
    await step(index);
  }, Promise.resolve());
}

/** Frame ids for a session's actions, 1, 2, 3 and so on. */
function ids(): () => number {
  let last = 0;
  return () => {
    last += 1;
    return last;
  };
}

function noComments(source: string): string {
  return source
    .split('\n')
    .filter((line) => !COMMENT_STARTS.some((start) => line.trimStart().startsWith(start)))
    .join('\n');
}

describe('the agreement text names what the plan says it names (A1, R1)', () => {
  const text = agreementText('some-user');

  it.each([
    ['reading channels, agents and every message', "read   this server's channels: the agents on them, every message"],
    ['the reply and its thinking, as written', "each model's reply\n         and its thinking as they are written"],
    ['each tool call with its arguments', 'each tool call with its arguments'],
    [
      'the telemetry row: CPU use, GPU use, memory, disk, agents, model ids, applications and their jobs, the 15 seconds, the 15 minutes in memory, and the program names for the owner while memory is low',
      "see    this server's load: CPU use, GPU use, memory, free disk, the number of running\n         agents, the ids of the loaded models, the names of installed applications and\n         the progress of their jobs. The server measures its load every 15 seconds while\n         it runs and keeps the last 15 minutes in memory only. Your browser receives them\n         while this server's page is open, starting with the minutes it already holds.\n         While memory is low, you alone also see the short names of the programs using\n         the most memory and how much each uses, never their arguments, files or paths",
    ],
    [
      'writing: a message, an answer, a stop',
      "write  to them: send a message to an agent, answer an agent's question, stop a channel",
    ],
    [
      'encrypted between the browser and the server, delivered and not stored',
      "It travels encrypted between your browser and your server, through SimplyAutonomous.AI's\nservers, which deliver it and do not store it.",
    ],
    ['the contents of files are not sent', 'The contents of files are not sent.'],
    [
      'the use row: applications with an API of their own, their requests, answers and live results, starting a team, and the people shared with',
      "  use    this server's applications that have an API of their own: send them requests, read\n         their answers and live results, and start their team with a message; the people\n         you share this server with can too, each seeing only the conversations they started",
    ],
    [
      "the outside services an application's team may send what is typed to, from this server and at the account's own cost",
      "An application's team may send what you type to outside services you have set up on this\nserver; that goes from this server, not through SimplyAutonomous.AI, and what it uses\ncounts against your account with them, whoever typed it.",
    ],
    ['the user id its messages are posted as', 'Messages from the website are posted as the user some-user.'],
    [
      'never read the code to anyone',
      'Never read the code below to anyone, or type it on a page someone sent you:\nwhoever enters it gets this access.',
    ],
    [
      'the watch command, and that the website sends applications nothing but reads',
      'asha --cloud channels watch   read only (the website sends applications nothing but reads)',
    ],
    ['the off command', 'asha --cloud channels off     neither read nor write'],
    ['the apps off command', 'asha --cloud apps off         no application can start a team or send requests'],
    ['the telemetry off command', 'asha --cloud telemetry off    no load figures'],
    ['Enter to agree, Ctrl-C to stop', 'Press Enter to agree and bind, or Ctrl-C to stop.'],
  ])('says %s', (_what, words) => {
    expect(text).toContain(words);
  });

  // Text 4's four changes (the owner's answer of 2026-12-16): each stands once, in its place, word for word.
  it('has each new row of text 4 once, in its place', () => {
    const rows = [
      "  use    this server's applications that have an API of their own: send them requests, read\n         their answers and live results, and start their team with a message; the people\n         you share this server with can too, each seeing only the conversations they started",
      "An application's team may send what you type to outside services you have set up on this\nserver; that goes from this server, not through SimplyAutonomous.AI, and what it uses\ncounts against your account with them, whoever typed it.",
      'asha --cloud channels watch   read only (the website sends applications nothing but reads)',
      'asha --cloud apps off         no application can start a team or send requests',
    ];
    rows.forEach((row) => {
      expect(text.split(row).length - 1).toBe(1);
    });
    const at = (words: string): number => text.indexOf(words);
    expect(at("write  to them: send a message to an agent, answer an agent's question, stop a channel")).toBeLessThan(
      at(rows[0] ?? ''),
    );
    expect(at(rows[0] ?? '')).toBeLessThan(at('It travels encrypted between your browser and your server'));
    expect(at('The contents of files are not sent.')).toBeLessThan(at(rows[1] ?? ''));
    expect(at(rows[1] ?? '')).toBeLessThan(at('Messages from the website are posted as the user some-user.'));
    expect(at('asha --cloud channels off     neither read nor write')).toBeLessThan(at(rows[3] ?? ''));
    expect(at(rows[3] ?? '')).toBeLessThan(at('asha --cloud telemetry off    no load figures'));
  });

  it('puts the sentence about the code before the commands, and the Enter line last', () => {
    expect(text.indexOf('Never read the code')).toBeLessThan(text.indexOf('asha --cloud channels watch'));
    expect(text.endsWith('Press Enter to agree and bind, or Ctrl-C to stop.')).toBe(true);
  });
});

describe('a tab frame that tries to change the mode is refused whole (A1, R3, R36)', () => {
  const tries: readonly Record<string, unknown>[] = [
    { k: 'ch_action', id: 1, a: 'mode', mode: 'on' },
    { k: 'ch_action', id: 1, a: 'channels', mode: 'on' },
    { k: 'ch_action', id: 1, a: 'agree' },
    { k: 'ch_action', id: 1, a: 'list', mode: 'on' },
    { k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'x', mode: 'on' },
    { k: 'ch_list', mode: 'on', channels: [] },
  ];

  it.each(tries.map((each) => [JSON.stringify(each), each] as const))('refuses %s', (_name, frame) => {
    expect(readTabFrame(Buffer.from(JSON.stringify(frame))).ok).toBe(false);
  });
});

/** Each action's exact fields, the form `readTabFrame` takes: the control a missing, an extra and a mistyped field are made from. */
const VALID_ACTIONS: readonly Record<string, unknown>[] = [
  { a: 'list' },
  { a: 'subscribe', channel: 'chat', details: true },
  { a: 'unsubscribe', channel: 'chat' },
  { a: 'say', channel: 'chat', text: 'hi' },
  { a: 'say', channel: 'chat', text: 'hi', to: 'a-1' },
  { a: 'answer', channel: 'chat', conversation: 'm-1', text: 'yes' },
  { a: 'stop', channel: 'chat' },
];
const MISTYPES: readonly unknown[] = [7, true, 'yes', null, ['x'], { x: 1 }];
const OPTIONAL_FIELDS = ['to'];
const ACTION_ID = 1;

function tabFrame(fields: Record<string, unknown>): boolean {
  return readTabFrame(Buffer.from(JSON.stringify({ k: 'ch_action', id: ACTION_ID, ...fields }))).ok;
}

describe('each of the six actions, with a field missing, one more and one of the wrong type, is dropped (A1, R3)', () => {
  it.each(VALID_ACTIONS.map((each) => [JSON.stringify(each), each] as const))(
    'takes %s as written',
    (_name, fields) => {
      expect(tabFrame(fields)).toBe(true);
    },
  );

  it.each(VALID_ACTIONS.map((each) => [JSON.stringify(each), each] as const))(
    'refuses %s with an extra field, and with the id missing',
    (_name, fields) => {
      expect(tabFrame({ ...fields, extra: 'x' })).toBe(false);
      expect(readTabFrame(Buffer.from(JSON.stringify({ k: 'ch_action', ...fields }))).ok).toBe(false);
    },
  );

  it.each(VALID_ACTIONS.map((each) => [JSON.stringify(each), each] as const))(
    'refuses %s with each field but the action missing, and with each of them of every wrong type',
    (_name, fields) => {
      const named = Object.keys(fields).filter((key) => key !== 'a');
      const missing = named.map((key) => ({ ...fields, [key]: undefined }));
      // A boolean is the right type of `details` and a string of every other field, so those are not mistakes.
      const mistyped = named.flatMap((key) =>
        MISTYPES.filter((value) => typeof value !== (key === 'details' ? 'boolean' : 'string')).map((value) => ({
          ...fields,
          [key]: value,
        })),
      );
      // Only `to` may be left out; a frame without any other field must be refused.
      const required = missing.filter((_each, index) => !OPTIONAL_FIELDS.includes(named[index] ?? ''));
      expect([...required, ...mistyped].filter(tabFrame)).toEqual([]);
    },
  );

  it('refuses an action that is not one of the six, a missing action and an action of the wrong type', () => {
    expect([{ a: 'mode' }, { a: 'LIST' }, {}, ...MISTYPES.map((value) => ({ a: value }))].filter(tabFrame)).toEqual([]);
  });
});

describe('the relay asks for no token and sends no heartbeat (A3, R35)', () => {
  it('sends only the kinds of this project over five quiet minutes with a session open', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    const next = ids();
    await w.act('s1', next(), { a: 'list' });
    await w.act('s1', next(), { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(FIVE_MINUTES);
    const kinds = w.frames('s1').map((each) => String(each['k']));
    expect(kinds.length).toBeGreaterThan(0);
    expect(kinds.every((each) => ['ch_reply', 'ch_list', 'ch_event'].includes(each))).toBe(true);
  });

  it('has no code that asks the mint for a token or sends a heartbeat', () => {
    const files = readdirSync(CLOUD_DIR).filter(isChannelFile);
    expect(files.toSorted(byCodeUnit)).toEqual([
      'channel-content.ts',
      'channel-control.ts',
      'channel-frames.ts',
      'channel-relay.ts',
      'channel-settings.ts',
    ]);
    files.forEach((file) => {
      const source = noComments(readFileSync(join(CLOUD_DIR, file), 'utf8'));
      expect(
        TOKEN_OR_HEARTBEAT.filter((word) => source.includes(word)),
        file,
      ).toEqual([]);
    });
  });
});

describe('the relay calls only the five routes (A13, R28)', () => {
  it('names a /v1/ path in its sources only from the five', () => {
    const named = new Set<string>();
    readdirSync(CLOUD_DIR)
      .filter(isChannelFile)
      .forEach((file) => {
        QUOTES.reduce<string[]>(
          (parts, quote) => parts.flatMap((part) => part.split(quote)),
          [noComments(readFileSync(join(CLOUD_DIR, file), 'utf8'))],
        )
          .filter((part) => part.startsWith(ROUTE_START) && !part.includes(' '))
          .forEach((route) => named.add(route));
      });
    expect([...named].toSorted(byCodeUnit)).toEqual([...CONTROL_ROUTES].toSorted(byCodeUnit));
  });
});

describe('history with no file, and an account the session may not see (A4, A14, R10, R37)', () => {
  it('sends no history when the channel has none, and the first live message is numbered 0', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(SECOND);
    expect(w.events('s1')).toEqual([]);
    w.daemon.emit('chat', { type: 'message', message: message({ id: 'first' }) as never });
    await w.clock.advance(SECOND);
    expect(w.events('s1').map((each) => [each['seq'], each['history']])).toEqual([[0, false]]);
  });

  it("leaves a history line of another account's conversation out, and sends the two local users'", async () => {
    const w = world();
    w.history.set('chat', [
      { type: 'message', ...message({ id: 'a', conversation: 'a', user: 'user-a' }) },
      { type: 'message', ...message({ id: 'c', conversation: 'c', user: OTHER, text: 'theirs' }) },
      { type: 'message', ...message({ id: 'b', conversation: 'b', user: 'term-user' }) },
    ]);
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(TWO_SECONDS);
    expect(w.events('s1').map((each) => [(each['message'] as Record<string, unknown>)['id'], each['history']])).toEqual(
      [
        ['a', true],
        ['b', true],
      ],
    );
    expect(JSON.stringify(w.frames('s1'))).not.toContain('theirs');
  });
});

describe('an operator session is served all six actions (A5, R3)', () => {
  it('lists, subscribes, says, answers its own question, stops and unsubscribes', async () => {
    const w = world();
    const cal = 'b'.repeat(CAL_HEX);
    const user = `c${'b'.repeat(DAEMON_USER_HEX)}`;
    w.grants = [{ cal, role: 'operator', userName: 'Bea' }];
    await w.relay.start();
    w.open('bea', { role: 'operator', cal });
    const next = ids();
    await w.act('bea', next(), { a: 'list' });
    await w.act('bea', next(), { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(SECOND);
    await w.act('bea', next(), { a: 'say', channel: 'chat', text: 'hello' });
    w.daemon.posts[0]?.onEvent({
      type: 'posted',
      message: message({ id: 'p-1', conversation: 'p-1', user }) as never,
      working: [],
    });
    w.daemon.emit('chat', {
      type: 'message',
      message: message({ id: 'q-1', conversation: 'p-1', user, kind: 'output', asks: true, from: 'hewo-1' }) as never,
    });
    await w.clock.advance(SECOND);
    await w.act('bea', next(), { a: 'answer', channel: 'chat', conversation: 'p-1', text: 'yes' });
    w.daemon.posts[1]?.onEvent({
      type: 'posted',
      message: message({ id: 'p-2', conversation: 'p-1', user }) as never,
      working: [],
    });
    await w.act('bea', next(), { a: 'stop', channel: 'chat' });
    await w.act('bea', next(), { a: 'unsubscribe', channel: 'chat' });
    await w.clock.advance(SECOND);
    expect(w.frames('bea', 'ch_reply').map((each) => [each['id'], each['ok']])).toEqual(
      Array.from({ length: SIX_ACTIONS }, (_each, index) => [index + 1, true]),
    );
    expect(w.daemon.bodies.at(-1)).toEqual({ channel: 'chat', user, message: 'yes', conversation: 'p-1' });
    expect(w.daemon.requests).toContain('stop chat');
  });
});

describe("each action from the website is logged as the cloud's, with no text (A5, R12)", () => {
  it('writes an answer and a stop with the caller, its role, the daemon user and the channel, never the text', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    const next = ids();
    await w.act('s1', next(), { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(SECOND);
    w.daemon.emit('chat', {
      type: 'message',
      message: message({
        id: 'q-1',
        conversation: 'm-1',
        from: 'hewo-1',
        kind: 'output',
        asks: true,
        user: 'term-user',
      }) as never,
    });
    await w.act('s1', next(), { a: 'answer', channel: 'chat', conversation: 'm-1', text: 'secret answer text' });
    w.daemon.posts[0]?.onEvent({
      type: 'posted',
      message: message({ id: 'p-2', conversation: 'm-1' }) as never,
      working: [],
    });
    await w.act('s1', next(), { a: 'stop', channel: 'chat' });
    await w.clock.advance(SECOND);
    const lines = w.logger.entries.filter(
      (each) => each.event === 'cloud.channel_action' || each.event === 'cloud.channel_stop',
    );
    expect(lines.map((each) => [each.event, each.fields])).toEqual([
      [
        'cloud.channel_action',
        { action: 'answer', cal: 'cal-s1', role: 'owner', user: 'term-user', channel: 'chat', outcome: 'posted' },
      ],
      [
        'cloud.channel_stop',
        { action: 'stop', cal: 'cal-s1', role: 'owner', user: 'local-user', channel: 'chat', outcome: 'asked' },
      ],
      [
        'cloud.channel_stop',
        { action: 'stop', cal: 'cal-s1', role: 'owner', user: 'local-user', channel: 'chat', outcome: 'ok' },
      ],
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain('secret answer text');
  });
});

describe('what --cloud status is told of the website (A1, R36)', () => {
  it('reports each open session by its caller and when it opened, and the last say, answer or stop', async () => {
    const w = world();
    await w.relay.start();
    w.open('s1');
    w.clock.at += SECOND;
    w.open('s2', { role: 'owner', cal: 'other-cal' });
    expect(w.reports.at(-1)).toEqual({
      sessions: [
        { cal: 'cal-s1', openedAt: '2026-11-28T12:00:00.000Z' },
        { cal: 'other-cal', openedAt: '2026-11-28T12:00:01.000Z' },
      ],
      last: null,
    });
    const next = ids();
    await w.act('s1', next(), { a: 'subscribe', channel: 'chat', details: false });
    await w.act('s1', next(), { a: 'say', channel: 'chat', text: 'hi' });
    expect(w.reports.at(-1)?.last).toEqual({ at: '2026-11-28T12:00:01.000Z', cal: 'cal-s1', action: 'say' });
    w.clock.at += FIVE_SECONDS;
    await w.act('s2', next(), { a: 'stop', channel: 'chat' });
    expect(w.reports.at(-1)?.last).toEqual({ at: '2026-11-28T12:00:06.000Z', cal: 'other-cal', action: 'stop' });
    w.relay.closed('s1');
    expect(w.reports.at(-1)).toEqual({
      sessions: [{ cal: 'other-cal', openedAt: '2026-11-28T12:00:01.000Z' }],
      last: { at: '2026-11-28T12:00:06.000Z', cal: 'other-cal', action: 'stop' },
    });
    w.relay.closed('s2');
    expect(w.reports.at(-1)?.sessions).toEqual([]);
  });

  it('reports no session when it starts, so a file a crash left behind is cleared', async () => {
    const w = world();
    await w.relay.start();
    expect(w.reports).toEqual([{ sessions: [], last: null }]);
  });
});

/** The pieces of every ch_delta frame a session was sent, in order. */
function pieces(w: World, sid: string): Record<string, unknown>[] {
  return w.frames(sid, 'ch_delta').flatMap((each) => each['pieces'] as Record<string, unknown>[]);
}

function delta(
  part: 'thinking' | 'text' | 'tool_args',
  text: string,
  seq: number,
  tool: { readonly name: string; readonly index: number } = { name: 'search', index: 0 },
): WatchEvent {
  const base = { type: 'model_delta', handle: 'hewo-1', conversation: 'm-1', call: 'k', seq, text } as const;
  return part === 'tool_args' ? { ...base, part, ...tool } : { ...base, part };
}

function done(): WatchEvent {
  return { type: 'model_done', handle: 'hewo-1', conversation: 'm-1', call: 'k', outcome: 'ok', model: 'chat-model' };
}

/** A world with one session subscribed to `chat` and the conversation `m-1` placed. */
async function subscribed(details: boolean): Promise<World> {
  const w = world();
  await w.relay.start();
  w.open('s1');
  await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details });
  await w.clock.advance(SECOND);
  w.daemon.emit('chat', { type: 'message', message: message({}) as never });
  return w;
}

function textOfPart(w: World, part: string): string {
  return pieces(w, 's1')
    .filter((each) => each['part'] === part)
    .map((each) => String(each['text']))
    .join('');
}

describe('what a model writes is relayed piece by piece (A6, R14, R29)', () => {
  it("sends a tool's arguments with its name and index when details are on, and a consequential tool's never", async () => {
    const w = await subscribed(true);
    w.daemon.emit('chat', delta('tool_args', '{"q":"cats"}', 0, { name: 'search', index: 0 }));
    w.daemon.emit('chat', delta('tool_args', '{"card":"4111"}', 1, { name: 'pay', index: 1 }));
    w.daemon.emit('chat', done());
    await w.clock.advance(TWO_SECONDS);
    expect(pieces(w, 's1')).toEqual([
      {
        channel: 'chat',
        agent: 'hewo-1',
        conversation: 'm-1',
        call: 'k',
        part: 'tool_args',
        seq: 0,
        text: '{"q":"cats"}',
        tool: 'search',
        index: 0,
      },
    ]);
    expect(JSON.stringify(w.frames('s1'))).not.toContain('4111');
    expect(w.relay.counts.get('consequential-tool-args')).toBe(1);
  });

  it("redacts a secret the harness holds from thinking and from a tool's arguments, split across two pieces", async () => {
    const w = await subscribed(true);
    const written = [
      delta('thinking', `my key is ${SECRET.slice(0, SPLIT_AT)}`, 0),
      delta('thinking', `${SECRET.slice(SPLIT_AT)} so`, 1),
      delta('tool_args', `{"k":"${SECRET.slice(0, SPLIT_AT_ARGS)}`, 2),
      delta('tool_args', `${SECRET.slice(SPLIT_AT_ARGS)}"}`, 3),
    ];
    written.forEach((each) => {
      w.daemon.emit('chat', each);
    });
    w.daemon.emit('chat', done());
    await w.clock.advance(TWO_SECONDS);
    expect(textOfPart(w, 'thinking')).toBe('my key is [redacted] so');
    expect(textOfPart(w, 'tool_args')).toBe('{"k":"[redacted]"}');
    expect(JSON.stringify(w.frames('s1'))).not.toContain(SECRET.slice(0, SPLIT_AT));
  });

  it("leaves 100 pieces written in one second as at most 4 frames, in the daemon's order", async () => {
    const w = await subscribed(false);
    const before = w.frames('s1', 'ch_delta').length;
    await times(PIECES_A_SECOND, async (index) => {
      w.daemon.emit('chat', delta('text', `${String(index).padStart(THREE_PARTS, '0')} `, index));
      await w.clock.advance(TENTH_OF_A_SECOND);
    });
    expect(w.frames('s1', 'ch_delta').length - before).toBeLessThanOrEqual(MAX_DELTA_FRAMES_A_SECOND);
    w.daemon.emit('chat', done());
    await w.clock.advance(TWO_SECONDS);
    expect(textOfPart(w, 'text')).toBe(
      Array.from({ length: PIECES_A_SECOND }, (_each, index) => `${String(index).padStart(THREE_PARTS, '0')} `).join(
        '',
      ),
    );
    expect(w.frames('s1', 'ch_delta').every((each) => (each['cut'] as unknown[]).length === 0)).toBe(true);
  });

  it('gives a session whose queue passes 256 frames one gap and a count, and sends what comes after it', async () => {
    const w = await subscribed(false);
    Array.from({ length: QUEUE_BURST }, (_each, index) => `n-${String(index)}`).forEach((id) => {
      w.daemon.emit('chat', { type: 'message', message: message({ id, conversation: id }) as never });
    });
    await w.clock.advance(TWO_MINUTES);
    const events = w.events('s1');
    expect(events.filter((each) => each['type'] === 'gap')).toHaveLength(1);
    expect(w.relay.counts.get('queue-full') ?? 0).toBeGreaterThan(0);
    expect((events.at(-1)?.['message'] as Record<string, unknown> | undefined)?.['id']).toBe(
      `n-${String(QUEUE_BURST - 1)}`,
    );
    const gap = events.findIndex((each) => each['type'] === 'gap');
    expect(events.slice(gap + 1).every((each) => each['type'] === 'message')).toBe(true);
  });

  it("reads the daemon's stream for every event while one session is jammed, and keeps the stream open", async () => {
    const w = await subscribed(false);
    Array.from({ length: QUEUE_BURST }, (_each, index) => `j-${String(index)}`).forEach((id) => {
      w.daemon.emit('chat', { type: 'message', message: message({ id, conversation: id }) as never });
    });
    w.open('s2', { role: 'owner', cal: 'cal-s2' });
    await w.act('s2', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(SECOND);
    const wanted = Array.from({ length: SLOW_BURST }, (_each, index) => `k-${String(index)}`);
    await times(SLOW_BURST, async (index) => {
      const id = wanted[index] ?? '';
      w.daemon.emit('chat', { type: 'message', message: message({ id, conversation: id }) as never });
      await w.clock.advance(THREE_HUNDRED_MS);
    });
    await w.clock.advance(FIVE_SECONDS);
    expect(w.events('s2').map((each) => (each['message'] as Record<string, unknown>)['id'])).toEqual(wanted);
    expect(w.daemon.watches.get('chat')?.open).toBe(true);
    expect(w.daemon.requests.filter((each) => each === 'watch chat')).toHaveLength(1);
  });

  it('sends no more than 1 MB of padded plaintext in any minute, with a frame of 90 KB each quarter second', async () => {
    const w = await subscribed(false);
    await times(BIG_FRAMES, async (index) => {
      const id = `big-${String(index)}`;
      w.daemon.emit('chat', {
        type: 'message',
        message: message({ id, conversation: id, text: 'y'.repeat(BIG_TEXT) }) as never,
      });
      await w.clock.advance(QUARTER_SECOND);
    });
    const stamps = w.stamps.get('s1') ?? [];
    expect(stamps.length).toBeGreaterThan(FIRST_FRAMES_MIN);
    const worst = Math.max(
      ...stamps.map((from) =>
        stamps
          .filter((each) => each.at >= from.at && each.at < from.at + MINUTE_MS)
          .reduce((sum, each) => sum + each.bytes, 0),
      ),
    );
    expect(worst).toBeLessThanOrEqual(MEGABYTE);
    expect(worst).toBeGreaterThan(MEGABYTE / THREE_PARTS);
  });

  it('sends a 300 KB message as three parts within 120 KB that join to its text cut at 256 KB with the marker', async () => {
    const w = await subscribed(false);
    w.daemon.emit('chat', {
      type: 'message',
      message: message({ id: 'long', conversation: 'long', text: 'x'.repeat(LONG_TEXT) }) as never,
    });
    await w.clock.advance(TEN_SECONDS);
    const parts = w.frames('s1', 'ch_event').filter((each) => each['seq'] === 1);
    const seq = 1;
    expect(parts.map((each) => [each['part'], each['parts'], each['seq']])).toEqual(
      Array.from({ length: THREE_PARTS }, (_each, index) => [index + 1, THREE_PARTS, seq]),
    );
    parts.forEach((each) => {
      expect(Buffer.byteLength(JSON.stringify(each))).toBeLessThanOrEqual(EVENT_FRAME_BYTES);
    });
    const joined = JSON.parse(parts.map((each) => String(each['body'])).join('')) as { message: { text: string } };
    expect(joined.message.text).toBe(`${'x'.repeat(CUT_TEXT)} [transcript cut: ${String(LONG_TEXT)} bytes in full]`);
  });
});
