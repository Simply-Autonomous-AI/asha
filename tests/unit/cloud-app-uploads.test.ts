// What an application's image uploaded from the website shares on the host (docs/plans/applications.md, "Uploads from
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
  type UploadsControl,
} from '../../src/daemon/cloud/app-uploads.js';
import { readUpS3 } from '../../src/daemon/cloud/app-uploads-s3.js';
import { readTabFrame } from '../../src/daemon/cloud/relay-frames.js';
import type { AppsResponse } from '../../src/shared/protocol.js';
import { world, type World } from '../helpers/channel-relay-world.js';

const UPLOAD_ID = '0123456789abcdef0123456789abcdef';
const APP = 'image-generation';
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

/** The daemon over loopback: one ready application, and each space and upload it was asked for, with the bytes. */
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

  space(
    channel: string,
    boundMs: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    this.calls.push(`space ${channel} ${String(boundMs)}`);
    return Promise.resolve({ ok: true });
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
  ): Promise<{ readonly ok: true; readonly upload: string } | { readonly ok: false; readonly reason: string }> {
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
    w.relay.frame(sid, { kind: 'up_s3', up: up ?? fail('the ready did not read') });
    for (let turn = 0; turn < 20; turn += 1) await w.clock.advance(0);
  }

  /** The relay with an application and the direct path, its settings changed first by `change`, and two owner sessions. */
  async function setUp(change: (settings: ChannelSettings) => ChannelSettings = (same) => same): Promise<void> {
    w = world();
    control = new FakeControl();
    w.applications = {
      control: {
        apps: (boundMs) => control.apps(boundMs),
        space: (channel, boundMs) => control.space(channel, boundMs),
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

  it("answers the upload from the session's queue, and carries its id as attachments once", async () => {
    await upload('s1', 'u1');
    expect(w.frames('s1', 'app_res')).toEqual([
      { k: 'app_res', rid: 'u1', ok: true, upload: UPLOAD_ID, name: 'mug.png' },
    ]);
    await w.act('s1', 7, { a: 'say', channel: 'chat', text: 'make it red', to: 'hewo-1', upload: UPLOAD_ID });
    await w.act('s1', 8, { a: 'say', channel: 'chat', text: 'again', to: 'hewo-1', upload: UPLOAD_ID });
    expect(w.daemon.bodies).toEqual([
      { channel: 'chat', user: 'local-user', message: 'make it red', to: 'hewo-1', attachments: UPLOAD_ID },
    ]);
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

  it("refuses an unknown id and another session's id as bad frames, counted", async () => {
    await upload('s1', 'u1');
    await w.act('s1', 7, { a: 'say', channel: 'chat', text: 'x', to: 'hewo-1', upload: 'f'.repeat(32) });
    await w.act('s2', 8, { a: 'say', channel: 'chat', text: 'x', to: 'hewo-1', upload: UPLOAD_ID });
    expect(w.daemon.bodies).toEqual([]);
    expect(
      w.logger.entries.filter(
        (each) => each.event === 'cloud.channel_dropped' && each.fields['reason'] === 'bad-upload',
      ),
    ).toHaveLength(2);
  });

  it('reads a say with an upload of the daemon id form, and drops one of any other form', () => {
    const say = (upload: unknown): unknown =>
      readTabFrame(
        Buffer.from(JSON.stringify({ k: 'ch_action', id: 1, a: 'say', channel: 'chat', text: 'x', upload })),
      );
    expect(say(UPLOAD_ID)).toMatchObject({
      ok: true,
      frame: { kind: 'ch_action', id: 1, action: { a: 'say', channel: 'chat', text: 'x', upload: UPLOAD_ID } },
    });
    expect(say('X'.repeat(32))).toEqual({ ok: false, why: 'malformed' });
    expect(say(1)).toEqual({ ok: false, why: 'malformed' });
  });
});
