// A prompt starts the team (docs/plans/chat.md step 10; R45 to R50; design 5.16): the daemon's memory of the prompts it
// holds for a start (src/daemon/apps/held.ts) on its own, and `AppRuns.cancel`, the stop that counts from the moment a start
// is asked for. Every await between "the prompt is accepted" and "it is posted or told not sent" has its case here: the
// start going on, a second prompt, a stop, a member's exit, the daemon's own stop, a person's access ending; a hung-up page
// and a key's end are the daemon's route's (tests/unit/apps-held-route.test.ts). Each prompt is settled exactly once on
// every way out, and afterwards nothing of it is left: no timer, no place among the five, no record but the one a prompt
// not sent is meant to leave. Fix round 1 (R56, R57): a prompt is the class's from `accept`, before anything of its request
// is checked, and a repeat of its key follows it (`follow`: the start's events so far and the later ones, the same outcome),
// a request lets go of what it holds in the turn the prompt is told not sent, `attached` is shown, and a copy that never
// ends holds no prompt behind it past its own 15 minutes. Promises are controlled by the test, never waited for with a sleep.

import { describe, expect, it, vi } from 'vitest';

import { HeldPrompts, NotPostable, type HeldPrompt, type PromptOutcome } from '../../src/daemon/apps/held.js';
import { present } from '../../src/shared/assert-present.js';
import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { AppRuns, type AppRunsDeps } from '../../src/daemon/apps/run.js';
import type { Schedule } from '../../src/daemon/refusal-log/index.js';
import type { AppRunEvent, AppRunState, LaunchEvent, NotSent } from '../../src/shared/protocol.js';
import { ROSTER } from '../helpers/apps-roster.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { until } from '../helpers/until.js';

// ----------------------------------------------------------------------------------------------------- the fixtures

const SLUG = 'chat';
const ELSEWHERE = 'notes';
/** Fifteen minutes, and an hour, and the bounds of a person's prompts. */
const START_MS = 900_000;
const HOUR_MS = 3_600_000;
const FIVE = 5;
const TWENTY = 20;
const DIGEST_CHARS = 64;
const EPOCH_MS = 1_000_000;
const STEP_MS = 1_000;
const SECOND = 2;
const THIRD = 3;
const AGREEMENT = { licences: [], notices: [], digest: 'd'.repeat(DIGEST_CHARS) };

/** The run as `POST /v1/apps/run` says it once every member is online. */
const UP: AppRunState = {
  app: SLUG,
  team: 'chat_team',
  channel: `app-${SLUG}`,
  up: true,
  roster: [{ member: 'director', entry: true, model: 'm' }],
  tools: [],
  agents: [{ handle: 'director-1', member: 'director' }],
};
const RUN_UP: AppRunEvent = { type: 'run', run: UP };
const RUN_NOT_WHOLE: AppRunEvent = { type: 'run', run: { ...UP, up: false, agents: [] } };
const MEMBER: AppRunEvent = { type: 'member', name: 'director', recipe: 'director' };
const PHASE: AppRunEvent = { type: 'phase', phase: 'container_runtime', detail: 'director-1' };

/** An `error` event of a start, as the launch or the run gives it. */
const failure = (reason: string, detail = `why ${reason}`): AppRunEvent =>
  ({ type: 'error', reason, detail }) as AppRunEvent;

const detailOf = (event: AppRunEvent): string => (event as { readonly detail: string }).detail;

/** The timers the class sets, each cancellable and each fired by the test: none runs by itself. */
class Timer {
  private live = true;

  constructor(
    readonly ms: number,
    private readonly callback: () => void,
  ) {}

  get waiting(): boolean {
    return this.live;
  }

  cancel(): void {
    this.live = false;
  }

  fire(): void {
    this.live = false;
    this.callback();
  }
}

class Timers {
  private readonly all: Timer[] = [];

  readonly schedule: Schedule = (run, ms) => {
    const timer = new Timer(ms, run);
    this.all.push(timer);
    return () => {
      timer.cancel();
    };
  };

  /** The delays of the timers still waiting. */
  pending(): number[] {
    return this.all.filter((t) => t.waiting).map((t) => t.ms);
  }

  /** Fires the `n`th timer still waiting (the first by default), or all of them. */
  fire(which: number | 'all' = 0): void {
    const waiting = this.all.filter((t) => t.waiting);
    (which === 'all' ? waiting : waiting.slice(which, which + 1)).forEach((t) => {
      t.fire();
    });
  }
}

/** One call of the start the daemon makes for a prompt: its events are written by the test, its end is the test's. */
interface Start {
  readonly slug: string;
  readonly write: (event: AppRunEvent) => void;
  readonly end: PromiseWithResolvers<undefined>;
}

/** One call of `bring`: the prompt, and the undo the test hands back when its file is copied. */
interface Bringing {
  readonly prompt: HeldPrompt;
  readonly brought: PromiseWithResolvers<() => void>;
}

interface Options {
  /** Called inside the post of each prompt, with the number of posts so far: for a prompt that arrives as the others go. */
  readonly onPost?: (posts: number) => void;
  /** The keys whose post throws. */
  readonly refusing?: readonly string[];
  /** What every post throws, for a test of what the class does with each kind of error. */
  readonly refusingWith?: Error;
  /** Whether the website's input is on now (T9 fix round 1): a website prompt that comes while it is off is not held. */
  readonly webInput?: () => boolean;
}

/** A prompt accepted and its start begun, as the daemon's route does it once its checks have passed: its outcome. */
function sendOn(
  held: HeldPrompts,
  slug: string,
  prompt: HeldPrompt,
  progress: (event: AppRunEvent) => void,
): Promise<PromptOutcome> {
  const accepted = held.accept(slug, prompt);
  accepted.start(progress);
  return accepted.outcome;
}

/** The class over a start the test drives, a post that records, a clock and timers of its own. */
function world(options: Options = {}) {
  const starts: Start[] = [];
  const bringings: Bringing[] = [];
  const posts: { readonly slug: string; readonly prompt: HeldPrompt; readonly run: AppRunState }[] = [];
  const undone: string[] = [];
  const timers = new Timers();
  const logger = new RecordingLogger();
  const clock = { now: EPOCH_MS };
  /** What each prompt's page was shown: the events of its start, in order. */
  const shown = new Map<string, AppRunEvent[]>();
  const held = new HeldPrompts({
    start: (slug, write) => {
      const end = Promise.withResolvers<undefined>();
      starts.push({ slug, write, end });
      return end.promise;
    },
    bring: (_slug, prompt) => {
      const brought = Promise.withResolvers<() => void>();
      bringings.push({ prompt, brought });
      return brought.promise;
    },
    post: (slug, prompt, run) => {
      if (options.refusingWith !== undefined) throw options.refusingWith;
      if (options.refusing?.includes(prompt.key) === true) throw new Error('the channel refused it');
      posts.push({ slug, prompt, run });
      options.onPost?.(posts.length);
      return `c${String(posts.length)}`;
    },
    now: () => clock.now,
    schedule: timers.schedule,
    logger,
    webInput: () => options.webInput?.() ?? true,
  });
  const send = (prompt: HeldPrompt, slug = SLUG): Promise<PromptOutcome> =>
    sendOn(held, slug, prompt, (event) => {
      shown.set(prompt.key, [...(shown.get(prompt.key) ?? []), event]);
    });
  /** The team's start says `event` to every prompt that asked for it, in the order they asked, as `AppRuns` does. */
  const say = (event: AppRunEvent, slug = SLUG): void => {
    starts
      .filter((s) => s.slug === slug)
      .forEach((s) => {
        s.write(event);
      });
  };
  /** The team's start has ended. */
  const finish = (slug = SLUG): void => {
    starts
      .filter((s) => s.slug === slug)
      .forEach((s) => {
        s.end.resolve(undefined);
      });
  };
  return { held, send, say, finish, starts, bringings, posts, undone, timers, logger, clock, shown };
}

type World = ReturnType<typeof world>;

const prompt = (user: string, key: string, extra: Partial<HeldPrompt> = {}): HeldPrompt => ({
  user,
  key,
  text: `${user} says ${key}`,
  ...extra,
});

/** Lets every promise a settled outcome has set going run. */
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const STOPPED_OUTCOME = { sent: false, reason: 'stopped', detail: expect.any(String) as string };

// -------------------------------------------------------------------------------------------------- HeldPrompts

describe('HeldPrompts: the table of design 5.16', () => {
  it('team running: the prompt is posted at once, the page shown the start that found it up, and nothing is left', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    w.say(RUN_UP);
    expect(await sent).toEqual({ sent: true, conversation: 'c1' });
    expect(w.posts.map((p) => [p.slug, p.prompt.key, p.run])).toEqual([[SLUG, 'k1', UP]]);
    expect(w.shown.get('k1')).toEqual([RUN_UP]);
    expect([w.held.of(SLUG, 'alice'), w.timers.pending()]).toEqual([[], []]);
  });

  it('team stopped: the daemon holds the prompt, shows it to its person alone, starts the team and posts it once every member is online', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1', { thread: 'week-42', text: 'a blue mug' }));
    expect(w.starts.map((s) => s.slug)).toEqual([SLUG]);
    const held = { key: 'k1', thread: 'week-42', text: 'a blue mug', state: 'held' };
    expect([w.held.of(SLUG, 'alice'), w.held.of(SLUG, 'bob'), w.held.of(ELSEWHERE, 'alice')]).toEqual([[held], [], []]);
    w.say(MEMBER);
    w.say(PHASE);
    expect(w.posts).toEqual([]);
    expect(w.shown.get('k1')).toEqual([MEMBER, PHASE]);
    w.say(RUN_UP);
    expect(await sent).toEqual({ sent: true, conversation: 'c1' });
    expect(w.shown.get('k1')).toEqual([MEMBER, PHASE, RUN_UP]);
    expect(w.held.of(SLUG, 'alice')).toEqual([]);
  });

  it('team already starting, from another tab or person: the prompt joins that start, and the prompts are posted in the order they arrived', async () => {
    const w = world();
    const first = w.send(prompt('alice', 'a1'));
    const second = w.send(prompt('bob', 'b1'));
    const third = w.send(prompt('alice', 'a2'));
    w.say(MEMBER);
    expect(w.posts).toEqual([]);
    w.say(RUN_UP);
    expect(await Promise.all([first, second, third])).toEqual([
      { sent: true, conversation: 'c1' },
      { sent: true, conversation: 'c2' },
      { sent: true, conversation: 'c3' },
    ]);
    expect(w.posts.map((p) => p.prompt.key)).toEqual(['a1', 'b1', 'a2']);
  });

  it('posts every prompt held for one start in the same turn as the run, none waiting for a later tick (R50)', () => {
    const w = world();
    void w.send(prompt('alice', 'a1'));
    void w.send(prompt('bob', 'b1'));
    w.say(RUN_UP);
    // Synchronously, before any promise has run: nothing can come between the run and the posts.
    expect(w.posts.map((p) => p.prompt.key)).toEqual(['a1', 'b1']);
  });

  it('posts a prompt that arrives as the held ones are posted after them, and none before them (R50)', async () => {
    const arrived: Promise<PromptOutcome>[] = [];
    // The prompt of carol arrives inside the post of bob's, with the team already up.
    const w: World = world({
      onPost: (posts) => {
        if (posts !== SECOND) return;
        arrived.push(w.send(prompt('carol', 'c1')));
        w.starts.at(-1)?.write(RUN_UP);
      },
    });
    const outcomes = [w.send(prompt('alice', 'a1')), w.send(prompt('bob', 'b1'))];
    w.say(RUN_UP);
    expect(await Promise.all([...outcomes, ...arrived])).toEqual([
      { sent: true, conversation: 'c1' },
      { sent: true, conversation: 'c2' },
      { sent: true, conversation: 'c3' },
    ]);
    expect(w.posts.map((p) => p.prompt.key)).toEqual(['a1', 'b1', 'c1']);
  });

  it('a prompt that cannot be posted is told not sent, and the others are still posted (R50)', async () => {
    const w = world({ refusing: ['a1'] });
    const first = w.send(prompt('alice', 'a1'));
    const second = w.send(prompt('bob', 'b1'));
    w.say(RUN_UP);
    expect(await first).toEqual({ sent: false, reason: 'failed', detail: 'the channel refused it' });
    expect(await second).toEqual({ sent: true, conversation: 'c1' });
    expect(w.logger.events('error')).toEqual(['apps.prompt_post_failed']);
    expect(w.held.of(SLUG, 'alice')).toEqual([
      { key: 'a1', text: 'alice says a1', state: 'not_sent', reason: 'failed', detail: 'the channel refused it' },
    ]);
  });

  it('only some of the team running: not sent as partly_up, with nothing started or posted', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    w.say(failure('partly_up', '1 of 4 members are online on app-chat: stop the team, then start it'));
    expect(await sent).toEqual({
      sent: false,
      reason: 'partly_up',
      detail: '1 of 4 members are online on app-chat: stop the team, then start it',
    });
    expect(w.posts).toEqual([]);
  });

  it.each<[string, AppRunEvent, NotSent]>([
    ['a licence not agreed', { ...failure('licences_not_agreed'), agreement: AGREEMENT } as AppRunEvent, 'licences'],
    ['a module refused', failure('module_refused'), 'module_off'],
    ['a module that cannot be made ready', failure('module_unavailable'), 'module_off'],
    ['not enough memory', failure('insufficient_resources'), 'no_memory'],
    ['some of the team already up', failure('partly_up'), 'partly_up'],
    ['a cancelled start', failure('stopped'), 'stopped'],
    ['an agent that did not come online', failure('agent_start'), 'failed'],
    ['a model that could not be fetched', failure('model_fetch'), 'failed'],
    ['a defect of the harness', failure('internal'), 'failed'],
    ['an API document that is not valid', failure('api_invalid'), 'failed'],
  ])(
    'the team cannot start (%s): not sent as %s, its detail the start’s own, the page shown the event first',
    async (_what, event, reason) => {
      const w = world();
      const sent = w.send(prompt('alice', 'k1'));
      w.say(MEMBER);
      w.say(event);
      expect(await sent).toEqual({ sent: false, reason, detail: detailOf(event) });
      // The page's own view of the start ends with the event that ended it, as POST /v1/apps/run's does.
      expect(w.shown.get('k1')).toEqual([MEMBER, event]);
      expect(w.posts).toEqual([]);
      expect(w.timers.pending()).toEqual([]);
      expect(w.held.of(SLUG, 'alice')).toEqual([
        { key: 'k1', text: 'alice says k1', state: 'not_sent', reason, detail: detailOf(event) },
      ]);
    },
  );

  it('a run that says the team is not whole (a member left as it came up) is partly_up: nothing is given to half a team', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    w.say(RUN_NOT_WHOLE);
    expect(await sent).toMatchObject({ sent: false, reason: 'partly_up' });
    expect(w.posts).toEqual([]);
  });

  it('a start that fails outright, or ends with neither a run nor an error, is not sent as failed, and logged', async () => {
    const w = world();
    const crashed = w.send(prompt('alice', 'k1'));
    const silent = w.send(prompt('bob', 'b1'));
    const [first, second] = w.starts;
    first?.end.reject(new Error('the roster could not be read'));
    second?.end.resolve(undefined);
    expect(await crashed).toEqual({ sent: false, reason: 'failed', detail: 'the roster could not be read' });
    expect(await silent).toMatchObject({ sent: false, reason: 'failed' });
    expect(w.logger.events('error')).toEqual(['apps.prompt_start_failed', 'apps.prompt_start_failed']);
  });

  it('a start that throws before it returns is not sent as failed, and the prompt holds no place', async () => {
    const w = world();
    const held = new HeldPrompts({
      start: () => {
        throw new Error('no such application');
      },
      post: () => 'never',
      bring: () => Promise.resolve(() => undefined),
      now: () => w.clock.now,
      schedule: w.timers.schedule,
      logger: w.logger,
    });
    expect(await sendOn(held, SLUG, prompt('alice', 'k1'), () => undefined)).toEqual({
      sent: false,
      reason: 'failed',
      detail: 'no such application',
    });
    expect(w.timers.pending()).toEqual([]);
  });
});

describe('HeldPrompts: five held a person (R47)', () => {
  it('refuses the sixth prompt of one person as too_many over every application, and changes nothing of the five', async () => {
    const w = world();
    const five = [
      w.send(prompt('alice', 'k1')),
      w.send(prompt('alice', 'k2')),
      w.send(prompt('alice', 'k3'), ELSEWHERE),
      w.send(prompt('alice', 'k4'), ELSEWHERE),
      w.send(prompt('alice', 'k5')),
    ];
    const view = () => ({
      here: w.held.of(SLUG, 'alice'),
      there: w.held.of(ELSEWHERE, 'alice'),
      timers: w.timers.pending(),
      starts: w.starts.length,
    });
    const before = view();
    expect([before.here.length, before.there.length, before.timers.length, before.starts]).toEqual([
      THIRD,
      SECOND,
      FIVE,
      FIVE,
    ]);
    expect(await w.send(prompt('alice', 'k6'))).toMatchObject({ sent: false, reason: 'too_many' });
    expect(view()).toEqual(before);
    w.say(RUN_UP);
    w.say(RUN_UP, ELSEWHERE);
    expect((await Promise.all(five)).every((o) => o.sent)).toBe(true);
  });

  it('counts each person apart, and gives the place back when a prompt leaves, whichever way', async () => {
    const w = world();
    const alice = ['k1', 'k2', 'k3', 'k4', 'k5'].map((key) => w.send(prompt('alice', key)));
    void w.send(prompt('bob', 'b1'));
    expect(w.held.of(SLUG, 'bob')).toMatchObject([{ key: 'b1', state: 'held' }]);
    w.held.stopped(SLUG);
    await Promise.all(alice);
    // Five places are free again, five more are taken and the sixth is refused.
    const again = ['n1', 'n2', 'n3', 'n4', 'n5'].map((key) => w.send(prompt('alice', key)));
    expect(await w.send(prompt('alice', 'n6'))).toMatchObject({ reason: 'too_many' });
    w.say(RUN_UP);
    await Promise.all(again);
    // And once those have gone out the places are free again.
    void w.send(prompt('alice', 'later'));
    expect(w.held.of(SLUG, 'alice').filter((p) => p.state === 'held')).toMatchObject([{ key: 'later' }]);
  });

  it('keeps the newest 20 prompts not sent a person, each for an hour, and drops one as soon as its key is sent again', async () => {
    const w = world();
    const told = Array.from({ length: TWENTY + 1 }, (_, n) => {
      const sent = w.send(prompt('alice', `k${String(n)}`));
      w.starts.at(-1)?.write(failure('agent_start', `run ${String(n)}`));
      w.clock.now += STEP_MS;
      return sent;
    });
    await Promise.all(told);
    const kept = w.held.of(SLUG, 'alice');
    expect(kept.map((p) => p.key)).toEqual(Array.from({ length: TWENTY }, (_, n) => `k${String(n + 1)}`));
    expect(kept.every((p) => p.state === 'not_sent' && p.reason === 'failed')).toBe(true);
    // Another person's are their own.
    expect(w.held.of(SLUG, 'bob')).toEqual([]);
    // Sent again: gone as soon as its key is sent, whether or not the new send is held.
    const again = w.send(prompt('alice', 'k5'));
    expect(w.held.of(SLUG, 'alice').filter((p) => p.key === 'k5')).toEqual([
      { key: 'k5', text: 'alice says k5', state: 'held' },
    ]);
    w.starts.at(-1)?.write(RUN_UP);
    await again;
    expect(w.held.of(SLUG, 'alice').filter((p) => p.key === 'k5')).toEqual([]);
  });

  it('forgets a prompt not sent an hour after it was told so, to the millisecond', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    w.say(failure('agent_start'));
    await sent;
    w.clock.now += HOUR_MS - 1;
    expect(w.held.of(SLUG, 'alice')).toHaveLength(1);
    w.clock.now += 1;
    expect(w.held.of(SLUG, 'alice')).toEqual([]);
  });

  it('leaves the record of a prompt not sent alone when its key is sent again and refused at the door as too_many', async () => {
    const w = world();
    const failed = w.send(prompt('alice', 'k0'));
    w.say(failure('agent_start'));
    await failed;
    ['k1', 'k2', 'k3', 'k4', 'k5'].forEach((key) => void w.send(prompt('alice', key)));
    expect(await w.send(prompt('alice', 'k0'))).toMatchObject({ reason: 'too_many' });
    expect(w.held.of(SLUG, 'alice').filter((p) => p.key === 'k0')).toMatchObject([{ state: 'not_sent' }]);
  });

  it('orders what a person is shown by when each was sent, a prompt held among those not sent', async () => {
    const w = world();
    const failed = w.send(prompt('alice', 'old'));
    w.say(failure('agent_start'));
    await failed;
    void w.send(prompt('alice', 'new'));
    expect(w.held.of(SLUG, 'alice').map((p) => [p.key, p.state])).toEqual([
      ['old', 'not_sent'],
      ['new', 'held'],
    ]);
  });
});

describe('HeldPrompts: fifteen minutes (R48)', () => {
  it('tells a prompt not sent as timeout fifteen minutes after it was sent, the start going on and posting nothing for it', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    expect(w.timers.pending()).toEqual([START_MS]);
    w.timers.fire();
    expect(await sent).toMatchObject({ sent: false, reason: 'timeout' });
    // The start is not stopped, and its later end is no second word about the prompt.
    w.say(RUN_UP);
    w.finish();
    await tick();
    expect(w.posts).toEqual([]);
    expect(w.held.of(SLUG, 'alice')).toMatchObject([{ key: 'k1', state: 'not_sent', reason: 'timeout' }]);
  });

  it("counts from each prompt's own arrival: the one before times out and the one after is still held", async () => {
    const w = world();
    const first = w.send(prompt('alice', 'k1'));
    const second = w.send(prompt('bob', 'b1'));
    expect(w.timers.pending()).toEqual([START_MS, START_MS]);
    w.timers.fire(0);
    expect(await first).toMatchObject({ reason: 'timeout' });
    expect(w.held.of(SLUG, 'bob')).toMatchObject([{ key: 'b1', state: 'held' }]);
    expect(w.timers.pending()).toEqual([START_MS]);
    w.say(RUN_UP);
    expect(await second).toMatchObject({ sent: true });
  });
});

describe('HeldPrompts: a stop (R49)', () => {
  it('settles every prompt held for the application as stopped, and says it cancelled something', async () => {
    const w = world();
    const alice = w.send(prompt('alice', 'k1'));
    const bob = w.send(prompt('bob', 'b1'));
    const other = w.send(prompt('alice', 'o1'), ELSEWHERE);
    expect(w.held.stopped(SLUG)).toBe(true);
    expect(await Promise.all([alice, bob])).toEqual([STOPPED_OUTCOME, STOPPED_OUTCOME]);
    // Another application's prompts are not the stop's.
    expect(w.held.of(ELSEWHERE, 'alice')).toMatchObject([{ key: 'o1', state: 'held' }]);
    expect(w.held.of(SLUG, 'alice')).toMatchObject([{ key: 'k1', state: 'not_sent', reason: 'stopped' }]);
    expect(w.timers.pending()).toEqual([START_MS]);
    w.say(RUN_UP, ELSEWHERE);
    await other;
  });

  it('says false when it cancelled nothing, and after a prompt has posted', async () => {
    const w = world();
    expect(w.held.stopped(SLUG)).toBe(false);
    const sent = w.send(prompt('alice', 'k1'));
    w.say(RUN_UP);
    await sent;
    expect(w.held.stopped(SLUG)).toBe(false);
  });

  it('posts nothing for a prompt stopped before the run, however the start ends: the run, an error or its end', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    w.held.stopped(SLUG);
    await sent;
    w.say(RUN_UP);
    w.say(failure('agent_start'));
    w.finish();
    await tick();
    expect(w.posts).toEqual([]);
    // Settled once: told stopped, and no second record for the error that came after.
    expect(w.held.of(SLUG, 'alice')).toMatchObject([{ reason: 'stopped' }]);
    expect(w.logger.entries.filter((e) => e.event === 'apps.prompt_not_sent')).toHaveLength(1);
  });

  it('a prompt sent after the stop begins a start of its own, and one stopped before is not carried into it', async () => {
    const w = world();
    const before = w.send(prompt('alice', 'k1'));
    w.held.stopped(SLUG);
    await before;
    const after = w.send(prompt('alice', 'k2'));
    expect(w.starts).toHaveLength(SECOND);
    w.starts[1]?.write(RUN_UP);
    expect(await after).toMatchObject({ sent: true });
    expect(w.posts.map((p) => p.prompt.key)).toEqual(['k2']);
  });
});

describe('HeldPrompts: the daemon stops, and a person goes (R50)', () => {
  it('tells every prompt held stopped when the daemon stops, leaves no timer, and takes no prompt after it', async () => {
    const w = world();
    const alice = w.send(prompt('alice', 'k1'));
    const bob = w.send(prompt('bob', 'b1'), ELSEWHERE);
    w.held.stop();
    expect(await Promise.all([alice, bob])).toEqual([STOPPED_OUTCOME, STOPPED_OUTCOME]);
    expect(w.timers.pending()).toEqual([]);
    expect(await w.send(prompt('alice', 'k2'))).toMatchObject({ sent: false, reason: 'stopped' });
    expect(w.starts).toHaveLength(SECOND);
    expect([w.held.of(SLUG, 'alice'), w.held.of(ELSEWHERE, 'bob')]).toEqual([[], []]);
  });

  it('drops the prompts of a person whose access ended, and whatever of theirs was not sent, and no one else’s', async () => {
    const w = world();
    const failed = w.send(prompt('alice', 'old'));
    w.say(failure('agent_start'));
    await failed;
    const alice = w.send(prompt('alice', 'k1'));
    const bob = w.send(prompt('bob', 'b1'));
    w.held.drop('alice');
    expect(await alice).toMatchObject({ sent: false, reason: 'stopped' });
    expect([w.held.of(SLUG, 'alice'), w.timers.pending()]).toEqual([[], [START_MS]]);
    // Bob's prompt is still held, and still posts.
    w.starts.at(-1)?.write(RUN_UP);
    expect(await bob).toMatchObject({ sent: true });
    expect(w.posts.map((p) => p.prompt.key)).toEqual(['b1']);
  });
});

describe("HeldPrompts: the website's input turned off (docs/plans/chat.md, Part 2, T9; R183, R195)", () => {
  it("takes back every prompt a website session sent, switch_off and remembered as not sent, and keeps a local page's", async () => {
    const w = world();
    const web = w.send(prompt('alice', 'w1', { web: true }));
    const otherWeb = w.send(prompt('c0123456789abcdef', 'w2', { web: true, attachments: 'up-1' }));
    const local = w.send(prompt('alice', 'l1'));
    w.held.inputOff();
    expect(await Promise.all([web, otherWeb])).toEqual([
      { sent: false, reason: 'switch_off', detail: "the website's input was turned off on this server" },
      { sent: false, reason: 'switch_off', detail: "the website's input was turned off on this server" },
    ]);
    // A reload reads each person's own, the attachment said (R57); the local page's prompt is still held, and posts.
    expect(w.held.of(SLUG, 'c0123456789abcdef')).toMatchObject([
      { key: 'w2', state: 'not_sent', reason: 'switch_off', attached: true },
    ]);
    expect(w.held.of(SLUG, 'alice').map((each) => [each.key, each.state])).toEqual([
      ['w1', 'not_sent'],
      ['l1', 'held'],
    ]);
    w.starts.at(-1)?.write(RUN_UP);
    expect(await local).toMatchObject({ sent: true });
    expect(w.posts.map((each) => each.prompt.key)).toEqual(['l1']);
  });
});

describe("HeldPrompts: a website prompt that comes while the website's input is off (T9 fix round 1; R183, R237)", () => {
  it("is not held, told switch_off and remembered as not sent; a local page's is held as ever", async () => {
    const input = { on: false };
    const w = world({ webInput: () => input.on });
    const web = w.send(prompt('alice', 'w1', { web: true }));
    const local = w.send(prompt('alice', 'l1'));
    // Looked at in the turn it came: a prompt held by mistake would read held here.
    expect(w.held.of(SLUG, 'alice').map((each) => [each.key, each.state])).toEqual([
      ['w1', 'not_sent'],
      ['l1', 'held'],
    ]);
    expect(await web).toEqual({
      sent: false,
      reason: 'switch_off',
      detail: "the website's input was turned off on this server",
    });
    input.on = true;
    const again = w.send(prompt('alice', 'w2', { web: true }));
    w.say(RUN_UP);
    expect(await Promise.all([local, again])).toMatchObject([{ sent: true }, { sent: true }]);
  });
});

describe('HeldPrompts: an attachment goes with its prompt (R47)', () => {
  const withFile = (user: string, key: string): HeldPrompt => prompt(user, key, { attachments: 'upload-1' });

  it('brings the file once the team is up and posts the prompt after it, a prompt with none never asking', async () => {
    const w = world();
    const sent = w.send(withFile('alice', 'k1'));
    expect(w.bringings).toEqual([]);
    w.say(RUN_UP);
    expect(w.bringings.map((b) => b.prompt.key)).toEqual(['k1']);
    expect(w.posts).toEqual([]);
    w.bringings[0]?.brought.resolve(() => {
      w.undone.push('k1');
    });
    expect(await sent).toEqual({ sent: true, conversation: 'c1' });
    expect(w.undone).toEqual([]);
    const plain = w.send(prompt('alice', 'k2'));
    w.starts.at(-1)?.write(RUN_UP);
    await plain;
    expect(w.bringings).toHaveLength(1);
  });

  it('posts a prompt that arrived later after the one whose file is being copied, never before', async () => {
    const w = world();
    const first = w.send(withFile('alice', 'k1'));
    const second = w.send(prompt('bob', 'b1'));
    w.say(RUN_UP);
    expect(w.posts).toEqual([]);
    w.bringings[0]?.brought.resolve(() => undefined);
    expect(await Promise.all([first, second])).toEqual([
      { sent: true, conversation: 'c1' },
      { sent: true, conversation: 'c2' },
    ]);
    expect(w.posts.map((p) => p.prompt.key)).toEqual(['k1', 'b1']);
  });

  it('tells a prompt whose file could not be copied not sent as failed, with the copy’s own words, and posts the others', async () => {
    const w = world();
    const first = w.send(withFile('alice', 'k1'));
    const second = w.send(prompt('bob', 'b1'));
    w.say(RUN_UP);
    w.bringings[0]?.brought.reject(new Error('a.png could not be given to the team'));
    expect(await first).toEqual({ sent: false, reason: 'failed', detail: 'a.png could not be given to the team' });
    expect(await second).toMatchObject({ sent: true });
    expect(w.undone).toEqual([]);
  });

  it('gives a file that was copied back when the prompt then cannot be posted', async () => {
    const w = world({ refusing: ['k1'] });
    const sent = w.send(withFile('alice', 'k1'));
    w.say(RUN_UP);
    w.bringings[0]?.brought.resolve(() => {
      w.undone.push('k1');
    });
    expect(await sent).toMatchObject({ sent: false, reason: 'failed' });
    expect(w.undone).toEqual(['k1']);
  });

  it.each<[string, (w: World) => void]>([
    [
      'a stop',
      (w) => {
        w.held.stopped(SLUG);
      },
    ],
    [
      'fifteen minutes',
      (w) => {
        w.timers.fire('all');
      },
    ],
    [
      'the daemon’s stop',
      (w) => {
        w.held.stop();
      },
    ],
    [
      'the person’s access ending',
      (w) => {
        w.held.drop('alice');
      },
    ],
  ])('gives the file back and posts nothing when %s comes while it is being copied', async (_what, interrupt) => {
    const w = world();
    const sent = w.send(withFile('alice', 'k1'));
    w.say(RUN_UP);
    interrupt(w);
    expect(await sent).toMatchObject({ sent: false });
    // The copy ends after the prompt has left: it is undone at once, and nothing is posted.
    w.bringings[0]?.brought.resolve(() => {
      w.undone.push('k1');
    });
    await tick();
    expect([w.undone, w.posts]).toEqual([['k1'], []]);
  });
});

// A prompt that becomes ready in the turns between "the last prompt ready was posted" and "the posting ends" is not lost:
// each count of turns from the end of a copy to the moment the later prompt's team is said to be up is tried.
describe('HeldPrompts: a prompt ready as the drain ends is posted (R50)', () => {
  /** Runs `step` after `turns` microtask turns, as a start's event may arrive in any of the turns of a drain. */
  const afterTurns = (turns: number, step: () => void): void => {
    if (turns <= 0) step();
    else
      queueMicrotask(() => {
        afterTurns(turns - 1, step);
      });
  };

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])(
    'posts a second prompt whose team is said up %i turns after the first one’s file was copied',
    async (turns) => {
      const w = world();
      const first = w.send(prompt('alice', 'k1', { attachments: 'upload-1' }));
      w.say(RUN_UP);
      const second = w.send(prompt('bob', 'b1'));
      const secondStart = w.starts.at(-1);
      w.bringings[0]?.brought.resolve(() => undefined);
      afterTurns(turns, () => {
        secondStart?.write(RUN_UP);
      });
      expect(await first).toMatchObject({ sent: true });
      expect(await second).toMatchObject({ sent: true });
      expect(w.posts.map((p) => p.prompt.key)).toEqual(['k1', 'b1']);
    },
  );
});

// A prompt is the class's from `accept`, before its request has checked anything (R56), and a repeat of its key follows it.
describe('HeldPrompts: held from accept, and a repeat follows it (R56)', () => {
  it.each<[string, (w: World) => void, string]>([
    [
      'the sixth of a person’s',
      (w) => {
        Array.from({ length: FIVE }, (_, n) => w.held.accept(SLUG, prompt('alice', `k${String(n)}`)));
      },
      'too_many',
    ],
    [
      'any while the daemon is stopping',
      (w) => {
        w.held.stop();
      },
      'stopped',
    ],
  ])(
    'a repeat of a prompt turned away at the door (%s) follows its refusal until its request is over, and nothing is held',
    async (_what, setUp, reason) => {
      const w = world();
      setUp(w);
      const turned = w.held.accept(SLUG, prompt('alice', 'k9'));
      const refused = await turned.outcome;
      expect(refused).toMatchObject({ sent: false, reason });
      const following = present(w.held.follow(SLUG, 'alice', 'k9'), 'the prompt turned away');
      expect(await following.outcome).toEqual(refused);
      // It holds nothing of the start, which it never had; and it is only its own key's.
      const seen: AppRunEvent[] = [];
      following.listen((event) => seen.push(event))();
      expect([seen, w.starts]).toEqual([[], []]);
      expect(w.held.follow(SLUG, 'alice', 'k8')).toBeUndefined();
      expect(w.held.follow(SLUG, 'bob', 'k9')).toBeUndefined();
      expect(w.held.follow(ELSEWHERE, 'alice', 'k9')).toBeUndefined();
      expect(w.held.of(SLUG, 'alice').filter((each) => each.key === 'k9')).toEqual([]);
      turned.over();
      expect(w.held.follow(SLUG, 'alice', 'k9')).toBeUndefined();
    },
  );

  it.each<[string, 'log' | 'timer']>([
    ['the log write for it throws', 'log'],
    ['its timer cannot be set', 'timer'],
  ])(
    'a prompt whose hold fails because %s is not held: no entry, no place among the five, no timer, and the error reaches the caller',
    (_why, failing) => {
      const timers = new Timers();
      const held = new HeldPrompts({
        start: () => new Promise<void>(() => undefined),
        bring: () => Promise.reject(new Error('no file')),
        post: () => 'c1',
        now: () => EPOCH_MS,
        schedule: (run, ms) => {
          if (failing === 'timer') throw new Error('no timer');
          return timers.schedule(run, ms);
        },
        logger: {
          info: (event) => {
            if (failing === 'log' && event === 'apps.prompt_held') throw new Error('the log could not be written');
          },
          warn: () => undefined,
          error: () => undefined,
        },
      });
      expect(() => held.accept(SLUG, prompt('alice', 'k1'))).toThrow(/the log could not|no timer/);
      expect([held.of(SLUG, 'alice'), held.stopped(SLUG), timers.pending()]).toEqual([[], false, []]);
    },
  );

  it('the end of the request of a prompt that is held takes nothing of it: a repeat still follows it', () => {
    const w = world();
    const accepted = w.held.accept(SLUG, prompt('alice', 'k1'));
    accepted.over();
    expect(w.held.follow(SLUG, 'alice', 'k1')).toBeDefined();
    expect(w.held.of(SLUG, 'alice')).toMatchObject([{ key: 'k1', state: 'held' }]);
  });

  it('a stop between accept and start finds the prompt: stopped, and the start that follows begins nothing', async () => {
    const w = world();
    const accepted = w.held.accept(SLUG, prompt('alice', 'k1'));
    // Held, shown to its person and counted among the five, though nothing has asked for the team yet.
    expect(w.held.of(SLUG, 'alice')).toMatchObject([{ key: 'k1', state: 'held' }]);
    expect(w.timers.pending()).toEqual([START_MS]);
    expect(w.held.stopped(SLUG)).toBe(true);
    expect(await accepted.outcome).toMatchObject({ sent: false, reason: 'stopped' });
    accepted.start(() => undefined);
    expect([w.starts, w.timers.pending()]).toEqual([[], []]);
    expect(w.held.of(SLUG, 'alice')).toMatchObject([{ key: 'k1', state: 'not_sent', reason: 'stopped' }]);
  });

  it('counts the prompts accepted and not yet started among a person’s five', () => {
    const w = world();
    Array.from({ length: FIVE }, (_, n) => w.held.accept(SLUG, prompt('alice', `k${String(n)}`)));
    return expect(w.held.accept(SLUG, prompt('alice', 'k5')).outcome).resolves.toMatchObject({
      sent: false,
      reason: 'too_many',
    });
  });

  it('a follower is given the events of the start so far, then the later ones, and the outcome the prompt has', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    w.say(MEMBER);
    const following = present(w.held.follow(SLUG, 'alice', 'k1'), 'the held prompt');
    const seen: AppRunEvent[] = [];
    following.listen((event) => seen.push(event));
    expect(seen).toEqual([MEMBER]);
    w.say(PHASE);
    w.say(RUN_UP);
    expect(seen).toEqual([MEMBER, PHASE, RUN_UP]);
    const [first, second] = await Promise.all([sent, following.outcome]);
    expect(second).toEqual(first);
    // Posted: it is the class's no more, and a repeat of the key follows nothing.
    expect(w.held.follow(SLUG, 'alice', 'k1')).toBeUndefined();
  });

  it.each<[string, string, string, string]>([
    ['another person’s', ELSEWHERE, 'bob', 'k1'],
    ['another key', SLUG, 'alice', 'k2'],
    ['another application’s', ELSEWHERE, 'alice', 'k1'],
  ])('follows only its own: %s key finds nothing', (_what, slug, user, key) => {
    const w = world();
    void w.send(prompt('alice', 'k1'));
    expect(w.held.follow(slug, user, key)).toBeUndefined();
  });

  it('a follower let go is told nothing more, and one that follows a prompt that left holds nothing', async () => {
    const w = world();
    void w.send(prompt('alice', 'k1'));
    const following = present(w.held.follow(SLUG, 'alice', 'k1'), 'the held prompt');
    const seen: AppRunEvent[] = [];
    const stop = following.listen((event) => seen.push(event));
    w.say(MEMBER);
    stop();
    w.say(PHASE);
    expect(seen).toEqual([MEMBER]);
    w.held.stopped(SLUG);
    const late: AppRunEvent[] = [];
    following.listen((event) => late.push(event))();
    expect(late).toEqual([]);
    expect(await following.outcome).toMatchObject({ sent: false, reason: 'stopped' });
  });

  it('a listener that throws costs the others nothing, and the failure is logged', () => {
    const w = world();
    void w.send(prompt('alice', 'k1'));
    const following = present(w.held.follow(SLUG, 'alice', 'k1'), 'the held prompt');
    following.listen(() => {
      throw new Error('the page is gone');
    });
    const seen: AppRunEvent[] = [];
    following.listen((event) => seen.push(event));
    w.say(MEMBER);
    expect(seen).toEqual([MEMBER]);
    expect(w.logger.events()).toContain('apps.prompt_progress_failed');
  });

  it('refused after it was accepted: failed with the request’s words, the follower told the same, and nothing remembered', async () => {
    const w = world();
    const accepted = w.held.accept(SLUG, prompt('alice', 'k1'));
    const following = present(w.held.follow(SLUG, 'alice', 'k1'), 'the held prompt');
    accepted.refuse('the application chat is not installed');
    const told = { sent: false, reason: 'failed', detail: 'the application chat is not installed' };
    expect([await accepted.outcome, await following.outcome]).toEqual([told, told]);
    expect([w.held.of(SLUG, 'alice'), w.timers.pending()]).toEqual([[], []]);
    // The place is free, and the start the refused request never asked for is not begun by a late `start`.
    accepted.start(() => undefined);
    expect(w.starts).toEqual([]);
  });

  it.each<[string, (w: World) => void]>([
    [
      'a stop',
      (w) => {
        w.held.stopped(SLUG);
      },
    ],
    [
      'fifteen minutes',
      (w) => {
        w.timers.fire();
      },
    ],
    [
      'the start’s failure',
      (w) => {
        w.say(failure('agent_start'));
      },
    ],
    [
      'the daemon’s stop',
      (w) => {
        w.held.stop();
      },
    ],
    [
      'the person’s access ending',
      (w) => {
        w.held.drop('alice');
      },
    ],
  ])('lets its request go of what it holds in the turn %s tells the prompt not sent, once', (_what, leave) => {
    const w = world();
    const letGo = vi.fn();
    void w.send(prompt('alice', 'k1', { onNotSent: letGo }));
    leave(w);
    expect(letGo).toHaveBeenCalledTimes(1);
    w.held.stopped(SLUG);
    expect(letGo).toHaveBeenCalledTimes(1);
  });

  it('does not call it for a prompt posted, nor one turned away at the door that was never held', async () => {
    const w = world();
    const letGo = vi.fn();
    const sent = w.send(prompt('alice', 'k1', { onNotSent: letGo }));
    w.say(RUN_UP);
    await sent;
    Array.from({ length: FIVE }, (_, n) => w.held.accept(SLUG, prompt('alice', `m${String(n)}`)));
    await w.held.accept(SLUG, prompt('alice', 'sixth', { onNotSent: letGo })).outcome;
    expect(letGo).not.toHaveBeenCalled();
  });

  it('a failure of what the request lets go is logged and does not stop the prompt’s leaving', async () => {
    const w = world();
    const sent = w.send(
      prompt('alice', 'k1', {
        onNotSent: () => {
          throw new Error('the hold was gone');
        },
      }),
    );
    w.held.stopped(SLUG);
    expect(await sent).toMatchObject({ sent: false });
    expect(w.logger.events()).toContain('apps.prompt_not_sent_hook_failed');
  });

  it('says in `of` that a prompt had an attachment, held or not sent, and none for one without (R57)', () => {
    const w = world();
    void w.send(prompt('alice', 'with', { attachments: 'u1' }));
    void w.send(prompt('alice', 'without'));
    expect(w.held.of(SLUG, 'alice')).toEqual([
      { key: 'with', text: 'alice says with', attached: true, state: 'held' },
      { key: 'without', text: 'alice says without', state: 'held' },
    ]);
    w.held.stopped(SLUG);
    expect(w.held.of(SLUG, 'alice')).toMatchObject([
      { key: 'with', attached: true, state: 'not_sent', reason: 'stopped' },
      { key: 'without', state: 'not_sent', reason: 'stopped' },
    ]);
    expect('attached' in (w.held.of(SLUG, 'alice')[1] ?? {})).toBe(false);
  });

  it('forget drops what was remembered of a key, and only that key of that person on that application', () => {
    const w = world();
    void w.send(prompt('alice', 'k1'));
    void w.send(prompt('alice', 'k2'));
    void w.send(prompt('bob', 'k1'));
    w.held.stopped(SLUG);
    w.held.forget(SLUG, 'alice', 'k1');
    expect(w.held.of(SLUG, 'alice').map((p) => p.key)).toEqual(['k2']);
    expect(w.held.of(SLUG, 'bob').map((p) => p.key)).toEqual(['k1']);
  });

  it('forgetThread drops what was remembered of one thread of one person on one application (chat step 11, R61), and says how many', () => {
    const w = world();
    void w.send(prompt('alice', 'k1', { thread: 'week-42' }));
    void w.send(prompt('alice', 'k2', { thread: 'week-43' }));
    void w.send(prompt('alice', 'k3'));
    void w.send(prompt('bob', 'k1', { thread: 'week-42' }));
    void w.send(prompt('alice', 'k4', { thread: 'week-42' }), ELSEWHERE);
    w.held.stopped(SLUG);
    w.held.stopped(ELSEWHERE);
    expect(w.held.forgetThread(SLUG, 'alice', 'week-42')).toBe(1);
    // The same thread of another person, another thread and none of the same person, and the same on another application stay.
    expect(w.held.of(SLUG, 'alice').map((p) => p.key)).toEqual(['k2', 'k3']);
    expect(w.held.of(SLUG, 'bob').map((p) => p.key)).toEqual(['k1']);
    expect(w.held.of(ELSEWHERE, 'alice').map((p) => p.key)).toEqual(['k4']);
    // Nothing left to forget the second time.
    expect(w.held.forgetThread(SLUG, 'alice', 'week-42')).toBe(0);
  });

  it('forgetThread leaves a prompt that is still held for its team to start: it is a send not yet made', () => {
    const w = world();
    void w.send(prompt('alice', 'k1', { thread: 'week-42' }));
    expect(w.held.forgetThread(SLUG, 'alice', 'week-42')).toBe(0);
    expect(w.held.of(SLUG, 'alice').map((p) => p.key)).toEqual(['k1']);
  });

  it.each<[string, Error, string]>([
    ['a reason the class is given', new NotPostable('partly_up', 'the entry left'), 'partly_up'],
    ['any other error', new Error('the channel refused it'), 'failed'],
  ])('a post that throws %s: the prompt is told that reason, with its own words', async (_what, error, reason) => {
    const w = world({ refusingWith: error });
    const sent = w.send(prompt('alice', 'k1'));
    w.say(RUN_UP);
    expect(await sent).toEqual({ sent: false, reason, detail: error.message });
  });

  it('a copy that never ends does not hold the prompts behind it once its prompt’s fifteen minutes have gone', async () => {
    const w = world();
    const first = w.send(prompt('alice', 'k1', { attachments: 'u1' }));
    w.say(RUN_UP);
    expect(w.bringings.map((b) => b.prompt.key)).toEqual(['k1']);
    const behind = w.send(prompt('bob', 'b1'));
    w.say(RUN_UP);
    expect(w.posts).toEqual([]);
    // Only the first prompt's own timer: it was accepted first.
    w.timers.fire(0);
    expect(await first).toMatchObject({ sent: false, reason: 'timeout' });
    expect(await behind).toEqual({ sent: true, conversation: 'c1' });
    // The copy ends at last, finds its prompt gone and gives the file back.
    w.bringings[0]?.brought.resolve(() => {
      w.undone.push('k1');
    });
    await tick();
    expect([w.undone, w.posts.map((p) => p.prompt.key)]).toEqual([['k1'], ['b1']]);
  });

  it('nor when the person’s access ends meanwhile', async () => {
    const w = world();
    const first = w.send(prompt('alice', 'k1', { attachments: 'u1' }));
    w.say(RUN_UP);
    const behind = w.send(prompt('bob', 'b1'));
    w.say(RUN_UP);
    w.held.drop('alice');
    expect(await first).toMatchObject({ sent: false, reason: 'stopped' });
    expect(await behind).toMatchObject({ sent: true });
  });
});

describe('HeldPrompts: settled once, nothing left, nothing said of what was typed', () => {
  it.each<[string, (w: World) => Promise<PromptOutcome>, number, boolean]>([
    [
      'posted',
      (w) => {
        const sent = w.send(prompt('alice', 'k1'));
        w.say(RUN_UP);
        return sent;
      },
      0,
      true,
    ],
    [
      'told not sent by the start',
      (w) => {
        const sent = w.send(prompt('alice', 'k1'));
        w.say(failure('agent_start'));
        return sent;
      },
      1,
      true,
    ],
    [
      'timed out',
      (w) => {
        const sent = w.send(prompt('alice', 'k1'));
        w.timers.fire();
        return sent;
      },
      1,
      true,
    ],
    [
      'stopped',
      (w) => {
        const sent = w.send(prompt('alice', 'k1'));
        w.held.stopped(SLUG);
        return sent;
      },
      1,
      true,
    ],
    [
      'dropped',
      (w) => {
        const sent = w.send(prompt('alice', 'k1'));
        w.held.drop('alice');
        return sent;
      },
      0,
      true,
    ],
    [
      'stopped with the daemon',
      (w) => {
        const sent = w.send(prompt('alice', 'k1'));
        w.held.stop();
        return sent;
      },
      0,
      false,
    ],
  ])(
    'a prompt %s leaves no timer, no place among the five, and only the record a page may be shown',
    async (_how, run, records, takesMore) => {
      const w = world();
      await run(w);
      expect(w.timers.pending()).toEqual([]);
      expect(w.held.of(SLUG, 'alice')).toHaveLength(records);
      if (!takesMore) return;
      // Its place is free: five more are held and the sixth is the first refused.
      ['a', 'b', 'c', 'd', 'e'].forEach((key) => void w.send(prompt('alice', key)));
      expect(await w.send(prompt('alice', 'f'))).toMatchObject({ reason: 'too_many' });
    },
  );

  it('a start that goes on after the prompt has left says nothing more about it: no second settle, post or log', async () => {
    const w = world();
    const sent = w.send(prompt('alice', 'k1'));
    w.say(RUN_UP);
    await sent;
    const logged = w.logger.entries.length;
    w.say(RUN_UP);
    w.say(failure('agent_start'));
    w.finish();
    await tick();
    expect([w.posts.length, w.logger.entries.length]).toEqual([1, logged]);
    // Nor is its page given an event: the start holds nothing of a prompt that has left.
    expect(w.shown.get('k1')).toEqual([RUN_UP]);
  });

  it('keeps no text, key, thread or user in any log record: the application, the count and the reason alone', async () => {
    const w = world({ refusing: ['secret-key'] });
    const text = 'a sentence nobody must read';
    const sent = w.send(prompt('mallory', 'secret-key', { text, thread: 'secret-thread' }));
    void w.send(prompt('mallory', 'other-key', { text: `${text} again` }));
    w.say(RUN_UP);
    await sent;
    w.held.stopped(SLUG);
    const record = JSON.stringify(w.logger.entries);
    [text, 'secret-key', 'secret-thread', 'mallory', 'other-key'].forEach((forbidden) => {
      expect(record).not.toContain(forbidden);
    });
    expect(w.logger.entries.map((e) => [e.event, e.fields['app']])).toContainEqual(['apps.prompt_held', SLUG]);
    expect(w.logger.entries.filter((e) => e.event === 'apps.prompt_not_sent').map((e) => e.fields['reason'])).toEqual([
      'failed',
    ]);
  });

  it('logs the application, the count held and the reason, at each prompt held, posted and not sent', async () => {
    const w = world();
    const first = w.send(prompt('alice', 'k1'));
    const second = w.send(prompt('bob', 'b1'));
    w.held.stopped(SLUG);
    await Promise.all([first, second]);
    const third = w.send(prompt('alice', 'k2'));
    w.starts[SECOND]?.write(RUN_UP);
    await third;
    expect(w.logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      ['info', 'apps.prompt_held', { app: SLUG, held: 1 }],
      ['info', 'apps.prompt_held', { app: SLUG, held: SECOND }],
      ['warn', 'apps.prompt_not_sent', { app: SLUG, reason: 'stopped', held: 1 }],
      ['warn', 'apps.prompt_not_sent', { app: SLUG, reason: 'stopped', held: 0 }],
      ['info', 'apps.prompt_held', { app: SLUG, held: 1 }],
      ['info', 'apps.prompt_posted', { app: SLUG, held: 0 }],
    ]);
  });

  it('a page that cannot take an event does not stop the start’s other prompts, and the failure is logged', async () => {
    const w = world();
    const broken = sendOn(w.held, SLUG, prompt('alice', 'k1'), () => {
      throw new Error('the page is gone');
    });
    const fine = w.send(prompt('bob', 'b1'));
    w.say(RUN_UP);
    expect(await Promise.all([broken, fine])).toEqual([
      { sent: true, conversation: 'c1' },
      { sent: true, conversation: 'c2' },
    ]);
    expect(w.logger.events('error')).toEqual(['apps.prompt_progress_failed']);
  });
});

// ------------------------------------------------------------------------------------------ AppRuns.cancel (R49)

const APP: LoadedApp = {
  application: {
    slug: 'image-generation',
    title: 'Image Generation',
    summary: 'Make a picture from words.',
    entry: 'app.js',
    teams: ['image_generation'],
    contract: { major: 1, minMinor: 0 },
  },
  version: '0.1.0',
  bundle: 'b'.repeat(DIGEST_CHARS),
  intact: true,
};
const CHANNEL = 'app-image-generation';
const ALL_UP = ['director-1', 'analyst-1', 'writer-1', 'critic-1'].map((handle) => ({ handle }));
const LAUNCH_MEMBER: LaunchEvent = { type: 'member', name: 'director', recipe: 'director' };

/** A launcher the test ends: each call is recorded, and the team is online once the test says so. */
function runs(over: Partial<AppRunsDeps> = {}) {
  const online = { list: [] as { handle: string }[] };
  const launches: { write: (event: LaunchEvent) => void; end: PromiseWithResolvers<undefined> }[] = [];
  const stopping = { why: undefined as string | undefined };
  const deps: AppRunsDeps = {
    apps: () => [APP],
    teamInstalled: () => Promise.resolve(true),
    roster: () => Promise.resolve(ROSTER),
    online: () => online.list,
    history: () => Promise.resolve([]),
    launch: (_team, _channel, write) => {
      const end = Promise.withResolvers<undefined>();
      launches.push({ write, end });
      return end.promise;
    },
    stopping: () => stopping.why,
    version: 't',
    build: 't',
    ...over,
  };
  return { runs: new AppRuns(deps), online, launches, stopping };
}

const STOPPED = { type: 'error', reason: 'stopped', detail: expect.any(String) as string };

describe('AppRuns.cancel: a stop counts from the moment a start is asked for (R49)', () => {
  it('says false when no start is in flight', () => {
    const { runs: appRuns } = runs();
    expect(appRuns.cancel(APP.application.slug)).toBe(false);
  });

  it('launches nothing for a start whose stop comes while the roster is being read, and tells its followers stopped once', async () => {
    const gate = Promise.withResolvers<typeof ROSTER>();
    const launched = vi.fn();
    const { runs: appRuns } = runs({
      roster: () => gate.promise,
      launch: (...args) => {
        launched(args);
        return Promise.resolve();
      },
    });
    const first: AppRunEvent[] = [];
    const second: AppRunEvent[] = [];
    const a = appRuns.start(APP, (event) => first.push(event));
    const b = appRuns.start(APP, (event) => second.push(event));
    expect(appRuns.cancel(APP.application.slug)).toBe(true);
    // Said at once, not when the roster comes: a stop does not wait for a read it ends.
    expect([first, second]).toEqual([[STOPPED], [STOPPED]]);
    gate.resolve(ROSTER);
    await Promise.all([a, b]);
    expect(launched).not.toHaveBeenCalled();
    expect([first, second]).toEqual([[STOPPED], [STOPPED]]);
    expect(appRuns.cancel(APP.application.slug)).toBe(false);
  });

  it('ends a launch that is running as the stop ends it, and tells its followers stopped, never the launch’s own failure', async () => {
    const { runs: appRuns, launches } = runs();
    const seen: AppRunEvent[] = [];
    const started = appRuns.start(APP, (event) => seen.push(event));
    await until(() => {
      expect(launches).toHaveLength(1);
    });
    launches[0]?.write(LAUNCH_MEMBER);
    expect(appRuns.cancel(APP.application.slug)).toBe(true);
    // What the launch says as the stop ends it is not the followers' to hear.
    launches[0]?.write({ type: 'error', reason: 'agent_start', detail: 'channel app-image-generation is stopping' });
    launches[0]?.end.resolve(undefined);
    await started;
    expect(seen).toEqual([LAUNCH_MEMBER, STOPPED]);
  });

  it('gives a launch that finishes as the stop comes no run for its followers', async () => {
    const { runs: appRuns, launches, online } = runs();
    const seen: AppRunEvent[] = [];
    const started = appRuns.start(APP, (event) => seen.push(event));
    await until(() => {
      expect(launches).toHaveLength(1);
    });
    appRuns.cancel(APP.application.slug);
    online.list = ALL_UP;
    launches[0]?.write({ type: 'team_launched', team: 'image_generation', agents: [] });
    launches[0]?.end.resolve(undefined);
    await started;
    expect(seen).toEqual([STOPPED]);
  });

  it('refuses a start made while the stop runs as stopped, launching nothing, even with the team half up', async () => {
    const launched = vi.fn();
    const {
      runs: appRuns,
      online,
      stopping,
    } = runs({
      launch: () => {
        launched();
        return Promise.resolve();
      },
    });
    stopping.why = `channel ${CHANNEL} is stopping`;
    online.list = ALL_UP.slice(0, SECOND);
    const seen: AppRunEvent[] = [];
    await appRuns.start(APP, (event) => seen.push(event));
    expect(launched).not.toHaveBeenCalled();
    expect(seen).toEqual([{ type: 'error', reason: 'stopped', detail: `channel ${CHANNEL} is stopping` }]);
  });

  it('starts the team again for a prompt sent once the stop has ended, one launch joined by the others, and the cancelled start’s end takes nothing from it', async () => {
    const { runs: appRuns, launches, stopping } = runs();
    const old: AppRunEvent[] = [];
    const first = appRuns.start(APP, (event) => old.push(event));
    await until(() => {
      expect(launches).toHaveLength(1);
    });
    appRuns.cancel(APP.application.slug);
    stopping.why = undefined;
    const fresh: AppRunEvent[] = [];
    const second = appRuns.start(APP, (event) => fresh.push(event));
    await until(() => {
      expect(launches).toHaveLength(SECOND);
    });
    // The cancelled start ends now: the new one is still in flight, and the next prompt joins it, launching nothing.
    launches[0]?.end.resolve(undefined);
    await first;
    const joined: AppRunEvent[] = [];
    const third = appRuns.start(APP, (event) => joined.push(event));
    await tick();
    expect(launches).toHaveLength(SECOND);
    launches[1]?.write(LAUNCH_MEMBER);
    expect([fresh, joined]).toEqual([[LAUNCH_MEMBER], [LAUNCH_MEMBER]]);
    // Only now is the new launch at its end.
    launches[1]?.end.resolve(undefined);
    await Promise.all([second, third]);
    expect(old).toEqual([STOPPED]);
  });

  it('gives a launch that fails while the channel is being stopped, with no cancel of its own, as stopped: the daemon’s own stop', async () => {
    const { runs: appRuns, launches, stopping } = runs();
    const seen: AppRunEvent[] = [];
    const started = appRuns.start(APP, (event) => seen.push(event));
    await until(() => {
      expect(launches).toHaveLength(1);
    });
    stopping.why = 'the daemon is stopping';
    launches[0]?.write({
      type: 'error',
      reason: 'agent_start',
      detail: 'team image_generation: the daemon is stopping',
    });
    launches[0]?.end.resolve(undefined);
    await started;
    expect(seen).toEqual([{ type: 'error', reason: 'stopped', detail: 'the daemon is stopping' }]);
  });
});
