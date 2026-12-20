// The web plan cloud-connect-live-channels.md's A10 phone drill, its third Beta run of 2026-11-29: the host's side of
// the say, watch and history failures, and the drops no log line named (the lead's decisions 1 and 3 of that evening,
// recorded in the plan's A10). History is replayed as up to 50 `ch_event`s at the kind's 4 a second; a reply, a
// mode change and a live event must not wait behind it, and every frame and action the relay drops or refuses is
// logged with its reason (PRINCIPLES §11); since the stage run stg-mxsuaig2-0c3319, a page's frame dropped also with its
// kind, counter and session tag. Not tested here: `no-direct-uploads`, which neither this world nor the daemon's wiring
// can reach (both always wire direct uploads); its line goes through the same `count` as `no-session` (the review of
// relay-drops, M1).

import { describe, expect, it } from 'vitest';

import { sessionTag } from '../../src/daemon/cloud/relay-sessions.js';
import { message, world, type World } from '../helpers/channel-relay-world.js';

/** The pump's tick (R14): "leaves within one tick" is the bound each case below holds. */
const TICK_MS = 250;
const MODE_POLL_MS = 2_000;

function historyOf(count: number): unknown[] {
  return Array.from({ length: count }, (_, i) => ({
    type: 'message',
    run: 'r',
    ...message({ id: `h-${String(i)}`, conversation: `h-${String(i)}`, text: `old ${String(i)}` }),
  }));
}

/** When the first frame of a session that matches `match` left, or undefined. */
function leftAt(w: World, sid: string, match: (frame: Record<string, unknown>) => boolean): number | undefined {
  const frames = w.sent.get(sid) ?? [];
  const index = frames.findIndex(match);
  return index < 0 ? undefined : w.stamps.get(sid)?.[index]?.at;
}

function eventBody(frame: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(String(frame['body'])) as Record<string, unknown>;
}

function eventId(frame: Record<string, unknown>): unknown {
  if (frame['k'] !== 'ch_event') return undefined;
  const body = eventBody(frame);
  return (body['message'] as Record<string, unknown> | undefined)?.['id'];
}

describe('a frame the relay only counts is logged with its kind, counter and session, never its contents (the stage run stg-mxsuaig2-0c3319, S20)', () => {
  it('logs an upload frame for a session it does not hold with its kind, counter and session', async () => {
    const w = world();
    await w.relay.start();
    const head = { app: 'image-generation', name: 'across.png', size: 9, sha256: 'a'.repeat(64) };
    w.relay.frame('gone', { kind: 'up_s3', up: { form: 'check', uid: 'u2', head } }, 20);
    const dropped = w.logger.entries.filter((each) => each.event === 'cloud.channel_dropped');
    expect(dropped.map((each) => each.fields)).toEqual([
      { reason: 'no-session', session: sessionTag('gone'), kind: 'up_s3', n: 20 },
    ]);
    expect(JSON.stringify(w.logger.entries)).not.toContain('across.png');
  });
});

describe('frames ahead of a 50-message history replay (A10 say and watch; R10, R11, R14, R32)', () => {
  it('sends a reply, a mode change and a live event each within one tick, history after them in its order', async () => {
    const w = world();
    w.history.set('chat', historyOf(50));
    const startedAt = w.clock.now();
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'list' });
    // The list's bucket (1 every 2 s) is full again before the case.
    await w.clock.advance(MODE_POLL_MS + 100);
    await w.act('s1', 2, { a: 'subscribe', channel: 'chat', details: false });
    const subscribedAt = w.clock.now();
    expect(w.frames('s1', 'ch_event')).toHaveLength(4);

    // A say, answered by the daemon: its ch_reply.
    await w.clock.advance(100);
    await w.act('s1', 3, { a: 'say', channel: 'chat', text: 'hi' });
    w.daemon.posts[0]?.onEvent({
      type: 'posted',
      message: message({ id: 'p-1', conversation: 'p-1', text: 'hi' }) as never,
      working: ['hewo-1'],
    });
    const repliedAt = w.clock.now();
    await w.clock.advance(0);

    // The agent's reply, live on the channel's stream.
    await w.clock.advance(50);
    w.daemon.emit('chat', {
      type: 'message',
      message: message({ id: 'r-1', from: 'hewo-1', kind: 'output', conversation: 'p-1', text: 'Hi there' }) as never,
    });
    const liveAt = w.clock.now();

    // The mode changes at the machine; the relay reads it at its next poll.
    w.settings = { ...(w.settings as NonNullable<World['settings']>), mode: 'watch' };
    const pollAt = startedAt + Math.ceil((w.clock.now() - startedAt + 1) / MODE_POLL_MS) * MODE_POLL_MS;
    await w.clock.advance(30_000);

    const reply = leftAt(w, 's1', (frame) => frame['k'] === 'ch_reply' && frame['id'] === 3);
    const live = leftAt(w, 's1', (frame) => eventId(frame) === 'r-1');
    const mode = leftAt(w, 's1', (frame) => frame['k'] === 'ch_list' && frame['mode'] === 'watch');
    expect(reply !== undefined && reply - repliedAt).toBeLessThanOrEqual(TICK_MS);
    expect(live !== undefined && live - liveAt).toBeLessThanOrEqual(TICK_MS);
    expect(mode !== undefined && mode - pollAt).toBeLessThanOrEqual(TICK_MS);
    // Without the fix each waited for the replay: about (50 - 4) × 0.25 s = 11.5 s after the subscribe.
    expect(subscribedAt).toBeLessThan(liveAt);

    const events = w.frames('s1', 'ch_event');
    // Every history message went, in its own order, and the live one once, not as history.
    expect(events.filter((each) => each['history'] === true).map(eventId)).toEqual(
      Array.from({ length: 50 }, (_, i) => `h-${String(i)}`),
    );
    expect(events.filter((each) => each['history'] === false).map(eventId)).toEqual(['r-1']);
    // The page applies a channel's events in seq order (R11): the numbers follow the order they left, with no gap.
    expect(events.map((each) => each['seq'])).toEqual([...Array(51).keys()]);
    // The kind's rate is kept: no more than its burst of 4 and one each 250 ms in any window.
    const times = (w.stamps.get('s1') ?? []).filter((_, i) => w.sent.get('s1')?.[i]?.['k'] === 'ch_event');
    times.forEach((stamp, i) => {
      const window = times.slice(i).filter((each) => each.at < stamp.at + 1_000);
      expect(window.length).toBeLessThanOrEqual(4 + 4);
    });
  });

  it('keeps live events in their order among themselves while history waits', async () => {
    const w = world();
    w.history.set('chat', historyOf(50));
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    ['r-1', 'r-2', 'r-3'].forEach((id) => {
      w.daemon.emit('chat', {
        type: 'message',
        message: message({ id, from: 'hewo-1', kind: 'output', conversation: id }) as never,
      });
    });
    const emittedAt = w.clock.now();
    await w.clock.advance(30_000);
    const events = w.frames('s1', 'ch_event');
    expect(events.filter((each) => each['history'] === false).map(eventId)).toEqual(['r-1', 'r-2', 'r-3']);
    const last = leftAt(w, 's1', (frame) => eventId(frame) === 'r-3');
    // Three live events at 4 a second, ahead of the 46 history frames still waiting.
    expect(last !== undefined && last - emittedAt).toBeLessThanOrEqual(3 * TICK_MS);
    expect(events.map((each) => each['seq'])).toEqual([...Array(53).keys()]);
  });

  it('drops what still waited for a subscription the channel subscribes again over, and numbers the new from 0', async () => {
    const w = world();
    w.history.set('chat', historyOf(20));
    await w.relay.start();
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    await w.clock.advance(TICK_MS);
    // Show details turned on: the page subscribes again, and the host sends history again from seq 0. The page drops
    // what is numbered before its ok (R11), so the first replay's waiting 15 frames would only hold up the new one.
    await w.act('s1', 2, { a: 'subscribe', channel: 'chat', details: true });
    await w.clock.advance(30_000);
    const okAt = w.frames('s1').findIndex((each) => each['k'] === 'ch_reply' && each['id'] === 2);
    const after = w.frames('s1').slice(okAt + 1);
    expect(after.map((each) => each['seq'])).toEqual([...Array(20).keys()]);
    expect(after.map(eventId)).toEqual(Array.from({ length: 20 }, (_, i) => `h-${String(i)}`));
    expect(w.frames('s1', 'ch_event')).toHaveLength(5 + 20);
  });
});

describe('every refusal and drop the relay makes is logged with its reason (A10 ask; PRINCIPLES §11)', () => {
  it('logs a refused subscribe, list and unsubscribe, with the action, the reason and the channel', async () => {
    const w = world();
    w.daemon.agents = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
      handle: `${name}-1`,
      channel: name,
      recipe: 'r',
      image: 'i',
    }));
    await w.relay.start();
    w.open('s1');
    for (const [index, channel] of ['a', 'b', 'c', 'd', 'e'].entries())
      await w.act('s1', index + 1, { a: 'subscribe', channel, details: false });
    await w.act('s1', 6, { a: 'subscribe', channel: 'nowhere', details: false });
    w.settings = { ...(w.settings as NonNullable<World['settings']>), mode: 'off' };
    await w.clock.advance(MODE_POLL_MS);
    await w.act('s1', 7, { a: 'list' });
    await w.act('s1', 8, { a: 'unsubscribe', channel: 'a' });
    const refused = w.logger.entries.filter((each) => each.event === 'cloud.channel_refused');
    expect(refused.map((each) => each.fields)).toEqual([
      { action: 'subscribe', cal: 'cal-s1', role: 'owner', channel: 'e', why: 'too_many_channels' },
      { action: 'subscribe', cal: 'cal-s1', role: 'owner', channel: 'nowhere', why: 'unknown_channel' },
      { action: 'list', cal: 'cal-s1', role: 'owner', channel: null, why: 'relay_off' },
      { action: 'unsubscribe', cal: 'cal-s1', role: 'owner', channel: 'a', why: 'relay_off' },
    ]);
    expect(refused.every((each) => each.level === 'warn')).toBe(true);
  });

  it('logs an action for a session the relay does not hold, and an event dropped from a full queue', async () => {
    const w = world();
    await w.relay.start();
    w.relay.frame('gone', { kind: 'ch_action', id: 1, action: { a: 'list' } }, 1);
    w.open('s1');
    await w.act('s1', 1, { a: 'subscribe', channel: 'chat', details: false });
    // 300 live events at once: the queue holds 256 frames, so the channel's waiting events go and one gap stands.
    for (let i = 0; i < 300; i += 1)
      w.daemon.emit('chat', {
        type: 'message',
        message: message({ id: `x-${String(i)}`, conversation: `x-${String(i)}` }) as never,
      });
    const dropped = w.logger.entries.filter((each) => each.event === 'cloud.channel_dropped');
    expect(dropped[0]).toEqual({
      level: 'warn',
      event: 'cloud.channel_dropped',
      fields: { reason: 'no-session', session: sessionTag('gone'), kind: 'ch_action', n: 1 },
    });
    const full = dropped.filter((each) => each.fields['reason'] === 'queue-full');
    expect(full).toHaveLength(w.relay.counts.get('queue-full') ?? -1);
    expect(full[0]?.fields).toEqual({ reason: 'queue-full', cal: 'cal-s1', channel: 'chat' });
  });
});
