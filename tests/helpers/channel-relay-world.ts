// A fake daemon, a fake clock and a ChannelRelay wired to them, for the Cloud Connect 3 tests that drive the relay
// itself (the web plan cloud-connect-live-channels.md). One copy of what tests/unit/cloud-channel-relay.test.ts holds
// inside itself, so that more test files can use it without that file being touched.

import { AGREEMENT_NUMBER, storedAgreement } from '../../src/daemon/cloud/agreement-number.js';
import type { ChannelOnline, ControlApi, PostEnd, SayBody } from '../../src/daemon/cloud/channel-control.js';
import {
  ChannelRelay,
  type ApplicationsHook,
  type ChannelReport,
  type FilesHook,
} from '../../src/daemon/cloud/channel-relay.js';
import { type ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import type { ActionFrame, ChannelAction } from '../../src/daemon/cloud/channel-frames.js';
import { paddedSize } from '../../src/daemon/cloud/relay-crypto.js';
import type { HostFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { Grant } from '../../src/daemon/cloud/relay-api.js';
import type { ApiFailure } from '../../src/daemon/cloud/api-frames.js';
import type { Role } from '../../src/daemon/cloud/channel-content.js';
import type { WebAccess } from '../../src/daemon/cloud/channel-settings.js';
import type { AgentSummary, ConversationEvent, WatchEvent } from '../../src/shared/protocol.js';
import type { StartedEntry, StartedStore } from '../../src/daemon/cloud/started-record.js';
import type { AppEntry } from '../../src/daemon/cloud/app-frames.js';
import type { JobView } from '../../src/daemon/cloud/app-jobs.js';
import { SPOOL_HEADROOM_BYTES, type Spool, type SpoolFile, type SpoolRefusal } from '../../src/daemon/cloud/spool.js';
import { RecordingLogger } from './fakes.js';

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

// entropy (3.1 bits a character) rather than a key-like string, which a secret scanner would report as a leaked key.
export const SECRET = 'fake-secret-fake-secret-0';
export const OTHER = 'c0123456789abcdef0123456789abcde';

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
  readonly watches = new Map<string, { onEvent: (event: WatchEvent) => void; open: boolean }>();
  readonly posts: { onEvent: (event: ConversationEvent) => void; onEnd: (end: PostEnd) => void; open: boolean }[] = [];
  stopAnswer: { ok: true } | { ok: false; detail: string } = { ok: true };

  health(): Promise<readonly AgentSummary[]> {
    this.requests.push('health');
    return Promise.resolve(this.agents);
  }

  online(channel: string): Promise<ChannelOnline> {
    this.requests.push(`telemetry ${channel}`);
    return Promise.resolve({ working: this.busy, entry: this.entries.get(channel) ?? null });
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

/** CC5's R46 record, in memory: what was saved per host, each save seen, and a write that can be made to fail. */
export class MemoryStarted implements StartedStore {
  readonly saved = new Map<string, StartedEntry[]>();
  readonly saves: { readonly hostId: string; readonly entries: readonly StartedEntry[] }[] = [];
  failing = false;

  load(hostId: string): Promise<StartedEntry[]> {
    return Promise.resolve([...(this.saved.get(hostId) ?? [])]);
  }

  save(hostId: string, entries: readonly StartedEntry[]): Promise<void> {
    if (this.failing) return Promise.reject(new Error('the record cannot be written'));
    this.saves.push({ hostId, entries });
    this.saved.set(hostId, [...entries]);
    return Promise.resolve();
  }
}

export function message(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'm-1',
    channel: 'chat',
    from: 'local-user',
    to: null,
    kind: 'input',
    text: 'hello',
    at: '2026-11-28T11:00:00.000Z',
    conversation: 'm-1',
    user: 'local-user',
    ...over,
  };
}

const AGREED: ChannelSettings = {
  hostId: 'h',
  mode: 'on',
  agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: '2026-11-28T10:00:00.000Z', how: 'terminal' },
  user: 'local-user',
};

export interface World {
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
  /** One action as it arrives; `n` is its frame's counter, the next one unless given: less, it was sent before. */
  act: (sid: string, id: number, action: ChannelAction, n?: number) => Promise<void>;
  frames: (sid: string, kind?: string) => Record<string, unknown>[];
  events: (sid: string) => Record<string, unknown>[];
  /** When each frame of a session was sent, and its padded size in bytes. */
  stamps: Map<string, { at: number; bytes: number }[]>;
  /** Every report the relay made of its open sessions and last action (R36). */
  reports: ChannelReport[];
  started: MemoryStarted;
  /** The console's live fields (console-live-fields): the installed applications, telemetry, each channel's last message. */
  apps: AppEntry[];
  telemetry: boolean;
  lastAt: Map<string, string>;
  /** A change of a job's record, as the job runner tells its watchers. */
  job: (job: JobView) => void;
  jobWatchers: Set<(job: JobView) => void>;
  /** An application's requests and channel (docs/plans/archive/applications.md R62, R63, R78): absent unless a test gives one. */
  applications: Omit<ApplicationsHook, 'spool' | 'direct'> | undefined;
  /**
   * The direct upload's fetch route, GET and pinned bucket (the web plan direct-uploads.md, `amend-sdk`): absent unless
   * a test gives them, and then the bucket reads as unpinned and an `up_s3` is answered that uploads are not on.
   */
  direct: NonNullable<ApplicationsHook['direct']> | undefined;
  /** The free bytes the spool's disk reports (spool.ts): a petabyte unless a test makes it full. */
  diskFree: number;
  /** The frames the session says wait for AppSync, of whatever kind is asked. */
  waiting: number;
  /** The applications' switch where the test gives no applications hook: on, so the access follows the mode (T9). */
  appsOn: boolean;
  /** The applications that have an API (T9): none unless a test names one. */
  apiApps: Set<string>;
  /** The grants list as the mint last gave it (T9, R136). */
  minted: Grant[];
  /** Each access the relay told, in order (T9). */
  accessTold: WebAccess[];
  /** Each shared person the relay told left (T9). */
  leftTold: string[];
  /** Whether sharing is on at the machine, as the relay's own settings read it. */
  sharingOn: boolean;
  /** Each failure the relay's calls in flight were cut with, for the writes (T9 fix round 1). */
  writesCut: ApiFailure[];
  /** The relay's spool, in memory: its stream ends in microtasks, as the test clock's settling reads it. */
  readonly spool: MemorySpool;
  /** How many files the spool holds now: what a test reads to see a file removed. */
  readonly spooled: () => number;
}

/**
 * The spool of spool.ts in memory, with its disk's free bytes read from the test and its headroom kept: each file a
 * buffer, counted while it is not discarded.
 */
class MemorySpool implements Spool {
  readonly files = new Set<SpoolFile>();

  constructor(private readonly free: () => number) {}

  room(size: number): { readonly ok: true } | SpoolRefusal {
    const free = this.free();
    const needed = size + SPOOL_HEADROOM_BYTES;
    return free < needed ? { ok: false, free, needed } : { ok: true };
  }

  create(size: number): { readonly ok: true; readonly file: SpoolFile } | SpoolRefusal {
    const room = this.room(size);
    if (!room.ok) return room;
    const chunks: Buffer[] = [];
    const files = this.files;
    const file: SpoolFile = {
      get written() {
        return chunks.reduce((sum, each) => sum + each.length, 0);
      },
      append: (bytes) => {
        chunks.push(Buffer.from(bytes));
      },
      read: (at, length) => Buffer.concat(chunks).subarray(at, at + length),
      stream: async function* () {
        yield await Promise.resolve(Buffer.concat(chunks));
      },
      discard: () => {
        files.delete(file);
      },
    };
    files.add(file);
    return { ok: true, file };
  }
}

export function world(): World {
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
    stage: true,
    grants: [],
    files: undefined,
    history,
    historyReads,
    sent,
    reports: [],
    stamps: new Map(),
    started: new MemoryStarted(),
    apps: [],
    telemetry: true,
    lastAt: new Map(),
    jobWatchers: new Set(),
    applications: undefined,
    direct: undefined,
    diskFree: 1e15,
    waiting: 0,
    appsOn: true,
    apiApps: new Set(),
    minted: [],
    accessTold: [],
    leftTold: [],
    sharingOn: true,
    writesCut: [],
    spool: new MemorySpool(() => w.diskFree),
    spooled: () => w.spool.files.size,
    job: (job) => {
      w.jobWatchers.forEach((watcher) => {
        watcher(job);
      });
    },
    relay: undefined as unknown as ChannelRelay,
    open: (sid, who) => {
      sent.set(sid, []);
      w.stamps.set(sid, []);
      w.relay.opened({
        sid,
        cal: who?.cal ?? `cal-${sid}`,
        role: who?.role ?? 'owner',
        waiting: () => w.waiting,
        reads: () => new Set(),
        send: (frame: HostFrame) => {
          if (!('body' in frame)) throw new Error('not a channel frame');
          sent.get(sid)?.push({ k: frame.kind, ...frame.body });
          w.stamps.get(sid)?.push({
            at: clock.now(),
            bytes: paddedSize(Buffer.byteLength(JSON.stringify({ k: frame.kind, ...frame.body }))),
          });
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
    readSettings: () => Promise.resolve(w.settings),
    stageAllows: () => w.stage,
    grants: () => w.grants,
    access: {
      loginUser: 'login-user',
      hasApi: (slug) => w.apiApps.has(slug),
      minted: () => w.minted,
      changed: (access) => w.accessTold.push(access),
      left: (user) => w.leftTold.push(user),
      sharing: () => w.sharingOn,
      writes: (failure) => w.writesCut.push(failure),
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
    consequential: (_channel, _handle, tool) => tool === 'pay',
    reported: (report) => w.reports.push(report),
    started: w.started,
    lastAt: (channel) => w.lastAt.get(channel) ?? null,
    telemetry: () => w.telemetry,
    apps: {
      list: () => w.apps,
      jobs: (listener) => {
        w.jobWatchers.add(listener);
        return () => w.jobWatchers.delete(listener);
      },
    },
    applications: {
      control: {
        // With no hook given, the daemon serves no application: the relay's R78 read finds none.
        apps: (boundMs) =>
          w.applications === undefined
            ? Promise.resolve({
                contract: { major: 1, minor: 0 },
                capabilities: [],
                version: '0',
                build: 'b',
                apps: [],
              })
            : w.applications.control.apps(boundMs),
        appRun: (slug, boundMs) => applicationsOf(w).control.appRun(slug, boundMs),
        launchApp: (slug, boundMs, onEvent, onEnd) =>
          applicationsOf(w).control.launchApp(slug, boundMs, onEvent, onEnd),
        upload: (channel, user, file, boundMs) => applicationsOf(w).control.upload(channel, user, file, boundMs),
        file: (id, maxBytes, boundMs) => applicationsOf(w).control.file(id, maxBytes, boundMs),
      },
      // With no hook given, the switch is the world's own (T9: the access reads it at every tick).
      launchOn: () => (w.applications === undefined ? Promise.resolve(w.appsOn) : w.applications.launchOn()),
      filesOn: () => applicationsOf(w).filesOn(),
      // Read at each request, as the relay reads it: the test's maker, or none (R124).
      get thumbnail() {
        return w.applications?.thumbnail;
      },
      spool: w.spool,
      direct: {
        cloud: { fetch: (upload, signal) => directOf(w).cloud.fetch(upload, signal) },
        get: { get: (url, sink, signal) => directOf(w).get.get(url, sink, signal) },
        bucket: () => w.direct?.bucket(),
      },
    },
  });
  return w;
}

/** The world's direct upload hook, which a test that sends an `up_s3` sets first. */
function directOf(w: World): NonNullable<ApplicationsHook['direct']> {
  if (w.direct === undefined) throw new Error('this test gave the world no direct upload hook');
  return w.direct;
}

/** The world's applications hook, which a test that sends an `app_req` or reads an application's channel sets first. */
function applicationsOf(w: World): Omit<ApplicationsHook, 'spool' | 'direct'> {
  if (w.applications === undefined) throw new Error('this test gave the world no applications hook');
  return w.applications;
}
