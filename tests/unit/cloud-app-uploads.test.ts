// What an application's image uploaded from the website shares on the host (docs/plans/archive/applications.md, "Uploads from
// the website", R80 to R82; the web repository's plan direct-uploads.md as amended 2026-12-09, `amend-sdk`): the file's
// description read with its exact checks, the image signature, the post's bound and a size in words; and, through the
// relay with the world's fake fetch route and GET, an image's `up_s3` answered from the session's queue, refused while
// `files.attach` is not stated, its answer logged with whether its session was there to take it, and its daemon id
// carried by one `say` of the session it was answered to. `up_part`, the image in pieces over the session, was retired
// on 2026-12-09 (its tests went with it); the direct path's own cases are tests/unit/cloud-app-uploads-s3.test.ts's.

import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import type { ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import type { AppsControl } from '../../src/daemon/cloud/app-requests.js';
import {
  headOf,
  isImageStart,
  sizeWords,
  UPLOAD_CALL_MS,
  uploadCallMs,
  type DaemonRefused,
  uploadRefusedWords,
  type UploadsControl,
} from '../../src/daemon/cloud/app-uploads.js';
import { readUpS3 } from '../../src/daemon/cloud/app-uploads-s3.js';
import { readTabFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { AppsResponse } from '../../src/shared/protocol.js';
import { message, SECRET, world, type World } from '../helpers/channel-relay-world.js';

const UPLOAD_ID = '0123456789abcdef0123456789abcdef';
const APP = 'image-generation';
const CHANNEL = 'app-image-generation';
const BUCKET = 'sa-beta-data-123456789012.s3.us-west-2.amazonaws.com';

function fail(why: string): never {
  throw new Error(why);
}

/** A PNG of `size` bytes: the signature, then filler. */
function png(size: number): Buffer {
  const bytes = Buffer.alloc(size, 7);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(bytes);
  return bytes;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The daemon over loopback: one ready application, and each upload it was sent, with the bytes. */
class FakeControl implements Pick<AppsControl, 'apps'>, UploadsControl {
  readonly calls: string[] = [];
  readonly bytes: Buffer[] = [];

  apps(boundMs: number): Promise<AppsResponse> {
    this.calls.push(`apps ${String(boundMs)}`);
    return Promise.resolve({
      contract: { major: 1, minor: 0 },
      capabilities: [],
      version: '0.2.9',
      build: 'b',
      apps: [
        {
          slug: APP,
          title: 'Image Generation',
          summary: 's',
          version: '0.1.0',
          bundle: 'b'.repeat(64),
          contract: { major: 1, minMinor: 0 },
          teams: ['image_generation'],
          state: 'ready',
        },
      ],
    });
  }

  async upload(
    channel: string,
    user: string,
    file: {
      readonly name: string;
      readonly size: number;
      readonly sha256: string;
      readonly bytes: () => AsyncIterable<Uint8Array>;
    },
    boundMs: number,
  ): Promise<{ readonly ok: true; readonly upload: string } | DaemonRefused> {
    this.calls.push(`upload ${channel} ${user} ${file.name} ${String(file.size)} ${file.sha256} ${String(boundMs)}`);
    const chunks: Buffer[] = [];
    for await (const chunk of file.bytes()) chunks.push(Buffer.from(chunk));
    this.bytes.push(Buffer.concat(chunks));
    return { ok: true, upload: UPLOAD_ID };
  }
}

describe('what an upload shares on the host (R80, R81)', () => {
  it("bounds the file's post at 30 s and a second for each whole megabyte, and says sizes in GB or MB", () => {
    expect(UPLOAD_CALL_MS).toBe(30_000);
    expect([1, 999_999, 1_000_000, 8_388_609, 200_000_000].map(uploadCallMs)).toEqual([
      30_000, 30_000, 31_000, 38_000, 230_000,
    ]);
    expect([200_000, 999_999_999, 1_000_000_000, 1_273_741_824].map(sizeWords)).toEqual([
      '0.2 MB',
      '1000.0 MB',
      '1.00 GB',
      '1.27 GB',
    ]);
  });

  it('says a refusal of the daemon in a sentence to act on: its own words where they are one, else where to look', () => {
    const words = (reason: string): string => uploadRefusedWords({ ok: false, reason, detail: 'the detail' });
    expect(['space_bytes', 'too_many_uploads', 'holds_asha_secret'].map(words)).toEqual(
      Array.from({ length: 3 }, () => 'the detail'),
    );
    expect(['stopping', 'copy_failed'].map(words)).toEqual([
      'The server is stopping. Attach the image again once it has started.',
      'The server could not take the image (copy_failed). Its log says why.',
    ]);
  });

  it('reads a description of exactly its checks, and nothing of a bad slug, name, size or sha256', () => {
    const good = { app: APP, name: 'mug.png', size: 16, sha256: 'a'.repeat(64) };
    expect(headOf(good)).toEqual(good);
    expect(
      [
        { ...good, app: 'Bad' },
        { ...good, name: 'a/b.png' },
        { ...good, name: 'a\\b.png' },
        { ...good, name: 'tab\there' },
        { ...good, name: '' },
        { ...good, name: 'n'.repeat(256) },
        { ...good, size: -1 },
        { ...good, size: 1.5 },
        { ...good, sha256: 'A'.repeat(64) },
      ].map(headOf),
    ).toEqual(Array.from({ length: 9 }, () => undefined));
  });

  it('takes a PNG, a JPEG and a WebP by their first bytes, and nothing else', () => {
    const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
    expect(
      [png(16), Buffer.from('ffd8ffe0', 'hex'), webp, Buffer.from('GIF89a'), Buffer.from('RIFF0000WAVE')].map(
        isImageStart,
      ),
    ).toEqual([true, true, true, false, false]);
  });
});

describe("a say with the session's upload (R82)", () => {
  let w: World;
  let control: FakeControl;

  /** Sends an image's `ready` on a session through the relay, its object served whole by the world's fetch route. */
  async function upload(sid: string, uid: string): Promise<void> {
    const file = png(16);
    const up = readUpS3({
      k: 'up_s3',
      uid,
      form: 'ready',
      upload: createHash('sha256').update(uid).digest('hex').slice(0, 32),
      app: APP,
      name: 'mug.png',
      size: file.length,
      sha256: sha256(file),
    });
    w.relay.heard(sid);
    w.relay.frame(sid, { kind: 'up_s3', up: up ?? fail('the ready did not read') }, 0);
    for (let turn = 0; turn < 20; turn += 1) await w.clock.advance(0);
  }

  /** The relay with an application and the direct path, its settings changed first by `change`, and two owner sessions. */
  async function setUp(change: (settings: ChannelSettings) => ChannelSettings = (same) => same): Promise<void> {
    w = world();
    // The application's own channel, its team's entry on it.
    w.daemon.agents = [{ handle: 'hewo-1', channel: CHANNEL, recipe: 'director', image: 'i' }];
    control = new FakeControl();
    w.applications = {
      control: {
        apps: (boundMs) => control.apps(boundMs),
        upload: (channel, user, file, boundMs) => control.upload(channel, user, file, boundMs),
        appRun: () => Promise.reject(new Error('no run in these tests')),
        file: () => Promise.reject(new Error('no file in these tests')),
        launchApp: () => {
          throw new Error('no launch in these tests');
        },
      },
      launchOn: () => Promise.resolve(true),
      filesOn: () => Promise.resolve(true),
    };
    w.direct = {
      cloud: {
        fetch: (upload) =>
          Promise.resolve({
            kind: 'granted',
            url: `https://${BUCKET}/connect/a/hosts/h/uploads/${upload}?X-Amz-Signature=s`,
            bytes: 16,
          }),
      },
      get: {
        get: (_url, sink) => {
          sink(png(16));
          return Promise.resolve({ kind: 'complete' });
        },
      },
      bucket: () => BUCKET,
    };
    w.settings = change(w.settings ?? fail('the world has no settings'));
    await w.relay.start();
    w.open('s1');
    w.open('s2');
  }

  beforeEach(async () => {
    await setUp();
  });

  const REFUSED = { k: 'app_res', rid: 'u1', ok: false, reason: 'failed', detail: 'relay is not on' };
  it.each([
    ['the mode watch', (each: ChannelSettings): ChannelSettings => ({ ...each, mode: 'watch' })],
    ['the mode off', (each: ChannelSettings): ChannelSettings => ({ ...each, mode: 'off' })],
    ['no stored user', (each: ChannelSettings): ChannelSettings => ({ ...each, user: '' })],
  ])(
    'refuses an upload with %s as failed, fetching nothing and calling nothing (R81 as built)',
    async (_name, change) => {
      await setUp(change);
      await upload('s1', 'u1');
      expect(w.frames('s1', 'app_res')).toEqual([REFUSED]);
      expect(control.calls).toEqual([]);
      expect(
        w.logger.entries.filter((each) => each.event === 'cloud.app_upload_s3').map((each) => each.fields['outcome']),
      ).toEqual(['relay-off']);
    },
  );

  it('answers that uploads are not on where the mint pinned no bucket', async () => {
    w.direct = undefined;
    await upload('s1', 'u1');
    expect(w.frames('s1', 'app_res')).toEqual([{ ...REFUSED, detail: 'direct uploads are not on for this server' }]);
  });

  it('reads the mode at each ready: one sent after the mode drops to watch is refused', async () => {
    await upload('s1', 'u1');
    w.settings = { ...(w.settings ?? fail('the world has no settings')), mode: 'watch' };
    await w.clock.advance(2_000);
    await upload('s1', 'u2');
    expect(w.frames('s1', 'app_res')).toEqual([
      { k: 'app_res', rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' },
      { ...REFUSED, rid: 'u2' },
    ]);
  });

  it("answers the upload from the session's queue, and carries its id as attachments with every message that names it", async () => {
    await upload('s1', 'u1');
    expect(w.frames('s1', 'app_res')).toEqual([
      { k: 'app_res', rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' },
    ]);
    await w.act('s1', 7, { a: 'say', channel: CHANNEL, text: 'make it red', to: 'hewo-1', upload: UPLOAD_ID });
    await w.act('s1', 8, { a: 'say', channel: CHANNEL, text: 'now blue', to: 'hewo-1', upload: UPLOAD_ID });
    expect(w.daemon.bodies).toEqual(
      ['make it red', 'now blue'].map((message) => ({
        channel: CHANNEL,
        user: 'local-user',
        message,
        to: 'hewo-1',
        attachments: UPLOAD_ID,
      })),
    );
  });

  it('answers an upload whose session ended to the session that sends its ready again, each answer logged as queued (upload-10mb-failure; R25)', async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const post = control.upload.bind(control);
    control.upload = async (...args) => {
      await held;
      return post(...args);
    };
    await upload('s1', 'u1');
    w.relay.closed('s1');
    release();
    for (let turn = 0; turn < 20; turn += 1) await w.clock.advance(0);
    // The page reconnected as s2 and sends the same ready: answered the same id, with no second fetch or post.
    await upload('s2', 'u1');
    expect(w.logger.entries.filter((each) => each.event === 'cloud.upload_answered')).toEqual([
      {
        level: 'info',
        event: 'cloud.upload_answered',
        fields: { cal: 'cal-s2', uid: 'u1', ok: true, reason: null, queued: true },
      },
    ]);
    expect([w.frames('s1', 'app_res'), w.frames('s2', 'app_res'), control.bytes.length]).toEqual([
      [],
      [{ k: 'app_res', rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' }],
      1,
    ]);
  });

  // The live session drops and reconnects in ordinary use: one may come between the attach and Generate.
  it('carries an upload an earlier session of the same person finished (R82 as amended 2026-12-11)', async () => {
    await upload('s1', 'u1');
    w.relay.closed('s1');
    w.open('s3', { role: 'owner', cal: 'cal-s1' });
    w.relay.heard('s3');
    await w.act('s3', 1, { a: 'say', channel: CHANNEL, text: 'make it red', to: 'hewo-1', upload: UPLOAD_ID });
    expect(w.daemon.bodies).toEqual([
      { channel: CHANNEL, user: 'local-user', message: 'make it red', to: 'hewo-1', attachments: UPLOAD_ID },
    ]);
  });

  const GONE = { k: 'ch_reply', ok: false, why: 'refused', detail: 'upload_gone' };

  it.each([
    [
      'the daemon no longer holds the image',
      { ok: false, detail: 'upload_gone' },
      { why: 'refused', detail: 'upload_gone' },
    ],
    ['the daemon refuses it otherwise', { ok: false, detail: 'status 503' }, { why: 'refused', detail: 'status 503' }],
    ['the daemon cannot be reached', { ok: false, error: new Error('ECONNREFUSED') }, { why: 'failed' }],
    ['its stream ends before it is posted', { ok: true }, { why: 'failed' }],
  ] as const)('answers a say when %s', async (_name, end, reply) => {
    await upload('s1', 'u1');
    await w.act('s1', 7, { a: 'say', channel: CHANNEL, text: 'x', to: 'hewo-1', upload: UPLOAD_ID });
    w.daemon.posts[0]?.onEnd(end);
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply')).toEqual([{ k: 'ch_reply', id: 7, ok: false, ...reply }]);
  });

  // The website waits 10 s for an answer, and the file is copied into the team's space before the message is posted.
  it('answers a say as taken at 7 s while its file is still copied, once: posted after it, or not, which its channel is told and the log', async () => {
    await upload('s1', 'u1');
    await w.act('s1', 6, { a: 'subscribe', channel: CHANNEL, details: false });
    await w.clock.advance(1_000);
    const before = w.frames('s1', 'ch_reply').length;
    const say = { a: 'say', channel: CHANNEL, text: 'x', to: 'hewo-1', upload: UPLOAD_ID } as const;
    await w.act('s1', 7, say);
    await w.act('s1', 8, say);
    await w.clock.advance(6_999);
    expect(w.frames('s1', 'ch_reply').slice(before)).toEqual([]);
    await w.clock.advance(1_001);
    const taken = [7, 8].map((id) => ({ k: 'ch_reply', id, ok: true }));
    expect(w.frames('s1', 'ch_reply').slice(before)).toEqual(taken);
    w.daemon.posts[0]?.onEvent({
      type: 'posted',
      message: message({ channel: CHANNEL }) as never,
      working: ['hewo-1'],
    });
    w.daemon.posts[1]?.onEvent({ type: 'error', reason: 'attachment_failed', detail: `the disk is full ${SECRET}` });
    w.daemon.posts[1]?.onEnd({ ok: true });
    await w.clock.advance(1_000);
    expect(w.frames('s1', 'ch_reply').slice(before)).toEqual(taken);
    expect(w.frames('s1', 'ch_event').map((each) => JSON.parse(String(each['body'])) as unknown)).toEqual([
      { type: 'error', reason: 'attachment_failed', detail: 'your message was not sent: the disk is full [redacted]' },
    ]);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.channel_post_failed')).toEqual([
      {
        level: 'error',
        event: 'cloud.channel_post_failed',
        fields: { action: 'say', error: new Error('a message answered as taken was not sent: attachment_failed') },
      },
    ]);
  });

  it.each([
    ['posted', [], { type: 'posted', message: message({ channel: CHANNEL }) as never, working: ['hewo-1'] }],
    [
      'refused',
      ['a message answered as taken was not sent: attachment_failed'],
      { type: 'error', reason: 'attachment_failed', detail: 'the disk is full' },
    ],
  ] as const)(
    'goes on with a message answered as taken when its session closes, until it is %s; one not yet answered is hung up on',
    async (_name, said, event) => {
      await upload('s1', 'u1');
      const say = { a: 'say', channel: CHANNEL, text: 'x', to: 'hewo-1', upload: UPLOAD_ID } as const;
      await w.act('s1', 7, say);
      await w.clock.advance(7_000);
      await w.act('s1', 8, say);
      w.relay.closed('s1');
      expect(w.daemon.posts.map((post) => post.open)).toEqual([true, false]);
      w.daemon.posts[0]?.onEvent(event);
      expect(w.daemon.posts.map((post) => post.open)).toEqual([false, false]);
      const failed = w.logger.entries.filter((each) => each.event === 'cloud.channel_post_failed');
      expect(failed.map((each) => (each.fields['error'] as Error).message)).toEqual(said);
    },
  );

  it('answers a say its stream refuses before it is posted, and one that says nothing for 10 minutes, once each', async () => {
    await w.act('s1', 7, { a: 'say', channel: CHANNEL, text: 'x', to: 'hewo-1' });
    w.daemon.posts[0]?.onEvent({ type: 'error', reason: 'unknown_handle', detail: 'no agent "hewo-1"' });
    w.daemon.posts[0]?.onEnd({ ok: true });
    await w.clock.advance(1_000);
    await w.act('s1', 9, { a: 'say', channel: CHANNEL, text: 'x', to: 'hewo-1' });
    w.daemon.posts[1]?.onEvent({ type: 'error', reason: 'not_awaiting', detail: 'no question waits' });
    await w.clock.advance(1_000);
    w.relay.heard('s1');
    await w.act('s1', 8, { a: 'say', channel: CHANNEL, text: 'x', to: 'hewo-1' });
    for (let spent = 0; spent < 600_000; spent += 20_000) {
      w.relay.heard('s1');
      await w.clock.advance(20_000);
    }
    expect(w.frames('s1', 'ch_reply')).toEqual([
      { k: 'ch_reply', id: 7, ok: false, why: 'refused', detail: 'unknown_handle' },
      { k: 'ch_reply', id: 9, ok: false, why: 'not_awaiting' },
      { k: 'ch_reply', id: 8, ok: false, why: 'failed' },
    ]);
  });

  // Whether an id is this person's, for this channel and still kept is the daemon's to say (applications R81a): it answers
  // `upload_gone`, as above. An operator never uploads, so one that names an upload is refused here.
  it("refuses an operator's say that names an upload, counted and answered, the daemon never asked", async () => {
    await upload('s1', 'u1');
    w.open('op', { role: 'operator', cal: 'b'.repeat(40) });
    w.relay.heard('op');
    await w.act('op', 7, { a: 'say', channel: CHANNEL, text: 'x', to: 'hewo-1', upload: UPLOAD_ID });
    expect([w.daemon.bodies, w.frames('op', 'ch_reply')]).toEqual([[], [{ ...GONE, id: 7 }]]);
    expect(
      w.logger.entries.filter((each) => each.event === 'cloud.channel_dropped').map((each) => each.fields['reason']),
    ).toEqual(['bad-upload']);
  });

  it('reads a say with an upload of the daemon id form, and drops one of any other form', () => {
    const say = (upload: unknown): unknown =>
      readTabFrame(
        Buffer.from(JSON.stringify({ k: 'ch_action', id: 1, a: 'say', channel: CHANNEL, text: 'x', upload })),
      );
    expect(say(UPLOAD_ID)).toMatchObject({
      ok: true,
      frame: { kind: 'ch_action', id: 1, action: { a: 'say', channel: CHANNEL, text: 'x', upload: UPLOAD_ID } },
    });
    expect(say('X'.repeat(32))).toEqual({ ok: false, why: 'malformed' });
    expect(say(1)).toEqual({ ok: false, why: 'malformed' });
  });
});
