// The files people sent that wait for a message, kept on the host (docs/plans/archive/applications.md R81a): over a real folder,
// the clock, the ids and the disk's free bytes given. What is taken and checked, and leaves nothing when refused; who may
// name it; what a restart finds; how long each is kept; and what makes room, or refuses, in words. One a held prompt keeps (chat
// step 10, R47) is not taken by its day or by making room, is found past its day while kept, and goes once none keeps it.

import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HELD_HEADROOM_BYTES,
  HELD_MAX_BYTES,
  HELD_MAX_UPLOADS,
  HELD_MS,
  HeldUploads,
  type HeldUpload,
} from '../../src/daemon/files/held.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

const NOW = Date.parse('2026-12-11T15:00:00.000Z');
const SECRET = 'the control credential of this run';
const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

interface Part {
  readonly name: string;
  readonly content: Buffer;
  /** What the manifest says, where it is not the content's own. */
  readonly size?: number;
  readonly sha256?: string;
}
const part = (name: string, content: string | Buffer): Part => ({ name, content: Buffer.from(content) });
const entryOf = ({ name, content, size, sha256 }: Part) => ({
  name,
  size: size ?? content.length,
  sha256: sha256 ?? sha(content),
});

/** An upload's request body, in chunks of 1,000 bytes, with `more` after its files. */
async function* bodyOf(parts: readonly Part[], more = ''): AsyncIterable<Uint8Array> {
  const whole = Buffer.concat([
    Buffer.from(`${JSON.stringify(parts.map(entryOf))}\n`),
    ...parts.map((each) => each.content),
    Buffer.from(more),
  ]);
  for (let at = 0; at < whole.length; at += 1_000) yield await Promise.resolve(whole.subarray(at, at + 1_000));
}

/** The whole of an async iterable. */
async function wholeOf(body: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
}

let dir: string;
const opened: HeldUploads[] = [];
/** The test's clock, the disk's free bytes and the next ids' count. */
const at = { now: NOW, free: 100_000_000_000, ids: 0 };
const idOf = (n: number): string => n.toString(16).padStart(32, '0');

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), 'asha-held-')), 'uploads');
  Object.assign(at, { now: NOW, free: 100_000_000_000, ids: 0 });
});
afterEach(() => {
  for (const each of opened.splice(0)) each.stop();
  vi.useRealTimers();
});

async function held(): Promise<{ readonly uploads: HeldUploads; readonly logger: RecordingLogger }> {
  const logger = new RecordingLogger();
  const uploads = new HeldUploads({
    dir,
    logger,
    clock: () => new Date(at.now),
    randomHex: () => {
      at.ids += 1;
      return idOf(at.ids);
    },
    ownSecrets: () => [{ which: 'control credential', value: SECRET }],
    free: () => at.free,
  });
  opened.push(uploads);
  await uploads.start();
  return { uploads, logger };
}

/** One file taken on `channel` from ivy: its id. */
async function sent(uploads: HeldUploads, content = 'a photo', channel = 'app-x'): Promise<string> {
  const taken = await uploads.take({ channel, user: 'ivy', body: bodyOf([part('photo.png', content)]) });
  if (!taken.ok) throw new Error(`${taken.reason}: ${taken.detail}`);
  return taken.answer.upload;
}
const find = async (uploads: HeldUploads, id: string, channel = 'app-x'): Promise<HeldUpload> =>
  present(await uploads.find(channel, 'ivy', id), 'the upload');
/** Every path under the folder, sorted. */
const onDisk = async (): Promise<string[]> => (await readdir(dir, { recursive: true })).sort(byCodeUnit);

describe('taking a file (R81a)', () => {
  it('keeps its bytes and its record in a private folder of its own, and gives them back as the request they came in', async () => {
    const { uploads, logger } = await held();
    const files = [part('photo.png', Buffer.alloc(5_000, 7)), part('notes.txt', ''), part('photo.png', 'another')];
    expect(await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf(files) })).toEqual({
      ok: true,
      answer: { upload: idOf(1), files: files.map(entryOf) },
    });
    const own = `lab/${idOf(1)}`;
    expect(await onDisk()).toEqual(['lab', own, ...['0', '1', '2', 'upload.json'].map((name) => `${own}/${name}`)]);
    const modes = await Promise.all(['', own, `${own}/0`, `${own}/upload.json`].map((path) => stat(join(dir, path))));
    expect(modes.map((each) => each.mode & 0o777)).toEqual([0o700, 0o700, 0o600, 0o600]);
    const record = {
      id: idOf(1),
      channel: 'lab',
      user: 'ivy',
      files: files.map(entryOf),
      until: new Date(NOW + HELD_MS).toISOString(),
      sent: false,
    };
    expect(JSON.parse(await readFile(join(dir, own, 'upload.json'), 'utf8'))).toEqual(record);
    expect(await find(uploads, idOf(1), 'lab')).toEqual(record);
    expect(await wholeOf(uploads.body(await find(uploads, idOf(1), 'lab')))).toEqual(await wholeOf(bodyOf(files)));
    // Its count and size, never its name nor who sent it.
    expect(logger.entries).toEqual([
      { level: 'info', event: 'files.held', fields: { channel: 'lab', files: 3, bytes: 5_007 } },
    ]);
  });

  it.each([
    [
      'its bytes are not the sha256 it names',
      [{ ...part('a', 'abc'), sha256: sha('abd') }],
      '',
      'sha256_mismatch',
      400,
    ],
    ['it ends inside a file', [{ ...part('a', 'abc'), size: 4 }], '', 'body_short', 400],
    ['it holds more than it names', [part('a', 'abc')], 'd', 'body_long', 400],
    [
      'a file holds one of our own secrets',
      [part('ok', 'fine'), part('a', `x${SECRET}x`)],
      '',
      'holds_asha_secret',
      400,
    ],
    ['a name is not one a file may have', [part('a/b', 'abc')], '', 'bad_manifest', 400],
  ] as const)('refuses an upload when %s, keeping nothing', async (_name, files, more, reason, status) => {
    const { uploads, logger } = await held();
    const refused = await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf(files, more) });
    expect(refused).toMatchObject({ ok: false, reason, status });
    expect((await onDisk()).filter((path) => path !== 'lab')).toEqual([]);
    expect(await uploads.find('lab', 'ivy', idOf(1))).toBeUndefined();
    expect(logger.entries.map((entry) => [entry.level, entry.event, entry.fields['reason']])).toEqual([
      ['error', 'files.refused', reason],
    ]);
    // The rest of the body is read, so a browser reads the refusal (portal R8b).
    if (refused.ok || refused.drain === undefined) throw new Error('a refusal with its drain');
    expect(await refused.drain(new Promise(() => undefined))).toBe('ended');
  });

  it('answers a disk that cannot be written copy_failed, keeping nothing, and takes the next', async () => {
    const { uploads, logger } = await held();
    await writeFile(join(dir, 'lab'), 'a file where the folder goes');
    const refused = await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('a', 'abc')]) });
    expect(refused).toMatchObject({ ok: false, reason: 'copy_failed', status: 500 });
    expect(logger.entries.map((entry) => entry.event)).toEqual([
      'files.hold_failed',
      'files.held_remove_failed',
      'files.refused',
    ]);
    await rm(join(dir, 'lab'));
    expect(await sent(uploads, 'again', 'lab')).toBe(idOf(2));
  });

  it('takes none once the daemon stops', async () => {
    const { uploads } = await held();
    uploads.stop();
    expect(await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('a', 'abc')]) })).toEqual({
      ok: false,
      reason: 'stopping',
      status: 503,
      detail: 'the daemon is stopping',
    });
  });
});

describe('naming it (R81a, R82)', () => {
  it('is for its sender on its channel alone, and for an id that is kept', async () => {
    const { uploads } = await held();
    const id = await sent(uploads);
    expect((await uploads.find('app-x', 'ivy', id))?.id).toBe(id);
    expect([
      await uploads.find('app-x', 'bea', id),
      await uploads.find('app-x', undefined, id),
      await uploads.find('lab', 'ivy', id),
      await uploads.find('app-x', 'ivy', 'f'.repeat(32)),
    ]).toEqual([undefined, undefined, undefined, undefined]);
  });

  it('is kept 24 hours from its arrival, and 24 from each message it went with; then it is gone, its folder too', async () => {
    const { uploads, logger } = await held();
    const id = await sent(uploads);
    at.now = NOW + HELD_MS - 1;
    const upload = await find(uploads, id);
    await uploads.went(upload, false);
    at.now += HELD_MS - 1;
    expect(await find(uploads, id)).toEqual({ ...upload, until: new Date(at.now + 1).toISOString(), sent: true });
    at.now += 1;
    expect(await uploads.find('app-x', 'ivy', id)).toBeUndefined();
    expect(await onDisk()).toEqual(['app-x']);
    expect(logger.entries.at(-1)).toEqual({
      level: 'info',
      event: 'files.held_removed',
      fields: { channel: 'app-x', files: 1, bytes: 7, why: 'expired' },
    });
  });

  it('once it went with the one message it may, or that was refused, is gone', async () => {
    const { uploads } = await held();
    const [first, second] = [await sent(uploads, 'one', 'lab'), await sent(uploads, 'two', 'lab')];
    await uploads.went(await find(uploads, first, 'lab'), true);
    await uploads.refused(await find(uploads, second, 'lab'));
    expect(await onDisk()).toEqual(['lab']);
    expect([await uploads.find('lab', 'ivy', first), await uploads.find('lab', 'ivy', second)]).toEqual([
      undefined,
      undefined,
    ]);
  });
});

describe('a restart (R81a)', () => {
  it('finds each upload as it was, its time counted from before, and removes what was half taken or is not its own', async () => {
    const first = await held();
    const [unsent, sentOnce] = [await sent(first.uploads, 'unsent'), await sent(first.uploads, 'sent once')];
    await first.uploads.went(await find(first.uploads, sentOnce), false);
    first.uploads.stop();
    await mkdir(join(dir, 'app-x', `${'a'.repeat(32)}.part`));
    await mkdir(join(dir, 'app-x', 'b'.repeat(32)));
    await writeFile(join(dir, 'app-x', 'b'.repeat(32), 'upload.json'), '{"id":"x"}');
    at.now = NOW + HELD_MS - 1;
    const second = await held();
    expect((await wholeOf(second.uploads.body(await find(second.uploads, unsent)))).toString()).toContain('unsent');
    expect((await find(second.uploads, sentOnce)).sent).toBe(true);
    expect(second.logger.entries.map((entry) => [entry.level, entry.event])).toEqual([
      ['warn', 'uploads.unfinished_removed'],
      ['warn', 'uploads.unfinished_removed'],
    ]);
    expect((await readdir(join(dir, 'app-x'))).sort(byCodeUnit)).toEqual([unsent, sentOnce]);
    second.uploads.stop();
    // Past their day, a start removes both.
    at.now = NOW + HELD_MS;
    await held();
    expect(await onDisk()).toEqual(['app-x']);
  });

  it('removes one whose time is no date: it would be kept for good', async () => {
    const first = await held();
    const id = await sent(first.uploads);
    const record = join(dir, 'app-x', id, 'upload.json');
    await writeFile(record, (await readFile(record, 'utf8')).replace(/"until":"[^"]*"/, '"until":"soon"'));
    await held();
    expect(await onDisk()).toEqual(['app-x']);
  });

  it('removes a record it cannot read, passes over a file that is none, and goes on', async () => {
    await mkdir(join(dir, 'lab', 'c'.repeat(32)), { recursive: true });
    await writeFile(join(dir, '.DS_Store'), '');
    const { uploads, logger } = await held();
    expect(logger.entries.map((entry) => [entry.level, entry.event])).toEqual([
      ['error', 'uploads.unreadable_removed'],
    ]);
    expect(await sent(uploads, 'still', 'lab')).toBe(idOf(1));
  });

  it('looks for those past their day each hour', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { uploads } = await held();
    await sent(uploads);
    at.now = NOW + HELD_MS;
    await vi.advanceTimersByTimeAsync(3_599_999);
    expect(await onDisk()).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await vi.waitFor(async () => {
      expect(await onDisk()).toEqual(['app-x']);
    });
  });
});

describe('room for it (R81a)', () => {
  it('refuses one that would leave the disk under 1 GiB free, in words, and takes one that leaves exactly that', async () => {
    const { uploads } = await held();
    expect(HELD_HEADROOM_BYTES).toBe(1_073_741_824);
    at.free = HELD_HEADROOM_BYTES + 2;
    const refused = await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('a', 'abc')]) });
    expect(refused).toMatchObject({
      ok: false,
      reason: 'space_bytes',
      status: 413,
      detail:
        "the server's disk has 1.07 GB free, and taking this 0.00 GB upload needs 1.07 GB: free some space on it and try again",
    });
    at.free += 1;
    expect(await sent(uploads, 'abc')).toBe(idOf(2));
  });

  it('keeps 100 a channel: the first already sent makes room, one unsent never does, and another channel is not counted', async () => {
    const { uploads } = await held();
    expect(HELD_MAX_UPLOADS).toBe(100);
    await sent(uploads, 'elsewhere', 'other');
    const ids: string[] = [];
    for (let n = 0; n < 100; n += 1) ids.push(await sent(uploads, `photo ${String(n)}`));
    const refused = await uploads.take({ channel: 'app-x', user: 'ivy', body: bodyOf([part('a', 'abc')]) });
    expect(refused).toMatchObject({
      ok: false,
      reason: 'too_many_uploads',
      status: 429,
      detail: '100 files sent to channel app-x wait for a message: send or wait a day for one to go',
    });
    for (const id of [ids[7], ids[3]]) {
      at.now += 1;
      await uploads.went(await find(uploads, present(id, 'an id')), false);
    }
    await sent(uploads, 'the 101st');
    // The one sent first, not the one that came first.
    expect(await uploads.find('app-x', 'ivy', present(ids[7], 'an id'))).toBeUndefined();
    expect((await find(uploads, present(ids[3], 'an id'))).sent).toBe(true);
    expect((await find(uploads, present(ids[0], 'an id'))).sent).toBe(false);
  });

  /** Two uploads whose records say they hold most of the 20 GB, as a start reads them; the first one sent. */
  async function nearlyFull(size: number): Promise<HeldUploads> {
    for (const [n, channel] of ['one', 'two'].entries()) {
      const id = idOf(90 + n);
      await mkdir(join(dir, channel, id), { recursive: true });
      const until = new Date(NOW + 1_000 + n).toISOString();
      const files = [{ name: 'a', size, sha256: sha('') }];
      await writeFile(
        join(dir, channel, id, 'upload.json'),
        JSON.stringify({ id, channel, user: 'ivy', files, until, sent: n === 0 }),
      );
    }
    return (await held()).uploads;
  }

  it('keeps 20 GB in all beside a new one: one already sent makes room, whatever its channel', async () => {
    const uploads = await nearlyFull(HELD_MAX_BYTES / 2 + 1);
    await sent(uploads, 'new');
    expect([await uploads.find('one', 'ivy', idOf(90)), (await uploads.find('two', 'ivy', idOf(91)))?.id]).toEqual([
      undefined,
      idOf(91),
    ]);
  });

  it('refuses one, in words, where those unsent hold more than 20 GB; a single larger one beside nothing is taken', async () => {
    const uploads = await nearlyFull(HELD_MAX_BYTES + 1);
    expect(await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('a', 'abc')]) })).toMatchObject({
      ok: false,
      reason: 'space_bytes',
      detail:
        'the files waiting on this server for a message hold 20.00 GB, and it keeps at most 20.00 GB: send some, or wait a day for them to go',
    });
    await uploads.forget({ channel: 'two' });
    expect(await sent(uploads, 'a larger one')).toBe(idOf(2));
  });

  it('counts one still arriving, in the room on the disk and in the 100 a channel: of two at once the second is refused', async () => {
    const { uploads } = await held();
    const both = async (channel: string) =>
      (
        await Promise.all([1, 2].map(() => uploads.take({ channel, user: 'ivy', body: bodyOf([part('a', 'abc')]) })))
      ).map((each) => (each.ok ? 'taken' : each.reason));
    at.free = HELD_HEADROOM_BYTES + 5;
    expect(await both('lab')).toEqual(['taken', 'space_bytes']);
    at.free = 100_000_000_000;
    for (let n = 0; n < HELD_MAX_UPLOADS - 1; n += 1) await sent(uploads, 'photo', 'full');
    expect(await both('full')).toEqual(['taken', 'too_many_uploads']);
  });

  it('two messages may go with one at once, its record whole after them', async () => {
    const { uploads, logger } = await held();
    const id = await sent(uploads);
    const upload = await find(uploads, id);
    await Promise.all([uploads.went(upload, false), uploads.went(upload, false)]);
    expect(await onDisk()).toEqual(['app-x', `app-x/${id}`, `app-x/${id}/0`, `app-x/${id}/upload.json`]);
    expect(JSON.parse(await readFile(join(dir, 'app-x', id, 'upload.json'), 'utf8'))).toMatchObject({ id, sent: true });
    expect(logger.entries.map((entry) => entry.event)).toEqual(['files.held']);
  });

  it('nor once its day has passed, until the copy is given back', async () => {
    const { uploads } = await held();
    const id = await sent(uploads);
    const reading = uploads.body(await find(uploads, id));
    await reading.next();
    at.now = NOW + HELD_MS;
    await sent(uploads, 'x', 'lab');
    expect(await onDisk()).toContain(`app-x/${id}/0`);
    await reading.return();
    await sent(uploads, 'y', 'lab');
    expect(await onDisk()).not.toContain(`app-x/${id}`);
  });

  it('never removes one a message is copying', async () => {
    const { uploads } = await held();
    const id = await sent(uploads);
    await uploads.went(await find(uploads, id), false);
    const reading = uploads.body(await find(uploads, id))[Symbol.asyncIterator]();
    await reading.next();
    at.free = 0;
    await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('a', 'abc')]) });
    expect((await uploads.find('app-x', 'ivy', id))?.id).toBe(id);
    await reading.return();
    await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('a', 'abc')]) });
    expect(await uploads.find('app-x', 'ivy', id)).toBeUndefined();
  });
});

describe('keeping one for a prompt held for its team to start (chat step 10, R47)', () => {
  it('kept from its day and from the making of room until let go, counted with a message that copies it, and let go once', async () => {
    const { uploads } = await held();
    const id = await sent(uploads);
    await uploads.went(await find(uploads, id), false);
    const upload = await find(uploads, id);
    const letGo = uploads.keep(upload);
    // A message copies it and ends meanwhile: its own end does not release the prompt's hold.
    const reading = uploads.body(upload);
    await reading.next();
    await reading.return();
    // Its day is past, and the disk has no room that removing it would not make: neither takes it while it is kept.
    at.now = NOW + HELD_MS * 2;
    at.free = 0;
    await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('a', 'abc')]) });
    expect(await onDisk()).toContain(`app-x/${id}/0`);
    letGo();
    await uploads.take({ channel: 'lab', user: 'ivy', body: bodyOf([part('b', 'abc')]) });
    expect(await onDisk()).not.toContain(`app-x/${id}`);
  });

  it('is released by one hold for each keep: two prompts keeping one upload leave it until both let go', async () => {
    const { uploads } = await held();
    const id = await sent(uploads);
    const upload = await find(uploads, id);
    const first = uploads.keep(upload);
    const second = uploads.keep(upload);
    at.now = NOW + HELD_MS;
    // Let go twice, it releases the other's hold no more than its own.
    first();
    first();
    await sent(uploads, 'x', 'lab');
    expect(await onDisk()).toContain(`app-x/${id}/0`);
    second();
    await sent(uploads, 'y', 'lab');
    expect(await onDisk()).not.toContain(`app-x/${id}`);
  });
});

describe('finding one that is kept (chat step 10, fix round 1, R47)', () => {
  it('finds an upload past its day while a prompt keeps it, which a second prompt naming it needs, and removes it once none does', async () => {
    const { uploads } = await held();
    const id = await sent(uploads);
    const upload = await find(uploads, id);
    const letGo = uploads.keep(upload);
    at.now = NOW + HELD_MS * 2;
    expect(await uploads.find(upload.channel, upload.user, id)).toEqual(upload);
    expect(await onDisk()).toContain(`app-x/${id}/0`);
    letGo();
    expect(await uploads.find(upload.channel, upload.user, id)).toBeUndefined();
    expect(await onDisk()).not.toContain(`app-x/${id}`);
  });

  it('finds it for its own channel and person alone, kept or not', async () => {
    const { uploads } = await held();
    const id = await sent(uploads);
    const upload = await find(uploads, id);
    uploads.keep(upload);
    at.now = NOW + HELD_MS * 2;
    expect(await uploads.find(upload.channel, 'someone else', id)).toBeUndefined();
    expect(await uploads.find('another-channel', upload.user, id)).toBeUndefined();
  });
});

describe("forgetting them with a channel's files (R81a)", () => {
  it("forgets one person's on a channel, a channel's, and all", async () => {
    const { uploads } = await held();
    for (const [channel, user] of [
      ['lab', 'ivy'],
      ['lab', 'bea'],
      ['other', 'ivy'],
      ['third', 'ivy'],
    ] as const)
      await uploads.take({ channel, user, body: bodyOf([part('a', 'abc')]) });
    const left = async (): Promise<number> => (await onDisk()).filter((path) => path.endsWith('upload.json')).length;
    expect([await uploads.forget({ channel: 'lab', user: 'ivy' }), await left()]).toEqual([
      [{ channel: 'lab', files: 1, bytes: 3 }],
      3,
    ]);
    expect([await uploads.forget({ channel: 'lab' }), await left()]).toEqual([
      [{ channel: 'lab', files: 1, bytes: 3 }],
      2,
    ]);
    expect([await uploads.forget({}), await left()]).toEqual([
      [
        { channel: 'other', files: 1, bytes: 3 },
        { channel: 'third', files: 1, bytes: 3 },
      ],
      0,
    ]);
  });

  it('takes one arriving meanwhile with them: it is refused, and nothing of it is kept', async () => {
    const { uploads } = await held();
    const gate = Promise.withResolvers<undefined>();
    const taken = uploads.take({
      channel: 'lab',
      user: 'ivy',
      body: (async function* () {
        const whole = await wholeOf(bodyOf([part('a', 'abc')]));
        yield whole.subarray(0, -1);
        await gate.promise;
        yield whole.subarray(-1);
      })(),
    });
    await vi.waitFor(async () => {
      expect(await onDisk()).toContain(`lab/${idOf(1)}.part/0`);
    });
    expect([uploads.holds('lab', 'ivy'), uploads.holds('lab', 'bea')]).toEqual([true, false]);
    expect(await uploads.forget({ channel: 'lab', user: 'ivy' })).toEqual([]);
    gate.resolve(undefined);
    expect(await taken).toMatchObject({
      ok: false,
      reason: 'copy_failed',
      detail: 'the files sent to channel lab were removed while this one arrived: send it again',
    });
    expect(await onDisk()).toEqual(['lab']);
  });

  it('says so when the disk would not let one go, and keeps it for the next try', async () => {
    const { uploads, logger } = await held();
    const id = await sent(uploads);
    const folder = join(dir, 'app-x', id);
    await chmod(folder, 0o500);
    await expect(uploads.forget({})).rejects.toThrow(
      '1 of the uploads named could not be removed from the disk; see the daemon log',
    );
    expect(logger.entries.at(-1)).toMatchObject({ level: 'error', event: 'files.held_remove_failed' });
    await chmod(folder, 0o700);
    expect(await uploads.forget({})).toEqual([{ channel: 'app-x', files: 1, bytes: 7 }]);
    expect(await onDisk()).toEqual(['app-x']);
  });

  it('is listed with saved state, a line a channel, as its newest came or was last sent', async () => {
    const { uploads } = await held();
    await sent(uploads, 'one');
    at.now = NOW + 1_000;
    await sent(uploads, 'three');
    expect(uploads.listedWith({ assets: [], pending: [], totalBytes: 5 })).toEqual({
      assets: [
        {
          kind: 'channel',
          identity: 'app-x',
          asset: 'uploads',
          bytes: 8,
          savedAt: '2026-12-11T15:00:01.000Z',
          full: false,
          tainted: false,
        },
      ],
      pending: [],
      totalBytes: 13,
    });
  });
});
