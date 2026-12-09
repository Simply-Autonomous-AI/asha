// The notes routes over the real server, service and store (docs/plans/archive/team-notes.md R4–R7, R10, R12, R13; A4–A10,
// A12, A13, A17, A23): each caller is what the supervisor would derive from its token and record — never the body.

import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentSupervisor } from '../../src/daemon/agents/index.js';
import type { TeamNotes } from '../../src/daemon/definitions/index.js';
import { TeamNotesStore, userKey } from '../../src/daemon/notes/index.js';
import { TeamNotesService, welcomeNotes, type NotesCaller } from '../../src/daemon/notes/service.js';
import { nodeStateFs } from '../../src/daemon/state/index.js';
import { TEAM_NOTE_SCOPES } from '../../src/shared/notes.js';
import { Routes, type TeamNote } from '../../src/shared/protocol.js';
import { DISK_LOAD_TIMEOUT_MS } from '../helpers/persistence.js';
import { outsideGitTree } from '../helpers/state-fakes.js';
import { SpyFs } from '../helpers/state-fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

// Real writes and fsyncs: the timeout of disk load (tests/helpers/persistence.ts). The eviction case's seeding took
// 360 ms alone and passed 5 s at a load of 27 (2026-12-07, beside other agents' suites).
vi.setConfig({ testTimeout: DISK_LOAD_TIMEOUT_MS });

const T0 = Date.parse('2026-12-07T00:00:00.000Z');
const NOTES: TeamNotes = {
  kinds: [
    { kind: 'fact', scope: 'server', writers: ['a'] },
    { kind: 'pref', scope: 'user', writers: ['a'] },
  ],
};

/** A conversation: its channel and its asker. */
interface Conversation {
  readonly channel: string;
  readonly user: string | undefined;
}

/** What each token is, as the supervisor's record would say. */
interface Agent {
  readonly handle: string;
  readonly team: string | null;
  readonly teamMember: boolean;
  readonly member: string | null;
  readonly notes: TeamNotes | undefined;
  readonly channel: string;
  /** The conversations it holds a delivery in. */
  readonly held: readonly string[];
}

const CONVERSATIONS: Record<string, Conversation> = {
  'alice-main': { channel: 'main', user: 'alice' },
  'bob-main': { channel: 'main', user: 'bob' },
  'alice-lab': { channel: 'lab', user: 'alice' },
  'bob-lab': { channel: 'lab', user: 'bob' },
  'nobody-main': { channel: 'main', user: undefined },
  'carol-main': { channel: 'main', user: 'carol' },
};

const member = (name: string, channel: string, held: readonly string[], over: Partial<Agent> = {}): Agent => ({
  handle: `${name}-1`,
  team: 't1',
  teamMember: true,
  member: name,
  notes: NOTES,
  channel,
  held,
  ...over,
});

const AGENTS: Record<string, Agent> = {
  'a-main': member('a', 'main', ['alice-main', 'bob-main', 'nobody-main']),
  'b-main': member('b', 'main', ['alice-main', 'bob-main']),
  'a-lab': member('a', 'lab', ['alice-lab', 'bob-lab']),
  'b-lab': member('b', 'lab', ['alice-lab', 'bob-lab']),
  solo: member('greeter', 'main', ['alice-main'], {
    handle: 'greet-1',
    team: null,
    teamMember: false,
    member: 'greeter',
    notes: undefined,
  }),
  launched: member('helper', 'main', ['alice-main'], { handle: 'helper-1', teamMember: false, member: 'helper' }),
  'no-notes': member('x', 'main', ['alice-main'], { handle: 'x-1', team: 't3', notes: undefined }),
  't2-lab': member('a', 'lab', ['bob-lab'], { handle: 'a-2', team: 't2' }),
};

const caller = (token: string): NotesCaller => {
  const agent = AGENTS[token];
  if (agent === undefined) throw new Error(`no agent ${token}`);
  return {
    ...agent,
    askerOf: (conversation) =>
      CONVERSATIONS[conversation]?.channel === agent.channel ? CONVERSATIONS[conversation].user : undefined,
  };
};

let home: string;
let h: ServerHarness;
let fs: SpyFs;
let store: TeamNotesStore;
let now: number;

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'asha-notes-route-')));
  now = T0;
  const supervisor: Partial<AgentSupervisor> = {};
  h = await serverHarness(supervisor);
  fs = new SpyFs(home, nodeStateFs);
  store = new TeamNotesStore({
    guard: outsideGitTree,
    dir: join(home, 'state'),
    fs,
    clock: () => new Date(now),
    logger: h.logger,
  });
  const service = new TeamNotesService({ store, scopes: TEAM_NOTE_SCOPES, logger: h.logger });
  Object.assign(supervisor, {
    isAgentToken: (token: string) => token in AGENTS,
    notesRead: (token: string, body: unknown) => service.read(caller(token), body),
    notesWrite: (token: string, body: unknown) => service.write(caller(token), body),
  });
});

afterEach(async () => {
  await h.close();
  await rm(home, { recursive: true, force: true });
});

/** One agent request: its status and JSON body. */
async function post(token: string, route: 'read' | 'write', body: unknown): Promise<[number, unknown]> {
  const response = await fetch(`${h.base}${route === 'read' ? Routes.agentNotesRead : Routes.agentNotesWrite}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return [response.status, await response.json()];
}

const write = (token: string, body: Record<string, unknown>) =>
  post(token, 'write', { conversation: 'alice-main', kind: 'pref', key: 'style', text: 'photoreal', ...body });
const read = (token: string, body: Record<string, unknown>) =>
  post(token, 'read', { conversation: 'alice-main', kinds: ['pref'], ...body });

const notesOf = (answer: [number, unknown]): TeamNote[] => {
  expect(answer[0]).toBe(200);
  return (answer[1] as { notes: TeamNote[] }).notes;
};

/** Every file under state/teams/, by path relative to it. */
async function teamFiles(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries)
      if (e.isDirectory()) await walk(join(dir, e.name));
      else
        out[join(dir, e.name).slice(join(home, 'state', 'teams').length + 1)] = await readFile(
          join(dir, e.name),
          'utf8',
        );
  };
  await walk(join(home, 'state', 'teams'));
  return out;
}

/**
 * A user's notes file of team t1 written whole, as the store writes it (R1): one note of `pref` per key, at T0. Seeding
 * hundreds of notes this way takes one write each file, not one rewrite each note.
 */
async function seedUserFile(channel: string, user: string, keys: readonly string[]): Promise<void> {
  const dir = join(home, 'state/teams/t1/notes/user', channel);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const notes = keys.map((key, i) => ({
    id: i.toString(16).padStart(16, '0'),
    kind: 'pref',
    key,
    text: 't',
    evidence: [],
    author: 'a',
    at: new Date(T0).toISOString(),
    origin: { channel, conversation: 'c' },
  }));
  const file = { schema: 1, team: 't1', scope: 'user', channel, user, written: notes.length, notes };
  await writeFile(join(dir, `${userKey(channel, user)}.json`), `${JSON.stringify(file)}\n`, { mode: 0o600 });
}

/** One user file each for user-1 to user-`n` on lab. */
async function seedUsers(n: number): Promise<void> {
  await Promise.all(Array.from({ length: n }, (_, i) => seedUserFile('lab', `user-${String(i + 1)}`, ['k'])));
}

const invalid = (detail: string): [number, unknown] => [400, { error: 'invalid_arguments', detail }];

describe('team notes routes (team-notes R4–R7)', () => {
  it('canary: no refused or unparsed byte reaches a notes file; the accepted write holds R1 keys alone (A4)', async () => {
    expect(
      await post('a-main', 'write', {
        conversation: 'alice-main',
        kind: 'pref',
        key: 'k',
        text: 'CANARY-REFUSED',
        extra: 'CANARY-INPUT',
      }),
    ).toEqual(invalid('extra: not a field of a notes write; its fields: conversation, kind, key, text, evidence'));
    expect(await post('a-main', 'write', '{"text": "CANARY-PARSE"')).toEqual(invalid('body is not valid JSON'));
    const accepted = await post('a-main', 'write', {
      conversation: 'alice-main',
      kind: 'pref',
      key: 'canary-key',
      text: 'canary-text',
      evidence: ['canary-ev'],
    });
    const files = await teamFiles();
    const all = Object.values(files).join('\n');
    for (const canary of ['CANARY-INPUT', 'CANARY-REFUSED', 'CANARY-PARSE'])
      expect([canary, all.includes(canary)]).toEqual([canary, false]);
    for (const kept of ['canary-text', 'canary-key', 'canary-ev'])
      expect([kept, all.split(kept).length - 1]).toEqual([kept, 1]);
    expect(Object.keys(files)).toEqual([`t1/notes/user/main/${userKey('main', 'alice')}.json`]);
    const file = JSON.parse(Object.values(files)[0] ?? '') as Record<string, unknown> & {
      notes: Record<string, unknown>[];
    };
    expect(Object.keys(file)).toEqual(['schema', 'team', 'scope', 'channel', 'user', 'written', 'notes']);
    // The answer is the stored note as the routes give it, its scope added, and nothing evicted.
    expect(accepted).toEqual([200, { note: { ...file.notes[0], scope: 'user' }, evicted: 0 }]);
    expect(Object.keys(file.notes[0] ?? {})).toEqual([
      'id',
      'kind',
      'key',
      'text',
      'evidence',
      'author',
      'at',
      'origin',
    ]);
  });

  it('write validation: each bad field is 400 invalid_arguments with its exact <field>: <rule>, nothing written (A5)', async () => {
    const keyRule = 'key: 1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit';
    const textRule = 'text: 1 to 300 characters on one line';
    const evidenceRule =
      'evidence: a list of 0 to 8 distinct strings, each 1 to 120 letters, digits and . _ : + -, starting with a letter or digit';
    const fields = (k: string) =>
      `${k}: not a field of a notes write; its fields: conversation, kind, key, text, evidence`;
    const cases: [Record<string, unknown>, string][] = [
      [{ key: 'Bad' }, keyRule],
      [{ key: 'k'.repeat(121) }, keyRule],
      [{ text: 'x'.repeat(301) }, textRule],
      [{ text: 'a\nb' }, textRule],
      [{ text: 'a\u007fb' }, textRule],
      [{ text: '   ' }, 'text: not only whitespace'],
      [{ text: '' }, textRule],
      [{ evidence: Array.from({ length: 9 }, (_, i) => `e${String(i)}`) }, evidenceRule],
      [{ evidence: ['../x'] }, evidenceRule],
      [{ evidence: ['a/b'] }, evidenceRule],
      [{ evidence: ['..'] }, evidenceRule],
      [{ evidence: ['e'.repeat(121)] }, evidenceRule],
      [{ evidence: ['e', 'e'] }, evidenceRule],
      [{ author: 'b' }, fields('author')],
      [{ user: 'bob' }, fields('user')],
      [{ scope: 'server' }, fields('scope')],
    ];
    for (const [body, detail] of cases) expect([body, await write('a-main', body)]).toEqual([body, invalid(detail)]);
    expect(await post('a-main', 'write', '{')).toEqual(invalid('body is not valid JSON'));
    expect(await teamFiles()).toEqual({});
    // The bounds themselves are accepted; the answer's author, at, origin and id are R7's.
    now = T0 + 5_000;
    const evidence = Array.from({ length: 8 }, (_, i) => `e${String(i)}`);
    const [status, body] = await write('a-main', { text: 'é'.repeat(300), evidence });
    expect(status).toBe(200);
    const { createHash } = await import('node:crypto');
    const at = '2026-12-07T00:00:05.000Z';
    expect(body).toEqual({
      note: {
        id: createHash('sha256')
          .update(['t1', 'user', 'main', 'alice', '1', at, 'a', 'pref', 'style', 'é'.repeat(300)].join('\n'))
          .digest('hex')
          .slice(0, 16),
        scope: 'user',
        kind: 'pref',
        key: 'style',
        text: 'é'.repeat(300),
        evidence,
        author: 'a',
        at,
        origin: { channel: 'main', conversation: 'alice-main' },
      },
      evicted: 0,
    });
  });

  it('server text tokens: a server note is 1 to 8 tokens <name>=<value> (A5b)', async () => {
    const rule =
      'text: 1 to 8 space-separated tokens <name>=<value>, <name> 1 to 32 lowercase letters, digits and hyphens starting with a letter, <value> 1 to 64 lowercase letters, digits and . _ : + - starting with a letter or digit: a server note holds no sentence of a request';
    const fact = (text: string) => write('a-main', { kind: 'fact', key: 'edit.rung-x', text });
    expect((await fact('outcome=missed rung=qwen-image-edit'))[0]).toBe(200);
    for (const text of [
      'the boat was red',
      'outcome=Missed',
      Array.from({ length: 9 }, (_, i) => `t${String(i)}=v`).join(' '),
      `v=${'a'.repeat(65)}`,
      'outcome=missed  rung=x',
      '=v',
    ])
      expect([text, await fact(text)]).toEqual([text, invalid(rule)]);
  });

  it("membership: a solo agent's and a launched agent's tokens are not_a_member; a team without notes no_notes; a malformed body first (A6)", async () => {
    const notMember = (handle: string) => [
      403,
      {
        error: 'not_a_member',
        detail: `${handle} is not a member launched with its team: a team's notes are read and written by its own members`,
      },
    ];
    expect(await write('solo', {})).toEqual(notMember('greet-1'));
    expect(await read('solo', {})).toEqual(notMember('greet-1'));
    expect(await write('launched', {})).toEqual(notMember('helper-1'));
    expect(await write('no-notes', {})).toEqual([
      403,
      { error: 'no_notes', detail: 'team t3 declares no notes in its team.json' },
    ]);
    expect(await post('solo', 'write', { conversation: 'alice-main' })).toEqual(invalid('kind: a string'));
    expect(await post('solo', 'read', { conversation: 'alice-main', kinds: [] })).toEqual(
      invalid('kinds: a list of 1 to 16 distinct kinds'),
    );
  });

  it("R6's order: of two failing steps side by side, the earlier one's refusal is the answer", async () => {
    const keyRule = 'key: 1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit';
    const cases: [string, string, Record<string, unknown>, [number, unknown]][] = [
      ['1 before 2', 'solo', { kind: 7 }, invalid('kind: a string')],
      [
        '2 before 3',
        'solo',
        {},
        [
          403,
          {
            error: 'not_a_member',
            detail:
              "greet-1 is not a member launched with its team: a team's notes are read and written by its own members",
          },
        ],
      ],
      [
        '3 before 4',
        'no-notes',
        { conversation: 'carol-main' },
        [403, { error: 'no_notes', detail: 'team t3 declares no notes in its team.json' }],
      ],
      [
        '4 before 5',
        'a-main',
        { conversation: 'carol-main', kind: 'mood' },
        [400, { error: 'no_delivery', detail: 'a-1 holds no delivery in conversation carol-main' }],
      ],
      [
        '5 before 6',
        'b-main',
        { kind: 'mood' },
        [400, { error: 'unknown_kind', detail: 'team t1 declares no note kind mood; its kinds: fact, pref' }],
      ],
      [
        '6 before 7',
        'b-main',
        { kind: 'fact', key: 'Bad' },
        [
          403,
          { error: 'not_a_writer', detail: "b may not write fact notes: team t1's team.json names its writers: a" },
        ],
      ],
      ['7 alone', 'a-main', { key: 'Bad' }, invalid(keyRule)],
    ];
    for (const [pair, token, body, answer] of cases) expect([pair, await write(token, body)]).toEqual([pair, answer]);
    expect(await teamFiles()).toEqual({});
  });

  it('writers: b may read fact but not write it; an undeclared kind is unknown_kind (A7)', async () => {
    expect(await write('b-main', { kind: 'fact', key: 'k', text: 'a=b' })).toEqual([
      403,
      { error: 'not_a_writer', detail: "b may not write fact notes: team t1's team.json names its writers: a" },
    ]);
    expect(await read('b-main', { kinds: ['fact'] })).toEqual([200, { notes: [] }]);
    expect(await read('b-main', { kinds: ['fact', 'mood'] })).toEqual([
      400,
      { error: 'unknown_kind', detail: 'team t1 declares no note kind mood; its kinds: fact, pref' },
    ]);
  });

  it('conversation held: none held, and one whose asker is unknown, are no_delivery (A8)', async () => {
    expect(await write('b-main', { conversation: 'carol-main' })).toEqual([
      400,
      { error: 'no_delivery', detail: 'b-1 holds no delivery in conversation carol-main' },
    ]);
    expect(await write('a-main', { conversation: 'nobody-main' })).toEqual([
      400,
      { error: 'no_delivery', detail: 'a-1 holds no delivery in conversation nobody-main' },
    ]);
    expect(await read('a-main', { conversation: 'alice-lab' })).toEqual([
      400,
      { error: 'no_delivery', detail: 'a-1 holds no delivery in conversation alice-lab' },
    ]);
  });

  it("user isolation: alice's note on main reaches alice on main alone (A9)", async () => {
    const [, written] = await write('a-main', {});
    expect(notesOf(await read('b-main', { conversation: 'bob-main' }))).toEqual([]);
    expect(notesOf(await read('b-lab', { conversation: 'alice-lab' }))).toEqual([]);
    expect(notesOf(await read('b-main', {}))).toEqual([(written as { note: TeamNote }).note]);
  });

  it('server scope crosses channels and users, never teams; its origin is the writer’s (A10)', async () => {
    const [, written] = await write('a-main', { kind: 'fact', key: 'edit.rung-x', text: 'outcome=missed' });
    const note = (written as { note: TeamNote }).note;
    expect(note.origin).toEqual({ channel: 'main', conversation: 'alice-main' });
    expect(notesOf(await read('b-lab', { conversation: 'bob-lab', kinds: ['fact'] }))).toEqual([note]);
    expect(notesOf(await read('t2-lab', { conversation: 'bob-lab', kinds: ['fact'] }))).toEqual([]);
  });

  it('256 users: the 257th is 409 notes_full with its exact detail, no file (A12)', async () => {
    await seedUsers(256);
    expect(await write('a-main', {})).toEqual([
      409,
      { error: 'notes_full', detail: 'team t1 keeps notes for at most 256 users; remove some with asha --reset-state' },
    ]);
    // R6's step 7 before step 8: a 257th user's write with a bad key is the key's refusal, not notes_full.
    expect(await write('a-main', { key: 'Bad' })).toEqual(
      invalid('key: 1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit'),
    );
    expect(Object.keys(await teamFiles()).filter((f) => f.startsWith('t1/notes/user/main/'))).toEqual([]);
  });

  it('read order: newest first, then user before server, then later in its file; limits cut; bad reads refused (A13)', async () => {
    const at = async (ms: number, token: string, body: Record<string, unknown>): Promise<string> => {
      now = T0 + ms;
      const [status, answer] = await write(token, body);
      expect(status).toBe(200);
      return (answer as { note: TeamNote }).note.id;
    };
    const fact = { kind: 'fact', key: 'k', text: 'a=b' };
    const s1 = await at(1000, 'a-main', fact);
    const u1 = await at(2000, 'a-main', {});
    const u2 = await at(2000, 'a-main', { key: 'other' });
    const s2 = await at(3000, 'a-main', fact);
    const u3 = await at(3000, 'a-main', {});
    const s3 = await at(4000, 'a-main', fact);
    const ids = async (body: Record<string, unknown>) =>
      notesOf(await read('b-main', { kinds: ['fact', 'pref'], ...body })).map((n) => n.id);
    expect(await ids({})).toEqual([s3, u3, s2, u2, u1, s1]);
    expect(await ids({ limit: 1 })).toEqual([s3]);
    expect(await ids({ scopes: ['user'] })).toEqual([u3, u2, u1]);
    expect(await ids({ keys: ['other'] })).toEqual([u2]);
    // 25 more user notes: the default limit is 20, 50 the most.
    const more: string[] = [];
    for (let i = 0; i < 25; i++) more.push(await at(5000 + i, 'a-main', { key: `n${String(i)}` }));
    const newestFirst = [...more].reverse();
    expect(await ids({})).toEqual(newestFirst.slice(0, 20));
    expect(await ids({ limit: 50 })).toEqual([...newestFirst, s3, u3, s2, u2, u1, s1]);
    const kinds = 'kinds: a list of 1 to 16 distinct kinds';
    for (const [body, detail] of [
      [{ limit: 0 }, 'limit: a whole number from 1 to 50'],
      [{ limit: 51 }, 'limit: a whole number from 1 to 50'],
      [{ limit: 1.5 }, 'limit: a whole number from 1 to 50'],
      [{ kinds: Array.from({ length: 17 }, (_, i) => `k${String(i)}`) }, kinds],
      [{ kinds: ['pref', 'pref'] }, kinds],
      [
        { keys: Array.from({ length: 33 }, (_, i) => `k${String(i)}`) },
        'keys: a list of 1 to 32 distinct keys, each 1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit',
      ],
      [{ scopes: [] }, 'scopes: a non-empty list of distinct scopes from server, user'],
      [{ scopes: ['user', 'user'] }, 'scopes: a non-empty list of distinct scopes from server, user'],
      [{ scopes: ['team'] }, 'scopes: a non-empty list of distinct scopes from server, user'],
    ] as const)
      expect([body, await read('b-main', body)]).toEqual([body, invalid(detail)]);
  });

  it('a corrupt notes file: the read is a 500 the daemon logs with the file and its remedy, and the file is kept', async () => {
    const dir = join(home, 'state/teams/t1/notes');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'server.json'), '{');
    const answer = await read('b-main', { kinds: ['fact'] });
    expect(answer).toEqual([500, { error: 'internal error; see the daemon log' }]);
    const failed = h.logger.entries.filter((e) => e.event === 'http.handler_failed');
    expect(failed.map((e) => [e.level, e.fields['url'], String(e.fields['error'])])).toEqual([
      [
        'error',
        Routes.agentNotesRead,
        `TeamNotesCorrupt: team notes are corrupt: ${join(dir, 'server.json')}: not JSON (SyntaxError); remove them with asha --reset-state notes=t1`,
      ],
    ]);
    expect(await readFile(join(dir, 'server.json'), 'utf8')).toBe('{');
  });

  it('a read of a team with no files returns [] and makes no folder or file (A13)', async () => {
    expect(notesOf(await read('b-main', { kinds: ['fact', 'pref'] }))).toEqual([]);
    expect(fs.calls).toEqual([]);
  });

  it('welcome: each kind, its scope, and whether the member writes it (A17)', () => {
    expect(welcomeNotes(NOTES, 'a')).toEqual({
      kinds: [
        { kind: 'fact', scope: 'server', write: true },
        { kind: 'pref', scope: 'user', write: true },
      ],
    });
    expect(welcomeNotes(NOTES, 'b')).toEqual({
      kinds: [
        { kind: 'fact', scope: 'server', write: false },
        { kind: 'pref', scope: 'user', write: false },
      ],
    });
  });

  it('log lines: exactly R13’s events and fields, each text in full (A23)', async () => {
    const before = h.logger.entries.length;
    const [, s] = await write('a-main', {
      kind: 'fact',
      key: 'edit.rung-x',
      text: 'outcome=missed rung=x',
      evidence: ['b7'],
    });
    const [, u] = await write('a-main', {});
    await read('b-main', { kinds: ['pref'] });
    await write('b-main', { kind: 'fact', key: 'k', text: 'a=b' });
    const server = (s as { note: TeamNote }).note;
    const user = (u as { note: TeamNote }).note;
    const serverFile = (await readFile(join(home, 'state/teams/t1/notes/server.json'))).byteLength;
    const userFile = (await readFile(join(home, `state/teams/t1/notes/user/main/${userKey('main', 'alice')}.json`)))
      .byteLength;
    expect(h.logger.entries.slice(before).filter((e) => e.event.startsWith('team_notes.'))).toEqual([
      {
        level: 'info',
        event: 'team_notes.written',
        fields: {
          team: 't1',
          scope: 'server',
          channel: 'main',
          conversation: 'alice-main',
          user: 'alice',
          kind: 'fact',
          key: 'edit.rung-x',
          id: server.id,
          author: 'a',
          text: 'outcome=missed rung=x',
          evidence: ['b7'],
          bytes: serverFile,
        },
      },
      {
        level: 'info',
        event: 'team_notes.written',
        fields: {
          team: 't1',
          scope: 'user',
          channel: 'main',
          conversation: 'alice-main',
          user: 'alice',
          kind: 'pref',
          key: 'style',
          id: user.id,
          author: 'a',
          text: 'photoreal',
          evidence: [],
          bytes: userFile,
        },
      },
      {
        level: 'info',
        event: 'team_notes.read',
        fields: {
          team: 't1',
          handle: 'b-1',
          conversation: 'alice-main',
          kinds: ['pref'],
          scopes: ['server', 'user'],
          returned: [user.id],
        },
      },
      {
        level: 'warn',
        event: 'team_notes.refused',
        fields: {
          team: 't1',
          handle: 'b-1',
          route: 'write',
          reason: 'not_a_writer',
          detail: "b may not write fact notes: team t1's team.json names its writers: a",
        },
      },
    ]);
  });

  it('log lines: an eviction and a notes_full each say R13’s line (A23)', async () => {
    await seedUserFile(
      'main',
      'alice',
      Array.from({ length: 500 }, (_, i) => `k${String(i)}`),
    );
    const before = h.logger.entries.length;
    await write('a-main', {});
    expect(h.logger.entries.slice(before).map((e) => [e.event, e.fields['key'] ?? null])).toEqual([
      ['team_notes.evicted', 'k0'],
      ['team_notes.written', 'style'],
    ]);
    // alice on main and 255 users on lab: 256 files.
    await seedUsers(255);
    const full = h.logger.entries.length;
    await write('a-main', { conversation: 'bob-main' });
    expect(h.logger.entries.slice(full)).toEqual([
      { level: 'warn', event: 'team_notes.full', fields: { team: 't1', users: 256 } },
      {
        level: 'warn',
        event: 'team_notes.refused',
        fields: {
          team: 't1',
          handle: 'a-1',
          route: 'write',
          reason: 'notes_full',
          detail: 'team t1 keeps notes for at most 256 users; remove some with asha --reset-state',
        },
      },
    ]);
  });
});
