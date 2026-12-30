// The frame kinds a live session carries, the host's side (Cloud Connect 2, the web plan's R20 and R41): one registry,
// the same as the website's `auth-src/console/live/frames.ts`, each kind with its direction, its highest rate per
// session (a burst, then one more every so many seconds), its largest plaintext, its rule when its queue is full and,
// for a kind a tab sends, the session roles that may send it. A later project adds its kinds here.
//
// A frame's plaintext is UTF-8 JSON, an object whose `k` is the kind, with exactly the fields its kind has: `open`
// `{k, token, replaces?}`, `heartbeat` `{k, token}`, `bye` `{k}` from the tab; `caps` `{k, telemetry, memory, unified}`,
// `heartbeat_ack` `{k}` and `telemetry` `{k, cpuLoad, memUsed, memTotal, diskFree, agents, models}` from the host. Every
// kind here is at most 3 KB once padded, one AppSync metered message (R20). The harness plan host-facts.md (R13) adds
// three optional fields to `telemetry`, `cpuCores`, `cpuPercent` and `gpuPercent`, each only where it was read and the
// binding agreed to the text naming it.
//
// Cloud Connect 3 (the web plan cloud-connect-live-channels.md, Frames; R4, R32, R33) adds six kinds after them:
// `ch_action` and `ch_ack` from the tab, `ch_reply`, `ch_list`, `ch_event` and `ch_delta` from the host, their fields
// read and checked in channel-frames.ts. Project 2's 3 KB binds its own six; each of these states its own size, and
// every kind fits one AppSync event of 240 KB once sealed.
//
// Cloud Connect 5 (the web plan cloud-connect-sharing.md, R54) adds one kind from the host:
// `host_bye` `{k, why}`, the host's word that it closed the session and why, `why` one of a closed set of three.
//
// The console's live fields (docs/plans/archive/console-live-fields.md R1, R4, R5) add two from the host, last in the
// registry: `apps` `{k, apps: [{id, name, page}]}` and `app_job` `{k, app, job, step, total, end}`, checked in
// app-frames.ts, each held to project 2's 3 KB once padded.
//
// The applications' version 1 (docs/plans/archive/applications.md R62) adds two more, last: `app_req` `{k, rid, op, app}` from
// an owner's tab and `app_res` from the host, read and checked in app-requests.ts, each held to project 2's 3 KB.
//
// Uploads from the website (docs/plans/archive/applications.md R80; the web repository's plan direct-uploads.md R3, as amended
// 2026-12-09, `amend-sdk`) add one from the tab: `up_s3`, the owner's alone, at most 2,048 bytes, a burst of 2 then one a
// second, in exactly three forms (`check`, `ready`, `cancel`), read and checked in app-uploads-s3.ts; its answers are
// `app_res`, whose burst rises from 3 to 5 for them. The image itself goes to S3 in one presigned PUT and the host fetches
// it whole. `up_part`, the image in 80,000-byte pieces over the session, is retired: a frame of that kind is unknown.
//
// A picture read to the website (docs/plans/archive/applications.md, Version 1.1, R92) adds no kind: the host's kinds add up to
// 11.98 of R41's 12 frames a second, so its request is a form of `file_req` and its answers forms of `file_info`, read
// and checked in app-reads.ts.
//
// The switches (docs/plans/archive/cloud-connect-all.md R12, R13) add one from the host, last: `switches` `{k, live, telemetry,
// sharing, files, apps, inference, thumbs, channels}`, a burst of 4 then one every 120 s, which brings the host's kinds to
// 11.99. It is a kind of its own because the website reads `caps` as exactly its four fields: a released website drops
// a kind it does not know and goes on.
//
// An application's own API (docs/plans/chat.md, design 5.9, 5.11; the Part 2 list S1) adds four kinds after the channel
// kinds: `api_req` and `api_cancel` from the tab, either role, and `api_res` and `api_end` from the host, read and
// checked in api-frames.ts; who answers them is a later task's. They share rates with the channel kinds, in groups (below):
// the kinds of a group are one bucket, one count of frames held and one line in the order they came, so the host's
// 11.99 and the tab's 4.63 frames a second stay as they were. `app_req` is now open to the operator too; what an
// operator's `app_req` may ask is channel-relay.ts's to say.

import { byCodeUnit } from '../../shared/order.js';
import { READABLE_AGREEMENT } from './agreement-number.js';
import { APP_JOB_BYTES, APPS_BYTES } from './app-frames.js';
import { readFileRead, type FileRead } from './app-reads.js';
import { APP_REQ_BYTES, APP_RES_BYTES, readAppRequest, type AppRequest } from './app-requests.js';
import {
  API_CANCEL_BYTES,
  API_END_BYTES,
  API_HOST_QUEUE,
  API_REQ_BYTES,
  API_RES_BYTES,
  apiEndOk,
  apiResOk,
  readApiCancel,
  readApiRequest,
  type ApiRequest,
} from './api-frames.js';
import { readUpS3, UP_S3_BYTES, type UpS3 } from './app-uploads-s3.js';
import { hostBodyOk, readChannelFrame, type ActionFrame, type HostChannelKind } from './channel-frames.js';
import { loadedListOk, type LoadedModel } from './loaded-models.js';
import { othersListOk, type OtherModel } from './other-models.js';
import { paddedSize, type SessionRole } from './relay-crypto.js';
import { FILE_INFO_BYTES, readFileRequest, type FileRequest } from './artifacts-frames.js';
import {
  INFERENCE_KINDS,
  INFERENCE_KIND_NAMES,
  readInferenceFrame,
  readInferenceHostFrame,
  writeInferenceFrame,
  writeInferenceTabFrame,
  type InferenceHostFrame,
  type InferenceTabFrame,
} from './inference-frames.js';

type Direction = 'tab>host' | 'host>tab';

export interface FrameKind {
  readonly kind: string;
  readonly direction: Direction;
  /** The burst a session may send at once, then one more each `everySeconds`. */
  readonly burst: number;
  readonly everySeconds: number;
  /** The largest plaintext, in bytes of its UTF-8 JSON. */
  readonly maxBytes: number;
  /** What a sender does when its queue for the kind is full: drop the oldest frame, or close the session. */
  readonly whenFull: 'drop-oldest' | 'close';
  /** The most frames of it a session may have waiting to be published, where it is not every kind's QUEUE_PER_KIND. */
  readonly queue?: number;
  /**
   * The kinds of one group share a rate: one bucket, one count of frames held and one line in the order they came
   * (relay-hold.ts), so the group is as many frames a second as one of them. Each kind of a group has the same direction,
   * burst and rate (`registryProblems`); a kind of no group has a bucket of its own.
   */
  readonly group?: string;
  /** The roles that may send it, for a kind the tab sends; null for a kind the host sends. */
  readonly roles: readonly SessionRole[] | null;
}

/** The roles a session can have (Cloud Connect 5's R11): every kind a tab sends is open to both. */
const ALL_ROLES: readonly SessionRole[] = ['owner', 'operator'];

/** The group of the tab's `ch_action` with `api_req` and `api_cancel`: a burst of 2, then one every 0.5 s, for all three. */
const ACT_GROUP = 'act';
/** The group of the host's `telemetry` with `recent`: a burst of 3, then one every 10 s, for both (fleet-readings, Requirements). */
const SAMPLE_GROUP = 'sample';
/** The group of the host's `ch_event` with `api_res` and `api_end`: a burst of 4, then one every 0.25 s, for all three. */
const EVENT_GROUP = 'ev';

/** Cloud Connect 3's kinds (its Frames table): the sizes are its, and none is held to project 2's 3 KB. */
const CHANNEL_KINDS: readonly FrameKind[] = [
  {
    kind: 'ch_action',
    direction: 'tab>host',
    group: ACT_GROUP,
    burst: 2,
    everySeconds: 0.5,
    maxBytes: 69_632,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'ch_ack',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 5,
    maxBytes: 1_024,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'ch_reply',
    direction: 'host>tab',
    burst: 2,
    everySeconds: 0.5,
    maxBytes: 1_024,
    whenFull: 'close',
    roles: null,
  },
  {
    kind: 'ch_list',
    direction: 'host>tab',
    burst: 1,
    everySeconds: 2,
    maxBytes: 122_880,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'ch_event',
    direction: 'host>tab',
    group: EVENT_GROUP,
    burst: 4,
    everySeconds: 0.25,
    maxBytes: 122_880,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'ch_delta',
    direction: 'host>tab',
    burst: 4,
    everySeconds: 0.25,
    maxBytes: 16_384,
    whenFull: 'drop-oldest',
    roles: null,
  },
];
/**
 * Cloud Connect 4's two kinds (the web plan cloud-connect-artifacts.md, "What a session carries"; R29): `file_req` at 1
 * a second and 1 KB, the page waiting past 4; `file_info` at 1 a second and 60 KB, the session closed past 8 waiting.
 * The plan names owner and operator as `file_req`'s senders, and the registry names both: Cloud Connect 5 gave the
 * session the `operator` role (6b8730f3e), so an invited person's tab may ask for its own files.
 */
const FILE_KINDS: readonly FrameKind[] = [
  {
    kind: 'file_req',
    direction: 'tab>host',
    burst: 1,
    everySeconds: 1,
    maxBytes: 1_024,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'file_info',
    direction: 'host>tab',
    burst: 1,
    everySeconds: 1,
    maxBytes: FILE_INFO_BYTES,
    whenFull: 'close',
    roles: null,
  },
];

/**
 * An application's own API (the Part 2 list S1): `api_req` and `api_cancel` from the tab, either role, at 40,960 and 128
 * bytes, in the `act` group, so they take the rate of `ch_action`; `api_res` and `api_end` from the host, at 122,880 and
 * 1,536 bytes, in the `ev` group, with `ch_event`'s rate, at most 8 of each waiting to be published and the oldest dropped
 * past it. A group is one rate: the kinds of it do not add to the host's 11.99 frames a second nor the tab's 4.63.
 */
const API_KINDS: readonly FrameKind[] = [
  {
    kind: 'api_req',
    direction: 'tab>host',
    group: ACT_GROUP,
    burst: 2,
    everySeconds: 0.5,
    maxBytes: API_REQ_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'api_cancel',
    direction: 'tab>host',
    group: ACT_GROUP,
    burst: 2,
    everySeconds: 0.5,
    maxBytes: API_CANCEL_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'api_res',
    direction: 'host>tab',
    group: EVENT_GROUP,
    burst: 4,
    everySeconds: 0.25,
    maxBytes: API_RES_BYTES,
    whenFull: 'drop-oldest',
    queue: API_HOST_QUEUE,
    roles: null,
  },
  {
    kind: 'api_end',
    direction: 'host>tab',
    group: EVENT_GROUP,
    burst: 4,
    everySeconds: 0.25,
    maxBytes: API_END_BYTES,
    whenFull: 'drop-oldest',
    queue: API_HOST_QUEUE,
    roles: null,
  },
];

/** The kinds that state their own size, past project 2's 3 KB: Cloud Connect 3's, 4's and 6's, and the API's. */
const SIZED_KIND_NAMES: ReadonlySet<string> = new Set(
  [...CHANNEL_KINDS, ...API_KINDS, ...FILE_KINDS, ...INFERENCE_KINDS].map((each) => each.kind),
);

const ONCE_A_SESSION_SECONDS = 60;
const HEARTBEAT_SECONDS = 20;
const SAMPLE_SECONDS = 10;
const TOKEN_FRAME_BYTES = 2_000;
const SMALL_FRAME_BYTES = 64;
const CAPS_BYTES = 256;
const SAMPLE_BYTES = 3_000;
const HEARTBEAT_BURST = 3;
const CAPS_BURST = 2;
/** `app_job`'s rate for a session's every job together (console-live-fields R5). */
const APP_JOB_EVERY_SECONDS = 4;

/**
 * Why a host closed a session, as its `host_bye` says it (Cloud Connect 5's R54): an `end` notice or a grant a renewal
 * no longer lists, sharing turned off at the machine, a session the same caller opened in its place, or the daemon
 * stopping, to start again or not (the web plan live-resilience R25, 2026-12-11). A closed set: a frame is never written
 * with another. A website that does not know one drops it, counted, as a frame not of its form, and its session goes on.
 */
export const HOST_BYE_REASONS = ['end', 'sharing-off', 'replaced', 'stopping'] as const;
export type HostByeReason = (typeof HOST_BYE_REASONS)[number];

/**
 * Cloud Connect 5's one kind (the web plan cloud-connect-sharing.md, R54): `host_bye`, once a session and 64 bytes,
 * the last frame a host sends a session it closes itself.
 */
const CLOSE_KINDS: readonly FrameKind[] = [
  {
    kind: 'host_bye',
    direction: 'host>tab',
    burst: 1,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: SMALL_FRAME_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
];

/**
 * The console's two kinds (console-live-fields R1, R4, R5): `apps` once after `caps` and when the set changes, a
 * burst of 2 then one a minute; `app_job` a burst of 2 then one every 4 s, for every job of the session together (one
 * job's own frames are further held to one every 2 s, app-jobs.ts). Together with the kinds before them the host
 * sends at most 11.95 frames a second, inside R41's 12.
 */
const APP_KINDS: readonly FrameKind[] = [
  {
    kind: 'apps',
    direction: 'host>tab',
    burst: 2,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: APPS_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'app_job',
    direction: 'host>tab',
    burst: 2,
    everySeconds: APP_JOB_EVERY_SECONDS,
    maxBytes: APP_JOB_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
];

/** An application's request and answer: a burst, then one every 30 s (R62). */
const APP_REQUEST_EVERY_SECONDS = 30;
/**
 * An answer is owed five times a visit: a state, a launch, and an upload's two on the direct path, its `check` and its
 * `ready` (R62, R80; the web plan direct-uploads.md R3), with one to spare.
 */
const APP_RES_BURST = 5;

/**
 * The applications' kinds (docs/plans/archive/applications.md R62): `app_req` from the tab, at most 512 bytes, the owner's
 * alone until an application's own API (the Part 2 list S1) opened it to the operator too, which the registry names and
 * channel-relay.ts's `appRequest` answers with a refusal until a later task says what an operator may ask; and `app_res`
 * from the host, at most 3,000, a burst of 5 (direct-uploads R3; 3 until 2026-12-07) then one every 30 s. The host then sends at most 11.98 frames a second and the tab 4.32 with `up_s3`'s one a second (7.32 and 8.32
 * until `up_part`'s four a second were retired, 2026-12-09), inside R41's 12.
 */
const APP_REQUEST_KINDS: readonly FrameKind[] = [
  {
    kind: 'app_req',
    direction: 'tab>host',
    burst: 2,
    everySeconds: APP_REQUEST_EVERY_SECONDS,
    maxBytes: APP_REQ_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'app_res',
    direction: 'host>tab',
    burst: APP_RES_BURST,
    everySeconds: APP_REQUEST_EVERY_SECONDS,
    maxBytes: APP_RES_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
];

/** A direct upload's frames: a burst of 2 (a `check` and its `ready`), then one a second (direct-uploads R3). */
const UP_S3_BURST = 2;
const UP_S3_EVERY_SECONDS = 1;

/** The upload's kind (R80; direct-uploads R3), before the switches. */
const UPLOAD_KINDS: readonly FrameKind[] = [
  {
    kind: 'up_s3',
    direction: 'tab>host',
    burst: UP_S3_BURST,
    everySeconds: UP_S3_EVERY_SECONDS,
    maxBytes: UP_S3_BYTES,
    whenFull: 'drop-oldest',
    roles: ['owner'],
  },
];

const SWITCHES_BURST = 4;
const SWITCHES_EVERY_SECONDS = 120;

/**
 * The switches' kind (docs/plans/archive/cloud-connect-all.md R12): `switches` from the host, at most 256 bytes, a burst of 4
 * (a session's first, and the changes `asha --cloud all on` makes seconds apart) then one every 120 s, the newest
 * kept. The host then sends at most 11.99 frames a second, inside R41's 12.
 */
const SWITCHES_KINDS: readonly FrameKind[] = [
  {
    kind: 'switches',
    direction: 'host>tab',
    burst: SWITCHES_BURST,
    everySeconds: SWITCHES_EVERY_SECONDS,
    maxBytes: CAPS_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
];

/** The most names a `reads` frame lists, and its largest plaintext: eight names of at most 32 characters fit. */
const READS_MOST_NAMES = 8;
const READS_BYTES = 512;

/**
 * The page's word of what it reads beyond the sample the website first read (docs/architecture/cloud-relay.md,
 * Telemetry): `reads` from the tab, `{k, sample}`, once a session, after its `open` was accepted. `sample` names the
 * optional sample fields the page takes; a host sends such a field only to a session whose page named it, since a
 * website before it refuses a sample with a key it does not know whole (web feb13dd; Prod's d437a26 read every sample
 * from a harness that sent `others` as malformed, and its dials said "no sample"). A name this host does not know is
 * ignored, so a newer page may name more; a host before it drops the kind as unknown and sends what it always sent.
 */
const READS_KINDS: readonly FrameKind[] = [
  {
    kind: 'reads',
    direction: 'tab>host',
    burst: 1,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: READS_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
];

/** A `trace`'s most lines and its largest plaintext: sixteen lines of 120 characters fit. */
const TRACE_MOST_LINES = 16;
const TRACE_BYTES = 2_048;
const TRACE_BURST = 2;
const TRACE_EVERY_SECONDS = 10;
/** What a `trace` is about: why the page left the session this one replaces, or an upload that failed. */
const TRACE_ABOUTS = ['left', 'upload'] as const;
type TraceAbout = (typeof TRACE_ABOUTS)[number];

/**
 * The page's trace (upload-10mb-failure instrumentation, 2026-12-09): `trace` from the tab, `{k, about, lines}`, either
 * role, a burst of 2 then one every 10 s, at most 2,048 bytes. `about` is `left` (why the page left the session this one
 * replaces, said once the new one is live) or `upload` (an upload that failed, its steps); `lines` are 1 to 16 lines of
 * 1 to 120 printable ASCII characters. The host logs it (`cloud.page_trace`) and acts on nothing in it; a host before it
 * drops it as an unknown kind, counted, and the session goes on.
 */
const TRACE_KINDS: readonly FrameKind[] = [
  {
    kind: 'trace',
    direction: 'tab>host',
    burst: TRACE_BURST,
    everySeconds: TRACE_EVERY_SECONDS,
    maxBytes: TRACE_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
];

/** The most counters an `again` names, and the most frames one asking is given: one publish request's. */
export const AGAIN_MOST = 5;
const AGAIN_BYTES = 512;
export const AGAIN_BURST = 3;
const AGAIN_EVERY_SECONDS = 5;

/**
 * The page's asking for a frame that never came (the web plan live-resilience R18, 2026-12-11): `again` from the tab,
 * `{k, missing, after}`, either role, a burst of 3 then one every 5 s, at most 512 bytes. `missing` is 0 to 5 of this
 * host's frame counters, rising, that the page saw passed over; `after` is the last counter that came, -1 for none, to
 * ask for what may have followed it, or null. One of the two says something. The host publishes those it still keeps
 * again, the same bytes, and refuses and logs the rest; a host before it drops it as an unknown kind, counted, and the
 * session goes on.
 */
const AGAIN_KINDS: readonly FrameKind[] = [
  {
    kind: 'again',
    direction: 'tab>host',
    burst: AGAIN_BURST,
    everySeconds: AGAIN_EVERY_SECONDS,
    maxBytes: AGAIN_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
];

/**
 * The recent minutes (plan fleet-readings, Requirements, `recent`): `recent` from the host to an owner's page that named
 * it, `{k, at, age, memTotal, points}`, once a session, in the group `sample` with `telemetry`, so the host's kinds stay at
 * 11.9917 frames a second. A website before it drops the kind as unknown and goes on.
 */
const RECENT_KINDS: readonly FrameKind[] = [
  {
    kind: 'recent',
    direction: 'host>tab',
    group: SAMPLE_GROUP,
    burst: HEARTBEAT_BURST,
    everySeconds: SAMPLE_SECONDS,
    maxBytes: SAMPLE_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
];

/**
 * Every kind a session carries, as the website registers them: this project's six (R20: the three a tab sends and the
 * three a host sends), then Cloud Connect 3's, an application's own API's four, Cloud Connect 4's, Cloud Connect 5's, the
 * console's two, the applications' two and the upload's two. The API's four come after the channel kinds so that every
 * kind counted from the end stays where it was.
 */
export const FRAME_KINDS: readonly FrameKind[] = [
  {
    kind: 'open',
    direction: 'tab>host',
    burst: 1,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: TOKEN_FRAME_BYTES,
    whenFull: 'close',
    roles: ALL_ROLES,
  },
  {
    kind: 'heartbeat',
    direction: 'tab>host',
    burst: HEARTBEAT_BURST,
    everySeconds: HEARTBEAT_SECONDS,
    maxBytes: TOKEN_FRAME_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'bye',
    direction: 'tab>host',
    burst: 1,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: SMALL_FRAME_BYTES,
    whenFull: 'drop-oldest',
    roles: ALL_ROLES,
  },
  {
    kind: 'caps',
    direction: 'host>tab',
    burst: CAPS_BURST,
    everySeconds: ONCE_A_SESSION_SECONDS,
    maxBytes: CAPS_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'heartbeat_ack',
    direction: 'host>tab',
    burst: HEARTBEAT_BURST,
    everySeconds: HEARTBEAT_SECONDS,
    maxBytes: SMALL_FRAME_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
  {
    kind: 'telemetry',
    direction: 'host>tab',
    group: SAMPLE_GROUP,
    burst: HEARTBEAT_BURST,
    everySeconds: SAMPLE_SECONDS,
    maxBytes: SAMPLE_BYTES,
    whenFull: 'drop-oldest',
    roles: null,
  },
  ...CHANNEL_KINDS,
  ...API_KINDS,
  ...FILE_KINDS,
  ...CLOSE_KINDS,
  ...APP_KINDS,
  ...APP_REQUEST_KINDS,
  ...UPLOAD_KINDS,
  ...SWITCHES_KINDS,
  ...READS_KINDS,
  ...TRACE_KINDS,
  ...AGAIN_KINDS,
  ...RECENT_KINDS,
];

/** The most frames a second a session's kinds may add up to in one direction (R41). */
const DIRECTION_FRAMES_PER_SECOND = 12;
/** The most a kind of this project may be once padded (R20): one 5 KB metered message as an event. */
const MAX_PADDED_BYTES = 3_072;
const DIRECTIONS: readonly Direction[] = ['tab>host', 'host>tab'];
/** AppSync's largest event, in bytes (read 2026-11-27 at https://docs.aws.amazon.com/general/latest/gr/appsync.html). */
const APPSYNC_EVENT_BYTES = 245_760;
/** The sealed envelope's JSON beside its base64url body: `{"v":1,"n":<counter>,"c":"…"}`, counter at most 16 digits. */
const ENVELOPE_OVERHEAD = 40;
const GCM_TAG_BYTES = 16;
const BASE64_IN = 3;
const BASE64_OUT = 4;

/** The bytes of a kind's largest frame once padded, sealed and encoded as an event. */
function sealedSize(maxBytes: number): number {
  return Math.ceil(((paddedSize(maxBytes) + GCM_TAG_BYTES) * BASE64_OUT) / BASE64_IN) + ENVELOPE_OVERHEAD;
}

/** A kind's bucket: its group, or the kind itself where it has none. */
export function bucketOf(kind: FrameKind): string {
  return kind.group ?? kind.kind;
}

/** The fields every kind of a group shares, and what a problem calls each. */
const GROUP_FIELDS = [
  ['direction', 'direction'],
  ['burst', 'burst'],
  ['everySeconds', 'rate'],
] as const;

/** What is wrong with a registry, as sentences; empty when it holds (R20, R41). */
export function registryProblems(kinds: readonly FrameKind[]): string[] {
  const names = kinds.map((each) => each.kind);
  const twice = new Set(names).size === names.length ? [] : ['a kind is registered twice'];
  // A group is one bucket, so it adds its rate once: the first of its kinds stands for it.
  const alone = kinds.filter((each, at) => kinds.findIndex((other) => bucketOf(other) === bucketOf(each)) === at);
  const groups = [...new Set(kinds.flatMap((each) => (each.group === undefined ? [] : [each.group])))].flatMap(
    (group) => {
      const members = kinds.filter((each) => each.group === group);
      return GROUP_FIELDS.filter(([field]) => members.some((each) => each[field] !== members[0]?.[field])).map(
        ([, name]) => `the group ${group} has kinds of different ${name}`,
      );
    },
  );
  const rates = DIRECTIONS.flatMap((direction) => {
    const rate = alone
      .filter((each) => each.direction === direction)
      .reduce((sum, each) => sum + 1 / each.everySeconds, 0);
    return rate > DIRECTION_FRAMES_PER_SECOND
      ? [
          `the ${direction} kinds add up to ${String(rate)} frames a second, over ${String(DIRECTION_FRAMES_PER_SECOND)}`,
        ]
      : [];
  });
  const each = kinds.flatMap((kind) => [
    ...(!SIZED_KIND_NAMES.has(kind.kind) && paddedSize(kind.maxBytes) > MAX_PADDED_BYTES
      ? [`${kind.kind} is over 3 KB once padded`]
      : []),
    ...(sealedSize(kind.maxBytes) > APPSYNC_EVENT_BYTES ? [`${kind.kind} is over one AppSync event once sealed`] : []),
    ...((kind.direction === 'tab>host') === (kind.roles !== null)
      ? []
      : [`${kind.kind} names roles for the wrong direction`]),
  ]);
  return [...twice, ...rates, ...groups, ...each];
}

export function kindOf(name: string): FrameKind | undefined {
  return FRAME_KINDS.find((each) => each.kind === name) ?? INFERENCE_KINDS.find((each) => each.kind === name);
}

/**
 * What a session is for (Cloud Connect 6's R36): a console session, the website's, or an inference session, the
 * connector's, which the mint signs into its `ring` as `spur`. Each carries its own set of kinds, held to the registry's rules on its own.
 */
export type SessionPurpose = 'console' | 'inference';

/** The base kinds an inference session shares with a console one: the session's own life and nothing else. */
const BASE_KIND_NAMES: ReadonlySet<string> = new Set(['open', 'heartbeat', 'bye', 'heartbeat_ack']);

/** An inference session's kinds (R36): the base kinds, then the five. */
export const INFERENCE_SESSION_KINDS: readonly FrameKind[] = [
  ...FRAME_KINDS.filter((each) => BASE_KIND_NAMES.has(each.kind)),
  ...INFERENCE_KINDS,
];

/** A kind as a session of `purpose` knows it: undefined for a kind outside its set (R36). */
export function kindIn(name: string, purpose: SessionPurpose): FrameKind | undefined {
  const set = purpose === 'inference' ? INFERENCE_SESSION_KINDS : FRAME_KINDS;
  return set.find((each) => each.kind === name);
}

/** The switches a host says are on, and where its memory figure comes from (Telemetry). */
interface Caps {
  readonly telemetry: boolean;
  /** `vm_stat` on macOS (the harness's reader), `os` elsewhere (Node's `os.totalmem()` and `os.freemem()`). */
  readonly memory: 'vm_stat' | 'os';
  /** Apple silicon: the GPU shares this memory. */
  readonly unified: boolean;
}

/**
 * What `asha --cloud` stored for this binding, as the relay acts on it (docs/plans/archive/cloud-connect-all.md R12): for the
 * website to say which feature is off and the command that turns it on.
 */
export interface Switches {
  /** Always true in a frame that is sent: a session is open. */
  readonly live: boolean;
  readonly telemetry: boolean;
  readonly sharing: boolean;
  /** The machine's own part of file storage: its switch on with the current files text agreed. */
  readonly files: boolean;
  readonly apps: boolean;
  readonly inference: boolean;
  /**
   * Whether the host answers a thumbnail read now: its thumbnail maker is available (the web repository's plan
   * files-tab-redesign, R29; applications R124). A website that does not know the field ignores it.
   */
  readonly thumbs: boolean;
  /**
   * Whether the host answers the owner's `delete` and `rename` file requests: the relay runs the uploader
   * (docs/plans/archive/files-delete-rename.md R8). A website that does not know the field ignores it.
   */
  readonly manage: boolean;
  /**
   * Whether the host takes an image the website uploaded to S3 by one presigned PUT (the web repository's plan
   * direct-uploads.md, `amend-sdk`, step 10): the mint's answer offered `uploads` and named the bucket, and the channels'
   * mode is `on`. Named `s3up` until 2026-12-09, for the multipart contract this host no longer reads. A website that
   * does not know the field ignores it.
   */
  readonly s3put: boolean;
  /**
   * The host takes one upload with any number of an application's messages while the server keeps it, and refuses one it
   * keeps no more `upload_gone` (applications R82): always true. An older host has no such field, and a website that does
   * not know it ignores it.
   */
  readonly reuse: true;
  /** The channels' mode in force. */
  readonly channels: 'off' | 'watch' | 'on';
  /**
   * The three keys an owner's page that named `settings` is sent, all or none (plan fleet-readings R15): whether the
   * hardware notice is agreed, the whole agreement text in force for the usage figures (0 for none) and a bitmask of the
   * sources that could not be read.
   */
  readonly hardware?: boolean;
  readonly usage?: number;
  readonly unread?: number;
}

const SWITCH_FLAGS = [
  'live',
  'telemetry',
  'sharing',
  'files',
  'apps',
  'inference',
  'thumbs',
  'manage',
  's3put',
  'reuse',
] as const;
const SWITCHES_KEYS = [...SWITCH_FLAGS, 'channels', 'k'].sort(byCodeUnit).join(',');
/** R15's three keys, all or none. */
const SETTINGS_KEYS = ['hardware', 'usage', 'unread'] as const;
const SETTINGS_KEYS_ALL = [...SWITCH_FLAGS, 'channels', 'k', ...SETTINGS_KEYS].sort(byCodeUnit).join(',');
/** `unread`'s bits: the eleven sources, so 0 to 2,047 (R14). */
export const UNREAD_MOST = 2_047;
const CHANNEL_MODES: ReadonlySet<unknown> = new Set(['off', 'watch', 'on']);

/**
 * Whether a `switches` frame's body is of its form: `k`, the ten flags and `channels`, and either nothing else or also
 * all of `hardware` (a boolean), `usage` (a whole number, 0 for none, up to {@link READABLE_AGREEMENT}) and `unread` (a whole bitmask, 0 to
 * 2,047); two of the three is not of its form (R15).
 */
export function switchesBodyOk(body: Readonly<Record<string, unknown>>): boolean {
  const keys = Object.keys(body).sort(byCodeUnit).join(',');
  const extended = keys === SETTINGS_KEYS_ALL;
  return (
    body['k'] === 'switches' &&
    (keys === SWITCHES_KEYS || extended) &&
    SWITCH_FLAGS.every((flag) => typeof body[flag] === 'boolean') &&
    CHANNEL_MODES.has(body['channels']) &&
    (!extended ||
      (typeof body['hardware'] === 'boolean' &&
        isWhole(body['usage'], 0, READABLE_AGREEMENT) &&
        isWhole(body['unread'], 0, UNREAD_MOST)))
  );
}

/**
 * The usage figures a sample may add (docs/plans/archive/host-facts.md R13 to R18), each present only where the binding agreed
 * to the text naming it and the figure was read: never a made-up 0.
 */
export interface UsageFigures {
  /** `os.cpus().length`, a whole number from 1 to 1,024. */
  readonly cpuCores?: number;
  /** The busy share of every core since the session's previous sample, a whole percent from 0 to 100. */
  readonly cpuPercent?: number;
  /** The mean of the GPU's own "Device Utilization %" since the session's previous sample, a whole percent. */
  readonly gpuPercent?: number;
}

/** One telemetry sample: exactly R28's six fields, and the usage figures where there are any. */
export interface Sample extends UsageFigures {
  /** The one-minute load average. */
  readonly cpuLoad: number;
  /** Bytes. */
  readonly memUsed: number;
  readonly memTotal: number;
  /** Bytes free under `ASHA_HOME`. */
  readonly diskFree: number;
  readonly agents: number;
  /** Catalogue ids, never a file name or a path. */
  readonly models: readonly string[];
  /**
   * Every model loaded now, the chat models llama.cpp serves and each pack's pipeline, with its name, kind, peak and
   * pack (the web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06); `models` holds the same ids. Absent only
   * in an older harness's sample, which a reader still takes.
   */
  readonly loaded?: readonly LoadedModel[];
  /**
   * The model servers on this machine that this daemon does not own (R28 as amended 2026-12-07): another asha daemon's,
   * or another program's, each by its program, its model's catalogue name where known, and its resident GiB. Absent
   * only in an older harness's sample.
   */
  readonly others?: readonly OtherModel[];
  /**
   * The observation's time, whole Unix ms (plan fleet-readings, the wire contract; `window`): strictly increasing for a
   * host, from {@link AT_LEAST} to {@link AT_MOST}. Only to a page that named `window`.
   */
  readonly at?: number;
  /** Whole ms from `at` to the frame's sealing, 0 to {@link AGE_MOST} (`window`). */
  readonly age?: number;
  /** Whole ms to the next window's close, 0 to {@link NEXT_MOST} (`window`). */
  readonly next?: number;
  /** `true` where the binding may report and no window qualifies yet (R7; `window`). Never false. */
  readonly pending?: true;
  /** The kernel's memory pressure, absent where unread (`pressure`). */
  readonly memPressure?: MemPressure;
  /** While pressured, asha's own resident bytes by consumer (`pressure`). */
  readonly ashaMem?: AshaMem;
  /** While pressured and eligible, the largest other programs' short names and resident bytes (`programs`). */
  readonly programs?: readonly ProgramUse[];
}

/** `memPressure`'s words. */
export const MEM_PRESSURES = ['normal', 'warning', 'critical'] as const;
type MemPressure = (typeof MEM_PRESSURES)[number];
/** `ashaMem`'s one to three consumers, each whole bytes from 0 to `memTotal`. */
export const ASHA_MEM_KEYS = ['models', 'vm', 'server'] as const;
type AshaMem = { readonly [K in (typeof ASHA_MEM_KEYS)[number]]?: number };
/** A program's short name and its resident bytes (R21). */
type ProgramUse = readonly [name: string, bytes: number];
/** The most programs a frame names. */
export const PROGRAMS_MOST = 5;

/** `at`'s bounds, whole Unix ms: from 2020-09-13 to 2100-01-01 (the wire contract). */
export const AT_LEAST = 1_600_000_000_000;
export const AT_MOST = 4_102_444_800_000;
/** `age`'s largest, and the sampler's window (`next`'s largest), in ms. */
export const AGE_MOST = 20_000;
export const NEXT_MOST = 15_000;
/**
 * A program's name as a frame carries it: an ASCII letter or digit, then up to fifteen of letters, digits, space and
 * `. _ + ( ) -`. Matches "Code Helper (Ren" (16 characters) and "node"; rejects 17 characters ("Code Helper (Rend"), "a/b", "(x" and "-x".
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9%5D%5BA-Za-z0-9%20._%2B()-%5D%7B0%2C15%7D%24&testString=Code%20Helper%20(Ren%0Anode%0Aa%2Fb%0A-x
 */
export const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,15}$/;

/** The usage figures at their widest: what a session adds to a sample after the sampler took it (host-facts R13). */
const WIDEST_USAGE: Required<UsageFigures> = { cpuCores: 1_024, cpuPercent: 100, gpuPercent: 100 };

/**
 * What a session adds besides the usage figures, at its widest, and that must always fit (R26): the four `window`
 * keys and `memPressure`. `programs` and `ashaMem` are left out before they push the frame over its size.
 */
const WIDEST_ADDED: Pick<Sample, 'at' | 'age' | 'next' | 'pending' | 'memPressure'> = {
  at: AT_MOST,
  age: AGE_MOST,
  next: NEXT_MOST,
  pending: true,
  memPressure: 'critical',
};

/** The most bytes a `telemetry` frame's plaintext has. */
export const TELEMETRY_BYTES = SAMPLE_BYTES;

/**
 * Whether `sample`, with the widest usage figures a session may add to it, is within the `telemetry` frame's
 * {@link TELEMETRY_BYTES}: the sampler drops `loaded` entries until it is (review L1 of 00b42c194).
 */
export function sampleFits(sample: Sample): boolean {
  const body = { k: 'telemetry', ...sample, ...WIDEST_USAGE, ...WIDEST_ADDED };
  return Buffer.byteLength(JSON.stringify(body), 'utf8') <= SAMPLE_BYTES;
}

/** R28's six, always present. */
const SAMPLE_KEYS = ['cpuLoad', 'memUsed', 'memTotal', 'diskFree', 'agents', 'models'] as const;
/** host-facts R13: each present only when read, and only to a binding that agreed to text 3 or a later one that names them. */
const USAGE_BOUNDS: Readonly<Record<keyof UsageFigures, readonly [number, number]>> = {
  cpuCores: [1, 1_024],
  cpuPercent: [0, 100],
  gpuPercent: [0, 100],
};

/** The keys a session adds when its page named the names that bring them (fleet-readings, the wire contract). */
const ADDED_KEYS = ['at', 'age', 'next', 'pending', 'memPressure', 'ashaMem', 'programs'] as const;

/** Whether `value` is a whole number from `low` to `high`. */
function isWhole(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high;
}

/** Whether `value` is an `ashaMem`: one to three of `models`, `vm`, `server`, each whole bytes from 0 to `memTotal`. */
function ashaMemOk(value: unknown, memTotal: unknown): boolean {
  if (!isRecord(value) || typeof memTotal !== 'number') return false;
  const keys = Object.keys(value);
  return (
    keys.length >= 1 &&
    keys.every((key) => ASHA_MEM_KEYS.some((each) => each === key) && isWhole(value[key], 0, memTotal))
  );
}

/**
 * Whether `value` is a `programs`: 0 to {@link PROGRAMS_MOST} `[name, bytes]` pairs, the names distinct and of
 * {@link PROGRAM_NAME}'s form, the bytes whole, above 0 and never rising.
 */
function programsOk(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > PROGRAMS_MOST) return false;
  const pairs: unknown[] = value;
  const named = pairs.every(
    (pair) =>
      Array.isArray(pair) &&
      pair.length === 2 &&
      typeof pair[0] === 'string' &&
      PROGRAM_NAME.test(pair[0]) &&
      isWhole(pair[1], 1, Number.MAX_SAFE_INTEGER),
  );
  if (!named) return false;
  const rows = pairs as readonly (readonly [string, number])[];
  const distinct = new Set(rows.map(([name]) => name)).size === rows.length;
  let previous = Number.POSITIVE_INFINITY;
  for (const [, bytes] of rows) {
    if (bytes > previous) return false;
    previous = bytes;
  }
  return distinct;
}

/** Whether the keys a session adds, where present, are each of their form. */
function addedOk(body: Readonly<Record<string, unknown>>): boolean {
  const memPressure = body['memPressure'];
  return (
    (!('at' in body) || isWhole(body['at'], AT_LEAST, AT_MOST)) &&
    (!('age' in body) || isWhole(body['age'], 0, AGE_MOST)) &&
    (!('next' in body) || isWhole(body['next'], 0, NEXT_MOST)) &&
    (!('pending' in body) || body['pending'] === true) &&
    (!('memPressure' in body) || MEM_PRESSURES.some((each) => each === memPressure)) &&
    (!('ashaMem' in body) || ashaMemOk(body['ashaMem'], body['memTotal'])) &&
    (!('programs' in body) || programsOk(body['programs']))
  );
}

/**
 * Whether a `telemetry` frame's body is of its form: `k`, the six, any of the three usage figures, `loaded` and
 * `others`, any of the seven keys a page that named `window`, `pressure` or `programs` is sent (`at`, `age`, `next`,
 * `pending`, `memPressure`, `ashaMem`, `programs`), and nothing else; the six finite numbers from 0 (`agents` whole) and
 * `models` a list of strings, each usage figure a whole number in its bounds, `loaded`, when present, a list
 * `loadedListOk` takes, and `others` one `othersListOk` takes. The writer holds every sample to it, and the shared
 * vectors test it as the website's reader does.
 */
export function telemetryBodyOk(body: Readonly<Record<string, unknown>>): boolean {
  const usage = Object.keys(USAGE_BOUNDS);
  const keys = Object.keys(body);
  if (body['k'] !== 'telemetry' || !SAMPLE_KEYS.every((key) => key in body)) return false;
  if (
    !keys.every(
      (key) =>
        key === 'k' ||
        key === 'loaded' ||
        key === 'others' ||
        SAMPLE_KEYS.some((each) => each === key) ||
        ADDED_KEYS.some((each) => each === key) ||
        usage.includes(key),
    )
  )
    return false;
  if (!addedOk(body)) return false;
  if ('loaded' in body && !loadedListOk(body['loaded'])) return false;
  if ('others' in body && !othersListOk(body['others'])) return false;
  const counts = SAMPLE_KEYS.filter((key) => key !== 'models').map((key) => body[key]);
  if (!counts.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) return false;
  const models = body['models'];
  if (!Number.isInteger(body['agents']) || !Array.isArray(models)) return false;
  if (!models.every((model) => typeof model === 'string')) return false;
  return Object.entries(USAGE_BOUNDS).every(([key, [low, high]]) => {
    const value = body[key];
    return value === undefined || (Number.isInteger(value) && (value as number) >= low && (value as number) <= high);
  });
}

/** The most points a `recent` frame carries, and how far back the oldest may be (the wire contract). */
export const RECENT_POINTS_MOST = 60;
export const RECENT_BACK_MOST_MS = 900_000;

/** One `recent` point: ms before `at`, the CPU and GPU whole percents, the memory bytes; each figure `null` where unread. */
export type RecentPoint = readonly [
  back: number,
  cpuPercent: number | null,
  gpuPercent: number | null,
  memUsed: number | null,
];

/** The recent minutes a page that named `recent` is sent once. */
export interface RecentFrame {
  /** The newest point's observation time and age, in `window`'s bounds. */
  readonly at: number;
  readonly age: number;
  readonly memTotal: number;
  /** One to 60 points, oldest first, `back` strictly falling to 0. */
  readonly points: readonly RecentPoint[];
}

const RECENT_KEYS = ['k', 'at', 'age', 'memTotal', 'points'].sort(byCodeUnit).join(',');

/** Whether `value` is a whole percent from 0 to 100, or `null`. */
function percentOrNull(value: unknown): boolean {
  return value === null || isWhole(value, 0, 100);
}

/** Whether `point` is one `recent` point, with `back` below `above`. */
function recentPointOk(point: unknown, above: number, memTotal: number): point is RecentPoint {
  if (!Array.isArray(point) || point.length !== 4) return false;
  const [back, cpu, gpu, memUsed] = point as unknown[];
  return (
    isWhole(back, 0, Math.min(RECENT_BACK_MOST_MS, above - 1)) &&
    percentOrNull(cpu) &&
    percentOrNull(gpu) &&
    (memUsed === null || isWhole(memUsed, 0, memTotal))
  );
}

/**
 * Whether a `recent` frame's body is of its form: `k`, `at` and `age` in `window`'s bounds, `memTotal` whole bytes and
 * one to 60 `[back, cpuPercent, gpuPercent, memUsed]` points, oldest first, `back` strictly falling from at most
 * 900,000 ms to 0 at the last, each figure a whole percent or `null` and `memUsed` bytes from 0 to `memTotal` or `null`.
 */
export function recentBodyOk(body: Readonly<Record<string, unknown>>): boolean {
  const points = body['points'];
  const memTotal = body['memTotal'];
  if (body['k'] !== 'recent' || Object.keys(body).sort(byCodeUnit).join(',') !== RECENT_KEYS) return false;
  if (!isWhole(body['at'], AT_LEAST, AT_MOST) || !isWhole(body['age'], 0, AGE_MOST)) return false;
  if (!isWhole(memTotal, 0, Number.MAX_SAFE_INTEGER)) return false;
  if (!Array.isArray(points) || points.length < 1 || points.length > RECENT_POINTS_MOST) return false;
  let above = Number.POSITIVE_INFINITY;
  for (const point of points as unknown[]) {
    if (!recentPointOk(point, above, memTotal)) return false;
    above = point[0];
  }
  return above === 0;
}

/** A frame the host sends; a Cloud Connect 3 kind's body is its fields but `k`, checked as it is written. */
export type HostFrame =
  | { readonly kind: 'caps'; readonly caps: Caps }
  | { readonly kind: 'heartbeat_ack' }
  | { readonly kind: 'telemetry'; readonly sample: Sample }
  | { readonly kind: 'switches'; readonly switches: Switches }
  | { readonly kind: 'recent'; readonly recent: RecentFrame }
  | { readonly kind: 'host_bye'; readonly why: HostByeReason }
  | { readonly kind: HostChannelKind; readonly body: Readonly<Record<string, unknown>> }
  | { readonly kind: 'api_res' | 'api_end'; readonly body: Readonly<Record<string, unknown>> }
  | InferenceHostFrame;

/** A frame from the tab, read and checked. */
export type TabFrame =
  | { readonly kind: 'open'; readonly token: string; readonly replaces?: string }
  | { readonly kind: 'heartbeat'; readonly token: string }
  | { readonly kind: 'bye' }
  | { readonly kind: 'ch_ack' }
  | ({ readonly kind: 'ch_action' } & ActionFrame)
  | ({ readonly kind: 'file_req' } & (FileRequest | FileRead))
  | ({ readonly kind: 'app_req' } & AppRequest)
  | { readonly kind: 'api_req'; readonly request: ApiRequest }
  | { readonly kind: 'api_cancel'; readonly id: string }
  | { readonly kind: 'up_s3'; readonly up: UpS3 }
  | { readonly kind: 'reads'; readonly sample: readonly string[] }
  | { readonly kind: 'trace'; readonly about: TraceAbout; readonly lines: readonly string[] }
  | { readonly kind: 'again'; readonly missing: readonly number[]; readonly after: number | null }
  | InferenceTabFrame;

/** Why a frame from the tab was dropped and counted (R20). */
export type TabFrameProblem = 'unknown-kind' | 'wrong-direction' | 'too-large' | 'malformed';

/**
 * 32 lower-case hex characters: a session id `replaces` names. Matches 32 `"0"`s; rejects 31 and `"A"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
const SID = /^[0-9a-f]{32}$/;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactly(value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * A sample field's name as `reads` lists it: a lower-case letter, then letters, 32 at most.
 * Matches "others" and "loadedBy"; rejects "Others", "a-b" and "".
 * https://regex101.com/?regex=%5E%5Ba-z%5D%5BA-Za-z%5D%7B0%2C31%7D%24&testString=others%0AloadedBy%0AOthers%0Aa-b
 */
const READS_NAME = /^[a-z][A-Za-z]{0,31}$/;

/** A `reads` frame's `sample`: one to eight names, each of its form, none twice. */
function readsNamesOk(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= READS_MOST_NAMES &&
    new Set(value).size === value.length &&
    value.every((name) => typeof name === 'string' && READS_NAME.test(name))
  );
}

/**
 * A `trace` line: 1 to 120 printable ASCII characters, U+0020 to U+007E. Matches "ended no_answer 10000 ms" and " ";
 * rejects "", "caf\u00e9" and "a\tb".
 * https://regex101.com/?regex=%5E%5B%5Cx20-%5Cx7e%5D%7B1%2C120%7D%24&testString=ended%20no_answer%2010000%20ms
 */
const TRACE_LINE = /^[\x20-\x7e]{1,120}$/;

/** A `trace` frame's `lines`: one to sixteen, each of its form. */
function traceLinesOk(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= TRACE_MOST_LINES &&
    value.every((line) => typeof line === 'string' && TRACE_LINE.test(line))
  );
}

/** A frame counter: a whole number from 0, below 2^48 (relay-crypto.ts). */
const COUNTER_BOUND = 2 ** 48;
const isCounter = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 0 && (value as number) < COUNTER_BOUND;

/** An `again` of its exact form: at most five counters, rising, and the last that came, one of the two saying something. */
function readAgain(value: Readonly<Record<string, unknown>>): TabFrame | undefined {
  const { missing, after } = value;
  if (!hasExactly(value, ['k', 'missing', 'after']) || !Array.isArray(missing) || missing.length > AGAIN_MOST)
    return undefined;
  const rising = missing.every((each, at) => isCounter(each) && (at === 0 || each > (missing[at - 1] as number)));
  const last = after === null || after === -1 || isCounter(after);
  if (!rising || !last || (missing.length === 0 && after === null)) return undefined;
  return { kind: 'again', missing: missing as number[], after: after };
}

/** The readers of the kinds a later project added, each of its own module (applications R62, R80; CC4). */
const LATER_READERS: Readonly<Record<string, (value: Readonly<Record<string, unknown>>) => TabFrame | undefined>> = {
  app_req: (value) => {
    const request = readAppRequest(value);
    return request === undefined ? undefined : { kind: 'app_req', ...request };
  },
  api_req: (value) => {
    const request = readApiRequest(value);
    return request === undefined ? undefined : { kind: 'api_req', request };
  },
  api_cancel: (value) => {
    const cancel = readApiCancel(value);
    return cancel === undefined ? undefined : { kind: 'api_cancel', id: cancel.id };
  },
  up_s3: (value) => {
    const up = readUpS3(value);
    return up === undefined ? undefined : { kind: 'up_s3', up };
  },
  reads: (value) => {
    const sample = value['sample'];
    return hasExactly(value, ['k', 'sample']) && readsNamesOk(sample) ? { kind: 'reads', sample } : undefined;
  },
  trace: (value) => {
    const about = value['about'];
    const lines = value['lines'];
    return hasExactly(value, ['k', 'about', 'lines']) &&
      TRACE_ABOUTS.some((each) => each === about) &&
      traceLinesOk(lines)
      ? { kind: 'trace', about: about as TraceAbout, lines }
      : undefined;
  },
  again: readAgain,
  file_req: (value) => {
    const request = value['form'] === 'read' ? readFileRead(value) : readFileRequest(value);
    return request === undefined ? undefined : { kind: 'file_req', ...request };
  },
};

/** The tab frame of a registered kind's exact form, or undefined. */
function tabFrameOf(kind: string, value: Readonly<Record<string, unknown>>): TabFrame | undefined {
  if (kind === 'ch_action' || kind === 'ch_ack') return readChannelFrame(kind, value);
  if (INFERENCE_KIND_NAMES.has(kind)) return readInferenceFrame(kind, value);
  const later = Object.hasOwn(LATER_READERS, kind) ? LATER_READERS[kind] : undefined;
  if (later !== undefined) return later(value);
  const token = value['token'];
  if (kind === 'bye') return hasExactly(value, ['k']) ? { kind: 'bye' } : undefined;
  if (kind === 'heartbeat') return hasExactly(value, ['k', 'token']) && nonEmpty(token) ? { kind, token } : undefined;
  return openOf(value, token);
}

/** An `open`: `token`, and optionally `replaces`, a session id. Nothing in it names a purpose (CC6's R34). */
function openOf(value: Readonly<Record<string, unknown>>, token: unknown): TabFrame | undefined {
  const replaces = value['replaces'];
  if (hasExactly(value, ['k', 'token']) && nonEmpty(token)) return { kind: 'open', token };
  return hasExactly(value, ['k', 'token', 'replaces']) &&
    nonEmpty(token) &&
    typeof replaces === 'string' &&
    SID.test(replaces)
    ? { kind: 'open', token, replaces }
    : undefined;
}

/** A tab's frame from its decrypted plaintext (R20): a registered kind, of the tab's direction, within its size. */
export function readTabFrame(
  plain: Buffer,
  /** The session's purpose, from its ring: a kind outside its set is unknown there (CC6's R36). */
  purpose: SessionPurpose = 'console',
):
  | { readonly ok: true; readonly frame: TabFrame; readonly kind: FrameKind }
  | { readonly ok: false; readonly why: TabFrameProblem } {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    return { ok: false, why: 'malformed' };
  }
  if (!isRecord(value) || typeof value['k'] !== 'string') return { ok: false, why: 'malformed' };
  const kind = kindIn(value['k'], purpose);
  if (kind === undefined) return { ok: false, why: 'unknown-kind' };
  if (kind.direction !== 'tab>host') return { ok: false, why: 'wrong-direction' };
  if (plain.length > kind.maxBytes) return { ok: false, why: 'too-large' };
  const frame = tabFrameOf(kind.kind, value);
  return frame === undefined ? { ok: false, why: 'malformed' } : { ok: true, frame, kind };
}

/** Whether a host frame is one of Cloud Connect 6's two. */
function isInferenceHostFrame(frame: HostFrame): frame is InferenceHostFrame {
  return frame.kind === 'inf_state' || frame.kind === 'inf_out';
}

/** A `host_bye`'s fields (R54): a reason outside the set is a defect and throws, whatever the types said. */
function hostByeBody(why: string): Readonly<Record<string, unknown>> {
  if (!HOST_BYE_REASONS.some((each) => each === why))
    throw new Error('a host_bye frame names a reason outside its set');
  return { k: 'host_bye', why };
}

/** Whether a body-carrying host frame's body, `k` included, is of its kind's form: a channel kind's, or an API kind's. */
function bodyOk(kind: HostChannelKind | 'api_res' | 'api_end', body: Readonly<Record<string, unknown>>): boolean {
  if (kind === 'api_res') return apiResOk(body);
  return kind === 'api_end' ? apiEndOk(body) : hostBodyOk(kind, body);
}

/** The body of a `telemetry`, `recent` or `switches` frame: one that is not of its kind's form is a defect and throws. */
function checkedBody(
  frame: Extract<HostFrame, { readonly kind: 'telemetry' | 'recent' | 'switches' }>,
): Readonly<Record<string, unknown>> {
  if (frame.kind === 'telemetry') {
    const body = { k: 'telemetry', ...frame.sample };
    if (!telemetryBodyOk(body)) throw new Error('a telemetry frame is not of its form');
    return body;
  }
  if (frame.kind === 'recent') {
    const body = { k: 'recent', ...frame.recent };
    if (!recentBodyOk(body)) throw new Error('a recent frame is not of its form');
    return body;
  }
  const body = { k: 'switches', ...frame.switches };
  if (!switchesBodyOk(body)) throw new Error('a switches frame is not of its form');
  return body;
}

/** A host frame's plaintext, held to its kind's size: a frame over it is a defect and throws. */
export function writeHostFrame(frame: HostFrame): Buffer {
  let body: Readonly<Record<string, unknown>> = { k: 'heartbeat_ack' };
  if (frame.kind === 'host_bye') body = hostByeBody(frame.why);
  if (frame.kind === 'caps') body = { k: 'caps', ...frame.caps };
  if (frame.kind === 'telemetry' || frame.kind === 'recent' || frame.kind === 'switches') body = checkedBody(frame);
  if (isInferenceHostFrame(frame)) body = writeInferenceFrame(frame);
  if ('body' in frame) {
    body = { k: frame.kind, ...frame.body };
    if (!bodyOk(frame.kind, body)) throw new Error(`a ${frame.kind} frame is not of its form`);
  }
  const plain = Buffer.from(JSON.stringify(body), 'utf8');
  const kind = kindOf(frame.kind);
  if (kind === undefined || plain.length > kind.maxBytes)
    throw new Error(`a ${frame.kind} frame is over its registered size`);
  return plain;
}

/** The frames an inference session's tab side sends (the connector's, Cloud Connect 6's R36, R49). */
export type ConnectorFrame =
  | { readonly kind: 'open'; readonly token: string; readonly replaces?: string }
  | { readonly kind: 'heartbeat'; readonly token: string }
  | { readonly kind: 'bye' }
  | InferenceTabFrame;

/** A connector's frame's plaintext, held to its kind's size and read back as the host reads it: else a defect. */
export function writeTabFrame(frame: ConnectorFrame): Buffer {
  const fields =
    frame.kind === 'open' || frame.kind === 'heartbeat' || frame.kind === 'bye'
      ? { k: frame.kind, ...Object.fromEntries(Object.entries(frame).filter(([key]) => key !== 'kind')) }
      : writeInferenceTabFrame(frame);
  const plain = Buffer.from(JSON.stringify(fields), 'utf8');
  if (!readTabFrame(plain, 'inference').ok) throw new Error(`a ${frame.kind} frame is not of its form or size`);
  return plain;
}

/** A host frame an inference session's tab side reads (R36): `heartbeat_ack`, `inf_state` or `inf_out`. */
export type InferenceSessionHostFrame = { readonly kind: 'heartbeat_ack' } | InferenceHostFrame;

/** A host's frame in an inference session from its plaintext: a kind of the set, of the host's direction, its size and form. */
export function readInferenceSessionHostFrame(
  plain: Buffer,
): { readonly frame: InferenceSessionHostFrame; readonly kind: FrameKind } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value['k'] !== 'string') return undefined;
  const kind = kindIn(value['k'], 'inference');
  if (kind?.direction !== 'host>tab' || plain.length > kind.maxBytes) return undefined;
  if (kind.kind === 'heartbeat_ack')
    return hasExactly(value, ['k']) ? { frame: { kind: 'heartbeat_ack' }, kind } : undefined;
  const frame = readInferenceHostFrame(kind.kind, value);
  return frame === undefined ? undefined : { frame, kind };
}

const MS_PER_SECOND = 1_000;

/**
 * The frames of burst a receiver holds beyond each kind's own (R20), the website's `RECEIVE_TOLERANCE` (its
 * `auth-src/console/live/session.ts`, web `42c1eb0`), both held to the shared `receiveTolerance` of
 * `tests/fixtures/cloud/relay-channel-vectors.json`. A sender keeps the rate exactly, but the receiver's clock is the
 * network's: frames sent rightly arrive bunched, and a receiver as strict as the sender refuses one (the web plan
 * cloud-connect-live-channels.md A10's WebKit ask, the lead's decision 2 of 2026-11-29). One frame, spent once and
 * refilled at the kind's rate, so the rate over time is the registry's.
 */
export const RECEIVE_TOLERANCE = 1;

/**
 * A token, less what a bucket's sums lose to floating point: (1 - 0.998) * 500 is 1.0000000000000009, which rounded up
 * would make a held frame due at its turn exactly wait a millisecond more, and a refill in steps can fall short of 1 by
 * as little. `admit` takes this as a token and `waitMs` reckons to it, so the two agree on when a turn has come. A
 * billionth of a frame, never a frame.
 */
const WHOLE_TOKEN = 1 - 1e-9;

/**
 * A count of one session's frames of each kind (R20): a token bucket per kind, or per group where kinds share one (the
 * Part 2 list S1: the kinds of a group are one rate). A sender waits for a token before a
 * frame goes, and its bucket is its rate exactly (no `tolerance`); a receiver's holds `RECEIVE_TOLERANCE` frames more,
 * and an authentic frame over it waits in the receiver's `RateHold` until `waitMs` says its turn has come, never
 * dropped (the web plan cloud-connect-wake-telemetry.md R20 as amended 2026-12-06).
 */
export class KindRates {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly tolerance = 0) {}

  admit(kind: FrameKind, nowMs: number): boolean {
    const refilled = this.refilled(kind, nowMs) ?? kind.burst + this.tolerance;
    const admitted = refilled >= WHOLE_TOKEN;
    this.buckets.set(bucketOf(kind), { tokens: admitted ? refilled - 1 : refilled, at: nowMs });
    return admitted;
  }

  /** How long from `nowMs` until `admit` takes a frame of `kind`: 0 when it would now, else at least 1 ms. */
  waitMs(kind: FrameKind, nowMs: number): number {
    const refilled = this.refilled(kind, nowMs);
    if (refilled === undefined || refilled >= WHOLE_TOKEN) return 0;
    return Math.max(1, Math.ceil((WHOLE_TOKEN - refilled) * kind.everySeconds * MS_PER_SECOND));
  }

  /** The tokens in `kind`'s bucket at `nowMs`, or undefined before its first frame (a full bucket). */
  private refilled(kind: FrameKind, nowMs: number): number | undefined {
    const bucket = this.buckets.get(bucketOf(kind));
    if (bucket === undefined) return undefined;
    const capacity = kind.burst + this.tolerance;
    return Math.min(capacity, bucket.tokens + (nowMs - bucket.at) / (kind.everySeconds * MS_PER_SECOND));
  }
}

/**
 * The most frames of `kind` a receiver holds waiting for their turn (R20 as amended 2026-12-06): its burst, the receive
 * tolerance, and what its rate allows in `silenceMs`, the quiet after which the receiver treats its sender as gone. A
 * sender keeping its rate can have this many waiting only after its frames were held up that long; one more is a
 * sender past any rate, and ends the session. The web's `holdLimit` (`auth-src/console/live/session.ts`, web
 * `1812be7`) with the tab's 90 s.
 */
export function holdLimit(kind: FrameKind, silenceMs: number): number {
  return kind.burst + RECEIVE_TOLERANCE + Math.ceil(silenceMs / (kind.everySeconds * MS_PER_SECOND));
}
