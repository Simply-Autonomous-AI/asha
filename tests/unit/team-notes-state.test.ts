// Team notes as saved state (docs/plans/archive/team-notes.md R15, R16; A19, A20): listed by GET /v1/state's supervisor as
// `kind: 'team'`; removed by `all`, by `channel=` (that channel's user files alone), by `notes=<team>`, never by
// `name=`; a user's file erased with the user; and every one of those refused `online` while a member of the team is
// online — over the real supervisor, state store and notes store on a temporary home. And the supervisor's notes
// routes over real launches (R4, R5, R12): a member writes as itself for its conversation's user; a solo agent and one
// a member launched are not members, and only the member's welcome names notes.

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { userKey } from '../../src/daemon/notes/index.js';
import { ErasePrinter, removedLines } from '../../src/shared/state-lines.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { StateEraseEvent } from '../../src/shared/protocol.js';
import { DISK_LOAD_TIMEOUT_MS, harness, persistenceRoot, type Harness } from '../helpers/persistence.js';

// Real writes and fsyncs: the timeout of disk load (tests/helpers/persistence.ts).
vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const AT = '2026-12-07T00:00:00.000Z';
const ONLINE = 'team noted is online on channel lab; stop it first (asha --stop)';
const ALICE_MAIN = `noted/user/main/${userKey('main', 'alice')}`;
const BOB_MAIN = `noted/user/main/${userKey('main', 'bob')}`;
const ALICE_LAB = `noted/user/lab/${userKey('lab', 'alice')}`;

/** A fixture root with team `noted` (one member, pat, and two kinds) beside the persistence teams. */
async function notedRoot(): Promise<string> {
  const root = await persistenceRoot();
  await mkdir(join(root, 'teams/noted'), { recursive: true });
  // pat may launch helper (a recipe of its folder on its image and model), so a member-launched agent is at hand.
  const pat = JSON.parse(await readFile(join(root, 'teams/mixed/pat.json'), 'utf8')) as Record<string, unknown>;
  await writeFile(
    join(root, 'teams/noted/pat.json'),
    JSON.stringify({ ...pat, launch: { recipes: ['helper'], maxPerConversation: 1 } }),
  );
  await writeFile(join(root, 'teams/noted/helper.json'), JSON.stringify({ ...pat, id: 'helper' }));
  await writeFile(
    join(root, 'teams/noted/team.json'),
    JSON.stringify({
      id: 'noted',
      description: 'Keeps notes.',
      entry: 'pat',
      members: [{ name: 'pat', recipe: 'pat.json' }],
      notes: {
        kinds: [
          { kind: 'fact', scope: 'server', writers: ['pat'] },
          { kind: 'pref', scope: 'user', writers: ['pat'] },
        ],
      },
    }),
  );
  return root;
}

/** A harness with notes: noted's server note, alice's two and bob's one on main, alice's on lab, and t2's server note. */
async function seeded(): Promise<Harness> {
  const h = await harness({ root: await notedRoot(), notes: true, clock: () => new Date(AT) });
  const notes = present(h.notes, 'the notes store');
  const write = (team: string, scope: 'server' | 'user', channel: string, user: string, key: string) =>
    notes.write({
      team,
      scope,
      kind: scope === 'server' ? 'fact' : 'pref',
      key,
      text: scope === 'server' ? 'a=b' : 'photoreal',
      evidence: [],
      author: 'pat',
      origin: { channel, conversation: 'c1' },
      user,
    });
  await write('noted', 'server', 'main', 'alice', 'k');
  await write('noted', 'user', 'main', 'alice', 'one');
  await write('noted', 'user', 'main', 'alice', 'two');
  await write('noted', 'user', 'main', 'bob', 'one');
  await write('noted', 'user', 'lab', 'alice', 'one');
  await write('t2', 'server', 'main', 'alice', 'k');
  return h;
}

const pathOf = (h: Harness, identity: string): string =>
  identity.endsWith('/server')
    ? join(h.home, 'state/teams', identity.split('/')[0] ?? '', 'notes/server.json')
    : join(
        h.home,
        'state/teams',
        identity.split('/')[0] ?? '',
        'notes',
        `${identity.split('/').slice(1).join('/')}.json`,
      );
const bytesOf = async (h: Harness, identity: string): Promise<number> => (await stat(pathOf(h, identity))).size;

/** Every notes identity left on disk, sorted. */
async function left(h: Harness): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries)
      if (e.isDirectory()) await walk(join(dir, e.name), `${prefix}${e.name}/`);
      else out.push(`${prefix}${e.name}`.replace('/notes/', '/').slice(0, -'.json'.length));
  };
  await walk(join(h.home, 'state', 'teams'), '');
  return out.sort(byCodeUnit);
}

const ALL = [ALICE_LAB, ALICE_MAIN, BOB_MAIN, 'noted/server', 't2/server'].sort(byCodeUnit);

/** A reset's answer removing `identities`, each with its file's bytes as they stand now. */
async function removedAll(h: Harness, identities: readonly string[]) {
  return {
    ok: true,
    removed: await Promise.all(
      identities.map(async (identity) => ({
        kind: 'team',
        identity,
        asset: 'notes',
        bytes: await bytesOf(h, identity),
      })),
    ),
  };
}

/** Launches team noted on channel lab: a member of it online there. */
async function online(h: Harness): Promise<void> {
  await h.supervisor.launchTeam('noted', h.channels.get('lab'), h.teamSink);
}

describe('team notes as saved state (team-notes R15)', () => {
  it('GET /v1/state lists each notes file as kind team, full false', async () => {
    const h = await seeded();
    const listed = await h.supervisor.state.list();
    const teams = listed.assets.filter((a) => a.kind === 'team');
    expect(teams).toEqual(
      await Promise.all(
        ALL.map(async (identity) => ({
          kind: 'team',
          identity,
          asset: 'notes',
          bytes: await bytesOf(h, identity),
          savedAt: AT,
          full: false,
          tainted: false,
        })),
      ),
    );
  });

  it('all removes every team’s notes, each printed removed team <identity> notes (<n> bytes)', async () => {
    const h = await seeded();
    const bytes = Object.fromEntries(await Promise.all(ALL.map(async (i) => [i, await bytesOf(h, i)] as const)));
    const reset = await h.supervisor.state.reset({ all: true });
    expect(reset).toEqual({
      ok: true,
      removed: ALL.map((identity) => ({ kind: 'team', identity, asset: 'notes', bytes: bytes[identity] })),
    });
    expect(removedLines(reset.ok ? reset.removed : [])).toEqual(
      ALL.map((identity) => `removed team ${identity} notes (${String(bytes[identity])} bytes)`),
    );
    expect(await left(h)).toEqual([]);
  });

  it('channel=main removes only the main user files; channel=main name=a none', async () => {
    const h = await seeded();
    const named = await h.supervisor.state.reset({ channel: 'main', name: 'a' });
    expect(named).toEqual({
      ok: false,
      reason: 'nothing_matches',
      detail: 'nothing saved matches channel=main name=a',
    });
    expect(await left(h)).toEqual(ALL);
    const expected = await removedAll(h, [ALICE_MAIN, BOB_MAIN].sort(byCodeUnit));
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual(expected);
    expect(await left(h)).toEqual([ALICE_LAB, 'noted/server', 't2/server'].sort(byCodeUnit));
  });

  it('notes=noted removes all of noted’s and none of t2’s; a team with none is nothing_matches', async () => {
    const h = await seeded();
    const expected = await removedAll(h, [ALICE_LAB, ALICE_MAIN, BOB_MAIN, 'noted/server'].sort(byCodeUnit));
    expect(await h.supervisor.state.resetNotes('noted')).toEqual(expected);
    expect(await left(h)).toEqual(['t2/server']);
    expect(await h.supervisor.state.resetNotes('t9')).toEqual({
      ok: false,
      reason: 'nothing_matches',
      detail: 'nothing saved matches notes=t9',
    });
  });

  it('with a member of noted online on lab, all, notes=noted and channel=main are each refused online, nothing removed', async () => {
    const h = await seeded();
    await online(h);
    const refused = { ok: false, reason: 'online', detail: ONLINE };
    expect(await h.supervisor.state.reset({ all: true })).toEqual(refused);
    expect(await h.supervisor.state.resetNotes('noted')).toEqual(refused);
    expect(await h.supervisor.state.reset({ channel: 'main' })).toEqual(refused);
    expect(await left(h)).toEqual(ALL);
    // A channel where noted keeps no user file names none of noted's notes: not refused for the team.
    expect(await h.supervisor.state.reset({ channel: 'elsewhere' })).toEqual({
      ok: false,
      reason: 'nothing_matches',
      detail: 'nothing saved matches channel=elsewhere',
    });
    // t2 has no member online: its notes go.
    const t2 = await removedAll(h, ['t2/server']);
    expect(await h.supervisor.state.resetNotes('t2')).toEqual(t2);
    await h.supervisor.stopAll('test over');
  });
});

describe('team notes while a launch of the team is in progress (team-notes R15)', () => {
  it('a reset of the team’s notes is refused online before any member has a record', async () => {
    const h = await seeded();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const reached: string[] = [];
    let arrived!: () => void;
    const atImage = new Promise<void>((resolve) => (arrived = resolve));
    const ensureImage = h.runtime.ensureImage.bind(h.runtime);
    h.runtime.ensureImage = async (spec) => {
      reached.push(spec.repository);
      arrived();
      await held;
      return ensureImage(spec);
    };
    const launch = online(h);
    await atImage;
    expect(reached).toHaveLength(1);
    expect(h.supervisor.list()).toEqual([]);
    expect(await h.supervisor.state.resetNotes('noted')).toEqual({ ok: false, reason: 'online', detail: ONLINE });
    release();
    await launch;
    await h.supervisor.stopAll('test over');
    expect(await left(h)).toEqual(ALL);
  });
});

describe("erase removes the user's notes (team-notes R16)", () => {
  /** Runs one erase of `user` on main, without name=, collecting its events. */
  async function erase(h: Harness, user: string) {
    const prepared = await h.supervisor.state.prepareErase({ channel: 'main' }, user);
    if (!prepared.ok) return prepared;
    const events: StateEraseEvent[] = [];
    await prepared.run((e) => events.push(e));
    return events;
  }

  it('channel=main user=alice emits notes_erased before erase_done; bob’s file byte-identical; a user with notes and no memory is erased, not refused', async () => {
    const h = await seeded();
    const bytes = await bytesOf(h, ALICE_MAIN);
    const bob = await readFile(pathOf(h, BOB_MAIN));
    const events = await erase(h, 'alice');
    expect(events).toEqual([
      { type: 'notes_erased', team: 'noted', channel: 'main', notes: 2, bytes },
      { type: 'erase_done' },
    ]);
    expect(await readFile(pathOf(h, BOB_MAIN))).toEqual(bob);
    expect(await left(h)).toEqual([ALICE_LAB, BOB_MAIN, 'noted/server', 't2/server'].sort(byCodeUnit));
    const lines: string[] = [];
    const printer = new ErasePrinter(
      {
        stdout: (l) => lines.push(l),
        stderr: (l) => lines.push(`ERR ${l}`),
        progress: (l) => lines.push(`PROGRESS ${l}`),
      },
      'alice',
    );
    expect(Array.isArray(events) ? events.map((e) => printer.handle(e)) : []).toEqual([undefined, 0]);
    expect(lines).toEqual([`erased user alice from team noted notes (2 notes, ${String(bytes)} bytes)\n`]);
  });

  it('with a noted member online it is refused online, nothing erased', async () => {
    const h = await seeded();
    await online(h);
    expect(await erase(h, 'alice')).toEqual({ ok: false, reason: 'online', detail: ONLINE });
    expect(await left(h)).toEqual(ALL);
    await h.supervisor.stopAll('test over');
  });

  it("a user whose only notes file is corrupt is erased: notes_erased with 0 notes and the file's bytes, and the file is gone (CR-1)", async () => {
    const h = await seeded();
    const dave = pathOf(h, `noted/user/main/${userKey('main', 'dave')}`);
    await writeFile(dave, '{');
    expect(await erase(h, 'dave')).toEqual([
      { type: 'notes_erased', team: 'noted', channel: 'main', notes: 0, bytes: 1 },
      { type: 'erase_done' },
    ]);
    expect(await left(h)).toEqual(ALL);
  });

  it('a user with nothing saved on main is still nothing_matches', async () => {
    const h = await seeded();
    expect(await erase(h, 'carol')).toEqual({
      ok: false,
      reason: 'nothing_matches',
      detail: 'nothing saved matches channel=main',
    });
  });
});

describe("the supervisor's notes routes over real launches (team-notes R4, R5, R12; A6, A17)", () => {
  it("a member writes and reads as itself for the conversation's user; a solo agent and one a member launched are not members, and their welcome names no notes", async () => {
    const h = await seeded();
    await h.supervisor.launchTeam('noted', h.main, h.teamSink);
    const welcome = present(h.welcomes.get(h.container(0)), "pat's welcome");
    expect([welcome.handle, welcome.notes]).toEqual([
      'pat-1',
      {
        kinds: [
          { kind: 'fact', scope: 'server', write: true },
          { kind: 'pref', scope: 'user', write: true },
        ],
      },
    ]);
    const patToken = present(h.tokens.get(h.container(0)), "pat's token");
    const input = h.input('hi', 'carol');
    const delivery = present(h.inbox.get(h.container(0))?.at(-1), "pat's delivery");
    const written = await h.supervisor.notesWrite(patToken, {
      conversation: input.conversation,
      kind: 'pref',
      key: 'style',
      text: 'loose',
    });
    expect(written.ok && [written.value.note.author, written.value.note.origin, written.value.evicted]).toEqual([
      'pat',
      { channel: 'main', conversation: input.conversation },
      0,
    ]);
    const carolFile = pathOf(h, `noted/user/main/${userKey('main', 'carol')}`);
    expect((JSON.parse(await readFile(carolFile, 'utf8')) as { user: string }).user).toBe('carol');
    const read = await h.supervisor.notesRead(patToken, { conversation: input.conversation, kinds: ['pref'] });
    expect(read.ok && read.value.notes.map((n) => [n.key, n.text])).toEqual([['style', 'loose']]);
    // One a member launched: a channel agent, not its team's member.
    const launched = await h.supervisor.launchFor(
      patToken,
      { delivery: delivery.deliveryId, recipe: 'helper' },
      new AbortController().signal,
    );
    expect(launched).toEqual({ ok: true, handle: 'helper-1' });
    const helperToken = present(h.tokens.get(h.container(1)), "helper's token");
    const notMember = (handle: string) => ({
      ok: false,
      reason: 'not_a_member',
      detail: `${handle} is not a member launched with its team: a team's notes are read and written by its own members`,
    });
    expect(
      await h.supervisor.notesWrite(helperToken, {
        conversation: input.conversation,
        kind: 'pref',
        key: 'k',
        text: 'x',
      }),
    ).toEqual(notMember('helper-1'));
    // A recipe launched alone, on another channel.
    const solo = await h.supervisor.launchNew('keeper', h.channels.get('lab'), h.sink);
    const soloToken = present(h.tokens.get(h.container(2)), "the keeper's token");
    expect(await h.supervisor.notesRead(soloToken, { conversation: input.conversation, kinds: ['pref'] })).toEqual(
      notMember(solo.handle),
    );
    // The welcome carries notes only for the team's member.
    expect(
      [0, 1, 2].map((i) => [
        h.welcomes.get(h.container(i))?.handle,
        'notes' in present(h.welcomes.get(h.container(i)), 'a welcome'),
      ]),
    ).toEqual([
      ['pat-1', true],
      ['helper-1', false],
      [solo.handle, false],
    ]);
    await h.supervisor.stopAll('test over');
  });
});
