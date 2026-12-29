// A prompt starts the team, through the daemon's routes (docs/plans/chat.md step 10; R45 to R50; design 5.16): `POST
// /v1/conversations` with `start: true` over the real server, real channels, real application keys, the real AppRuns and
// the real HeldPrompts, the team's launch the one thing a test drives (each launch is held until the test ends it). A
// person who sends a prompt to an application whose team is stopped has the team started and the prompt posted to its entry
// once every member is online, whether or not the page stays: a hang-up, the key's end and a reload lose nothing but the
// stream, and a reloaded page is shown its held and not-sent prompts through `GET /v1/apps/run`, its own and no one
// else's, and not the relay, whose answer to a run is what it was. A stop of the application's channel cancels a start from
// the moment it is asked for, the roster still being read among them, and answers `stopped` when no agent was on the
// channel yet. Opening the page, reading a run, watching a channel and the API's describe, request and stream start nothing.
// Fix round 1 (R47 amended, R56, R57): the prompt is held from its key, so a stop during its own check finds it and a repeat
// under its key follows it (its stream at once, the start's events, the same outcome, a stop told to both, the team started
// once); a prompt not sent removes no upload; the person's prompts say which had an attachment; the entry is read online at
// the post.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LoadedApp } from '../../src/daemon/apps/index.js';
import { HeldPrompts } from '../../src/daemon/apps/held.js';
import { LicenceOffers } from '../../src/daemon/apps/key-routes.js';
import { AppKeys } from '../../src/daemon/apps/keys.js';
import { AppRuns } from '../../src/daemon/apps/run.js';
import { Sends } from '../../src/daemon/apps/sends.js';
import type { Delivery } from '../../src/shared/protocol.js';
import type { HeldUpload, HeldUploads } from '../../src/daemon/files/held.js';
import type { FileSpaces } from '../../src/daemon/files/index.js';
import type { Logger } from '../../src/daemon/log.js';
import { timerSchedule, type Schedule } from '../../src/daemon/refusal-log/index.js';
import {
  bringHeldPrompt,
  claimSend,
  postHeldPrompt,
  settledOrClosed,
  type HeldRequest,
} from '../../src/daemon/server.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes, type LaunchEvent } from '../../src/shared/protocol.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { ROSTER } from '../helpers/apps-roster.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { until } from '../helpers/until.js';

const OK = 200;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const CONFLICT = 409;
const SECRET_CHARS = 64;
const MAIN = 'c'.repeat(SECRET_CHARS);
const RELAY = 'e'.repeat(SECRET_CHARS);
const BUNDLE = 'b'.repeat(SECRET_CHARS);
const DELIVERY_MS = 60_000;
const FIVE = 5;
const SHA_BYTES = 32;
const PAGE_STATUS_BOUND = 500;
const SECOND = 2;
const UPLOAD = 'fedcba98765432100123456789abcdef';
const ATTACHMENT = { path: '/channel/upload-0123456789abcdef/a', size: 1, sha256: '0a'.repeat(SHA_BYTES) };
const HELD_UPLOAD: HeldUpload = {
  id: UPLOAD,
  channel: 'app-chat',
  user: 'alice',
  files: [{ name: 'notes.txt', size: ATTACHMENT.size, sha256: ATTACHMENT.sha256 }],
  until: '2026-12-16T12:00:00.000Z',
  sent: false,
};
const AGREEMENT = { licences: [], notices: [], digest: 'd'.repeat(SECRET_CHARS) };

/** A loaded application: `chat` has an API its director serves, `plain` has none (an application with no API takes `start` too). */
function loaded(slug: string, api?: { readonly member: string; readonly major: number }): LoadedApp {
  return {
    application: {
      slug,
      title: slug,
      summary: `The ${slug} application.`,
      entry: 'app.js',
      teams: [`${slug}_team`],
      contract: { major: 1, minMinor: 0 },
      ...(api === undefined ? {} : { api }),
    },
    version: '0.1.0',
    bundle: BUNDLE,
    intact: true,
  };
}

const APPS = new Map([
  ['chat', loaded('chat', { member: 'director', major: 1 })],
  ['plain', loaded('plain')],
]);

/** One launch the daemon made for a team: its events are the test's to write, and its end. */
interface Launch {
  readonly team: string;
  readonly channel: string;
  readonly write: (event: LaunchEvent) => void;
  readonly end: PromiseWithResolvers<undefined>;
}

/** What one agent of the team was handed. */
interface Handed {
  readonly agent: string;
  readonly delivery: Delivery;
}

interface Options {
  /** The file spaces and kept uploads are stand-ins that record what is done with the one upload the tests name. */
  readonly attachments?: boolean;
}

/** The fifteen minutes of each prompt held, which the test fires itself: all of them, or the `n`th still waiting. */
class PromptTimers {
  private readonly all: { readonly callback: () => void; live: boolean }[] = [];

  readonly schedule: Schedule = (callback) => {
    const timer = { callback, live: true };
    this.all.push(timer);
    return () => {
      timer.live = false;
    };
  };

  fire(which?: number): void {
    const waiting = this.all.filter((each) => each.live);
    (which === undefined ? waiting : waiting.slice(which, which + 1)).forEach((each) => {
      each.live = false;
      each.callback();
    });
  }
}

const worlds: ServerHarness[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(worlds.splice(0).map((h) => h.close()));
});

/** The server over a real AppRuns and a real HeldPrompts, whose launches and stop the test drives. */
async function world(options: Options = {}) {
  const keys = new AppKeys({
    now: () => Date.now(),
    random: (bytes) => randomBytes(bytes),
    setTimer: (ms, run) => timerSchedule(run, ms),
    onError: (error) => {
      throw error instanceof Error ? error : new Error(String(error));
    },
  });
  const offers = new LicenceOffers(keys);
  const launches: Launch[] = [];
  const handed: Handed[] = [];
  const stopping = { why: undefined as string | undefined };
  const agents = { present: false };
  const stopGate = { current: Promise.resolve() };
  const roster = { gate: undefined as Promise<void> | undefined, reads: 0 };
  /** Whether the applications' teams are installed, and a gate on the look: what the check of a request waits on first. */
  const installed = { ok: true, gate: undefined as Promise<void> | undefined };
  const timers = new PromptTimers();
  const slot: { h: ServerHarness | undefined } = { h: undefined };
  const live = (): ServerHarness => present(slot.h, 'the server');
  /** The harness's logger, once there is one: the held prompts are made before the server they are served by. */
  const logger: Logger = {
    info: (event, fields) => {
      live().logger.info(event, fields);
    },
    warn: (event, fields) => {
      live().logger.warn(event, fields);
    },
    error: (event, fields) => {
      live().logger.error(event, fields);
    },
  };
  const upload = options.attachments === true ? uploadSpaces() : undefined;
  // The stand-ins are the parts of the file spaces and the kept uploads that the posting of a held prompt reads.
  const work = (): Parameters<typeof bringHeldPrompt>[0] =>
    ({
      channels: live().channels,
      files: upload?.files ?? live().files,
      uploads: upload?.uploads ?? live().uploads,
      logger,
    }) as unknown as Parameters<typeof bringHeldPrompt>[0];
  const appRuns = new AppRuns({
    apps: () => [...APPS.values()],
    teamInstalled: async () => {
      await installed.gate;
      return installed.ok;
    },
    roster: async () => {
      roster.reads += 1;
      await roster.gate;
      return ROSTER;
    },
    online: (channel) => (live().channels.existing(channel)?.handles() ?? []).map((handle) => ({ handle })),
    history: () => Promise.resolve([]),
    launch: (team, channel, write) => {
      const end = Promise.withResolvers<undefined>();
      launches.push({ team, channel, write, end });
      return end.promise;
    },
    stopping: () => stopping.why,
    version: 't',
    build: 't',
  });
  const held = new HeldPrompts<HeldRequest>({
    start: (slug, write) => appRuns.start(present(APPS.get(slug), slug), write),
    bring: (slug, prompt) => bringHeldPrompt(work(), slug, prompt),
    post: (slug, prompt, run) => postHeldPrompt(work(), slug, prompt, run),
    now: () => Date.now(),
    schedule: timers.schedule,
    logger,
  });
  const h = await serverHarness(
    {
      isAgentToken: () => false,
      list: () => [],
      spend: () => [],
      hasAgentsOn: () => agents.present,
      agentsOn: () => (agents.present ? ['director-1'] : []),
      stopChannel: async (channel: string, _source: unknown, stoppedOne: (handle: string) => void) => {
        stopping.why = `channel ${channel} is stopping`;
        try {
          await stopGate.current;
          stoppedOne('director-1');
          return ['director-1'];
        } finally {
          stopping.why = undefined;
        }
      },
    },
    {
      credential: MAIN,
      relayCredential: RELAY,
      loginUser: 'mac-user',
      appKeys: keys,
      licenceOffers: offers,
      apps: { file: () => undefined, get: (slug) => APPS.get(slug) },
      appRuns,
      held,
      sends: new Sends(),
      stopIdleModels: () => Promise.resolve([]),
      ...(upload === undefined ? {} : { files: upload.files as unknown as FileSpaces, uploads: upload.uploads }),
    },
  );
  slot.h = h;
  worlds.push(h);
  const request = (path: string, bearer: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${h.base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${bearer}`, ...(init.headers as Record<string, string> | undefined) },
    });
  const keyFor = (slug: string, user: string): string =>
    present(keys.trade(keys.openingCode(slug, user)), `${slug}'s key for ${user}`).secret;
  /** The team comes online as the launch `n` ends: every member joins its channel, then the launch says so. */
  const finishLaunch = (n = 0): void => {
    const launch = present(launches[n], `launch ${String(n)}`);
    const channel = h.channels.get(launch.channel);
    ROSTER.members.forEach((each) => {
      channel.join(each.member, {
        deliver: (delivery) => handed.push({ agent: each.member, delivery }),
        deliveryTimeoutMs: DELIVERY_MS,
      });
    });
    launch.write({ type: 'team_launched', team: launch.team, agents: [] });
    launch.end.resolve(undefined);
  };
  /** The launch `n` ends without the team: `error`'s events are what it says. */
  const failLaunch = (event: LaunchEvent, n = 0): void => {
    const launch = present(launches[n], `launch ${String(n)}`);
    launch.write(event);
    launch.end.resolve(undefined);
  };
  return {
    h,
    keys,
    offers,
    launches,
    handed,
    stopping,
    agents,
    stopGate,
    roster,
    installed,
    timers,
    held,
    upload,
    request,
    keyFor,
    finishLaunch,
    failLaunch,
    channel: (slug: string) => h.channels.get(`app-${slug}`),
    /** `POST /v1/conversations` with `start: true` for `user` of `slug`: the answer, whole. */
    prompt: (slug: string, user: string, body: Record<string, unknown>, bearer = keyFor(slug, user)) =>
      request(Routes.conversations, bearer, post({ channel: `app-${slug}`, start: true, ...body })),
    run: async (slug: string, bearer: string) => {
      const response = await request(`${Routes.appsRun}?app=${slug}`, bearer);
      expect(response.status).toBe(OK);
      return (await response.json()) as { run: unknown; history: unknown[]; prompts?: Record<string, unknown>[] };
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** The one upload the tests name, and what the stand-ins for the file spaces and the kept uploads were asked. */
function uploadSpaces() {
  const copy = { gate: undefined as Promise<void> | undefined };
  const lookup = { gate: undefined as Promise<void> | undefined };
  const letGo = vi.fn<() => void>();
  const files = {
    exists: vi.fn<FileSpaces['exists']>(() => true),
    upload: vi.fn<FileSpaces['upload']>(async () => {
      await copy.gate;
      return { ok: true, answer: { upload: UPLOAD, files: [{ ...ATTACHMENT, name: 'notes.txt' }] } };
    }),
    claim: vi.fn<FileSpaces['claim']>(() => ({ ok: true, attachments: [ATTACHMENT] })),
    refused: vi.fn<FileSpaces['refused']>(),
    used: vi.fn<FileSpaces['used']>(),
  };
  const uploads = {
    find: vi.fn<HeldUploads['find']>(async (_channel, user, id) => {
      await lookup.gate;
      return id === UPLOAD && user === 'alice' ? HELD_UPLOAD : undefined;
    }),
    body: vi.fn<HeldUploads['body']>(async function* () {
      yield await Promise.resolve(Buffer.from('[]\n'));
    }),
    keep: vi.fn<HeldUploads['keep']>(() => letGo),
    went: vi.fn<HeldUploads['went']>(() => Promise.resolve()),
    refused: vi.fn<HeldUploads['refused']>(() => Promise.resolve()),
    take: vi.fn(),
    forget: vi.fn(),
    holds: vi.fn(() => false),
    reset: vi.fn(),
    listedWith: vi.fn(),
  } as unknown as Pick<
    HeldUploads,
    'take' | 'find' | 'body' | 'keep' | 'went' | 'refused' | 'forget' | 'holds' | 'reset' | 'listedWith'
  > &
    Record<'find' | 'keep' | 'went' | 'refused', ReturnType<typeof vi.fn>>;
  return { files, uploads, letGo, copy, lookup };
}

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

/** A stream read in order: events as they come, up to a type, and what is left once it ends. */
function reading(response: Response) {
  const reader = (present(response.body, 'the stream') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const queued: Record<string, unknown>[] = [];
  const more = async (): Promise<boolean> => {
    const chunk = await reader.read();
    if (chunk.done) return false;
    queued.push(...(sse.push(text.decode(chunk.value, { stream: true })) as Record<string, unknown>[]));
    return true;
  };
  const upTo = async (
    type: string,
    matches: (event: Record<string, unknown>) => boolean = () => true,
  ): Promise<Record<string, unknown>[]> => {
    const at = queued.findIndex((event) => event['type'] === type && matches(event));
    if (at >= 0) return queued.splice(0, at + 1);
    if (!(await more())) throw new Error(`the stream ended before ${type}`);
    return upTo(type, matches);
  };
  /** Every event to the stream's end. */
  const toEnd = async (): Promise<Record<string, unknown>[]> => ((await more()) ? toEnd() : queued.splice(0));
  return { upTo, toEnd, hangUp: () => reader.cancel() };
}

/** The `start` events of a stream, the launch's own event inside each, by type. */
const startTypes = (events: Record<string, unknown>[]): unknown[] =>
  events.filter((event) => event['type'] === 'start').map((event) => (event['event'] as { type: string }).type);

const MEMBER: LaunchEvent = { type: 'member', name: 'director', recipe: 'director' };

/** Waits until the daemon holds `n` launches: the start has read its roster and begun. */
const launched = (w: World, n: number): Promise<void> =>
  until(() => {
    expect(w.launches).toHaveLength(n);
  });

// ------------------------------------------------------------------------------------------------ the body (R45)

describe('start: true, the body (R45)', () => {
  it.each<[string, Record<string, unknown>, string]>([
    ['not true', { start: false }, 'start must be true when given'],
    ['a string', { start: 'yes' }, 'start must be true when given'],
    ['with no key', { key: undefined }, 'start: a prompt that starts a team names its key'],
    ['with a to', { to: 'director-1' }, "start: a prompt goes to the team's entry, so it names no to"],
    ['with a topic', { topic: 'news' }, "start: a prompt goes to the team's entry, so it names no topic"],
    ['with a budget', { budget: { posts: 1 } }, "start: a prompt goes to the team's entry, so it names no budget"],
    [
      'with a conversation',
      { conversation: 'c1' },
      "start: a prompt goes to the team's entry, so it names no conversation",
    ],
  ])(
    'a start %s is 400, naming the field and never what was sent, and claims, holds and starts nothing',
    async (_what, extra, error) => {
      const w = await world();
      const body = { channel: 'app-chat', message: 'a secret sentence', key: 'k1', start: true, ...extra };
      const response = await w.request(Routes.conversations, w.keyFor('chat', 'alice'), post(body));
      expect(response.status).toBe(BAD_REQUEST);
      const answer = (await response.json()) as { error: string };
      expect(answer.error).toContain(error.split(':')[0] ?? error);
      expect(JSON.stringify(answer)).not.toContain('a secret sentence');
      expect([w.channel('chat').users(), w.held.of('chat', 'alice'), w.launches]).toEqual([[], [], []]);
    },
  );

  it('a start on a channel that is no application’s is 400, nothing claimed', async () => {
    const w = await world();
    const response = await w.request(
      Routes.conversations,
      MAIN,
      post({ channel: 'lab', user: 'alice', message: 'hi', key: 'k1', start: true }),
    );
    expect(response.status).toBe(BAD_REQUEST);
    expect(((await response.json()) as { error: string }).error).toContain('start:');
    expect([w.h.channels.get('lab').users(), w.launches]).toEqual([[], []]);
  });

  it('a start for an application the daemon does not serve is 404 unknown_app, before a stream', async () => {
    const w = await world();
    const response = await w.request(
      Routes.conversations,
      MAIN,
      post({ channel: 'app-nothing', user: 'alice', message: 'hi', key: 'k1', start: true }),
    );
    expect([response.status, ((await response.json()) as { reason: string }).reason]).toEqual([
      NOT_FOUND,
      'unknown_app',
    ]);
    expect(w.h.channels.get('app-nothing').users()).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------ a prompt starts the team

describe('a prompt to an application whose team is stopped (R45, R50)', () => {
  it('starts the team, shows each event of the start, and posts the prompt to the entry once every member is online', async () => {
    const w = await world();
    const stream = reading(await w.prompt('chat', 'alice', { message: 'a blue mug', key: 'k1', thread: 'week-42' }));
    await launched(w, 1);
    expect(w.handed).toEqual([]);
    w.launches[0]?.write(MEMBER);
    expect(await stream.upTo('start', (e) => (e['event'] as { type: string }).type === 'member')).toHaveLength(1);
    w.finishLaunch();
    const events = await stream.upTo('posted');
    expect(startTypes(events)).toEqual(['team_launched', 'run']);
    const posted = events.at(-1) as { message: Record<string, unknown> };
    // The key goes to the agent that is given the message, and to no copy a page reads.
    expect(posted.message).toMatchObject({ text: 'a blue mug', thread: 'week-42', user: 'alice', to: 'director-1' });
    expect('key' in posted.message).toBe(false);
    expect(w.handed.map((h) => [h.agent, h.delivery.message.text, h.delivery.message.thread])).toEqual([
      ['director', 'a blue mug', 'week-42'],
    ]);
    expect(w.handed[0]?.delivery.message).toMatchObject({ key: 'k1', user: 'alice' });
    // Nothing is left of the prompt but the conversation: the page reloads with no prompt.
    expect((await w.run('chat', w.keyFor('chat', 'alice'))).prompts).toEqual([]);
    expect(w.held.of('chat', 'alice')).toEqual([]);
    await stream.hangUp();
    await until(() => {
      expect(w.channel('chat').users()).toEqual([]);
    });
  });

  // chat-vera R3: the zone of a prompt held for the team's start waits in memory with the prompt, goes to the agent with the
  // input when it is posted, and is in no copy a page reads: not the held prompt's listing, not the stream's message.
  it('holds the person’s zone in memory with the prompt and gives it to the entry alone when it is posted', async () => {
    const w = await world();
    const stream = reading(
      await w.prompt('chat', 'alice', { message: 'weather today?', key: 'k1', timeZone: 'America/Chicago' }),
    );
    await launched(w, 1);
    expect(JSON.stringify(await w.run('chat', w.keyFor('chat', 'alice')))).not.toContain('America/Chicago');
    w.finishLaunch();
    const events = await stream.upTo('posted');
    const posted = events.at(-1) as { message: Record<string, unknown> };
    expect('timeZone' in posted.message).toBe(false);
    expect(w.handed.map((h) => [h.agent, h.delivery.message.text, h.delivery.message.timeZone])).toEqual([
      ['director', 'weather today?', 'America/Chicago'],
    ]);
    expect(JSON.stringify([events, w.h.logger.entries])).not.toContain('America/Chicago');
    await stream.hangUp();
  });

  it('drops a zone the daemon cannot use from a held prompt: one time_zone_dropped, the prompt held and posted with none', async () => {
    const w = await world();
    const stream = reading(await w.prompt('chat', 'alice', { message: 'hi', key: 'k1', timeZone: 'Mars/Olympus' }));
    await launched(w, 1);
    w.finishLaunch();
    await stream.upTo('posted');
    expect(w.handed.map((h) => 'timeZone' in h.delivery.message)).toEqual([false]);
    expect(
      w.h.logger.entries.filter((entry) => entry.event === 'conversation.time_zone_dropped').map((e) => e.fields),
    ).toEqual([{ channel: 'app-chat', reason: 'unknown' }]);
    await stream.hangUp();
  });

  it('is the same for an application with no API', async () => {
    const w = await world();
    const stream = reading(await w.prompt('plain', 'alice', { message: 'hello', key: 'k1' }));
    await launched(w, 1);
    w.finishLaunch();
    const events = await stream.upTo('posted');
    expect((events.at(-1) as { message: { text: string } }).message.text).toBe('hello');
    expect(w.handed.map((h) => h.agent)).toEqual(['director']);
    await stream.hangUp();
  });

  it('with the team running already posts at once, starting nothing', async () => {
    const w = await world();
    const first = reading(await w.prompt('chat', 'alice', { message: 'one', key: 'k1' }));
    await launched(w, 1);
    w.finishLaunch();
    await first.upTo('posted');
    const second = reading(await w.prompt('chat', 'alice', { message: 'two', key: 'k2' }));
    const events = await second.upTo('posted');
    expect(startTypes(events)).toEqual(['run']);
    expect(w.launches).toHaveLength(1);
    expect(w.handed.map((h) => h.delivery.message.text)).toEqual(['one', 'two']);
    await Promise.all([first.hangUp(), second.hangUp()]);
  });

  it('answers a repeat of a posted key with its message, posting and starting nothing', async () => {
    const w = await world();
    const first = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    await launched(w, 1);
    w.finishLaunch();
    const original = (await first.upTo('posted')).at(-1) as { message: { conversation: string } };
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    const repeated = (await repeat.upTo('posted')).at(-1) as { message: { conversation: string } };
    expect(repeated.message.conversation).toBe(original.message.conversation);
    expect(w.handed).toHaveLength(1);
    expect(w.launches).toHaveLength(1);
    const reused = await w.prompt('chat', 'alice', { message: 'another text', key: 'k1' });
    expect(reused.status).toBe(CONFLICT);
    await Promise.all([first.hangUp(), repeat.hangUp()]);
  });

  it('a repeat under the key of a prompt held follows it (R56): its stream opens at once and ends with the first’s message, the team started once', async () => {
    const w = await world();
    const first = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    await launched(w, 1);
    w.launches[0]?.write(MEMBER);
    await first.upTo('start', (e) => (e['event'] as { type: string }).type === 'member');
    // The repeat is answered with its head at once, not when the first settles: a page's client gives up on an answer that
    // says nothing for a minute.
    const answer = { head: undefined as Response | undefined };
    void w.prompt('chat', 'alice', { message: 'once', key: 'k1' }).then((response) => {
      answer.head = response;
    });
    await until(() => {
      expect(answer.head?.status).toBe(OK);
    });
    const repeat = reading(present(answer.head, 'the repeat’s answer'));
    // It is given the start's events so far, and then the later ones the first is given too.
    expect(startTypes(await repeat.upTo('start', (e) => (e['event'] as { type: string }).type === 'member'))).toEqual([
      'member',
    ]);
    w.launches[0]?.write({ type: 'phase', phase: 'container_runtime', detail: 'director-1' });
    await Promise.all([
      first.upTo('start', (e) => (e['event'] as { type: string }).type === 'phase'),
      repeat.upTo('start', (e) => (e['event'] as { type: string }).type === 'phase'),
    ]);
    w.finishLaunch();
    const original = (await first.upTo('posted')).at(-1) as { message: { conversation: string } };
    const repeated = (await repeat.upTo('posted')).at(-1) as { message: { conversation: string } };
    expect(repeated.message.conversation).toBe(original.message.conversation);
    expect([w.handed, w.launches].map((each) => each.length)).toEqual([1, 1]);
    await Promise.all([first.hangUp(), repeat.hangUp()]);
    await until(() => {
      expect(w.channel('chat').users()).toEqual([]);
    });
  });

  it('shows a reloaded page its own held prompts, the main key and the relay none, and starts nothing by it', async () => {
    const w = await world();
    const alice = w.keyFor('chat', 'alice');
    const stream = reading(await w.prompt('chat', 'alice', { message: 'a blue mug', key: 'k1', thread: 't1' }));
    await launched(w, 1);
    expect((await w.run('chat', alice)).prompts).toEqual([
      { key: 'k1', thread: 't1', text: 'a blue mug', state: 'held' },
    ]);
    // Another person's key sees none of it, and the main key and the relay's own credential are given no `prompts` at all.
    expect((await w.run('chat', w.keyFor('chat', 'bob'))).prompts).toEqual([]);
    expect(Object.keys(await w.run('chat', MAIN))).toEqual(['run', 'history']);
    expect(Object.keys(await w.run('chat', RELAY))).toEqual(['run', 'history']);
    expect(w.launches).toHaveLength(1);
    w.finishLaunch();
    await stream.upTo('posted');
    await stream.hangUp();
  });

  it('a hang-up during the start loses only the stream: the prompt still goes out, and a repeat is answered with it', async () => {
    const w = await world();
    const stream = reading(await w.prompt('chat', 'alice', { message: 'still sent', key: 'k1' }));
    await launched(w, 1);
    await stream.hangUp();
    await until(() => {
      expect(w.channel('chat').users()).toEqual([]);
    });
    // The page is gone, the prompt is not: a reload is shown it.
    expect((await w.run('chat', w.keyFor('chat', 'alice'))).prompts).toMatchObject([{ key: 'k1', state: 'held' }]);
    w.finishLaunch();
    await until(() => {
      expect(w.handed.map((h) => h.delivery.message.text)).toEqual(['still sent']);
    });
    expect(w.held.of('chat', 'alice')).toEqual([]);
    // The person is online only for the post, and the conversation's close is logged as a page that left has it.
    expect(w.channel('chat').users()).toEqual([]);
    expect(w.h.logger.events()).toContain('conversation.closed');
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'still sent', key: 'k1' }));
    expect(((await repeat.upTo('posted')).at(-1) as { message: { text: string } }).message.text).toBe('still sent');
    expect(w.handed).toHaveLength(1);
    await repeat.hangUp();
  });

  it('the end of the application key during the start takes nothing back: its stream ends, the prompt goes out', async () => {
    const w = await world();
    const alice = w.keyFor('chat', 'alice');
    const stream = reading(await w.prompt('chat', 'alice', { message: 'sent anyway', key: 'k1' }, alice));
    await launched(w, 1);
    w.keys.end(present(w.keys.find(alice), 'the key').id);
    expect(await stream.toEnd()).toEqual([]);
    expect(w.held.of('chat', 'alice')).toMatchObject([{ key: 'k1', state: 'held' }]);
    w.finishLaunch();
    await until(() => {
      expect(w.handed.map((h) => h.delivery.message.text)).toEqual(['sent anyway']);
    });
    expect(w.held.of('chat', 'alice')).toEqual([]);
  });

  it('posts the prompts of two people in the order they arrived, one start, each to its own user', async () => {
    const w = await world();
    const alice = reading(await w.prompt('chat', 'alice', { message: 'first', key: 'ka' }));
    await launched(w, 1);
    const bob = reading(await w.prompt('chat', 'bob', { message: 'second', key: 'kb' }));
    const again = reading(await w.prompt('chat', 'alice', { message: 'third', key: 'kc' }));
    w.finishLaunch();
    await Promise.all([alice.upTo('posted'), bob.upTo('posted'), again.upTo('posted')]);
    expect(w.launches).toHaveLength(1);
    expect(w.handed.map((h) => [h.delivery.message.text, h.delivery.message.user])).toEqual([
      ['first', 'alice'],
      ['second', 'bob'],
      ['third', 'alice'],
    ]);
    const conversations = w.handed.map((h) => h.delivery.message.conversation);
    expect(new Set(conversations).size).toBe(conversations.length);
    await Promise.all([alice.hangUp(), bob.hangUp(), again.hangUp()]);
  });

  it('refuses the sixth prompt of one person as too_many, changing nothing of the five', async () => {
    const w = await world();
    const alice = w.keyFor('chat', 'alice');
    const five = await Promise.all(
      Array.from({ length: FIVE }, (_, n) =>
        w.prompt('chat', 'alice', { message: `p${String(n)}`, key: `k${String(n)}` }, alice),
      ),
    );
    await launched(w, 1);
    const sixth = reading(await w.prompt('chat', 'alice', { message: 'p5', key: 'k5' }, alice));
    expect(await sixth.toEnd()).toEqual([
      { type: 'not_sent', reason: 'too_many', detail: expect.any(String) as string },
    ]);
    expect((await w.run('chat', alice)).prompts).toHaveLength(FIVE);
    w.finishLaunch();
    const readers = five.map((each) => reading(each));
    await Promise.all(readers.map((each) => each.upTo('posted')));
    expect(w.handed).toHaveLength(FIVE);
    await Promise.all(readers.map((each) => each.hangUp()));
  });
});

// ---------------------------------------------------------------------------------------------- a start that fails

describe('a prompt whose team cannot start (R46, R48)', () => {
  it.each<[string, LaunchEvent, string]>([
    ['a module refused', { type: 'error', reason: 'module_refused', detail: 'the module is off' }, 'module_off'],
    [
      'not enough memory',
      { type: 'error', reason: 'insufficient_resources', detail: 'needs 20 GB, 4 free' },
      'no_memory',
    ],
    [
      'an agent that did not come online',
      { type: 'error', reason: 'agent_start', detail: 'director did not start' },
      'failed',
    ],
  ])(
    '%s: the stream shows the event and ends in not_sent %s, a reload shows the prompt, and its key can be sent again',
    async (_what, event, reason) => {
      const w = await world();
      const alice = w.keyFor('chat', 'alice');
      const stream = reading(await w.prompt('chat', 'alice', { message: 'try me', key: 'k1' }, alice));
      await launched(w, 1);
      w.failLaunch(event);
      const events = await stream.toEnd();
      expect(startTypes(events)).toEqual(['error']);
      expect(events.at(-1)).toEqual({ type: 'not_sent', reason, detail: (event as { detail: string }).detail });
      expect(w.handed).toEqual([]);
      expect((await w.run('chat', alice)).prompts).toEqual([
        { key: 'k1', text: 'try me', state: 'not_sent', reason, detail: (event as { detail: string }).detail },
      ]);
      // The failed send's key is free again: sent again it is held, and what was said of its last try is gone.
      const again = reading(await w.prompt('chat', 'alice', { message: 'try me', key: 'k1' }, alice));
      await launched(w, SECOND);
      expect((await w.run('chat', alice)).prompts).toEqual([{ key: 'k1', text: 'try me', state: 'held' }]);
      w.finishLaunch(1);
      await again.upTo('posted');
      expect(w.handed).toHaveLength(1);
      await again.hangUp();
    },
  );

  it('a licence not agreed is offered to the key as POST /v1/apps/run offers it, and is not_sent licences', async () => {
    const w = await world();
    const offer = vi.spyOn(w.offers, 'offer');
    const alice = w.keyFor('chat', 'alice');
    const stream = reading(await w.prompt('chat', 'alice', { message: 'licensed', key: 'k1' }, alice));
    await launched(w, 1);
    w.failLaunch({ type: 'error', reason: 'licences_not_agreed', detail: 'agree first', agreement: AGREEMENT });
    const events = await stream.toEnd();
    expect(offer).toHaveBeenCalledTimes(1);
    expect(offer).toHaveBeenCalledWith(present(w.keys.find(alice), 'the key'), AGREEMENT);
    expect(events).toEqual([
      {
        type: 'start',
        event: { type: 'error', reason: 'licences_not_agreed', detail: 'agree first', agreement: AGREEMENT },
      },
      { type: 'not_sent', reason: 'licences', detail: 'agree first' },
    ]);
  });

  it('fifteen minutes after the prompt: not_sent timeout, and the start goes on', async () => {
    const w = await world();
    const stream = reading(await w.prompt('chat', 'alice', { message: 'slow', key: 'k1' }));
    await launched(w, 1);
    w.timers.fire();
    const events = await stream.toEnd();
    expect(events.at(-1)).toMatchObject({ type: 'not_sent', reason: 'timeout' });
    // The team comes up after the person was told: nothing is posted for the prompt.
    w.finishLaunch();
    await until(() => {
      expect(w.channel('chat').handles()).toHaveLength(ROSTER.members.length);
    });
    expect(w.handed).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------- a stop

describe('a stop of the application’s channel (R49)', () => {
  const stopBody = (slug: string): RequestInit => post({ channel: `app-${slug}`, source: 'cli' });

  it('with nothing to stop is the 404 it is today', async () => {
    const w = await world();
    const response = await w.request(Routes.channelStop, MAIN, stopBody('chat'));
    expect([response.status, ((await response.json()) as { reason: string }).reason]).toEqual([
      NOT_FOUND,
      'unknown_channel',
    ]);
  });

  it('cancels a start whose roster is still being read: nothing is launched, the person is told stopped, the stop answers stopped', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    w.roster.gate = gate.promise;
    // `plain` names no API, so its prompt is checked without the roster: only the start itself waits for it.
    const stream = reading(await w.prompt('plain', 'alice', { message: 'stop me', key: 'k1' }));
    await until(() => {
      expect(w.roster.reads).toBe(1);
    });
    const stop = await w.request(Routes.channelStop, MAIN, stopBody('plain'));
    expect(stop.status).toBe(OK);
    expect(await reading(stop).toEnd()).toEqual([
      { type: 'stopping', channel: 'app-plain', handles: [] },
      { type: 'stopped', channel: 'app-plain', handles: [], modelServers: [] },
    ]);
    const events = await stream.toEnd();
    expect(startTypes(events)).toEqual(['error']);
    expect(events.at(-1)).toMatchObject({ type: 'not_sent', reason: 'stopped' });
    gate.resolve(undefined);
    // The roster is read now, and nothing is launched by the start the stop cancelled.
    await until(() => {
      expect(w.roster.reads).toBe(1);
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect([w.launches, w.handed]).toEqual([[], []]);
    expect(w.held.of('plain', 'alice')).toMatchObject([{ key: 'k1', state: 'not_sent', reason: 'stopped' }]);
  });

  it('during a launch, with its agents on the channel: the stop runs as it does, and each prompt is told stopped', async () => {
    const w = await world();
    const alice = reading(await w.prompt('chat', 'alice', { message: 'one', key: 'ka' }));
    const bob = reading(await w.prompt('chat', 'bob', { message: 'two', key: 'kb' }));
    await launched(w, 1);
    w.agents.present = true;
    const stop = await w.request(Routes.channelStop, MAIN, stopBody('chat'));
    const stopped = await reading(stop).toEnd();
    expect(stopped.map((e) => e['type'])).toEqual(['stopping', 'agent_stopped', 'stopped']);
    expect((await alice.toEnd()).at(-1)).toMatchObject({ type: 'not_sent', reason: 'stopped' });
    expect((await bob.toEnd()).at(-1)).toMatchObject({ type: 'not_sent', reason: 'stopped' });
    // The launch the stop ended says what it likes: nothing is posted, and nothing is told of it.
    w.failLaunch({ type: 'error', reason: 'agent_start', detail: 'channel app-chat is stopping' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.handed).toEqual([]);
  });

  it('a prompt sent while the stop runs is stopped and launches nothing; one sent after it ended starts the team again', async () => {
    const w = await world();
    const waiting = reading(await w.prompt('chat', 'alice', { message: 'before', key: 'k0' }));
    await launched(w, 1);
    w.agents.present = true;
    const release = Promise.withResolvers<undefined>();
    w.stopGate.current = release.promise;
    const stop = reading(await w.request(Routes.channelStop, MAIN, stopBody('chat')));
    await stop.upTo('stopping');
    expect((await waiting.toEnd()).at(-1)).toMatchObject({ reason: 'stopped' });
    const during = reading(await w.prompt('chat', 'alice', { message: 'during', key: 'k1' }));
    const events = await during.toEnd();
    expect(events.at(-1)).toMatchObject({ type: 'not_sent', reason: 'stopped' });
    expect(w.launches).toHaveLength(1);
    release.resolve(undefined);
    await stop.toEnd();
    w.agents.present = false;
    const after = reading(await w.prompt('chat', 'alice', { message: 'after', key: 'k2' }));
    await launched(w, SECOND);
    w.finishLaunch(1);
    await after.upTo('posted');
    expect(w.handed.map((h) => h.delivery.message.text)).toEqual(['after']);
    await after.hangUp();
  });
});

// ------------------------------------------------------------------------- a prompt is held from its key (R56)

describe('a prompt is HeldPrompts’ from the moment its key is held, and a repeat follows it (R56)', () => {
  const stopBody = (slug: string): RequestInit => post({ channel: `app-${slug}`, source: 'cli' });
  /** An answer that has not come yet, and the one that has: a request whose head the test watches arrive. */
  const sending = (w: World, slug: string, user: string, body: Record<string, unknown>) => {
    const answer = { head: undefined as Response | undefined };
    void w.prompt(slug, user, body).then((response) => {
      answer.head = response;
    });
    return {
      head: async (): Promise<Response> => {
        await until(() => {
          expect(answer.head).toBeDefined();
        });
        return present(answer.head, 'the answer');
      },
      answered: (): boolean => answer.head !== undefined,
    };
  };

  it('a stop that comes while the prompt’s own check is gated finds it: 200 stopped, not_sent stopped, nothing launched', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    // `chat` has an API: its check reads the roster, so the prompt is still being checked while the roster is gated.
    w.roster.gate = gate.promise;
    const first = sending(w, 'chat', 'alice', { message: 'stop me', key: 'k1' });
    await until(() => {
      expect(w.roster.reads).toBe(1);
    });
    expect(first.answered()).toBe(false);
    const stop = await w.request(Routes.channelStop, MAIN, stopBody('chat'));
    expect(stop.status).toBe(OK);
    expect(await reading(stop).toEnd()).toEqual([
      { type: 'stopping', channel: 'app-chat', handles: [] },
      { type: 'stopped', channel: 'app-chat', handles: [], modelServers: [] },
    ]);
    gate.resolve(undefined);
    const events = await reading(await first.head()).toEnd();
    expect(events).toEqual([{ type: 'not_sent', reason: 'stopped', detail: expect.any(String) as string }]);
    expect([w.launches, w.handed, w.roster.reads]).toEqual([[], [], 1]);
    expect(w.held.of('chat', 'alice')).toMatchObject([{ key: 'k1', state: 'not_sent', reason: 'stopped' }]);
  });

  it('the daemon’s own stop that comes while the prompt’s check is gated tells it stopped, and launches nothing', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    w.roster.gate = gate.promise;
    const first = sending(w, 'chat', 'alice', { message: 'stop me', key: 'k1' });
    await until(() => {
      expect(w.roster.reads).toBe(1);
    });
    w.held.stop();
    gate.resolve(undefined);
    expect(await reading(await first.head()).toEnd()).toEqual([
      { type: 'not_sent', reason: 'stopped', detail: expect.any(String) as string },
    ]);
    expect([w.launches, w.handed]).toEqual([[], []]);
  });

  /**
   * A page that sends its prompt and hangs up before it has any answer, in the first moment, while `checking` is still the
   * prompt's own check; a repeat of its key joins it, and the daemon has seen the hang-up when this returns (R56).
   */
  const hungUpAtOnce = async (w: World, body: Record<string, unknown>, checking: () => void) => {
    const hangUp = new AbortController();
    const alice = w.keyFor('chat', 'alice');
    const first = w
      .request(Routes.conversations, alice, {
        ...post({ channel: 'app-chat', start: true, ...body }),
        signal: hangUp.signal,
      })
      .catch(() => undefined);
    await until(checking);
    const repeat = reading(await w.prompt('chat', 'alice', body, alice));
    hangUp.abort();
    await first;
    // The daemon's own count of the responses that closed: the first page's.
    await until(() => {
      expect(w.h.activity.ended).toBe(1);
    });
    return { repeat, alice };
  };

  it('a page that hangs up while its upload is looked up has its prompt sent all the same, and a repeat of its key follows it to posted', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const gate = Promise.withResolvers<undefined>();
    upload.lookup.gate = gate.promise;
    const body = { message: 'see file', key: 'k1', attachments: UPLOAD };
    const { repeat, alice } = await hungUpAtOnce(w, body, () => {
      expect(upload.uploads.find).toHaveBeenCalledTimes(1);
    });
    expect(w.launches).toEqual([]);
    gate.resolve(undefined);
    await launched(w, 1);
    expect(w.held.of('chat', 'alice')).toMatchObject([{ key: 'k1', state: 'held' }]);
    w.finishLaunch();
    const posted = (await repeat.upTo('posted')).at(-1) as { message: { text: string } };
    expect(posted.message.text).toBe('see file');
    expect(w.handed.map((h) => [h.delivery.message.text, h.delivery.message.attachments])).toEqual([
      ['see file', [ATTACHMENT]],
    ]);
    expect([w.launches.length, w.held.of('chat', 'alice')]).toEqual([1, []]);
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    await until(() => {
      expect(upload.letGo).toHaveBeenCalledTimes(1);
    });
    // Its key is remembered as posted: a later repeat is given the message and sends nothing again.
    const later = reading(await w.prompt('chat', 'alice', body, alice));
    expect(((await later.upTo('posted')).at(-1) as { message: { text: string } }).message.text).toBe('see file');
    expect([w.handed.length, w.launches.length]).toEqual([1, 1]);
    await Promise.all([repeat.hangUp(), later.hangUp()]);
  });

  it('a page that hangs up while its application is checked has its prompt sent all the same, and a repeat of its key follows it to posted', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    // `chat` has an API: its check reads the roster, so the prompt is still being checked while the roster is gated.
    w.roster.gate = gate.promise;
    const { repeat } = await hungUpAtOnce(w, { message: 'once', key: 'k1' }, () => {
      expect(w.roster.reads).toBe(1);
    });
    expect(w.launches).toEqual([]);
    gate.resolve(undefined);
    await launched(w, 1);
    w.finishLaunch();
    expect(((await repeat.upTo('posted')).at(-1) as { message: { text: string } }).message.text).toBe('once');
    expect(w.handed.map((h) => h.delivery.message.text)).toEqual(['once']);
    expect([w.launches.length, w.held.of('chat', 'alice')]).toEqual([1, []]);
    await repeat.hangUp();
  });

  it('a keyed send without start whose page hangs up while its upload is looked up leaves the upload on an application’s channel', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const gate = Promise.withResolvers<undefined>();
    upload.lookup.gate = gate.promise;
    const hangUp = new AbortController();
    const alice = w.keyFor('chat', 'alice');
    const body = { channel: 'app-chat', message: 'see file', key: 'k1' };
    const first = w
      .request(Routes.conversations, alice, {
        ...post({ ...body, attachments: UPLOAD }),
        signal: hangUp.signal,
      })
      .catch(() => undefined);
    await until(() => {
      expect(upload.uploads.find).toHaveBeenCalledTimes(1);
    });
    hangUp.abort();
    await first;
    await until(() => {
      expect(w.h.activity.ended).toBe(1);
    });
    gate.resolve(undefined);
    // The same key sent again waits for the first send to end, so its post is after everything the first did.
    const again = reading(await w.request(Routes.conversations, alice, post(body)));
    await again.upTo('posted');
    // The page of an application sends the same upload again: it is not removed.
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    expect(w.handed).toEqual([]);
    await again.hangUp();
  });

  it('a page that hangs up in the first moment and a start that fails: each repeat reads not_sent, the prompt is shown not sent, and the key starts the team again', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    w.roster.gate = gate.promise;
    const body = { message: 'once', key: 'k1' };
    const { repeat, alice } = await hungUpAtOnce(w, body, () => {
      expect(w.roster.reads).toBe(1);
    });
    // Another repeat, after the daemon has seen the hang-up and before the check is let go.
    const later = reading(await w.prompt('chat', 'alice', body, alice));
    gate.resolve(undefined);
    await launched(w, 1);
    w.failLaunch({ type: 'error', reason: 'insufficient_resources', detail: 'needs 20 GB, 4 free' });
    const told = { type: 'not_sent', reason: 'no_memory', detail: 'needs 20 GB, 4 free' };
    expect((await repeat.toEnd()).at(-1)).toEqual(told);
    expect((await later.toEnd()).at(-1)).toEqual(told);
    expect(w.held.of('chat', 'alice')).toMatchObject([{ key: 'k1', state: 'not_sent', reason: 'no_memory' }]);
    expect(w.handed).toEqual([]);
    // The key is free: the same send starts the team again, and posts.
    const again = reading(await w.prompt('chat', 'alice', body, alice));
    await launched(w, SECOND);
    w.finishLaunch(1);
    await again.upTo('posted');
    expect(w.handed.map((h) => h.delivery.message.text)).toEqual(['once']);
    await again.hangUp();
  });

  it('a repeat that waits under the key when a stop comes is told stopped with the first, and does not start the team again', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    // `plain` is checked without the roster: its start is what waits for it.
    w.roster.gate = gate.promise;
    const first = reading(await w.prompt('plain', 'alice', { message: 'once', key: 'k1' }));
    await until(() => {
      expect(w.roster.reads).toBe(1);
    });
    const repeat = reading(await w.prompt('plain', 'alice', { message: 'once', key: 'k1' }));
    const stop = await w.request(Routes.channelStop, MAIN, stopBody('plain'));
    expect(stop.status).toBe(OK);
    const stopped = { type: 'not_sent', reason: 'stopped', detail: expect.any(String) as string };
    expect((await first.toEnd()).at(-1)).toEqual(stopped);
    expect((await repeat.toEnd()).at(-1)).toEqual(stopped);
    gate.resolve(undefined);
    await new Promise((resolve) => setImmediate(resolve));
    // One read of the roster, no launch: the repeat did not send the prompt again after the first was stopped.
    expect([w.roster.reads, w.launches, w.handed]).toEqual([1, [], []]);
    // One record of one prompt, and the key is the person's to send again, which starts the team.
    expect(w.held.of('plain', 'alice')).toHaveLength(1);
    w.roster.gate = undefined;
    const again = reading(await w.prompt('plain', 'alice', { message: 'once', key: 'k1' }));
    await launched(w, 1);
    expect(w.held.of('plain', 'alice')).toMatchObject([{ key: 'k1', state: 'held' }]);
    w.finishLaunch();
    await again.upTo('posted');
    await again.hangUp();
  });

  it('a repeat that follows a prompt that is not sent is told its reason and detail, and the key may then be sent again', async () => {
    const w = await world();
    const first = reading(await w.prompt('chat', 'alice', { message: 'try me', key: 'k1' }));
    await launched(w, 1);
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'try me', key: 'k1' }));
    w.failLaunch({ type: 'error', reason: 'insufficient_resources', detail: 'needs 20 GB, 4 free' });
    const told = { type: 'not_sent', reason: 'no_memory', detail: 'needs 20 GB, 4 free' };
    expect((await first.toEnd()).at(-1)).toEqual(told);
    const events = await repeat.toEnd();
    expect(startTypes(events)).toEqual(['error']);
    expect(events.at(-1)).toEqual(told);
    expect(w.launches).toHaveLength(1);
    expect(w.held.of('chat', 'alice')).toHaveLength(1);
  });

  it('a repeat of another text, or another thread, is 409 key_reused while the prompt is held, and joins nothing', async () => {
    const w = await world();
    const first = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1', thread: 'a' }));
    await launched(w, 1);
    expect((await w.prompt('chat', 'alice', { message: 'other', key: 'k1', thread: 'a' })).status).toBe(CONFLICT);
    expect((await w.prompt('chat', 'alice', { message: 'once', key: 'k1', thread: 'b' })).status).toBe(CONFLICT);
    w.finishLaunch();
    await first.upTo('posted');
    expect(w.handed).toHaveLength(1);
    await first.hangUp();
  });

  it('a refusal of the first before its stream reaches the repeat that follows it as not_sent failed with the refusal’s words', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    w.installed.gate = gate.promise;
    const first = sending(w, 'chat', 'alice', { message: 'once', key: 'k1' });
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    w.installed.ok = false;
    gate.resolve(undefined);
    const refusal = await (await first.head()).json();
    expect(refusal).toMatchObject({ reason: expect.any(String) as string });
    const events = await repeat.toEnd();
    expect(events).toEqual([{ type: 'not_sent', reason: 'failed', detail: (refusal as { error: string }).error }]);
    // The first was answered with its refusal: nothing of it is remembered as a prompt not sent, and the key is free.
    expect([w.held.of('chat', 'alice'), w.launches, w.channel('chat').users()]).toEqual([[], [], []]);
    w.installed.ok = true;
    w.installed.gate = undefined;
    const again = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    await launched(w, 1);
    w.finishLaunch();
    await again.upTo('posted');
    await again.hangUp();
  });

  it('a repeat of a prompt turned away at the door, while its request is still checking, is told the same refusal at once', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    w.roster.gate = gate.promise;
    const five = Array.from({ length: FIVE }, (_, n) =>
      sending(w, 'chat', 'alice', { message: `p${String(n)}`, key: `k${String(n)}` }),
    );
    // All five are held before the sixth is sent, so it is the one turned away whatever order the requests arrive in.
    await until(() => {
      expect(w.roster.reads).toBe(FIVE);
    });
    const sixth = sending(w, 'chat', 'alice', { message: `p${String(FIVE)}`, key: `k${String(FIVE)}` });
    await until(() => {
      expect(w.roster.reads).toBe(FIVE + 1);
    });
    // The sixth is turned away at the door and is still being checked: no head of its own, and the repeat has one at once.
    const repeat = reading(await w.prompt('chat', 'alice', { message: `p${String(FIVE)}`, key: `k${String(FIVE)}` }));
    const told = { type: 'not_sent', reason: 'too_many', detail: expect.any(String) as string };
    expect(await repeat.toEnd()).toEqual([told]);
    expect([w.roster.reads, sixth.answered()]).toEqual([FIVE + 1, false]);
    gate.resolve(undefined);
    expect(await reading(await sixth.head()).toEnd()).toEqual([told]);
    // Its request is over: nothing is kept of the refusal, and the key is the person's to send again, decided afresh at the door.
    await until(() => {
      expect(w.held.follow('chat', 'alice', `k${String(FIVE)}`)).toBeUndefined();
    });
    const again = reading(await w.prompt('chat', 'alice', { message: `p${String(FIVE)}`, key: `k${String(FIVE)}` }));
    expect(await again.toEnd()).toEqual([told]);
    w.held.stop();
    await Promise.all(five.map(async (each) => reading(await each.head()).toEnd()));
  });

  it('a repeat of a prompt turned away because the daemon is stopping is told the same refusal at once', async () => {
    const w = await world();
    const gate = Promise.withResolvers<undefined>();
    w.roster.gate = gate.promise;
    w.held.stop();
    const first = sending(w, 'chat', 'alice', { message: 'once', key: 'k1' });
    await until(() => {
      expect(w.roster.reads).toBe(1);
    });
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    const told = { type: 'not_sent', reason: 'stopped', detail: 'the daemon is stopping' };
    expect(await repeat.toEnd()).toEqual([told]);
    expect([w.roster.reads, first.answered()]).toEqual([1, false]);
    gate.resolve(undefined);
    expect(await reading(await first.head()).toEnd()).toEqual([told]);
    // Its request is over: nothing is kept of the refusal.
    await until(() => {
      expect(w.held.follow('chat', 'alice', 'k1')).toBeUndefined();
    });
  });

  it('a repeat whose page hangs up leaves nothing of itself, and the first still goes out', async () => {
    const w = await world();
    const first = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    await launched(w, 1);
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    await repeat.hangUp();
    await until(() => {
      expect(w.h.logger.events()).not.toContain('stream.slow_reader');
    });
    w.launches[0]?.write(MEMBER);
    w.finishLaunch();
    await first.upTo('posted');
    expect(w.handed).toHaveLength(1);
    await first.hangUp();
    await until(() => {
      expect(w.channel('chat').users()).toEqual([]);
    });
  });

  it('a repeat that follows when the application key ends loses only its stream', async () => {
    const w = await world();
    const alice = w.keyFor('chat', 'alice');
    const first = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }, alice));
    await launched(w, 1);
    const later = w.keyFor('chat', 'alice');
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }, later));
    w.keys.end(present(w.keys.find(later), 'the key').id);
    expect(await repeat.toEnd()).toEqual([]);
    w.finishLaunch();
    await first.upTo('posted');
    expect(w.handed).toHaveLength(1);
    await first.hangUp();
  });

  it('the repeat of a new page’s key is offered the licence the start refused, to its own key', async () => {
    const w = await world();
    const offer = vi.spyOn(w.offers, 'offer');
    const first = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }));
    await launched(w, 1);
    const later = w.keyFor('chat', 'alice');
    const repeat = reading(await w.prompt('chat', 'alice', { message: 'once', key: 'k1' }, later));
    w.failLaunch({ type: 'error', reason: 'licences_not_agreed', detail: 'agree first', agreement: AGREEMENT });
    await Promise.all([first.toEnd(), repeat.toEnd()]);
    expect(offer).toHaveBeenCalledTimes(SECOND);
    expect(offer.mock.calls[1]?.[0]).toBe(w.keys.find(later));
  });

  it('a key sent again without start forgets what was remembered of its last prompt', async () => {
    const w = await world();
    const alice = w.keyFor('chat', 'alice');
    const first = reading(await w.prompt('chat', 'alice', { message: 'try me', key: 'k1' }, alice));
    await launched(w, 1);
    w.failLaunch({ type: 'error', reason: 'agent_start', detail: 'director did not start' });
    await first.toEnd();
    expect(w.held.of('chat', 'alice')).toMatchObject([{ key: 'k1', state: 'not_sent' }]);
    const plain = await w.request(
      Routes.conversations,
      alice,
      post({ channel: 'app-chat', message: 'try me', key: 'k1' }),
    );
    await reading(plain).hangUp();
    expect(w.held.of('chat', 'alice')).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ an attachment

describe('a prompt with an attachment (R47)', () => {
  const withFile = { attachments: UPLOAD };

  it('keeps the upload as its own while held, copies it once the team is up, and posts it with the prompt', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const stream = reading(await w.prompt('chat', 'alice', { message: 'see file', key: 'k1', ...withFile }));
    await launched(w, 1);
    // Pinned against its expiry from the moment the prompt was accepted, and copied into no space before the team is up.
    expect(upload.uploads.keep).toHaveBeenCalledWith(HELD_UPLOAD);
    expect(upload.files.upload).not.toHaveBeenCalled();
    expect(upload.letGo).not.toHaveBeenCalled();
    w.finishLaunch();
    await stream.upTo('posted');
    expect(upload.files.upload).toHaveBeenCalledTimes(1);
    expect(w.handed[0]?.delivery.message.attachments).toEqual([ATTACHMENT]);
    expect(upload.files.used).toHaveBeenCalledWith('app-chat', UPLOAD, {
      user: 'alice',
      agents: expect.any(Array) as string[],
    });
    expect(upload.uploads.went).toHaveBeenCalledWith(HELD_UPLOAD, false);
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    await until(() => {
      expect(upload.letGo).toHaveBeenCalledTimes(1);
    });
    await stream.hangUp();
  });

  it('a prompt not sent lets go of its keep and removes nothing: the upload lives or expires by its channel’s rule (R47)', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const stream = reading(await w.prompt('chat', 'alice', { message: 'see file', key: 'k1', ...withFile }));
    await launched(w, 1);
    w.failLaunch({ type: 'error', reason: 'module_refused', detail: 'off' });
    expect((await stream.toEnd()).at(-1)).toMatchObject({ type: 'not_sent', reason: 'module_off' });
    await until(() => {
      expect(upload.letGo).toHaveBeenCalledTimes(1);
    });
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    expect(upload.files.upload).not.toHaveBeenCalled();
  });

  it('the sixth prompt, too_many, leaves the upload it named: nothing removes it, and its keep is let go', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const alice = w.keyFor('chat', 'alice');
    const five = await Promise.all(
      Array.from({ length: FIVE }, (_, n) =>
        w.prompt('chat', 'alice', { message: `p${String(n)}`, key: `k${String(n)}` }, alice),
      ),
    );
    await launched(w, 1);
    const sixth = reading(await w.prompt('chat', 'alice', { message: 'p5', key: 'k5', ...withFile }, alice));
    expect((await sixth.toEnd()).at(-1)).toMatchObject({ type: 'not_sent', reason: 'too_many' });
    await until(() => {
      expect(upload.letGo).toHaveBeenCalledTimes(1);
    });
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    w.finishLaunch();
    await Promise.all(five.map((each) => reading(each).upTo('posted')));
  });

  it('two prompts naming one upload: the first not sent, the second still delivers it', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const first = reading(await w.prompt('chat', 'alice', { message: 'one', key: 'k1', ...withFile }));
    const second = reading(await w.prompt('chat', 'alice', { message: 'two', key: 'k2', ...withFile }));
    await launched(w, 1);
    expect(upload.uploads.keep).toHaveBeenCalledTimes(SECOND);
    // The first prompt's fifteen minutes, the second's not yet.
    w.timers.fire(0);
    expect((await first.toEnd()).at(-1)).toMatchObject({ type: 'not_sent', reason: 'timeout' });
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    w.finishLaunch();
    await second.upTo('posted');
    expect(upload.files.upload).toHaveBeenCalledTimes(1);
    expect(w.handed.map((h) => [h.delivery.message.text, h.delivery.message.attachments])).toEqual([
      ['two', [ATTACHMENT]],
    ]);
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    await until(() => {
      expect(upload.letGo).toHaveBeenCalledTimes(SECOND);
    });
    await second.hangUp();
  });

  it('a stop while the file is being copied: the copy is rolled back when it ends, and the upload is not removed', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const copying = Promise.withResolvers<undefined>();
    upload.copy.gate = copying.promise;
    const stream = reading(await w.prompt('chat', 'alice', { message: 'see file', key: 'k1', ...withFile }));
    await launched(w, 1);
    w.finishLaunch();
    await until(() => {
      expect(upload.files.upload).toHaveBeenCalledTimes(1);
    });
    w.agents.present = true;
    await w.request(Routes.channelStop, MAIN, post({ channel: 'app-chat', source: 'cli' }));
    expect((await stream.toEnd()).at(-1)).toMatchObject({ type: 'not_sent', reason: 'stopped' });
    copying.resolve(undefined);
    await until(() => {
      expect(upload.files.refused).toHaveBeenCalledWith('app-chat', UPLOAD);
    });
    expect(upload.uploads.refused).not.toHaveBeenCalled();
    expect(w.handed).toEqual([]);
  });

  it('a reloaded page is told which of its prompts had an attachment, held or not sent (R57), and which had none', async () => {
    const w = await world({ attachments: true });
    const alice = w.keyFor('chat', 'alice');
    const withOne = reading(await w.prompt('chat', 'alice', { message: 'with', key: 'k1', ...withFile }, alice));
    const without = reading(await w.prompt('chat', 'alice', { message: 'without', key: 'k2' }, alice));
    await launched(w, 1);
    expect((await w.run('chat', alice)).prompts).toEqual([
      { key: 'k1', text: 'with', attached: true, state: 'held' },
      { key: 'k2', text: 'without', state: 'held' },
    ]);
    w.failLaunch({ type: 'error', reason: 'module_refused', detail: 'off' });
    await Promise.all([withOne.toEnd(), without.toEnd()]);
    expect((await w.run('chat', alice)).prompts).toEqual([
      { key: 'k1', text: 'with', attached: true, state: 'not_sent', reason: 'module_off', detail: 'off' },
      { key: 'k2', text: 'without', state: 'not_sent', reason: 'module_off', detail: 'off' },
    ]);
  });

  it('the entry that left after the team was up, with the file still being copied: partly_up, in no word of the channel’s', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const copying = Promise.withResolvers<undefined>();
    upload.copy.gate = copying.promise;
    const stream = reading(await w.prompt('chat', 'alice', { message: 'see file', key: 'k1', ...withFile }));
    await launched(w, 1);
    w.finishLaunch();
    await until(() => {
      expect(upload.files.upload).toHaveBeenCalledTimes(1);
    });
    w.channel('chat').leave('director-1', 'it was stopped');
    copying.resolve(undefined);
    const told = (await stream.toEnd()).at(-1) as { reason: string; detail: string };
    expect(told).toMatchObject({ type: 'not_sent', reason: 'partly_up' });
    expect(told.detail).toContain('director');
    expect(told.detail).not.toContain('is not online');
    expect(w.handed).toEqual([]);
    // The file the copy made goes back, and the upload stays.
    await until(() => {
      expect(upload.files.refused).toHaveBeenCalledWith('app-chat', UPLOAD);
    });
    expect(upload.uploads.refused).not.toHaveBeenCalled();
  });

  it('the entry restarted under another handle after the team was up gets the prompt', async () => {
    const w = await world({ attachments: true });
    const upload = present(w.upload, 'the stand-ins');
    const copying = Promise.withResolvers<undefined>();
    upload.copy.gate = copying.promise;
    const stream = reading(await w.prompt('chat', 'alice', { message: 'see file', key: 'k1', ...withFile }));
    await launched(w, 1);
    w.finishLaunch();
    await until(() => {
      expect(upload.files.upload).toHaveBeenCalledTimes(1);
    });
    const channel = w.channel('chat');
    channel.leave('director-1', 'restarting');
    const restarted: string[] = [];
    const handle = channel.join('director', {
      deliver: (delivery) => restarted.push(delivery.message.text),
      deliveryTimeoutMs: DELIVERY_MS,
    });
    expect(handle).toBe('director-2');
    copying.resolve(undefined);
    expect(((await stream.upTo('posted')).at(-1) as { message: { to: string } }).message.to).toBe('director-2');
    expect(restarted).toEqual(['see file']);
    expect(w.handed).toEqual([]);
    await stream.hangUp();
  });

  it('another person’s upload is 400 upload_gone, nothing held or claimed', async () => {
    const w = await world({ attachments: true });
    const response = await w.prompt('chat', 'bob', { message: 'not mine', key: 'k1', ...withFile });
    expect(response.status).toBe(BAD_REQUEST);
    expect([w.channel('chat').users(), w.held.of('chat', 'bob'), w.launches]).toEqual([[], [], []]);
  });
});

// -------------------------------------------------------------------------------- what starts nothing (the brief)

describe('what starts no team', () => {
  it('opening the page, listing the applications, reading a run and watching the channel hold no prompt and launch nothing', async () => {
    const w = await world();
    const alice = w.keyFor('chat', 'alice');
    const answers = await Promise.all(
      ['/v1/apps', `${Routes.appsRun}?app=chat`, `${Routes.appsRun}?app=plain`].map((path) => w.request(path, alice)),
    );
    answers.forEach((answer) => {
      expect(answer.status).toBeLessThan(PAGE_STATUS_BOUND);
    });
    const watching = await w.request(`${Routes.channel}?name=app-chat`, alice);
    const watched = reading(watching);
    await watched.upTo('watching');
    await watched.hangUp();
    expect(w.launches).toEqual([]);
    expect(w.held.of('chat', 'alice')).toEqual([]);
    expect(w.channel('chat').handles()).toEqual([]);
  });

  it('the API of an application whose team is stopped answers and launches nothing', async () => {
    const w = await world();
    const alice = w.keyFor('chat', 'alice');
    const answers = await Promise.all(
      ['/v1/apps/chat/api/openapi.json', '/v1/apps/chat/api/counters'].map((path) =>
        w.request(path, alice, path.endsWith('json') ? {} : post({})),
      ),
    );
    await Promise.all(answers.map((answer) => answer.text()));
    expect(w.launches).toEqual([]);
    expect(w.held.of('chat', 'alice')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------- a send waiting (R50)

describe('settledOrClosed: a send waiting for a held key', () => {
  /** A response as far as the wait reads it: something that emits `close`. */
  const response = (): ServerResponse => new EventEmitter() as unknown as ServerResponse;
  const listeners = (res: ServerResponse): number => (res as unknown as EventEmitter).listenerCount('close');

  it('wakes when its own response closes, however long the held send has still to go, and leaves no listener', async () => {
    const res = response();
    const settled = Promise.withResolvers<undefined>();
    const waiting = settledOrClosed(res, settled.promise);
    expect(listeners(res)).toBe(1);
    (res as unknown as EventEmitter).emit('close');
    await waiting;
    expect(listeners(res)).toBe(0);
    // The held send settles later, and wakes nothing: it holds no reference to the response.
    settled.resolve(undefined);
  });

  it('a send under a held key is `gone` the moment its page hangs up, asking the memory once and leaving no listener', async () => {
    const res = Object.assign(new EventEmitter(), { destroyed: false }) as unknown as ServerResponse;
    // A held send that settles never: the wait of 15 minutes a prompt may keep it, which the hang-up must not sit out.
    const begin = vi.fn((): ReturnType<Sends['begin']> => ({
      kind: 'held',
      settled: new Promise<void>(() => undefined),
    }));
    const held = {
      accept: vi.fn(),
      follow: () => undefined,
      forget: () => undefined,
      stopped: () => false,
      of: () => [],
    };
    const waiting = claimSend({ sends: { begin }, held }, res, 'app-chat', 'alice', 'k1', {
      text: 'once',
      thread: undefined,
      to: undefined,
    });
    expect([begin.mock.calls.length, listeners(res)]).toEqual([1, 1]);
    Object.assign(res, { destroyed: true });
    (res as unknown as EventEmitter).emit('close');
    expect(await waiting).toBe('gone');
    expect([begin.mock.calls.length, listeners(res)]).toEqual([1, 0]);
  });

  it('a prompt the class cannot accept lets its key go: the send is forgotten and the key may be sent again', async () => {
    const res = Object.assign(new EventEmitter(), { destroyed: false }) as unknown as ServerResponse;
    const sends = new Sends();
    const held = {
      accept: vi.fn(() => {
        throw new Error('the class failed');
      }),
      follow: () => undefined,
      forget: () => undefined,
      stopped: () => false,
      of: () => [],
    };
    const request = { text: 'once', thread: undefined, to: undefined };
    const prompt = { hold: undefined } as unknown as HeldRequest;
    await expect(claimSend({ sends, held }, res, 'app-chat', 'alice', 'k1', request, prompt)).rejects.toThrow(
      'the class failed',
    );
    expect(held.accept).toHaveBeenCalledTimes(1);
    expect(sends.begin('app-chat', 'alice', 'k1', 'once').kind).toBe('new');
  });

  it('wakes when the held send settles, and leaves no listener on a response that stays open', async () => {
    const res = response();
    const settled = Promise.withResolvers<undefined>();
    const waiting = settledOrClosed(res, settled.promise);
    settled.resolve(undefined);
    await waiting;
    expect(listeners(res)).toBe(0);
  });
});
