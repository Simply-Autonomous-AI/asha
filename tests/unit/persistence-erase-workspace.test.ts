// Erasing one user's data from a persisted /workspace (docs/plans/chat.md 5.13, R32, R33; rulings R74, R114, R170): an agent
// whose image declares `eraseUser`, and not `keepsMemory`, is erased as a memory agent is — the one-shot
// `erase-user --channel <c> --user <u>` over a copy of the saved /workspace, its copy checked by subsetProblem to be
// the saved one less exactly what it reported, then promoted with the other asset carried over — and anything else
// keeps the previous generation byte-identical. An image that persists /workspace without `eraseUser` is reported
// `kept`, as before, and so is a memory image's. A fake image stands for one that keeps one file a person,
// `u-<32 hex of sha256(user)>.db`, and a `.partial` of it while a copy is in flight.

import { createHash } from 'node:crypto';
import { readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { IdentityInUse, subsetProblem } from '../../src/daemon/agents/index.js';
import {
  PendingRecord,
  TAR_BLOCK,
  nodeStateFs,
  readStoredEntries,
  tarDirectory,
  type TarEntry,
} from '../../src/daemon/state/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { headerFor, padOf } from '../../src/shared/tar-write.js';
import type { EraseFailureReason, StateEraseEvent } from '../../src/shared/protocol.js';
import {
  KEEPER,
  assetTar,
  harness,
  persistenceRoot,
  until,
  type Harness,
  DISK_LOAD_TIMEOUT_MS,
} from '../helpers/persistence.js';
import type { OneShotScript } from '../helpers/daemon-fakes.js';

// Real writes and fsyncs: the timeout of disk load (tests/helpers/persistence.ts).
vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
/** The hex digits of sha256(user) a person's file is named by. */
const FILE_HEX = 32;
/** A person's file, as the image names it. */
const fileOf = (user: string) => `u-${sha(user).slice(0, FILE_HEX)}.db`;
/** The daemon's bounds on one erase (R16): 60 s, and 4 KiB of stdout. */
const ERASE_BOUND_MS = 60_000;
const ERASE_STDOUT_BYTES = 4096;
/** The hex digits of a sha256. */
const SHA256_HEX = 64;
/** A state schema the saved generation was not written under (it was written under none). */
const OTHER_SCHEMA = 2;

/** The image that erases one person's files from /workspace, and keeps no memory. */
const SPACE_IMAGE = 'suite-erase-space';
/** An image that persists /workspace and declares no erase. */
const PLAIN_IMAGE = 'suite-erase-none';
const ROOMY = { ...KEEPER, id: 'roomy', image: SPACE_IMAGE, persist: ['workspace'] };
const TALLY = { ...KEEPER, id: 'tally', image: PLAIN_IMAGE, persist: ['workspace'] };
const SCRIBE = { ...KEEPER, id: 'scribe', persist: ['workspace'] };
const ROOMY_ID = { channel: 'main', team: null, name: 'roomy' };

const IVY = fileOf('ivy');
const JACK = fileOf('jack');
const WORKSPACE: Readonly<Record<string, string>> = {
  [IVY]: 'ivy: a chat about teal',
  [`${IVY}.partial`]: 'ivy: a copy in flight',
  [JACK]: 'jack: a chat about red',
  [fileOf('kim')]: 'kim: a chat about green',
  'notes.md': 'shared notes',
};
/** Ivy's two files: what an honest erase of her reports. */
const IVY_FILES = 2;
const IVY_BYTES = present(WORKSPACE[IVY], 'ivy').length + present(WORKSPACE[`${IVY}.partial`], 'partial').length;
const MEMORY = { 'aaaa/semantic.json': 'ivy likes teal', 'bbbb/semantic.json': 'jack likes red' };
/** Ivy's one memory file, what the keeper's erase of her reports. */
const IVY_MEMORY_BYTES = MEMORY['aaaa/semantic.json'].length;

/** The bound on a saved /workspace's files (ASSET_BOUNDS.workspace), and memory's, far above it. */
const WORKSPACE_MAX_FILES = 256;

/**
 * WORKSPACE without these files, with these changed or added, as docker cp gives it: each file at mode 0644 and time 1
 * (as assetTar writes them), but those `executable` (0755) and every file at `mtime` when it is given.
 */
function workspace(
  gone: readonly string[],
  changed: Readonly<Record<string, string>> = {},
  how: { readonly executable?: readonly string[]; readonly mtime?: number } = {},
): Buffer {
  const files = { ...Object.fromEntries(Object.entries(WORKSPACE).filter(([k]) => !gone.includes(k))), ...changed };
  const parts = [tarDirectory('workspace', 1)];
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content);
    const kind = how.executable?.includes(name) === true ? 'executable' : 'file';
    parts.push(present(headerFor(`workspace/${name}`, kind, bytes.length, how.mtime ?? 1), name), bytes);
    parts.push(Buffer.alloc(padOf(bytes.length)));
  }
  parts.push(Buffer.alloc(2 * TAR_BLOCK));
  return Buffer.concat(parts);
}

/** The fixture root: the keeper's, with the two images and their recipes; `space` is the erasing image's manifest. */
async function root(space: object = { tools: [], eraseUser: true }): Promise<string> {
  return persistenceRoot({
    [`images/${SPACE_IMAGE}/Dockerfile`]: 'FROM scratch\n',
    [`images/${SPACE_IMAGE}/image.json`]: JSON.stringify(space),
    [`dist/images/${SPACE_IMAGE}/src/main.js`]: '// agent\n',
    'recipes/roomy.json': JSON.stringify(ROOMY),
    [`images/${PLAIN_IMAGE}/Dockerfile`]: 'FROM scratch\n',
    [`images/${PLAIN_IMAGE}/image.json`]: JSON.stringify({ tools: [] }),
    [`dist/images/${PLAIN_IMAGE}/src/main.js`]: '// agent\n',
    'recipes/tally.json': JSON.stringify(TALLY),
    // The memory image's agent that persists /workspace alone (ruling R170: its erase mode promises /memory alone).
    'recipes/scribe.json': JSON.stringify(SCRIBE),
  });
}

/**
 * Launches `recipe` alone on main in a harness of its own over `base`, with these folders, has ivy's first input
 * acknowledged and saved, then leaves one unsaved input of each of `unsaved` in its record, and stops it.
 */
async function saveAgent(
  base: { readonly root: string; readonly home?: string },
  recipe: string,
  folders: Readonly<Partial<Record<'/memory' | '/workspace', Buffer>>>,
  unsaved: readonly string[] = [],
): Promise<Harness> {
  const h = await harness({ ...base, daemonStartedAt: '2026-09-28T00:00:00.000Z' });
  await h.supervisor.launchNew(recipe, h.main, h.sink);
  const c = h.container();
  const contents = present(h.runtime.contents.get(c), `runtime contents for ${c}`);
  Object.entries(folders).forEach(([path, tar]) => contents.set(path, tar));
  h.input('remember teal', 'ivy');
  await until(() => {
    expect(h.inbox.get(c)).toHaveLength(1);
  });
  h.ack(c, present(present(h.inbox.get(c), `inbox for ${c}`)[0], `inbox for ${c}, entry 0`));
  const identity = { channel: 'main', team: null, name: recipe };
  await until(async () => {
    expect((await h.state.readAgentPointer(identity))?.generation).toBe(1);
  });
  unsaved.forEach((user) => h.input(`unsaved from ${user}`, user));
  await until(async () => {
    expect((await PendingRecord.load({ fs: nodeStateFs, dir: h.state.agentDir(identity) })).entries).toHaveLength(
      unsaved.length,
    );
  });
  await h.supervisor.stopAll('daemon stopping');
  return h;
}

/**
 * A roomy saved with WORKSPACE and one of ivy's and one of jack's unsaved inputs, on a root `change` may then alter;
 * then a fresh harness on it.
 */
async function savedRoomy(change: (root: string) => Promise<void> = () => Promise.resolve()): Promise<Harness> {
  const first = await saveAgent({ root: await root() }, 'roomy', { '/workspace': workspace([]) }, ['ivy', 'jack']);
  await change(first.root);
  return harness({ root: first.root, home: first.home });
}

/** Every file under an agent's directory with its sha256. */
async function tree(h: Harness, name = 'roomy'): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (d: string, prefix: string): Promise<void> => {
    const entries = await readdir(d, { withFileTypes: true });
    await Promise.all(
      entries.map(async (e) => {
        if (e.isDirectory()) await walk(join(d, e.name), `${prefix}${e.name}/`);
        else out[`${prefix}${e.name}`] = sha(await readFile(join(d, e.name)));
      }),
    );
  };
  await walk(h.state.agentDir({ channel: 'main', team: null, name }), '');
  return out;
}

/** Runs one erase through the supervisor, collecting its events. */
async function erase(
  h: Harness,
  user: string,
  selector: { channel: string; name?: string; team?: string } = { channel: 'main', name: 'roomy' },
) {
  const prepared = await h.supervisor.state.prepareErase(selector, user);
  if (!prepared.ok) return prepared;
  const events: StateEraseEvent[] = [];
  await prepared.run((e) => events.push(e));
  return events;
}

/** The line the image prints. */
const line = (files: number, bytes: number) => `{"erased":{"files":${String(files)},"bytes":${String(bytes)}}}\n`;
const exited = (stdout: string, code = 0) => ({ kind: 'exited' as const, code, stdout, overflow: false });

/** What an honest image leaves: /workspace without the person's file and its `.partial`, and its one line. */
const eraser =
  (user: string): OneShotScript =>
  (_spec, _memory, given) => {
    expect(given.length).toBeGreaterThan(0);
    const mine = [fileOf(user), `${fileOf(user)}.partial`].filter((k) => k in WORKSPACE);
    const bytes = mine.reduce((n, k) => n + present(WORKSPACE[k], k).length, 0);
    return Promise.resolve({ run: exited(line(mine.length, bytes)), workspaceAfter: workspace(mine) });
  };

/** The stored workspace.tar of roomy's current generation. */
async function storedWorkspace(h: Harness): Promise<string> {
  const pointer = present(await h.state.readAgentPointer(ROOMY_ID), "roomy's agent pointer");
  return join(h.state.agentDir(ROOMY_ID), `gen-${String(pointer.generation)}`, 'workspace.tar');
}

/** Each stored file by its name, with its sha256. */
const filesOf = (entries: readonly TarEntry[]) =>
  Object.fromEntries(entries.flatMap((e) => (e.type === 'file' ? [[e.name, e.sha256]] : [])));

/** The users of roomy's record of unsaved deliveries, in order (an agent's entry has none). */
async function pendingUsers(h: Harness): Promise<(string | undefined)[]> {
  return (await PendingRecord.load({ fs: nodeStateFs, dir: h.state.agentDir(ROOMY_ID) })).entries.map((e) => e.user);
}

/** What every failure must leave: roomy's files byte-identical, no user ID logged, the container removed once. */
async function expectNothingErased(h: Harness, was: Record<string, string>, reason: EraseFailureReason) {
  expect(await tree(h)).toEqual(was);
  expect(
    h.logger.entries
      .filter((e) => e.event === 'state.erase_failed')
      .map((e) => [e.level, e.fields['asset'], e.fields['reason']]),
  ).toEqual([['error', 'workspace', reason]]);
  for (const e of h.logger.entries)
    expect(
      JSON.stringify({ ...e.fields, error: (e.fields['error'] as Error | undefined)?.message ?? '' }),
    ).not.toContain('ivy');
  expect(h.runtime.calls.filter((c) => c.endsWith(' remove'))).toHaveLength(h.runtime.oneShots.length);
}

describe('an erase of a persisted /workspace (docs/plans/chat.md 5.13; rulings R74, R170)', () => {
  it("reset-state user= erases that user's rows and bytes, every other user's intact", async () => {
    const h = await savedRoomy();
    h.runtime.onOneShot = eraser('ivy');
    const beforeFile = await storedWorkspace(h);
    const stored = await readFile(beforeFile);
    const before = await readStoredEntries(beforeFile, 'workspace', (f) => h.state.stream(f));
    const pointer = present(await h.state.readAgentPointer(ROOMY_ID), "roomy's pointer, before");
    await h.state.setFull(h.state.agentDir(ROOMY_ID), 'workspace', true);
    expect(await erase(h, 'ivy')).toEqual([
      {
        type: 'erased',
        identity: 'main/-/roomy',
        asset: 'workspace',
        files: IVY_FILES,
        bytes: IVY_BYTES,
        pendingMessages: 1,
      },
      { type: 'erase_done' },
    ]);
    const shot = present(h.runtime.oneShots[0], 'the one-shot run');
    // The tag of the recorded image, `asha-image-suite-erase-space:<64 hex>`, never another image's.
    const [repository, digest = ''] = shot.spec.image.split(':');
    expect([repository, Buffer.from(digest, 'hex').toString('hex')]).toEqual([`asha-image-${SPACE_IMAGE}`, digest]);
    expect(digest).toHaveLength(SHA256_HEX);
    expect(shot.spec).toMatchObject({
      args: ['erase-user', '--channel', 'main', '--user', 'ivy'],
      timeoutMs: ERASE_BOUND_MS,
      maxStdoutBytes: ERASE_STDOUT_BYTES,
    });
    // Its restore: the saved /workspace, byte for byte, and no /memory.
    expect(sha(shot.workspace)).toBe(sha(stored));
    expect(shot.memory).toEqual(Buffer.alloc(0));
    expect(h.runtime.calls.filter((c) => c.startsWith('oneShot'))).toEqual([
      `oneShot ${shot.spec.name} run`,
      `oneShot ${shot.spec.name} copyOut /workspace`,
      `oneShot ${shot.spec.name} remove`,
    ]);
    const after = present(await h.state.readAgentPointer(ROOMY_ID), "roomy's pointer, after");
    expect(after.generation).toBe(pointer.generation + 1);
    expect(Object.keys(after.assets)).toEqual(['workspace']);
    // The next pointer follows the same delivery under the same handle, recipe, image and schema.
    expect(after).toMatchObject({
      lastDelivery: pointer.lastDelivery,
      handle: pointer.handle,
      recipe: pointer.recipe,
      image: pointer.image,
      source: pointer.source,
      schema: pointer.schema,
    });
    expect(pointer.lastDelivery).not.toBeNull();
    const afterFile = await storedWorkspace(h);
    const kept = await readStoredEntries(afterFile, 'workspace', (f) => h.state.stream(f));
    // Every other person's file and the shared one, each the same sha256; ivy's two are gone.
    const others = Object.fromEntries(
      Object.entries(filesOf(before)).filter(([k]) => k !== `workspace/${IVY}` && k !== `workspace/${IVY}.partial`),
    );
    expect(Object.keys(others).sort(byCodeUnit)).toEqual(
      [`workspace/${JACK}`, `workspace/${fileOf('kim')}`, 'workspace/notes.md'].sort(byCodeUnit),
    );
    expect(filesOf(kept)).toEqual(others);
    const bytes = await readFile(afterFile);
    expect(bytes.includes(Buffer.from('ivy: a chat'))).toBe(false);
    expect(bytes.includes(Buffer.from('ivy: a copy'))).toBe(false);
    // The previous generation is gone, and the smaller workspace is no longer full.
    expect((await readdir(h.state.agentDir(ROOMY_ID))).filter((n) => n.startsWith('gen-'))).toEqual([
      `gen-${String(after.generation)}`,
    ]);
    expect((await h.state.list()).assets.find((a) => a.identity === 'main/-/roomy')).toMatchObject({
      asset: 'workspace',
      full: false,
    });
    expect(await pendingUsers(h)).toEqual(['jack']);
    expect(
      h.logger.entries
        .filter((e) => e.event.startsWith('state.erase') || e.event === 'state.user_erased')
        .map((e) => [e.level, e.event, e.fields]),
    ).toEqual([
      ['info', 'state.erase_started', { identity: 'main/-/roomy', asset: 'workspace' }],
      [
        'info',
        'state.user_erased',
        { identity: 'main/-/roomy', asset: 'workspace', files: IVY_FILES, bytes: IVY_BYTES },
      ],
    ]);
    for (const e of h.logger.entries) expect(JSON.stringify(e.fields)).not.toContain('ivy');
  });

  it('says no_memory of the workspace, promoting nothing, for a person with no file; their unsaved input still goes', async () => {
    const h = await savedRoomy();
    const pointer = present(await h.state.readAgentPointer(ROOMY_ID), "roomy's pointer, before");
    // The default one-shot: 0 files and 0 bytes, its /workspace as it was given.
    expect(await erase(h, 'jack')).toEqual([
      { type: 'no_memory', identity: 'main/-/roomy', asset: 'workspace', pendingMessages: 1 },
      { type: 'erase_done' },
    ]);
    expect(present(await h.state.readAgentPointer(ROOMY_ID), "roomy's pointer, after")).toEqual(pointer);
    expect(await pendingUsers(h)).toEqual(['ivy']);
  });

  it.each<[string, (root: string) => Promise<void>, OneShotScript, EraseFailureReason]>([
    [
      'an image whose state schema is not the saved one',
      (r) =>
        writeFile(
          join(r, `images/${SPACE_IMAGE}/image.json`),
          JSON.stringify({ tools: [], eraseUser: true, stateSchema: OTHER_SCHEMA }),
        ),
      eraser('ivy'),
      'erase_unsupported',
    ],
    ['a non-zero exit', () => Promise.resolve(), () => Promise.resolve({ run: exited('', 1) }), 'exit_nonzero'],
    ['the 60 s bound passed', () => Promise.resolve(), () => Promise.resolve({ run: { kind: 'timeout' } }), 'timeout'],
    ['a line naming the user', () => Promise.resolve(), () => Promise.resolve({ run: exited('ivy\n') }), 'bad_output'],
    [
      'a failed copy out',
      () => Promise.resolve(),
      () => Promise.resolve({ run: exited(line(IVY_FILES, IVY_BYTES)) }),
      'save_failed',
    ],
    [
      "an image that takes another person's file too",
      () => Promise.resolve(),
      () =>
        Promise.resolve({
          run: exited(line(IVY_FILES, IVY_BYTES)),
          workspaceAfter: workspace([IVY, `${IVY}.partial`, JACK]),
        }),
      'erase_not_subset',
    ],
  ])(
    '%s: erase_failed with exactly its reason, the previous generation byte-identical, no user ID logged, the container removed',
    async (_what, change, script, reason) => {
      const h = await savedRoomy(change);
      const was = await tree(h);
      h.runtime.onOneShot = script;
      expect(await erase(h, 'ivy')).toEqual([
        { type: 'erase_failed', identity: 'main/-/roomy', reason, pendingMessages: 0 },
        { type: 'erase_done' },
      ]);
      await expectNothingErased(h, was, reason);
      expect(h.runtime.oneShots).toHaveLength(reason === 'erase_unsupported' ? 0 : 1);
    },
  );

  it.each([
    ['a file added', () => workspace([IVY, `${IVY}.partial`], { 'new.md': 'x' })],
    ['the shared file rewritten', () => workspace([IVY, `${IVY}.partial`], { 'notes.md': 'shared notes, less ivy' })],
    ['her .partial left behind', () => workspace([IVY])],
  ])('a copy that is not a subset keeps the previous generation: %s', async (_what, after) => {
    const h = await savedRoomy();
    const was = await tree(h);
    h.runtime.onOneShot = () => Promise.resolve({ run: exited(line(IVY_FILES, IVY_BYTES)), workspaceAfter: after() });
    expect(await erase(h, 'ivy')).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'erase_not_subset', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    await expectNothingErased(h, was, 'erase_not_subset');
    // The check comes before the record: her unsaved input is kept with the generation.
    expect(await pendingUsers(h)).toEqual(['ivy', 'jack']);
  });

  it('a container that never answers is bounded: the runtime is given the 60 s bound, and its timeout fails only this erase', async () => {
    const h = await savedRoomy();
    const was = await tree(h);
    h.runtime.onOneShot = () => Promise.resolve({ run: { kind: 'timeout' } });
    expect(await erase(h, 'ivy')).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'timeout', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    const shot = present(h.runtime.oneShots[0], 'the one-shot run');
    expect([shot.spec.timeoutMs, shot.spec.maxStdoutBytes]).toEqual([ERASE_BOUND_MS, ERASE_STDOUT_BYTES]);
    await expectNothingErased(h, was, 'timeout');
    // Released: the identity is erased again once the image answers.
    h.runtime.onOneShot = eraser('ivy');
    expect(((await erase(h, 'ivy')) as StateEraseEvent[])[0]).toMatchObject({ type: 'erased', asset: 'workspace' });
  });

  it('an image without eraseUser still reports workspace kept, as does a memory image, beside the workspace it erases', async () => {
    const r = await root();
    const { home } = await saveAgent({ root: r }, 'keeper', {
      '/memory': assetTar('memory', MEMORY),
      '/workspace': assetTar('workspace', { 'notes.md': 'shared notes' }),
    });
    await saveAgent({ root: r, home }, 'roomy', { '/workspace': workspace([]) });
    await saveAgent({ root: r, home }, 'tally', { '/workspace': workspace([]) });
    const h = await harness({ root: r, home });
    const keeperWas = await tree(h, 'keeper');
    const tallyWas = await tree(h, 'tally');
    const keeperPointer = present(
      await h.state.readAgentPointer({ channel: 'main', team: null, name: 'keeper' }),
      "keeper's pointer, before",
    );
    // The listing marks the one workspace an erase reaches, by the same check (R197).
    expect((await h.supervisor.state.list()).assets.map((a) => [a.identity, a.asset, a.erasable ?? false])).toEqual([
      ['main/-/keeper', 'memory', false],
      ['main/-/keeper', 'workspace', false],
      ['main/-/roomy', 'workspace', true],
      ['main/-/tally', 'workspace', false],
    ]);
    h.runtime.onOneShot = (spec, memory, given) =>
      spec.image.startsWith(`asha-image-${SPACE_IMAGE}:`)
        ? eraser('ivy')(spec, memory, given)
        : Promise.resolve({
            run: exited(line(1, IVY_MEMORY_BYTES)),
            memoryAfter: assetTar('memory', { 'bbbb/semantic.json': MEMORY['bbbb/semantic.json'] }),
          });
    expect(await erase(h, 'ivy', { channel: 'main' })).toEqual([
      { type: 'erased', identity: 'main/-/keeper', files: 1, bytes: IVY_MEMORY_BYTES, pendingMessages: 0 },
      {
        type: 'erased',
        identity: 'main/-/roomy',
        asset: 'workspace',
        files: IVY_FILES,
        bytes: IVY_BYTES,
        pendingMessages: 0,
      },
      { type: 'kept', kind: 'agent', identity: 'main/-/keeper', asset: 'workspace' },
      { type: 'kept', kind: 'agent', identity: 'main/-/tally', asset: 'workspace' },
      { type: 'erase_done' },
    ]);
    // The keeper's one-shot was given its /memory alone; the tally's files are untouched, the keeper's workspace too.
    expect(h.runtime.oneShots.map((s) => [s.memory.length > 0, s.workspace.length > 0])).toEqual([
      [true, false],
      [false, true],
    ]);
    expect(await tree(h, 'tally')).toEqual(tallyWas);
    const keeperIs = await tree(h, 'keeper');
    const workspaceTar = (t: Record<string, string>) =>
      Object.entries(t).find(([k]) => k.endsWith('/workspace.tar'))?.[1];
    expect(workspaceTar(keeperIs)).toBe(workspaceTar(keeperWas));
    // The keeper's carried workspace keeps its record, and its pointer the same delivery and handle.
    const keeperAfter = present(
      await h.state.readAgentPointer({ channel: 'main', team: null, name: 'keeper' }),
      "keeper's pointer, after",
    );
    expect(keeperAfter.assets.workspace).toEqual(keeperPointer.assets.workspace);
    expect(keeperAfter).toMatchObject({ lastDelivery: keeperPointer.lastDelivery, handle: keeperPointer.handle });
    // An image without eraseUser named alone erases nothing, and says its workspace is kept (R197).
    expect(await erase(h, 'ivy', { channel: 'main', name: 'tally' })).toEqual([
      { type: 'kept', kind: 'agent', identity: 'main/-/tally', asset: 'workspace' },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots).toHaveLength(2);
  });

  it("a memory image's workspace is kept: one whose agent persists /workspace alone is nothing to erase", async () => {
    const r = await root();
    const { home } = await saveAgent({ root: r }, 'scribe', { '/workspace': workspace([]) });
    await saveAgent({ root: r, home }, 'roomy', { '/workspace': workspace([]) });
    const h = await harness({ root: r, home });
    const scribeWas = await tree(h, 'scribe');
    expect(await erase(h, 'ivy', { channel: 'main', name: 'scribe' })).toEqual([
      { type: 'kept', kind: 'agent', identity: 'main/-/scribe', asset: 'workspace' },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots).toEqual([]);
    h.runtime.onOneShot = eraser('ivy');
    expect(await erase(h, 'ivy', { channel: 'main' })).toEqual([
      {
        type: 'erased',
        identity: 'main/-/roomy',
        asset: 'workspace',
        files: IVY_FILES,
        bytes: IVY_BYTES,
        pendingMessages: 0,
      },
      { type: 'kept', kind: 'agent', identity: 'main/-/scribe', asset: 'workspace' },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots).toHaveLength(1);
    expect(await tree(h, 'scribe')).toEqual(scribeWas);
  });

  it('erases one asset an identity: saved memory first, its workspace then kept, whatever its image now declares', async () => {
    const r = await root();
    const { home } = await saveAgent({ root: r }, 'keeper', {
      '/memory': assetTar('memory', MEMORY),
      '/workspace': workspace([]),
    });
    // Its image no longer keeps memory and erases a workspace: the saved memory is still what the erase reaches.
    await writeFile(
      join(r, 'images/keeper-image/image.json'),
      JSON.stringify({ tools: [], eraseUser: true, stateSchema: 1 }),
    );
    const h = await harness({ root: r, home });
    h.runtime.onOneShot = (_spec, memory) =>
      Promise.resolve({
        run: exited(line(1, IVY_MEMORY_BYTES)),
        memoryAfter: memory.length === 0 ? undefined : assetTar('memory', { 'bbbb/semantic.json': 'jack likes red' }),
      });
    expect(await erase(h, 'ivy', { channel: 'main', name: 'keeper' })).toEqual([
      { type: 'erased', identity: 'main/-/keeper', files: 1, bytes: IVY_MEMORY_BYTES, pendingMessages: 0 },
      { type: 'kept', kind: 'agent', identity: 'main/-/keeper', asset: 'workspace' },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots.map((s) => [s.memory.length > 0, s.workspace.length > 0])).toEqual([[true, false]]);
  });

  it('a broken image definition of one workspace never stops the channel: that workspace is erase_unsupported, the rest is erased', async () => {
    const r = await root();
    const { home } = await saveAgent({ root: r }, 'keeper', { '/memory': assetTar('memory', MEMORY) });
    await saveAgent({ root: r, home }, 'roomy', { '/workspace': workspace([]) });
    await saveAgent({ root: r, home }, 'tally', { '/workspace': workspace([]) });
    // The tally's image.json no longer parses as a manifest: an unknown field.
    await writeFile(join(r, `images/${PLAIN_IMAGE}/image.json`), JSON.stringify({ tools: [], colour: 'blue' }));
    const h = await harness({ root: r, home });
    const tallyWas = await tree(h, 'tally');
    expect((await h.supervisor.state.list()).assets.find((a) => a.identity === 'main/-/tally')).toMatchObject({
      erasable: true,
    });
    h.runtime.onOneShot = (spec, memory, given) =>
      spec.image.startsWith(`asha-image-${SPACE_IMAGE}:`)
        ? eraser('ivy')(spec, memory, given)
        : Promise.resolve({
            run: exited(line(1, IVY_MEMORY_BYTES)),
            memoryAfter: assetTar('memory', { 'bbbb/semantic.json': MEMORY['bbbb/semantic.json'] }),
          });
    expect(await erase(h, 'ivy', { channel: 'main' })).toEqual([
      { type: 'erased', identity: 'main/-/keeper', files: 1, bytes: IVY_MEMORY_BYTES, pendingMessages: 0 },
      {
        type: 'erased',
        identity: 'main/-/roomy',
        asset: 'workspace',
        files: IVY_FILES,
        bytes: IVY_BYTES,
        pendingMessages: 0,
      },
      { type: 'erase_failed', identity: 'main/-/tally', reason: 'erase_unsupported', pendingMessages: 0 },
      { type: 'kept', kind: 'agent', identity: 'main/-/keeper', asset: 'workspace' },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots).toHaveLength(2);
    expect(await tree(h, 'tally')).toEqual(tallyWas);
  });

  it('an image no longer defined fails erase_unsupported, as memory does, and its saved workspace stays', async () => {
    const h = await savedRoomy((r) => rm(join(r, `images/${SPACE_IMAGE}`), { recursive: true }));
    const was = await tree(h);
    expect((await h.supervisor.state.list()).assets.find((a) => a.identity === 'main/-/roomy')).toMatchObject({
      erasable: true,
    });
    for (const selector of [{ channel: 'main', name: 'roomy' }, { channel: 'main' }])
      expect(await erase(h, 'ivy', selector), JSON.stringify(selector)).toEqual([
        { type: 'erase_failed', identity: 'main/-/roomy', reason: 'erase_unsupported', pendingMessages: 0 },
        { type: 'erase_done' },
      ]);
    expect(h.runtime.oneShots).toEqual([]);
    expect(await tree(h)).toEqual(was);
  });

  it('an image built without the erase label fails erase_unsupported, though its image.json declared it when the erase was asked', async () => {
    const h = await savedRoomy();
    const was = await tree(h);
    const prepared = await h.supervisor.state.prepareErase({ channel: 'main', name: 'roomy' }, 'ivy');
    if (!prepared.ok) throw new Error(`refused: ${prepared.reason}`);
    // The image changed between the request and the build: the label is checked on the image built.
    await writeFile(join(h.root, `images/${SPACE_IMAGE}/image.json`), JSON.stringify({ tools: [] }));
    const events: StateEraseEvent[] = [];
    await prepared.run((e) => events.push(e));
    expect(events).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'erase_unsupported', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots).toEqual([]);
    expect(await tree(h)).toEqual(was);
  });

  it('a workspace that went while the erase waited fails save_failed', async () => {
    const h = await savedRoomy();
    const prepared = await h.supervisor.state.prepareErase({ channel: 'main', name: 'roomy' }, 'ivy');
    if (!prepared.ok) throw new Error(`refused: ${prepared.reason}`);
    await rm(h.state.agentDir(ROOMY_ID), { recursive: true });
    const events: StateEraseEvent[] = [];
    await prepared.run((e) => events.push(e));
    expect(events).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'save_failed', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots).toEqual([]);
  });

  it('a pointer that no longer names its workspace when the erase runs fails save_failed (the review of T7, M10)', async () => {
    const h = await savedRoomy();
    const prepared = await h.supervisor.state.prepareErase({ channel: 'main', name: 'roomy' }, 'ivy');
    if (!prepared.ok) throw new Error(`refused: ${prepared.reason}`);
    const pointerFile = join(h.state.agentDir(ROOMY_ID), 'current.json');
    const pointer = JSON.parse(await readFile(pointerFile, 'utf8')) as { assets: Record<string, unknown> };
    await writeFile(pointerFile, JSON.stringify({ ...pointer, assets: {} }));
    const events: StateEraseEvent[] = [];
    await prepared.run((e) => events.push(e));
    expect(events).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'save_failed', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    expect(h.runtime.oneShots).toEqual([]);
  });

  it("a copy past the workspace's bound of 256 files fails save_failed, not held to memory's bound", async () => {
    const h = await savedRoomy();
    const was = await tree(h);
    // Files named as a person's are: the failure names none of them.
    const many = Object.fromEntries(
      Array.from({ length: WORKSPACE_MAX_FILES }, (_, i) => [fileOf(`p${String(i)}`), 'x']),
    );
    h.runtime.onOneShot = () =>
      Promise.resolve({ run: exited(line(IVY_FILES, IVY_BYTES)), workspaceAfter: workspace([IVY], many) });
    expect(await erase(h, 'ivy')).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'save_failed', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    await expectNothingErased(h, was, 'save_failed');
    expect(JSON.stringify(h.logger.entries.map((e) => [e.fields, String(e.fields['error'])]))).not.toMatch(
      /u-[0-9a-f]{32}/,
    );
  });

  it('a line of 0 files and 0 bytes over a changed copy fails erase_not_subset, never no_memory', async () => {
    const h = await savedRoomy();
    const was = await tree(h);
    h.runtime.onOneShot = () =>
      Promise.resolve({ run: exited(line(0, 0)), workspaceAfter: workspace([IVY, `${IVY}.partial`]) });
    expect(await erase(h, 'ivy')).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'erase_not_subset', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    await expectNothingErased(h, was, 'erase_not_subset');
  });

  it('a file that stays may change its times, not its mode: an executable bit set is erase_not_subset (ruling R201)', async () => {
    const h = await savedRoomy();
    const was = await tree(h);
    h.runtime.onOneShot = () =>
      Promise.resolve({
        run: exited(line(IVY_FILES, IVY_BYTES)),
        workspaceAfter: workspace([IVY, `${IVY}.partial`], {}, { executable: [JACK] }),
      });
    expect(await erase(h, 'ivy')).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'erase_not_subset', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    await expectNothingErased(h, was, 'erase_not_subset');
    // The same erase with every time changed and no mode: erased.
    h.runtime.onOneShot = () =>
      Promise.resolve({
        run: exited(line(IVY_FILES, IVY_BYTES)),
        workspaceAfter: workspace([IVY, `${IVY}.partial`], {}, { mtime: 0o7777777 }),
      });
    expect(((await erase(h, 'ivy')) as StateEraseEvent[])[0]).toMatchObject({ type: 'erased', asset: 'workspace' });
  });

  it("a workspace's failed check logs which check and how many files, never a file's name", async () => {
    const h = await savedRoomy();
    h.runtime.onOneShot = () =>
      Promise.resolve({
        run: exited(line(IVY_FILES, IVY_BYTES)),
        workspaceAfter: workspace([IVY, `${IVY}.partial`], { [JACK]: 'jack: less a row', 'new.md': 'x' }),
      });
    await erase(h, 'ivy');
    const failure = present(
      h.logger.entries.find((e) => e.event === 'state.erase_failed'),
      'the failure record',
    );
    expect((failure.fields['error'] as Error).message).toBe(
      '1 entries are new, 1 files changed: the copy is not the saved workspace less what the erase reported',
    );
    expect(JSON.stringify(h.logger.entries)).not.toMatch(/u-[0-9a-f]{32}/);
  });

  it('the erase keeps the model ladder rung its pointer names, as every other promote does (R8)', async () => {
    const h = await savedRoomy();
    const pointerFile = join(h.state.agentDir(ROOMY_ID), 'current.json');
    const ladder = { id: 'suite-ladder', model: 'suite-rung-2' };
    await writeFile(pointerFile, JSON.stringify({ ...JSON.parse(await readFile(pointerFile, 'utf8')), ladder }));
    h.runtime.onOneShot = eraser('ivy');
    expect(((await erase(h, 'ivy')) as StateEraseEvent[])[0]).toMatchObject({ type: 'erased', asset: 'workspace' });
    expect(present(await h.state.readAgentPointer(ROOMY_ID), "roomy's pointer, after").ladder).toEqual(ladder);
  });

  it('an online agent is refused, before anything is erased for any identity', async () => {
    const r = await root();
    const first = await saveAgent({ root: r }, 'keeper', { '/memory': assetTar('memory', MEMORY) });
    await saveAgent({ root: r, home: first.home }, 'roomy', { '/workspace': workspace([]) });
    const h = await harness({ root: r, home: first.home });
    const keeperWas = await tree(h, 'keeper');
    await h.supervisor.launchNew('roomy', h.main, h.sink);
    const refused = { ok: false, reason: 'online', detail: 'main/-/roomy is online; stop it first (asha --stop)' };
    expect(await erase(h, 'ivy')).toEqual(refused);
    expect(await erase(h, 'ivy', { channel: 'main' })).toEqual(refused);
    expect(h.runtime.oneShots).toEqual([]);
    expect(await tree(h, 'keeper')).toEqual(keeperWas);
    // Offline again, it is erased: the default image holds nothing of her.
    await h.supervisor.stopAll('daemon stopping');
    expect(((await erase(h, 'ivy')) as StateEraseEvent[])[0]).toEqual({
      type: 'no_memory',
      identity: 'main/-/roomy',
      asset: 'workspace',
      pendingMessages: 0,
    });
  });

  it('holds the identity in use while it runs: a launch is refused identity_in_use, a second erase as online', async () => {
    const h = await savedRoomy();
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    h.runtime.onOneShot = async (spec, memory, given) => {
      await held;
      return eraser('ivy')(spec, memory, given);
    };
    const prepared = await h.supervisor.state.prepareErase({ channel: 'main', name: 'roomy' }, 'ivy');
    if (!prepared.ok) throw new Error(`refused: ${prepared.reason}`);
    const running = prepared.run(() => undefined);
    await expect(h.supervisor.launchNew('roomy', h.main, h.sink)).rejects.toThrow(new IdentityInUse('main/-/roomy'));
    expect(await h.supervisor.state.prepareErase({ channel: 'main', name: 'roomy' }, 'jack')).toEqual({
      ok: false,
      reason: 'online',
      detail: 'main/-/roomy is online; stop it first (asha --stop)',
    });
    finish();
    await running;
    expect(await h.supervisor.state.reset({ channel: 'main', name: 'roomy' })).toMatchObject({ ok: true });
  });

  it("a user's unsaved delivery is not re-sent after the workspace erase", async () => {
    const h = await savedRoomy();
    h.runtime.onOneShot = eraser('ivy');
    expect(((await erase(h, 'ivy')) as StateEraseEvent[])[0]).toMatchObject({ type: 'erased', pendingMessages: 1 });
    const erasedTar = await readFile(await storedWorkspace(h));
    // The next launch restores the erased workspace and re-sends jack's input alone: ivy's, before it, is gone.
    const next = await harness({ root: h.root, home: h.home });
    await next.supervisor.launchNew('roomy', next.main, next.sink);
    const c = next.container();
    await until(() => {
      expect(next.inbox.get(c)).toHaveLength(1);
    });
    const [resent] = present(next.inbox.get(c), `inbox for ${c}`);
    expect([present(resent, 'the re-sent delivery').message.text, resent?.message.user]).toEqual([
      'unsaved from jack',
      'jack',
    ]);
    expect(sha(present(present(next.runtime.contents.get(c), 'contents').get('/workspace'), 'its /workspace'))).toBe(
      sha(erasedTar),
    );
    // Acknowledged and saved, it leaves the record empty, and nothing follows it.
    next.ack(c, present(resent, 'the re-sent delivery'));
    await until(async () => {
      expect(await pendingUsers(next)).toEqual([]);
    });
    expect(next.inbox.get(c)).toHaveLength(1);
    await next.supervisor.stopAll('daemon stopping');
  });
});

describe("the erase's check over a workspace, without the image (R16; R114)", () => {
  const f = (name: string, text: string): TarEntry => ({
    name: `workspace/${name}`,
    type: 'file',
    size: text.length,
    sha256: sha(text),
  });
  const before: TarEntry[] = [
    { name: 'workspace', type: 'directory' },
    ...Object.entries(WORKSPACE).map(([k, v]) => f(k, v)),
  ];
  const less = (...names: string[]) => before.filter((e) => !names.includes(e.name.slice('workspace/'.length)));

  it("the copy passes subsetProblem when one person's file is gone and the others are unchanged", () => {
    expect(subsetProblem(before, less(IVY, `${IVY}.partial`), { files: IVY_FILES, bytes: IVY_BYTES })).toBeUndefined();
    const jacks = present(WORKSPACE[JACK], 'jack').length;
    expect(subsetProblem(before, less(JACK), { files: 1, bytes: jacks })).toBeUndefined();
    // The .partial left behind is a file the erase reported and did not remove.
    expect(subsetProblem(before, less(IVY), { files: IVY_FILES, bytes: IVY_BYTES })).toBe(
      `1 files and ${String(present(WORKSPACE[IVY], 'ivy').length)} bytes were removed, and the erase reported 2 and ${String(IVY_BYTES)}`,
    );
  });

  it("a file's mode is part of the check, its times are not (ruling R201)", () => {
    const kept = less(IVY, `${IVY}.partial`);
    const executable = kept.map((e) => (e.name === `workspace/${JACK}` ? { ...e, executable: true as const } : e));
    expect(subsetProblem(before, executable, { files: IVY_FILES, bytes: IVY_BYTES })).toBe(
      `workspace/${JACK} changed its mode`,
    );
    expect(subsetProblem(executable, kept, { files: 0, bytes: 0 })).toBe(`workspace/${JACK} changed its mode`);
  });

  it('a rewritten file fails it as erase_not_subset', async () => {
    const rewritten = less(IVY, `${IVY}.partial`).map((e) =>
      e.name === `workspace/${JACK}` ? f(JACK, 'jack: a chat about red, less a row') : e,
    );
    expect(subsetProblem(before, rewritten, { files: IVY_FILES, bytes: IVY_BYTES })).toBe(`workspace/${JACK} changed`);
    // The daemon's reason for it, the generation kept.
    const h = await savedRoomy();
    const was = await tree(h);
    h.runtime.onOneShot = () =>
      Promise.resolve({
        run: exited(line(IVY_FILES, IVY_BYTES)),
        workspaceAfter: workspace([IVY, `${IVY}.partial`], { [JACK]: 'jack: a chat about red, less a row' }),
      });
    expect(await erase(h, 'ivy')).toEqual([
      { type: 'erase_failed', identity: 'main/-/roomy', reason: 'erase_not_subset', pendingMessages: 0 },
      { type: 'erase_done' },
    ]);
    await expectNothingErased(h, was, 'erase_not_subset');
  });
});
