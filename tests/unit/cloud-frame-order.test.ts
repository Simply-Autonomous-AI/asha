// AppSync promises no order, so two of a page's requests that undo each other can arrive swapped (the stage suite's run
// stg-mxj6sr19-91bd70, 2026-12-11: after a launch the page stops watching its channel and watches it again; swapped, the
// old stop ended the new watch, both were answered ok, and the page was sent nothing more). Each frame's counter says
// which the page sent last, on every released page. Here: the watch of a channel, whatever the order its frames come in;
// and what each came to, logged; and a message the page sent after its watch, acted on first, live to the page all the
// same (the run stg-mxuxurp9-5ea164, 2026-12-19). A launch and a stop are in cloud-app-requests.test.ts, and a request and
// its cancel in cloud-relay-sessions.test.ts.

import { describe, expect, it } from 'vitest';

import type { ChannelAction } from '../../src/daemon/cloud/channel-frames.js';
import { sessionTag } from '../../src/daemon/cloud/relay-sessions.js';
import { message, world, type World } from '../helpers/channel-relay-world.js';

const ON: ChannelAction = { a: 'subscribe', channel: 'chat', details: true };
const OFF: ChannelAction = { a: 'unsubscribe', channel: 'chat' };

async function opened(...sids: string[]): Promise<World> {
  const w = world();
  w.history.set('chat', [{ type: 'message', ...message({ id: 'old', conversation: 'old' }) }]);
  await w.relay.start();
  for (const sid of sids) w.open(sid);
  return w;
}

/** A message on the channel now: the sequence number each session is sent it with, nothing for one that is sent none. */
async function sentLive(w: World, id: string, ...sids: string[]): Promise<unknown[]> {
  const watch = w.daemon.watches.get('chat');
  if (watch?.open === true) watch.onEvent({ type: 'message', message: message({ id, conversation: id }) as never });
  await w.clock.advance(1_000);
  return sids.map(
    (sid) =>
      w.events(sid).find((each) => (each as { message?: { id?: string } }).message?.id === id && !each['history'])?.[
        'seq'
      ],
  );
}

/** What the log says became of each watch and stop: its id, its counter, the newest before it, and the outcome. */
const watched = (w: World): unknown[] =>
  w.logger.entries
    .filter((each) => each.event === 'cloud.channel_watch')
    .map(({ fields }) => [fields['action'], fields['id'], fields['n'], fields['newest'], fields['outcome']]);

function orders<T>(each: readonly T[]): T[][] {
  return each.length < 2
    ? [[...each]]
    : each.flatMap((one, at) => orders(each.filter((_, other) => other !== at)).map((rest) => [one, ...rest]));
}

describe("a page's watch of a channel, its frames in any order", () => {
  it('goes on when the stop sent before it arrives after it: the next message reaches the page', async () => {
    const w = await opened('s1');
    await w.act('s1', 1, ON, 10);
    await w.act('s1', 3, ON, 14);
    await w.act('s1', 2, OFF, 12);
    await w.clock.advance(1_000);
    // The history's one message took 0 on the watch begun last.
    expect(await sentLive(w, 'live', 's1')).toEqual([1]);
    expect(w.frames('s1', 'ch_reply')).toEqual([1, 3, 2].map((id) => ({ k: 'ch_reply', id, ok: true })));
    expect(watched(w)).toEqual([
      ['subscribe', 1, 10, null, 'watching'],
      ['subscribe', 3, 14, 10, 'again'],
      ['unsubscribe', 2, 12, 14, 'stale'],
    ]);
  });

  const frames: readonly (readonly [string, readonly ChannelAction[]])[] = [
    ['on, off, on', [ON, OFF, ON]],
    ['on, off', [ON, OFF]],
    ['off, on, off', [OFF, ON, OFF]],
    ['on, on', [ON, ON]],
  ];
  it.each(
    frames.flatMap(([sent, actions]) =>
      orders(actions.map((action, at) => ({ action, n: 2 * at + 1 }))).map(
        (came) => [sent, came.map((each) => each.n), came, actions.at(-1) === ON] as const,
      ),
    ),
  )('is as the page left it, sent %s and arriving as %j', async (_sent, _came, came, on) => {
    const w = await opened('s1');
    for (const { action, n } of came) await w.act('s1', n, action, n);
    await w.clock.advance(1_000);
    const [seq] = await sentLive(w, 'live', 's1');
    expect([seq !== undefined, w.daemon.watches.get('chat')?.open === true]).toEqual([on, on]);
    expect(w.frames('s1', 'ch_reply').map((each) => [each['id'], each['ok']])).toEqual(came.map(({ n }) => [n, true]));
  });

  it('is not begun again by an older watch: its numbers go on', async () => {
    const w = await opened('s1');
    await w.act('s1', 2, ON, 5);
    expect(await sentLive(w, 'one', 's1')).toEqual([1]);
    await w.act('s1', 1, ON, 3);
    expect(await sentLive(w, 'two', 's1')).toEqual([2]);
    expect(w.historyReads).toEqual(['chat']);
  });

  it('is told apart by channel and by session, and a watch that was refused is not the newest', async () => {
    const w = await opened('s1', 's2');
    await w.act('s1', 1, ON, 4);
    await w.act('s2', 1, ON, 8);
    await w.act('s1', 2, { a: 'subscribe', channel: 'work', details: false }, 10);
    await w.act('s1', 3, { a: 'subscribe', channel: 'nowhere', details: false }, 12);
    // Older than what `work` and the other session were last sent, and the newest for `chat` here: it ends this one.
    await w.act('s1', 4, OFF, 6);
    expect(await sentLive(w, 'live', 's1', 's2')).toEqual([undefined, 1]);
    const agents = w.daemon.agents;
    w.daemon.agents = [];
    await w.act('s2', 2, ON, 20);
    w.daemon.agents = agents;
    await w.act('s2', 3, OFF, 14);
    expect(await sentLive(w, 'later', 's2')).toEqual([undefined]);
    expect(watched(w).slice(-1)).toEqual([['unsubscribe', 3, 14, 8, 'left']]);
  });

  it('logs each with its session and channel, a stop of no watch too', async () => {
    const w = await opened('s1');
    await w.act('s1', 9, OFF, 4);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.channel_watch')).toEqual([
      {
        level: 'info',
        event: 'cloud.channel_watch',
        fields: {
          action: 'unsubscribe',
          cal: 'cal-s1',
          session: sessionTag('s1'),
          channel: 'chat',
          id: 9,
          n: 4,
          newest: null,
          outcome: 'none',
        },
      },
    ]);
  });
});

// The page's watch and its message after a launch, sent in that order in one publish and arriving swapped (the stage
// suite's run stg-mxuxurp9-5ea164, S8, 2026-12-19: the message was posted, the team answered within 35 ms, and the watch
// acted on a millisecond later replayed both as history, so the page never saw its request answered and stayed on New).
// A message the page sent after its watch is live to it, whichever the host acted on first.
describe("a page's message that overtook the watch it sent before it", () => {
  const SAY: ChannelAction = { a: 'say', channel: 'chat', text: 'Draw a kite' };
  const said = message({ id: 'p-1', conversation: 'p-1', text: 'Draw a kite' });
  const reply = message({
    id: 'r-1',
    from: 'hewo-1',
    to: 'local-user',
    kind: 'output',
    conversation: 'p-1',
    text: 'A kite',
  });

  /** The say acted on first, posted, answered at once; then the channel's transcript holds both. */
  async function sayThenTranscript(w: World, sid: string, id: number, n: number): Promise<void> {
    await w.act(sid, id, SAY, n);
    w.daemon.posts.at(-1)?.onEvent({ type: 'posted', message: said as never, working: ['hewo-1'] });
    await w.clock.advance(0);
    w.history.set('chat', [
      ...(w.history.get('chat') ?? []),
      { type: 'message', ...said },
      { type: 'message', ...reply },
    ]);
  }

  /** Each message the session was sent, by id, with whether it came as history. */
  const kinds = (w: World, sid: string): unknown[] =>
    w.events(sid).flatMap((each) => {
      const id = (each as { message?: { id?: string } }).message?.id;
      return id === undefined ? [] : [[id, each['history']]];
    });

  it('sends that message and its answer live, and what came before as history', async () => {
    const w = await opened('s1');
    await sayThenTranscript(w, 's1', 2, 24);
    await w.act('s1', 1, ON, 22);
    await w.clock.advance(5_000);
    expect(kinds(w, 's1')).toEqual(
      expect.arrayContaining([
        ['old', true],
        ['p-1', false],
        ['r-1', false],
      ]),
    );
    expect(kinds(w, 's1')).toHaveLength(3);
  });

  it('is history when the page sent it before the watch, or another page said it', async () => {
    const w = await opened('s1', 's2');
    await sayThenTranscript(w, 's1', 1, 20);
    await w.act('s1', 2, ON, 22);
    await w.act('s2', 1, ON, 30);
    await w.clock.advance(5_000);
    const allHistory = [
      ['old', true],
      ['p-1', true],
      ['r-1', true],
    ];
    expect(kinds(w, 's1')).toEqual(allHistory);
    expect(kinds(w, 's2')).toEqual(allHistory);
  });
});
