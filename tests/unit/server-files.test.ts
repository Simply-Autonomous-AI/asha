// The conversation route's validation (docs/plans/archive/agent-files.md R3a, A4; debt D46) and the file space's routes
// (R3a, R7, R12, R12a; A4, A6), against the real server, the real channel state and the real file spaces over a fake
// Docker. The supervisor is a stand-in holding only the methods a test names, each a vi.fn whose whole call list the
// test compares: any other supervisor call fails the route, which the test's exact answer or stream would show. The
// harness's tracer discards its spans (`record: () => undefined`); a conversation's spans are verified by
// tests/unit/channel.test.ts ("Channel spans").

import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import { ContainerRuntimeError } from '../../src/daemon/container-runtime/index.js';
import { FileUserLedger } from '../../src/daemon/channel/index.js';
import { UnknownRecipe } from '../../src/daemon/definitions/index.js';
import { savedFiles as fillOf } from '../../src/daemon/agents/persisted.js';
import { HELD_MS, type HeldUploads } from '../../src/daemon/files/held.js';
import {
  downloadBoundMs,
  type ChannelFileSpaces,
  type DownloadResult,
  type DownloadSink,
} from '../../src/daemon/files/index.js';
import { makeThumbnail } from '../../src/daemon/cloud/thumbnail.js';
import { SavedDownloads } from '../../src/daemon/files/saved.js';
import type { LogFields } from '../../src/daemon/log.js';
import type { DaemonServerProps } from '../../src/daemon/server.js';
import { StateStore, nodeStateFs, type ChannelPointer } from '../../src/daemon/state/index.js';
import { DEFAULT_SPACE_BOUNDS } from '../../src/shared/allowance.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { SseDecoder } from '../../src/shared/sse.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';
import { diskFull, failingErrorRecord, readThenFail } from '../helpers/stream-cut.js';

// The file spaces draw their space labels, upload folders and ids, and returned files' ids from randomBytes (their
// default randomHex, which the harness does not replace). randomBytes is strict here: it gives only the bytes a test
// hands it (drawing()), and fails any call a test did not arrange, so every id and folder is a literal.
vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return {
    ...actual,
    randomBytes: vi.fn(() => {
      throw new Error('randomBytes was called by a test that did not arrange it');
    }),
  };
});

let h: ServerHarness | undefined;
beforeEach(() => {
  vi.mocked(randomBytes).mockReset();
});
afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.useRealTimers();
});

/** Hands randomBytes its next draws, in order, each as its hex. */
function drawing(...draws: string[]): void {
  for (const hex of draws) vi.mocked(randomBytes).mockReturnValueOnce(Buffer.from(hex, 'hex') as never);
}

const post = (body: unknown) =>
  present(h, 'h').request(Routes.conversations, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** A JSON answer whole: its status and its body. */
async function answered(response: Response): Promise<{ status: number; body: unknown }> {
  return { status: response.status, body: await response.json() };
}

describe('a refused conversation leaves no user online (D46, A4)', () => {
  // Validated in order — channel, recipe, to, then message (server.ts handleConversationsRoute) — each refusal names
  // its own field.
  it.each([
    ['an empty message', { channel: 'lab', user: 'alice', message: '' }, 'message must be a non-empty string'],
    ['no message', { channel: 'lab', user: 'alice' }, 'message must be a non-empty string'],
    [
      'an empty recipe',
      { channel: 'lab', user: 'alice', recipe: '', message: 'hi' },
      'recipe must be a non-empty string',
    ],
    ['an empty to', { channel: 'lab', user: 'alice', to: '', message: 'hi' }, 'to must be a non-empty string'],
  ])(
    '%s: 400 naming the field, nothing posted or logged, and channel.users() does not hold the user afterwards',
    async (_label, body, error) => {
      h = await serverHarness({});
      expect(await answered(await post(body))).toEqual({ status: 400, body: { error } });
      expect(h.channels.get('lab').users()).toEqual([]);
      // A 400 is logged by nothing, and Channels.get logs nothing: no channel.posted, no channel.user_online.
      expect(h.logger.entries).toEqual([]);
    },
  );

  it('an issued user-<n> is not spent on a refused body', async () => {
    h = await serverHarness({});
    expect(await answered(await post({ channel: 'lab', message: '' }))).toEqual({
      status: 400,
      body: { error: 'message must be a non-empty string' },
    });
    // The next claim on the channel is still user-1, and it is the first user the channel logs.
    expect(h.channels.get('lab').claimUser().id).toBe('user-1');
    expect(h.logger.entries).toEqual([
      { level: 'info', event: 'channel.user_online', fields: { channel: 'lab', user: 'user-1' } },
    ]);
  });
});

// The s1 review's R1-DESIGN-026 and R1-DESIGN-005, at the control API: no conversation can leave a users.json the next
// start refuses (UserLedgerCorrupt), which would keep the daemon from starting until the file was edited by hand.
describe("a conversation's user cannot write a number users.json could not load back", () => {
  /** A users.json holding `content`, and the server's channels keeping their user numbers in it. */
  async function ledgerHarness(content: string): Promise<string> {
    const file = join(await mkdtemp(join(tmpdir(), 'asha-server-ledger-')), 'users.json');
    await writeFile(file, content);
    h = await serverHarness({}, {}, new FileUserLedger(file));
    return file;
  }

  it('user-9007199254740993, past Number.MAX_SAFE_INTEGER: 400 naming the rule, users.json unchanged', async () => {
    const file = await ledgerHarness('{"lab":1}');
    const response = await post({ channel: 'lab', user: 'user-9007199254740993', message: 'hi' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: '"user-9007199254740993" cannot be a user ID: the number in user-<n> is at most 9007199254740991',
    });
    expect(await readFile(file, 'utf8')).toBe('{"lab":1}');
    expect(present(h, 'h').channels.get('lab').users()).toEqual([]);
    expect(present(h, 'h').logger.entries).toEqual([]);
  });

  it('a channel that has used 9007199254740991, asked to issue a user: 500, the RangeError logged, nothing written', async () => {
    const file = await ledgerHarness('{"lab":9007199254740991}');
    const response = await post({ channel: 'lab', message: 'hi' });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal error; see the daemon log' });
    // The whole log: the one http.handler_failed, at its path, with the RangeError; no user came online.
    expect(present(h, 'h').logger.entries).toEqual([
      {
        level: 'error',
        event: 'http.handler_failed',
        fields: {
          method: 'POST',
          url: '/v1/conversations',
          error: new RangeError(
            'channel "lab" has used user number 9007199254740991, the highest the ledger holds: no new user-<n> can be issued on it',
          ),
        },
      },
    ]);
    expect(await readFile(file, 'utf8')).toBe('{"lab":9007199254740991}');
    expect(present(h, 'h').channels.get('lab').users()).toEqual([]);
  });
});

// ------------------------------------------------------------------ the file routes (R3a, R12, R12a; A4, A6)

const IMAGE = `asha-image-x:${'a'.repeat(64)}`;
/** The lab space's volume and holder, as the harness's homeId and runId name them (R10). */
const VOLUME = 'asha-abcd1234-0123abcd-lab';
const HOLDER = `${VOLUME}-files`;
/** The spaces' labels (16 random bytes each), the upload's folder (8) and id (16), and a returned file's id (16). */
const LAB_LABEL = '1a'.repeat(16);
const FOLDER_HEX = '0123456789abcdef';
const FOLDER = `upload-${FOLDER_HEX}`;
const UPLOAD = 'fedcba98765432100123456789abcdef';
/** The id the space keeps its copy by until the message is posted. */
const PLACED = '00112233445566778899aabbccddeeff';
const FILE_ID = '0f'.repeat(16);
/** The randomBytes sizes of a space's label and of a file's copy into it (its folder, its id), in order; a kept upload's id is LABEL_BYTES' size. */
const LABEL_BYTES = [16];
const PLACED_BYTES = [[8], [16]];
const shaOf = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
/** A space's own record of its creation (files-spaces.test.ts verifies the creation's calls). */
const created = (channel: string, volume: string) => ({
  level: 'info',
  event: 'files.space_created',
  fields: { channel, volume },
});

/** Makes `channel`'s space ready, its label `label`, then forgets the runtime calls its creation made. */
async function spaceReady(channel: string, label: string): Promise<void> {
  drawing(label);
  await present(h, 'h').files.ensure(channel, IMAGE);
  present(h, 'h').runtime.calls.length = 0;
}

/** An upload's body: the manifest line and the files' bytes. */
function uploadBody(files: { name: string; content: Buffer }[]): Buffer {
  return Buffer.concat([
    Buffer.from(
      `${JSON.stringify(files.map((f) => ({ name: f.name, size: f.content.length, sha256: shaOf(f.content) })))}\n`,
    ),
    ...files.map((f) => f.content),
  ]);
}

const upload = (query: string, bytes: Buffer, type = 'application/octet-stream') =>
  present(h, 'h').request(`${Routes.channelFiles}?${query}`, {
    method: 'POST',
    headers: { 'content-type': type },
    body: bytes,
  });

/** The one file `a` (content "a") sent to `channel` by alice, kept as UPLOAD: its 200 answer, checked. */
async function uploadedA(channel = 'lab'): Promise<void> {
  drawing(UPLOAD);
  expect(
    await answered(
      await upload(`channel=${channel}&user=alice`, uploadBody([{ name: 'a', content: Buffer.from('a') }])),
    ),
  ).toEqual({ status: 200, body: { upload: UPLOAD, files: [{ name: 'a', size: 1, sha256: shaOf('a') }] } });
}

/** The runtime calls of one accepted upload into lab's space: its measurement and its copy (R3a). */
const UPLOAD_CALLS = [
  `listSpace ${VOLUME} "" 10000`,
  `copyIn ${HOLDER}`,
  `copyIn ${HOLDER} input ended, end blocks present`,
  `copyIn ${HOLDER} exit 0`,
];

/** Every SSE event of a stream response, parsed. */
async function events(response: Response): Promise<unknown[]> {
  const decoder = new SseDecoder();
  const out: unknown[] = [];
  for (const event of decoder.push(await response.text())) out.push(event);
  return out;
}

/** What a supervisor's OnlineSink is: the server's own closures, the one argument a test cannot know. */
const ONLINE_SINK = {
  phase: expect.any(Function) as unknown,
  announced: expect.any(Function) as unknown,
  resent: expect.any(Function) as unknown,
};

describe('the upload route (R3a, A4; applications R81a)', () => {
  it('keeps the files, whoever is on the channel, making nothing; the conversation naming the upload copies them into the space and delivers them', async () => {
    // The channel's clock, and the file spaces', pinned: the message's `at` is a literal.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-22T12:00:00.000Z') });
    h = await serverHarness({});
    drawing(UPLOAD);
    const response = await upload(
      'channel=lab&user=alice',
      uploadBody([{ name: 'notes.txt', content: Buffer.from('n\n') }]),
    );
    expect(await answered(response)).toEqual({
      status: 200,
      body: { upload: UPLOAD, files: [{ name: 'notes.txt', size: 2, sha256: shaOf('n\n') }] },
    });
    // Nobody was on the channel, and it has no space: none is made for it.
    expect([h.runtime.calls, h.files.exists('lab')]).toEqual([[], false]);
    await spaceReady('lab', LAB_LABEL);
    const path = `/channel/${FOLDER}/notes.txt`;
    const lab = h.channels.get('lab');
    const delivered: unknown[] = [];
    lab.join('hewo', { deliver: (d) => delivered.push(d.message), deliveryTimeoutMs: 60_000 });
    drawing(FOLDER_HEX, PLACED);
    const conversation = await post({
      channel: 'lab',
      user: 'alice',
      message: 'see /Users/x/notes.txt',
      attachments: UPLOAD,
    });
    expect(conversation.status).toBe(200);
    // The message's id is the channel's first newId, the harness's count 1 (its span ids count after it).
    const message = {
      id: 'id1',
      channel: 'lab',
      conversation: 'id1',
      user: 'alice',
      from: 'alice',
      to: null,
      kind: 'input',
      text: 'see /Users/x/notes.txt',
      at: '2026-10-22T12:00:00.000Z',
      attachments: [{ path, size: 2, sha256: shaOf('n\n') }],
    };
    // Its stream up to posted is posted alone: hewo-1 holds the delivery, unacknowledged.
    expect(await readUntil(conversation, 'posted')).toEqual([{ type: 'posted', message, working: ['hewo-1'] }]);
    expect(delivered).toEqual([message]);
    // What the copy wrote, and where: the attachment's folder and file, the agents' 1000:1000, the file 0644.
    expect([...present(h.runtime.volumes.get(VOLUME), 'the lab volume').entries]).toEqual([
      [FOLDER, { type: 'dir', owner: '1000:1000' }],
      [`${FOLDER}/notes.txt`, { type: 'file', content: Buffer.from('n\n'), owner: '1000:1000', mode: 0o644 }],
    ]);
    // It goes with that one message: the kept copy is gone.
    await h.logged('files.held_removed');
    expect(await h.uploads.find('lab', 'alice', UPLOAD)).toBeUndefined();
    // Beside the test's own hang-up, which the log may hold before the removal or after it.
    const logged = h.logger.entries.filter((entry) => entry.event !== 'conversation.closed');
    expect(logged.map((entry) => [entry.event, entry.fields['why']])).toEqual([
      ['files.held', undefined],
      ['files.space_created', undefined],
      ['channel.joined', undefined],
      ['channel.user_online', undefined],
      ['channel.posted', undefined],
      ['files.attached', undefined],
      ['conversation.started', undefined],
      ['files.held_removed', 'sent'],
    ]);
    // The copy's measurement and its one copy, and nothing after: a used copy is kept, never rolled back.
    expect(h.runtime.calls).toEqual(UPLOAD_CALLS);
    expect(vi.mocked(randomBytes).mock.calls).toEqual([LABEL_BYTES, LABEL_BYTES, ...PLACED_BYTES]);
  });

  it.each([
    ['an unknown upload id', 'f'.repeat(32), 'alice', 'lab'],
    ["another channel's id", UPLOAD, 'alice', 'other'],
    ["another person's id", UPLOAD, 'bea', 'lab'],
  ])(
    'a conversation naming %s is refused 400 upload_gone, nothing posted or copied, the upload as it was, and channel.users() does not hold its user',
    async (_label, id, user, channel) => {
      h = await serverHarness({});
      await spaceReady(channel, LAB_LABEL);
      await uploadedA();
      h.logger.entries.length = 0;
      expect(await answered(await post({ channel, user, message: 'hi', attachments: id }))).toEqual({
        status: 400,
        body: {
          error: `attachments ${id} is no file this server keeps of yours for channel ${channel}`,
          reason: 'upload_gone',
        },
      });
      expect([h.channels.get(channel).users(), h.logger.entries, h.runtime.calls]).toEqual([[], [], []]);
      expect((await h.uploads.find('lab', 'alice', UPLOAD))?.id).toBe(UPLOAD);
    },
  );

  it('a conversation naming a valid upload and an unknown recipe fails its stream, nothing copied, and the upload goes', async () => {
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>(() => Promise.reject(new UnknownRecipe('nope')));
    h = await serverHarness({ ensureOnline });
    await uploadedA();
    const response = await post({ channel: 'lab', user: 'alice', recipe: 'nope', message: 'hi', attachments: UPLOAD });
    expect(await events(response)).toEqual([
      { type: 'error', reason: 'unknown_recipe', detail: 'no recipe named "nope" (no recipes/nope.json)' },
    ]);
    expect(ensureOnline.mock.calls).toEqual([['nope', h.channels.get('lab'), ONLINE_SINK, {}]]);
    expect((await h.logged('files.held_removed')).fields).toEqual({
      channel: 'lab',
      files: 1,
      bytes: 1,
      why: 'refused',
    });
    expect([h.runtime.calls, h.channels.get('lab').users()]).toEqual([[], []]);
  });

  it("with nobody on the channel the message is refused in words, and on an application's the file waits for the next one", async () => {
    h = await serverHarness({});
    await uploadedA('app-x');
    const say = async () =>
      events(await post({ channel: 'app-x', user: 'alice', message: 'make it red', attachments: UPLOAD }));
    const nobody = {
      type: 'error',
      reason: 'attachment_failed',
      detail: 'nobody is on channel app-x to read the file: start an agent or a team there, then send it again',
    };
    expect([await say(), await say()]).toEqual([[nobody], [nobody]]);
    expect(h.channels.get('app-x').users()).toEqual([]);
    expect((await h.uploads.find('app-x', 'alice', UPLOAD))?.sent).toBe(false);
    expect(h.logger.entries.filter((entry) => entry.level !== 'info')).toEqual(
      Array.from({ length: 2 }, () => ({
        level: 'warn',
        event: 'conversation.attachment_failed',
        fields: { channel: 'app-x', why: nobody.detail },
      })),
    );
  });

  it('nor is one left to a space its agents have left: refused in the same words', async () => {
    h = await serverHarness({});
    await uploadedA('app-x');
    await spaceReady('app-x', LAB_LABEL);
    expect(
      await events(await post({ channel: 'app-x', user: 'alice', message: 'make it red', attachments: UPLOAD })),
    ).toMatchObject([{ type: 'error', reason: 'attachment_failed' }]);
    expect(h.runtime.calls).toEqual([]);
  });

  // The relay gives up on a request with no head within 10 s, and a large file takes longer than that to copy.
  it('answers its head at once, before the file is copied; hung up on meanwhile, nothing is posted and the copy goes', async () => {
    h = await serverHarness({}, { heartbeatMs: 60_000 });
    await uploadedA('app-x');
    await spaceReady('app-x', LAB_LABEL);
    const channel = h.channels.get('app-x');
    channel.join('hewo', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    const posted = vi.spyOn(channel, 'postToConversation');
    const copied = Promise.withResolvers<undefined>();
    const copying = Promise.withResolvers<undefined>();
    h.runtime.onCopyIn = async () => {
      copying.resolve(undefined);
      await copied.promise;
      return undefined;
    };
    drawing(FOLDER_HEX, PLACED);
    const response = await post({ channel: 'app-x', user: 'alice', message: 'make it red', attachments: UPLOAD });
    expect(response.status).toBe(200);
    await copying.promise;
    await response.body?.cancel();
    await vi.waitFor(() => {
      expect(h?.activity).toEqual({ begun: 2, ended: 2 });
    });
    copied.resolve(undefined);
    await h.logged('files.upload_rolled_back');
    expect(posted.mock.calls).toEqual([]);
    expect((await h.uploads.find('app-x', 'alice', UPLOAD))?.sent).toBe(false);
  });

  it('a copy that throws refuses the message in words, logged with its error', async () => {
    h = await serverHarness({});
    await uploadedA();
    await spaceReady('lab', LAB_LABEL);
    h.channels.get('lab').join('hewo', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    const error = new Error('spawn docker ENOENT');
    vi.spyOn(h.files, 'upload').mockRejectedValue(error);
    expect(await events(await post({ channel: 'lab', user: 'alice', message: 'hi', attachments: UPLOAD }))).toEqual([
      {
        type: 'error',
        reason: 'attachment_failed',
        detail:
          "a could not be given to the team: copy_failed; the server's log says why. Send it again, or attach it again",
      },
    ]);
    expect(h.logger.entries).toContainEqual({
      level: 'error',
      event: 'conversation.attachment_failed',
      fields: { channel: 'lab', error },
    });
    expect((await h.logged('files.held_removed')).fields['why']).toBe('refused');
  });

  // The website's page shows these words: a read error names the kept file's place on this computer.
  it('a kept file that cannot be read refuses the message by its name, its path in the log alone', async () => {
    h = await serverHarness({});
    await uploadedA();
    await spaceReady('lab', LAB_LABEL);
    h.channels.get('lab').join('hewo', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    const path = join(h.uploadsDir, 'lab', UPLOAD, '0');
    await rm(path);
    drawing(FOLDER_HEX, PLACED);
    expect(await events(await post({ channel: 'lab', user: 'alice', message: 'hi', attachments: UPLOAD }))).toEqual([
      {
        type: 'error',
        reason: 'attachment_failed',
        detail:
          "a could not be given to the team: body_short; the server's log says why. Send it again, or attach it again",
      },
    ]);
    const refused = h.logger.entries.find((entry) => entry.event === 'files.refused');
    expect((refused?.fields['error'] as Error).message).toContain(path);
  });

  it("a space that refuses the copy refuses the message in its words, nothing posted; an application's file stays, and goes with the next", async () => {
    h = await serverHarness({});
    await uploadedA('app-x');
    await spaceReady('app-x', LAB_LABEL);
    h.channels.get('app-x').join('hewo', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    h.runtime.diskFreeBytes = 1_000;
    const message = { channel: 'app-x', user: 'alice', message: 'make it red', attachments: UPLOAD };
    expect(await events(await post(message))).toEqual([
      {
        type: 'error',
        reason: 'attachment_failed',
        detail:
          "a could not be given to the team: asha's VM disk has 0.00 GB free, and taking this 0.00 GB upload needs 1.07 GB: free some space in it and try again",
      },
    ]);
    h.runtime.diskFreeBytes = 100_000_000_000;
    drawing(FOLDER_HEX, PLACED);
    const posted = await readUntil(await post(message), 'posted');
    expect(posted).toMatchObject([
      { type: 'posted', message: { attachments: [{ path: `/channel/${FOLDER}/a`, size: 1, sha256: shaOf('a') }] } },
    ]);
    // Nor does the copy that was refused keep it past its day.
    await vi.waitFor(async () => {
      expect((await h?.uploads.find('app-x', 'alice', UPLOAD))?.sent).toBe(true);
    });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + HELD_MS + 1 });
    drawing('e'.repeat(32));
    await upload('channel=lab&user=alice', uploadBody([{ name: 'b', content: Buffer.from('b') }]));
    expect((await h.logged('files.held_removed')).fields).toEqual({
      channel: 'app-x',
      files: 1,
      bytes: 1,
      why: 'expired',
    });
  });

  it("on an application's channel one upload goes with every message that names it, each copied in anew (applications R82)", async () => {
    h = await serverHarness({});
    await uploadedA('app-x');
    await spaceReady('app-x', LAB_LABEL);
    h.channels.get('app-x').join('hewo', { deliver: () => undefined, deliveryTimeoutMs: 60_000 });
    const paths: unknown[] = [];
    for (const [n, text] of ['make it red', 'now blue'].entries()) {
      drawing(String(n).repeat(16), String(n).repeat(32));
      const [posted] = (await readUntil(
        await post({ channel: 'app-x', user: 'alice', message: text, attachments: UPLOAD }),
        'posted',
      )) as { readonly message: { readonly attachments: readonly { readonly path: string }[] } }[];
      paths.push(posted?.message.attachments.map((each) => each.path));
    }
    expect(paths).toEqual([[`/channel/upload-${'0'.repeat(16)}/a`], [`/channel/upload-${'1'.repeat(16)}/a`]]);
    await vi.waitFor(async () => {
      expect((await h?.uploads.find('app-x', 'alice', UPLOAD))?.sent).toBe(true);
    });
  });

  it.each([
    [
      'a bad channel',
      'channel=Lab&user=alice',
      'application/octet-stream',
      { error: 'channel must be a channel name (/^[a-z][a-z0-9-]{0,31}$/)' },
    ],
    [
      'a bad user',
      'channel=lab&user=user-x-1',
      'application/octet-stream',
      { error: 'user: only an issued ID (user-<n>) may end in -<number>' },
    ],
    ['JSON', 'channel=lab&user=alice', 'application/json', { error: 'an upload is sent as application/octet-stream' }],
  ] as const)('%s: %s is refused 400 with its own error, nothing kept or logged', async (_label, query, type, body) => {
    h = await serverHarness({});
    const response = await upload(query, uploadBody([{ name: 'a', content: Buffer.from('a') }]), type);
    expect(await answered(response)).toEqual({ status: 400, body });
    expect([h.runtime.calls, h.logger.entries, vi.mocked(randomBytes).mock.calls]).toEqual([[], [], []]);
  });
});

describe('the space route (R3a, R7; A4)', () => {
  it('streams the phases, then space_ready with the usage and cloudAgents', async () => {
    const prepareSpace = vi.fn<AgentSupervisor['prepareSpace']>((_channel, recipe, sink) => {
      sink.phase('container_runtime', 'ready');
      sink.phase('image', `asha-image-x ${recipe ?? '?'}`);
      return Promise.resolve({ bytes: 12, entries: 3, cloudAgents: [], bounds: DEFAULT_SPACE_BOUNDS });
    });
    h = await serverHarness({ prepareSpace });
    const response = await h.request(Routes.channelSpace, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'lab', recipe: 'r' }),
    });
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(await events(response)).toEqual([
      { type: 'phase', phase: 'container_runtime', detail: 'ready' },
      { type: 'phase', phase: 'image', detail: 'asha-image-x r' },
      {
        type: 'space_ready',
        channel: 'lab',
        bytes: 12,
        entries: 3,
        cloudAgents: [],
        bounds: { bytes: 256_000_000, entries: 1_000, fileBytes: 25_000_000, returnMs: 20_000 },
      },
    ]);
    expect(prepareSpace.mock.calls).toEqual([
      [h.channels.get('lab'), 'r', { phase: expect.any(Function) as unknown }, {}],
    ]);
    expect(h.logger.entries).toEqual([]);
  });

  // The short review's R1-SEM-002, its route half: the space before a message's own launch hands its rungs on as sent.
  it('hands the rungs of a space with a recipe to prepareSpace (model-ladder R9)', async () => {
    const prepareSpace = vi.fn<AgentSupervisor['prepareSpace']>(() =>
      Promise.resolve({ bytes: 0, entries: 0, cloudAgents: [], bounds: DEFAULT_SPACE_BOUNDS }),
    );
    h = await serverHarness({ prepareSpace });
    const response = await h.request(Routes.channelSpace, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'lab', recipe: 'r', rungs: { coding: 'mid-model' } }),
    });
    expect(await events(response)).toEqual([
      { type: 'space_ready', channel: 'lab', bytes: 0, entries: 0, cloudAgents: [], bounds: DEFAULT_SPACE_BOUNDS },
    ]);
    expect(prepareSpace.mock.calls).toEqual([
      [h.channels.get('lab'), 'r', { phase: expect.any(Function) as unknown }, { coding: 'mid-model' }],
    ]);
  });

  it.each([
    ['with a recipe', { recipe: 'r' }, 'r', 'r'],
    ['with no recipe', {}, undefined, null],
  ])(
    "ends with the failure's error event when the space cannot be made ready (%s), logged files.space_failed at error",
    async (_label, extra, recipe, logged) => {
      const failure = new ContainerRuntimeError('colima is not running');
      const prepareSpace = vi.fn<AgentSupervisor['prepareSpace']>(() => Promise.reject(failure));
      h = await serverHarness({ prepareSpace });
      const response = await h.request(Routes.channelSpace, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ channel: 'lab', ...extra }),
      });
      expect(await events(response)).toEqual([
        { type: 'error', reason: 'container_runtime', detail: 'colima is not running' },
      ]);
      expect(prepareSpace.mock.calls).toEqual([
        [h.channels.get('lab'), recipe, { phase: expect.any(Function) as unknown }, {}],
      ]);
      expect(h.logger.entries).toEqual([
        {
          level: 'error',
          event: 'files.space_failed',
          fields: { channel: 'lab', recipe: logged, reason: 'container_runtime', error: failure },
        },
      ]);
    },
  );

  it('a failure its catch cannot report (files.space_failed not written): logged http.handler_failed, and the stream cut after its phase, never ended as if whole', async () => {
    const failure = new ContainerRuntimeError('colima is not running');
    const preparing = Promise.withResolvers<Awaited<ReturnType<AgentSupervisor['prepareSpace']>>>();
    const prepareSpace = vi.fn<AgentSupervisor['prepareSpace']>((_channel, _recipe, sink) => {
      sink.phase('container_runtime', 'starting');
      return preparing.promise;
    });
    h = await serverHarness({ prepareSpace });
    const full = diskFull();
    const error = failingErrorRecord(h.logger, 'files.space_failed', full);
    const response = await h.request(Routes.channelSpace, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'lab', recipe: 'r' }),
    });
    expect(
      await readThenFail(response, () => {
        preparing.reject(failure);
      }),
    ).toEqual({
      first: 'event: phase\ndata: {"type":"phase","phase":"container_runtime","detail":"starting"}\n\n',
      then: { cut: 'TypeError: terminated (UND_ERR_SOCKET: other side closed)' },
    });
    expect(prepareSpace.mock.calls).toEqual([
      [h.channels.get('lab'), 'r', { phase: expect.any(Function) as unknown }, {}],
    ]);
    expect(error.mock.calls).toEqual([
      ['files.space_failed', { channel: 'lab', recipe: 'r', reason: 'container_runtime', error: failure }],
      ['http.handler_failed', { method: 'POST', url: Routes.channelSpace, error: full }],
    ]);
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'http.handler_failed',
        fields: { method: 'POST', url: Routes.channelSpace, error: full },
      },
    ]);
  });
});

/** A body read until it ends or is cut: the bytes that came, and the error its read rejected with, if it was cut. */
async function readToCut(response: Response): Promise<{ bytes: Buffer; cut: unknown }> {
  // Typed on the body's bytes, as readUntil's is.
  const reader = (present(response.body, 'response.body') as ReadableStream<Uint8Array>).getReader();
  const parts: Buffer[] = [];
  for (;;) {
    const read = await reader.read().then(
      (r) => ({ r }),
      (error: unknown) => ({ error }),
    );
    if ('error' in read) return { bytes: Buffer.concat(parts), cut: read.error };
    if (read.r.done) return { bytes: Buffer.concat(parts), cut: undefined };
    parts.push(Buffer.from(read.r.value));
  }
}

describe('the download route (R12a, A6)', () => {
  /** A download's copy of out.txt out of lab's space (R12a: the file copied out again, as the return did). */
  const OUT_COPY = `copyOut ${HOLDER} /channel/out.txt`;
  /** The return's record of out.txt. */
  const RETURNED = {
    level: 'info',
    event: 'files.returned',
    fields: {
      user: 'alice',
      channel: 'lab',
      handle: 'hewo-1',
      name: 'out.txt',
      size: 11,
      sha256: shaOf('the result\n'),
    },
  };

  /** lab's space holding out.txt ("the result\n"), returned by hewo-1 under FILE_ID: the returned file. */
  async function returned(overrides: Parameters<typeof serverHarness>[1] = {}) {
    h = await serverHarness({}, overrides);
    await spaceReady('lab', LAB_LABEL);
    present(h.runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', {
      type: 'file',
      content: Buffer.from('the result\n'),
      owner: '1000:1000',
      mode: 0o644,
    });
    drawing(FILE_ID);
    const result = await h.files.returnFiles({
      channel: 'lab',
      conversation: 'c',
      user: 'alice',
      handle: 'hewo-1',
      paths: ['/channel/out.txt'],
    });
    expect(result).toEqual({
      ok: true,
      files: [{ id: FILE_ID, name: 'out.txt', size: 11, sha256: shaOf('the result\n') }],
    });
    // The return's own copy out of the space (R12), and its records; then its calls are forgotten, so each test's
    // runtime calls are its download's own.
    expect(h.runtime.calls).toEqual([OUT_COPY]);
    expect(h.logger.entries).toEqual([created('lab', VOLUME), RETURNED]);
    h.runtime.calls.length = 0;
  }

  it('streams the bytes with their length', async () => {
    await returned();
    const response = await present(h, 'h').request(`${Routes.channelFiles}/${FILE_ID}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('11');
    expect(await response.text()).toBe('the result\n');
    // Copied out once, again; a download that succeeds logs nothing.
    expect(present(h, 'h').runtime.calls).toEqual([OUT_COPY]);
    expect(present(h, 'h').logger.entries).toEqual([created('lab', VOLUME), RETURNED]);
  });

  it('a file whose size changed since the reply is refused at its entry, before any byte is sent: 409 file_refused, logged files.refused', async () => {
    await returned();
    present(present(h, 'h').runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', {
      type: 'file',
      content: Buffer.from('the result, longer\n'),
      owner: '1000:1000',
      mode: 0o644,
    });
    const response = await present(h, 'h').request(`${Routes.channelFiles}/${FILE_ID}`);
    const rule = 'out.txt: the file changed since the reply: 19 bytes, not 11';
    // The JSON refusal alone: no download's headers, and no byte of the file.
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await answered(response)).toEqual({ status: 409, body: { error: rule, reason: 'file_refused' } });
    expect(present(h, 'h').runtime.calls).toEqual([OUT_COPY]);
    expect(present(h, 'h').logger.entries).toEqual([
      created('lab', VOLUME),
      RETURNED,
      {
        level: 'error',
        event: 'files.refused',
        fields: { channel: 'lab', reason: 'download_refused', name: 'out.txt', error: new Error(rule) },
      },
    ]);
  });

  it('a file changed since the reply ends one byte short: the reader sees a body cut before its length', async () => {
    await returned();
    present(present(h, 'h').runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', {
      type: 'file',
      content: Buffer.from('THE RESULT\n'),
      owner: '1000:1000',
      mode: 0o644,
    });
    const response = await present(h, 'h').request(`${Routes.channelFiles}/${FILE_ID}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('11');
    // Every byte but the last, then the connection cut: undici rejects the read "terminated" (as cli-files.test.ts's
    // short download shows the CLI reporting it), its cause the socket the daemon closed (undici 6.21.1, bundled with
    // Node 22.13.1, run 2026-10-22).
    const { bytes, cut } = await readToCut(response);
    expect(bytes).toEqual(Buffer.from('THE RESULT'));
    expect(cut).toBeInstanceOf(TypeError);
    expect({ message: (cut as Error).message, cause: ((cut as Error).cause as Error).message }).toEqual({
      message: 'terminated',
      cause: 'other side closed',
    });
    expect(present(h, 'h').runtime.calls).toEqual([OUT_COPY]);
    // R12a: the refusal logged files.refused, naming the file and why; no handler failed (a crash after the headers
    // would cut the body too, but log http.handler_failed).
    expect(present(h, 'h').logger.entries).toEqual([
      created('lab', VOLUME),
      RETURNED,
      {
        level: 'error',
        event: 'files.refused',
        fields: {
          channel: 'lab',
          reason: 'download_refused',
          name: 'out.txt',
          error: new Error(`the file changed since the reply: 11 bytes, sha256 ${shaOf('THE RESULT\n')}`),
        },
      },
    ]);
  });

  // The stage run stg-mxir4fwr-328da7 (2026-12-11) logged a returned picture's download as an error though nothing
  // failed: the daemon's own thumbnail check reads a picture's first bytes over this route, and hangs up.
  it('a reader that takes the first bytes and hangs up, as the thumbnail check does, is logged files.download_ended at info, no error', async () => {
    await returned();
    const server = present(h, 'h');
    // Larger than the sockets between them hold, so the route is still sending when the reader hangs up.
    const picture = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(16_000_000),
    ]);
    present(server.runtime.volumes.get(VOLUME), 'the lab volume').entries.set('big.png', {
      type: 'file',
      content: picture,
      owner: '1000:1000',
      mode: 0o644,
    });
    const id = 'b'.repeat(32);
    drawing(id);
    await server.files.returnFiles({
      channel: 'lab',
      conversation: 'c',
      user: 'alice',
      handle: 'hewo-1',
      paths: ['/channel/big.png'],
    });
    const before = server.logger.entries.length;
    const thumbnails = new RecordingLogger();
    const made = await makeThumbnail(
      {
        // No image: the check of the first bytes is the only read.
        image: () => Promise.resolve(null),
        runner: { run: () => Promise.reject(new Error('no container is started here')) },
        logger: thumbnails,
        name: () => 'unused',
      },
      {
        id,
        type: 'image/png',
        size: picture.length,
        open: async function* () {
          const response = await server.request(`${Routes.channelFiles}/${id}`);
          yield* present(response.body, 'the body') as unknown as AsyncIterable<Uint8Array>;
        },
      },
    );
    // The check passed: it went on to the image, so it read a PNG's signature.
    expect(made).toEqual({ kind: 'none', code: 'unavailable' });
    // How much the sockets took before the hang-up is the machine's: more than the signature, less than the file.
    const { sent, ...ended } = (await server.logged('files.download_ended')).fields;
    expect(ended).toEqual({ channel: 'lab', name: 'big.png', size: picture.length });
    expect(sent).toBeGreaterThanOrEqual(12);
    expect(sent).toBeLessThan(picture.length);
    expect(server.logger.entries.slice(before).map(({ level, event }) => [level, event])).toEqual([
      ['info', 'files.download_ended'],
    ]);
  });

  // image-generation R39 (the short review of 2026-12-06, R1-COVERAGE-001): the saved files of a channel with no space
  // are asked only when the spaces answer `unknown` — once, with the id — never after a refusal, and what they stream
  // is the answer.
  describe("the saved files' download behind the spaces'", () => {
    /** A recording stand-in for the saved files: each id asked, and what it answers (bytes it streams, or why not). */
    function savedStub(answer: 'unknown' | Buffer) {
      const asked: string[] = [];
      const savedFiles = {
        download: async (id: string, sink: DownloadSink): Promise<DownloadResult> => {
          asked.push(id);
          if (answer === 'unknown') return { ok: false, reason: 'unknown', rule: `no returned file ${id}` };
          sink.begin({ name: 'b1.png', size: answer.length });
          await sink.write(answer);
          return { ok: true };
        },
        delete: () => Promise.reject(new Error('no delete is asked here')),
        recordLive: () => Promise.reject(new Error('no delete is asked here')),
        knows: (id: string) => {
          asked.push(`knows ${id}`);
          return Promise.resolve(answer !== 'unknown');
        },
      };
      return { asked, savedFiles };
    }

    it('an id no space knows is asked of the saved files once, with the id: their unknown answers 404 not_found', async () => {
      const stub = savedStub('unknown');
      await returned({ savedFiles: stub.savedFiles });
      const id = '0'.repeat(32);
      const response = await present(h, 'h').request(`${Routes.channelFiles}/${id}`);
      expect(await answered(response)).toEqual({
        status: 404,
        body: { error: `no returned file ${id}`, reason: 'not_found' },
      });
      expect([stub.asked, present(h, 'h').runtime.calls]).toEqual([[id], []]);
    });

    it('an id the saved files hold answers 200 with exactly their bytes and length', async () => {
      const bytes = Buffer.from('a saved picture');
      const stub = savedStub(bytes);
      await returned({ savedFiles: stub.savedFiles });
      const id = '1'.repeat(32);
      const response = await present(h, 'h').request(`${Routes.channelFiles}/${id}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe(String(bytes.length));
      expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
      expect(stub.asked).toEqual([id]);
    });

    it("a space's refusal is the answer: the saved files are never asked", async () => {
      const stub = savedStub(Buffer.from('never sent'));
      await returned({ savedFiles: stub.savedFiles });
      present(present(h, 'h').runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', {
        type: 'file',
        content: Buffer.from('the result, longer\n'),
        owner: '1000:1000',
        mode: 0o644,
      });
      const response = await present(h, 'h').request(`${Routes.channelFiles}/${FILE_ID}`);
      expect(await answered(response)).toEqual({
        status: 409,
        body: { error: 'out.txt: the file changed since the reply: 19 bytes, not 11', reason: 'file_refused' },
      });
      expect(stub.asked).toEqual([]);
    });
  });

  it('answers 404 for a random id, copying nothing and logging nothing', async () => {
    await returned();
    const response = await present(h, 'h').request(`${Routes.channelFiles}/${'0'.repeat(32)}`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: `no returned file ${'0'.repeat(32)}`, reason: 'not_found' });
    expect(present(h, 'h').runtime.calls).toEqual([]);
    expect(present(h, 'h').logger.entries).toEqual([created('lab', VOLUME), RETURNED]);
  });

  // files-tab-redesign R4, Q8: the cloud's list asks whether the daemon still holds a returned file, reading no byte.
  describe('HEAD of a returned file', () => {
    const head = (id: string) => present(h, 'h').request(`${Routes.channelFiles}/${id}`, { method: 'HEAD' });

    it("answers 200 for a space's file with no body, copying nothing and logging nothing", async () => {
      await returned();
      const response = await head(FILE_ID);
      expect([response.status, response.headers.get('cache-control'), await response.text()]).toEqual([
        200,
        'no-store',
        '',
      ]);
      expect(present(h, 'h').runtime.calls).toEqual([]);
      expect(present(h, 'h').logger.entries).toEqual([created('lab', VOLUME), RETURNED]);
    });

    it('answers 404 for an id neither a space nor the saved files hold, asking the saved files once', async () => {
      const stub = { asked: [] as string[] };
      await returned({
        savedFiles: {
          download: () => Promise.reject(new Error('no download is asked here')),
          delete: () => Promise.reject(new Error('no delete is asked here')),
          recordLive: () => Promise.reject(new Error('no delete is asked here')),
          knows: (id) => {
            stub.asked.push(id);
            return Promise.resolve(false);
          },
        },
      });
      const id = '0'.repeat(32);
      const response = await head(id);
      expect([response.status, response.headers.get('cache-control'), await response.text()]).toEqual([
        404,
        'no-store',
        '',
      ]);
      expect(stub.asked).toEqual([id]);
      expect(present(h, 'h').runtime.calls).toEqual([]);
      expect(present(h, 'h').logger.entries).toEqual([created('lab', VOLUME), RETURNED]);
    });

    it('answers 200 for an id only the saved files hold, and 404 for one they do not, asking them each once', async () => {
      const asked: string[] = [];
      await returned({
        savedFiles: {
          download: () => Promise.reject(new Error('no download is asked here')),
          delete: () => Promise.reject(new Error('no delete is asked here')),
          recordLive: () => Promise.reject(new Error('no delete is asked here')),
          knows: (id) => {
            asked.push(id);
            return Promise.resolve(id === '1'.repeat(32));
          },
        },
      });
      const answered = async (id: string) => {
        const response = await head(id);
        return [response.status, response.headers.get('cache-control'), await response.text()];
      };
      expect([await answered('1'.repeat(32)), await answered('2'.repeat(32))]).toEqual([
        [200, 'no-store', ''],
        [404, 'no-store', ''],
      ]);
      expect(asked).toEqual(['1'.repeat(32), '2'.repeat(32)]);
      expect(present(h, 'h').runtime.calls).toEqual([]);
      expect(present(h, 'h').logger.entries).toEqual([created('lab', VOLUME), RETURNED]);
    });

    it('answers 500 when the saved files cannot say, never 404: a list must not take it for gone (review C4)', async () => {
      const failure = new Error('the saved files of aaa did not read');
      await returned({
        savedFiles: {
          download: () => Promise.reject(new Error('no download is asked here')),
          delete: () => Promise.reject(new Error('no delete is asked here')),
          recordLive: () => Promise.reject(new Error('no delete is asked here')),
          knows: () => Promise.reject(failure),
        },
      });
      const response = await head('3'.repeat(32));
      expect(response.status).toBe(500);
      expect(present(h, 'h').runtime.calls).toEqual([]);
      expect(present(h, 'h').logger.entries.slice(2)).toEqual([
        {
          level: 'error',
          event: 'http.handler_failed',
          fields: { method: 'HEAD', url: `${Routes.channelFiles}/${'3'.repeat(32)}`, error: failure },
        },
      ]);
    });
  });
});

describe('the delete route (docs/plans/archive/files-delete-rename.md R14, R17, R18, R20; A8)', () => {
  const RESULT_SHA = shaOf('the result\n');
  /** A recording stand-in for the saved files: each delete asked and each live delete recorded. */
  function savedStub(
    answer: 'unknown' | 'saved' = 'unknown',
    recordLive: () => Promise<boolean> = () => Promise.resolve(true),
  ) {
    const deletes: string[] = [];
    const live: unknown[] = [];
    const savedFiles = {
      download: (id: string): Promise<DownloadResult> =>
        Promise.resolve({ ok: false, reason: 'unknown', rule: `no returned file ${id}` }),
      delete: (id: string) => {
        deletes.push(id);
        return Promise.resolve(
          answer === 'unknown'
            ? ({ ok: false, reason: 'unknown', rule: `no returned file ${id}` } as const)
            : ({
                ok: true,
                channel: 'lab',
                ids: [id],
                path: 'b1.png',
                size: 3,
                sha256: RESULT_SHA,
                bytes: 'saved',
              } as const),
        );
      },
      recordLive: (deleted: unknown, persisting: boolean) => {
        live.push([deleted, persisting]);
        return recordLive();
      },
      knows: () => Promise.reject(new Error('no HEAD is asked here')),
    };
    return { deletes, live, savedFiles };
  }
  const remove = (id: string) => present(h, 'h').request(`${Routes.channelFiles}/${id}`, { method: 'DELETE' });

  /** lab's space holding out.txt, returned as FILE_ID; `persists` whether lab's team persists its files. */
  async function returned(stub: { readonly savedFiles: DaemonServerProps['savedFiles'] }, persists = true) {
    const checkpoints: string[] = [];
    // R18: the channel whose persisted channel is asked for a checkpoint after a live delete.
    const checkpointChannel = (name: string): boolean => {
      checkpoints.push(name);
      return persists;
    };
    const persistsFiles = (name: string): boolean => name === 'lab' && persists;
    h = await serverHarness({ checkpointChannel, persistsFiles }, { savedFiles: stub.savedFiles });
    await spaceReady('lab', LAB_LABEL);
    present(h.runtime.volumes.get(VOLUME), 'the lab volume').entries.set('out.txt', {
      type: 'file',
      content: Buffer.from('the result\n'),
      owner: '1000:1000',
      mode: 0o644,
    });
    drawing(FILE_ID);
    await h.files.returnFiles({
      channel: 'lab',
      conversation: 'c',
      user: 'alice',
      handle: 'hewo-1',
      paths: ['/channel/out.txt'],
    });
    h.runtime.calls.length = 0;
    return checkpoints;
  }

  it('deletes a live file: 200 with its ids and removed, the live delete recorded and a checkpoint asked; then GET and a second DELETE answer 404', async () => {
    const stub = savedStub();
    const checkpoints = await returned(stub);
    expect(await answered(await remove(FILE_ID))).toEqual({
      status: 200,
      body: { deleted: [FILE_ID], bytes: 'removed' },
    });
    expect(present(h, 'h').runtime.calls).toEqual([`listSpace ${VOLUME} "" 10000`, `removeFiles ${VOLUME} out.txt`]);
    expect(stub.live).toEqual([
      [{ channel: 'lab', ids: [FILE_ID], path: 'out.txt', size: 11, sha256: RESULT_SHA }, true],
    ]);
    expect(checkpoints).toEqual(['lab']);
    expect(await answered(await present(h, 'h').request(`${Routes.channelFiles}/${FILE_ID}`))).toEqual({
      status: 404,
      body: { error: `no returned file ${FILE_ID}`, reason: 'not_found' },
    });
    expect(await answered(await remove(FILE_ID))).toEqual({
      status: 404,
      body: { error: `no returned file ${FILE_ID}`, reason: 'not_found' },
    });
    expect(stub.deletes).toEqual([FILE_ID]);
  });

  it('a live delete on a channel with no persisted channel that saves files is still handed to the saved state, which records it only when the promoted generation saved files (the delta review D-M1)', async () => {
    const stub = savedStub();
    const checkpoints = await returned(stub, false);
    expect(await answered(await remove(FILE_ID))).toEqual({
      status: 200,
      body: { deleted: [FILE_ID], bytes: 'removed' },
    });
    // A space outlives its persisted channel (a stop's tail, a failed stop, a launch failed after its fill): the
    // saved state judges the delete by its promoted generation (files/saved.ts recordLive).
    expect([stub.live, checkpoints]).toEqual([
      [[{ channel: 'lab', ids: [FILE_ID], path: 'out.txt', size: 11, sha256: RESULT_SHA }, false]],
      ['lab'],
    ]);
  });

  it("a live delete on a space with no persisted channel, its promoted generation holding the file's id, is recorded, and the next fill does not restore the file (the delta review D-M1)", async () => {
    // The saved state draws its temporary names from randomBytes: real draws for it, the space's still handed in order.
    const actual = await vi.importActual<typeof import('node:crypto')>('node:crypto');
    vi.mocked(randomBytes).mockImplementation(actual.randomBytes);
    const state = new StateStore({
      dir: join(await mkdtemp(join(tmpdir(), 'asha-server-files-')), 'state'),
      fs: nodeStateFs,
      logger: new RecordingLogger(),
      clock: () => new Date(),
      insideGitTree: () => Promise.resolve(false),
    });
    // lab's promoted generation saved out.txt with its id; its persisted channel is gone (a stop's tail, a failed
    // stop, a launch failed after its fill) while its space holds the file still.
    const gen = await state.begin(state.channelDir('lab'));
    await gen.writeBytes('files', Buffer.alloc(1_024), 0);
    await gen.writeFilesReturned([{ id: FILE_ID, name: 'out.txt', size: 11, sha256: RESULT_SHA, conversation: 'c' }]);
    const pointer = await gen.promote<ChannelPointer>(
      { kind: 'channel', team: 'kept', lastDelivery: null, memoryTainted: false },
      'lab',
    );
    const savedFiles = new SavedDownloads({
      state,
      logger: new RecordingLogger(),
      live: () => true,
      boundMs: downloadBoundMs,
    });
    const checkpoints = await returned({ savedFiles }, false);
    expect(await answered(await remove(FILE_ID))).toEqual({
      status: 200,
      body: { deleted: [FILE_ID], bytes: 'removed' },
    });
    expect([(await state.readFilesDeleted('lab')).map((entry) => entry.ids), checkpoints]).toEqual([
      [[FILE_ID]],
      ['lab'],
    ]);
    const fill = await fillOf(state, pointer, 'lab');
    expect([fill?.returned, fill?.deleted]).toEqual([[], [{ path: 'out.txt', size: 11 }]]);
  });

  it('an id only the saved files hold: 200 saved, no checkpoint; an id none holds 404 not_found', async () => {
    const stub = savedStub('saved');
    const checkpoints = await returned(stub);
    const id = '1'.repeat(32);
    expect(await answered(await remove(id))).toEqual({ status: 200, body: { deleted: [id], bytes: 'saved' } });
    expect([stub.deletes, stub.live, checkpoints]).toEqual([[id], [], []]);
  });

  it('any other shape of path is 404 not_found, asking nothing; without the credential it is refused as the GET is', async () => {
    const stub = savedStub();
    await returned(stub);
    // A malformed escape is a path like any other, never decoded: 404, not a 500 (the short review CR-L4).
    for (const id of ['0'.repeat(31), 'F'.repeat(32), '%2E%2E%2Fx', `${FILE_ID}/x`, '%E0%A4%A'])
      expect(await answered(await remove(id)), id).toEqual({
        status: 404,
        body: { error: `no returned file ${id}`, reason: 'not_found' },
      });
    expect(present(h, 'h').logger.entries.filter((e) => e.event === 'files.delete_failed')).toEqual([]);
    expect([stub.deletes, present(h, 'h').runtime.calls]).toEqual([[], []]);
    const bare = (method: string) => fetch(`${present(h, 'h').base}${Routes.channelFiles}/${FILE_ID}`, { method });
    const get = await answered(await bare('GET'));
    expect(get.status).toBe(401);
    expect(await answered(await bare('DELETE'))).toEqual(get);
    expect(present(h, 'h').runtime.calls).toEqual([]);
  });

  it('busy is 409 busy and a failed removal 500 failed, nothing recorded; a live delete whose record fails is still 200 with a checkpoint asked, logged files.delete_record_failed (the short review CR-L5)', async () => {
    const stub = savedStub('unknown', () => Promise.reject(new Error('the disk is full')));
    const checkpoints = await returned(stub);
    present(h, 'h').runtime.onRemoveFiles = () => Promise.resolve({ kind: 'exited', code: 1, stderr: 'rm: read-only' });
    const failed = 'the removal of out.txt failed: exit 1: rm: read-only';
    expect(await answered(await remove(FILE_ID))).toEqual({ status: 500, body: { error: failed, reason: 'failed' } });
    expect(checkpoints).toEqual([]);
    present(h, 'h').runtime.onRemoveFiles = () => Promise.resolve(undefined);
    // The file is gone from the space: the delete is answered as one, and the checkpoint asked sheds its bytes.
    expect(await answered(await remove(FILE_ID))).toEqual({
      status: 200,
      body: { deleted: [FILE_ID], bytes: 'removed' },
    });
    expect(
      present(h, 'h')
        .logger.entries.filter((e) => e.event === 'files.delete_failed' || e.event === 'files.delete_record_failed')
        .map((e) => [e.level, e.event, e.fields]),
    ).toEqual([
      ['error', 'files.delete_failed', { channel: 'lab', name: 'out.txt', ids: [FILE_ID], error: new Error(failed) }],
      ['error', 'files.delete_record_failed', { channel: 'lab', ids: [FILE_ID], error: new Error('the disk is full') }],
    ]);
    expect(checkpoints).toEqual(['lab']);
  });

  it('a space whose lock stays held answers 409 busy', async () => {
    const busy = { ok: false, reason: 'busy', rule: 'the space was busy for 10000 ms' } as const;
    h = await serverHarness(
      {},
      { files: { deleteReturned: () => Promise.resolve(busy) } as unknown as ChannelFileSpaces },
    );
    expect(await answered(await remove(FILE_ID))).toEqual({
      status: 409,
      body: { error: 'the space was busy for 10000 ms', reason: 'busy' },
    });
  });
});

describe("an agent's reply with files (R12, A6)", () => {
  const conversationTrace = (conversation: string) => `00-${traceIdFor(conversation)}-${'1'.repeat(16)}-01`;
  const agentPost = (body: unknown) =>
    fetch(`${present(h, 'h').base}${Routes.agentMessages}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer agent-token',
        'content-type': 'application/json',
        traceparent: conversationTrace('c1'),
      },
      body: JSON.stringify(body),
    });

  it('a refusal is 409 {error, reason: file_refused, file, rule}, nothing posted', async () => {
    const isAgentToken = vi.fn<AgentSupervisor['isAgentToken']>(() => true);
    const postWithFiles = vi.fn<AgentSupervisor['postWithFiles']>(() =>
      Promise.resolve({ ok: false, file: '/channel/p', rule: 'a link is never returned' }),
    );
    h = await serverHarness({ isAgentToken, postWithFiles });
    const response = await agentPost({ conversation: 'c1', kind: 'output', text: 'here', files: ['/channel/p'] });
    expect(await answered(response)).toEqual({
      status: 409,
      body: {
        error: 'file refused: /channel/p: a link is never returned',
        reason: 'file_refused',
        file: '/channel/p',
        rule: 'a link is never returned',
      },
    });
    expect(isAgentToken.mock.calls).toEqual([['agent-token']]);
    // The agent's token, its conversation, text and files, and its post span from the traceparent (R2a).
    expect(postWithFiles.mock.calls).toEqual([
      ['agent-token', { conversation: 'c1', text: 'here', files: ['/channel/p'] }, '1111111111111111'],
    ]);
    expect(h.logger.entries).toEqual([]);
  });

  // docs/plans/archive/film-crew.md R32a.
  it('a reply the allowance has no room for is 409 {error, reason: returned_full, file, rule}, nothing posted', async () => {
    const isAgentToken = vi.fn<AgentSupervisor['isAgentToken']>(() => true);
    const rule =
      'channel lab keeps 1000 returned files of the 1000 its allowance gives, and none is dropped: 1 more would pass it';
    const postWithFiles = vi.fn<AgentSupervisor['postWithFiles']>(() =>
      Promise.resolve({ ok: false, file: '/channel/p', rule, reason: 'returned_full' }),
    );
    h = await serverHarness({ isAgentToken, postWithFiles });
    const response = await agentPost({ conversation: 'c1', kind: 'output', text: 'here', files: ['/channel/p'] });
    expect(await answered(response)).toEqual({
      status: 409,
      body: { error: `returned_full: ${rule}`, reason: 'returned_full', file: '/channel/p', rule },
    });
    expect(postWithFiles.mock.calls).toEqual([
      ['agent-token', { conversation: 'c1', text: 'here', files: ['/channel/p'] }, '1111111111111111'],
    ]);
    expect(h.logger.entries).toEqual([]);
  });

  const onlyOnAnOutput = 'files come only on an output, which takes no "to"';
  const aListOfPaths = 'files must be a list of paths in /channel';
  it.each([
    ['an internal message', { conversation: 'c1', kind: 'internal', text: 'x', files: ['/channel/a'] }, onlyOnAnOutput],
    [
      'an output with "to"',
      { conversation: 'c1', kind: 'output', to: 'hewo-2', text: 'x', files: ['/channel/a'] },
      onlyOnAnOutput,
    ],
    ['a status', { kind: 'status', text: 'x', files: ['/channel/a'] }, onlyOnAnOutput],
    [
      'an output whose files is a string',
      { conversation: 'c1', kind: 'output', text: 'x', files: '/channel/a' },
      aListOfPaths,
    ],
    [
      'an output whose files holds a number',
      { conversation: 'c1', kind: 'output', text: 'x', files: [3] },
      aListOfPaths,
    ],
  ])(
    'files come only on an output with no "to", as a list of paths: %s with files is refused 400 naming the rule, nothing posted',
    async (_label, body, error) => {
      const isAgentToken = vi.fn<AgentSupervisor['isAgentToken']>(() => true);
      const postWithFiles = vi.fn<AgentSupervisor['postWithFiles']>(() => Promise.reject(new Error('not reached')));
      h = await serverHarness({ isAgentToken, postWithFiles });
      expect(await answered(await agentPost(body))).toEqual({ status: 400, body: { error } });
      expect(isAgentToken.mock.calls).toEqual([['agent-token']]);
      expect(postWithFiles.mock.calls).toEqual([]);
      expect(h.logger.entries).toEqual([]);
    },
  );
});

/**
 * Reads a conversation stream until an event of `type`, then hangs up: every event it read, in order, up to and
 * including that one. A stream is ordered, so that prefix is the same however its bytes were cut into reads.
 */
async function readUntil(response: Response, type: string): Promise<unknown[]> {
  const decoder = new SseDecoder();
  // Typed on the body's bytes (undici-types' Response.body is an untyped ReadableStream, defaulting its reads to
  // `any`, the same looseness src/shared/sse.ts's sseEvents avoids the same way) so the read below is not unsafe.
  const body = present(response.body, 'response.body') as ReadableStream<Uint8Array>;
  const reader = body.getReader();
  const read: unknown[] = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error(`the stream ended before ${type}`);
    for (const event of decoder.push(new TextDecoder().decode(chunk.value))) {
      read.push(event);
      if ((event as { type: string }).type === type) {
        await reader.cancel();
        return read;
      }
    }
  }
}

/** Resolves with the fields of the next `event` `logger` records at info, recording it as it always does. */
function nextInfo(logger: RecordingLogger, event: string): Promise<LogFields> {
  const info = logger.info.bind(logger);
  return new Promise((resolve) => {
    logger.info = (name, fields) => {
      info(name, fields);
      if (name === event) resolve(present(logger.entries.at(-1), 'the entry just recorded').fields);
    };
  });
}

/**
 * A stream response read a part at a time, as the CLI reads it: `until` gives every event up to and including the
 * first of a type, leaving the stream open, and `hangUp` cancels the read, closing the connection. A stream is
 * ordered, so what `until` gives is the same however its bytes were cut into reads.
 */
function reading(response: Response) {
  // Typed on the body's bytes, as readUntil's is, so the reads below are not unsafe.
  const reader = (present(response.body, 'response.body') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const sse = new SseDecoder();
  const queued: unknown[] = [];
  return {
    async until(type: string): Promise<unknown[]> {
      for (;;) {
        const at = queued.findIndex((e) => (e as { type: string }).type === type);
        if (at >= 0) return queued.splice(0, at + 1);
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`the stream ended before ${type}`);
        queued.push(...sse.push(text.decode(chunk.value, { stream: true })));
      }
    },
    hangUp: () => reader.cancel(),
  };
}

/**
 * The records of alice's conversation on lab, where no agent is, in order: she comes online, her `length`-character
 * message is posted as `id1`, the harness answers it (nobody received it), and the conversation starts, with `recipe`.
 */
const unansweredRecords = (length: number, recipe: string | null) => [
  { level: 'info', event: 'channel.user_online', fields: { channel: 'lab', user: 'alice' } },
  {
    level: 'info',
    event: 'channel.posted',
    fields: { channel: 'lab', id: 'id1', conversation: 'id1', from: 'alice', to: null, kind: 'input', length },
  },
  {
    level: 'info',
    event: 'channel.no_reply',
    fields: { channel: 'lab', conversation: 'id1', to: 'alice', agents: {} },
  },
  { level: 'info', event: 'conversation.started', fields: { channel: 'lab', conversation: 'id1', recipe } },
];
/** The record of a conversation `id1` on lab closed by its client's hang-up. */
const CLOSED = { level: 'info', event: 'conversation.closed', fields: { channel: 'lab', conversation: 'id1' } };

describe('conversation.closed (found by agent-files A9, 2026-09-30)', () => {
  it('is logged once, naming the channel and the conversation, when the client hangs up after the conversation posted, and not before', async () => {
    // The channel's clock pinned: the messages' `at` are literals.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-22T12:00:00.000Z') });
    h = await serverHarness({});
    const closed = nextInfo(h.logger, 'conversation.closed');
    const response = await post({ channel: 'lab', user: 'alice', message: 'hello' });
    expect(response.status).toBe(200);
    const stream = reading(response);
    // Posted, with nobody working on it (lab has no agent), so the harness answers it at once. The conversation's id is
    // its message's, the harness's count 1; its asha.conversation span's id takes 2, so the harness's answer is id3.
    expect(await stream.until('message')).toEqual([
      {
        type: 'posted',
        message: {
          id: 'id1',
          channel: 'lab',
          conversation: 'id1',
          user: 'alice',
          from: 'alice',
          to: null,
          kind: 'input',
          text: 'hello',
          at: '2026-10-22T12:00:00.000Z',
        },
        working: [],
      },
      {
        type: 'message',
        message: {
          id: 'id3',
          channel: 'lab',
          conversation: 'id1',
          user: 'alice',
          from: 'asha',
          to: 'alice',
          kind: 'output',
          text: 'No agent on channel "lab" received this, so nobody could answer it.',
          at: '2026-10-22T12:00:00.000Z',
        },
        working: [],
      },
    ]);
    // While the stream is open nothing more is logged: no conversation.closed.
    expect(h.logger.entries).toEqual(unansweredRecords(5, null));
    // The hang-up logs it, at once, and once.
    await stream.hangUp();
    expect(await closed).toEqual({ channel: 'lab', conversation: 'id1' });
    expect(h.logger.entries).toEqual([...unansweredRecords(5, null), CLOSED]);
    // The daemon's idle clock counted the one request, begun and ended by the hang-up before the log (idle-shutdown R3).
    expect(h.activity).toEqual({ begun: 1, ended: 1 });
  });
});

describe('a handler failure logs the path, never the query (completion review, finding 4)', () => {
  it('an upload whose handler throws: 500, and http.handler_failed carries /v1/channel/files without its user=', async () => {
    const uploads = {
      take: vi.fn<HeldUploads['take']>(() => Promise.reject(new Error('a defect in the handler'))),
    };
    h = await serverHarness({}, { uploads: uploads as never });
    const response = await upload(
      'channel=lab&user=alice-smith',
      uploadBody([{ name: 'a.txt', content: Buffer.from('a') }]),
    );
    expect(await answered(response)).toEqual({ status: 500, body: { error: 'internal error; see the daemon log' } });
    // The route passed the query's channel and user, and the request as the body.
    expect(uploads.take.mock.calls).toEqual([
      [{ channel: 'lab', user: 'alice-smith', body: expect.any(IncomingMessage) as unknown }],
    ]);
    // The whole log: one http.handler_failed, its url the path alone — never the query that holds the user.
    expect(h.logger.entries).toEqual([
      {
        level: 'error',
        event: 'http.handler_failed',
        fields: { method: 'POST', url: '/v1/channel/files', error: new Error('a defect in the handler') },
      },
    ]);
  });
});

describe('the launch route carries exposesFiles (R7; completion review, finding 5)', () => {
  const launchBody = (body: unknown) =>
    present(h, 'h').request(Routes.agents, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const agent = (exposes: boolean) => ({
    handle: 'hewo-1',
    channel: 'lab',
    recipe: { id: 'hello-world' },
    image: { name: 'default-image' },
    ...(exposes ? { exposesFiles: true as const } : {}),
  });

  it.each([
    [true, { exposesFiles: true }],
    [false, {}],
  ])('a launched agent with exposesFiles %s: the launched event says so exactly then', async (exposes, extra) => {
    const launchNew = vi.fn<AgentSupervisor['launchNew']>(() => Promise.resolve(agent(exposes) as never));
    h = await serverHarness({ launchNew });
    const response = await launchBody({ channel: 'lab', recipe: 'hello-world' });
    expect(response.status).toBe(200);
    // The stub writes nothing to its sink: the stream is the launched event alone, then its end.
    expect(await events(response)).toEqual([
      {
        type: 'launched',
        agent: { handle: 'hewo-1', channel: 'lab', recipe: 'hello-world', image: 'default-image' },
        ...extra,
      },
    ]);
    expect(launchNew.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
    expect(h.logger.entries).toEqual([]);
  });
});

describe('the conversation route carries exposesFiles on announced (R7; completion review, finding 5)', () => {
  it('an agent brought online with exposesFiles: the announced event says so', async () => {
    const message = {
      id: 'm0',
      channel: 'lab',
      conversation: null,
      user: null,
      from: 'hewo-1',
      to: null,
      kind: 'status',
      text: 'Hi',
      at: '2026-09-30T00:00:00.000Z',
    } as const;
    const ensureOnline = vi.fn<AgentSupervisor['ensureOnline']>((_recipe, _channel, sink) => {
      sink.announced(message, undefined, true);
      return Promise.resolve({} as never);
    });
    h = await serverHarness({ ensureOnline });
    const response = await post({ channel: 'lab', user: 'alice', recipe: 'hello-world', message: 'hi' });
    expect(response.status).toBe(200);
    // The stub announces and nothing else: the stream up to announced is announced alone.
    expect(await readUntil(response, 'announced')).toEqual([{ type: 'announced', message, exposesFiles: true }]);
    expect(ensureOnline.mock.calls).toEqual([['hello-world', h.channels.get('lab'), ONLINE_SINK, {}]]);
    // The whole log, once the hang-up has closed the conversation: the stub put no agent on lab, so alice's post is
    // answered by the harness; nothing of the announced agent is logged (the supervisor logs its own coming online).
    await h.logged('conversation.closed');
    expect(h.logger.entries).toEqual([...unansweredRecords(2, 'hello-world'), CLOSED]);
  });
});
