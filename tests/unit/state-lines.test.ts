// The lines `--status`, `--list-state` and `--reset-state` print (src/shared/state-lines.ts): every printer's
// arms, the selector's narrowing, and the erase stream's outcomes, with a collecting Out.

import { describe, expect, it } from 'vitest';

import {
  ERASE_CLOSED,
  ErasePrinter,
  listLines,
  narrowed,
  nothingMatchesLine,
  refusalLine,
  removedLines,
  statusLines,
} from '../../src/shared/state-lines.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { EXIT, type Out } from '../../src/shared/lines.js';
import type { HealthResponse, StateEraseEvent, StateListResponse, StateRemoved } from '../../src/shared/protocol.js';

/** An Out that collects what it is handed. */
function collect(): Out & { readonly out: string[]; readonly err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    stdout: (line: string) => out.push(line),
    stderr: (line: string) => err.push(line),
    progress: (line: string) => out.push(line),
  };
}

const HEALTH: HealthResponse = {
  ok: true,
  pid: 4321,
  version: '0.2.7',
  build: 'b123',
  startedAt: '2026-10-20T08:00:00.000Z',
  agents: [
    { handle: 'memo-1', channel: 'main', recipe: 'memory', image: 'memory@sha256-aa' },
    { handle: 'hewo-2', channel: 'main', recipe: 'hello-world', image: 'hello@sha256-bb', cloud: ['openai', 'azure'] },
    { handle: 'hewo-3', channel: 'main', recipe: 'hello-world', image: 'hello@sha256-bb', cloud: [] },
  ],
  spend: [{ module: 'fixture_provider', day: 0.5, dayCap: 2, month: 3.25, monthCap: 20 }],
};

describe('statusLines', () => {
  it('prints the daemon, each agent with its cloud names only when there are any, and each spend', () => {
    expect(statusLines(HEALTH, 8123)).toEqual([
      'running: pid 4321, port 8123, version 0.2.7, build b123, started 2026-10-20T08:00:00.000Z',
      '  memo-1  channel=main recipe=memory image=memory@sha256-aa',
      '  hewo-2  channel=main recipe=hello-world image=hello@sha256-bb cloud=openai,azure',
      '  hewo-3  channel=main recipe=hello-world image=hello@sha256-bb',
      '  fixture_provider spend 0.5/2 today, 3.25/20 this month (UTC), USD',
    ]);
  });

  it('says that launchd keeps the daemon running, and by which job, when it does (docs/plans/archive/persistent-macos.md R11)', () => {
    const health: HealthResponse = {
      ...HEALTH,
      agents: [],
      spend: [],
      supervisor: 'launchd:ai.simplyautonomous.asha.0a1b2c3d',
    };
    expect(statusLines(health, 8123)).toEqual([
      'running: pid 4321, port 8123, version 0.2.7, build b123, started 2026-10-20T08:00:00.000Z, kept running by launchd (ai.simplyautonomous.asha.0a1b2c3d)',
    ]);
  });

  it('prints an agent without a cloud field and no spend like any other quiet line', () => {
    const quiet: HealthResponse = {
      ...HEALTH,
      agents: [{ handle: 'a', channel: 'c', recipe: 'r', image: 'i' }],
      spend: undefined,
    };
    expect(statusLines(quiet, 1)).toEqual([
      'running: pid 4321, port 1, version 0.2.7, build b123, started 2026-10-20T08:00:00.000Z',
      '  a  channel=c recipe=r image=i',
    ]);
  });
});

const LISTED: StateListResponse = {
  assets: [
    {
      kind: 'agent',
      identity: 'main/-/memo-1',
      asset: 'memory',
      bytes: 120,
      savedAt: '2026-10-20T09:00:00.000Z',
      full: true,
      tainted: false,
    },
    {
      kind: 'agent',
      identity: 'main/-/hewo-2',
      asset: 'workspace',
      bytes: 30,
      savedAt: '2026-10-20T09:01:00.000Z',
      full: false,
      tainted: true,
    },
    {
      kind: 'channel',
      identity: 'main',
      asset: 'board',
      bytes: 10,
      savedAt: '2026-10-20T09:02:00.000Z',
      full: false,
      tainted: false,
    },
  ],
  pending: [{ identity: 'main/-/hewo-2', bytes: 7, savedAt: '2026-10-20T09:03:00.000Z' }],
  totalBytes: 167,
};

describe('listLines', () => {
  it('prints one line per asset (full, tainted), then pending, then the total', () => {
    expect(listLines(LISTED)).toEqual([
      'agent main/-/memo-1 memory 120 2026-10-20T09:00:00.000Z full',
      'agent main/-/hewo-2 workspace 30 2026-10-20T09:01:00.000Z tainted',
      'channel main board 10 2026-10-20T09:02:00.000Z',
      'agent main/-/hewo-2 pending 7 2026-10-20T09:03:00.000Z',
      'total 167 in 4 assets',
    ]);
  });

  it('says nothing saved when there is neither an asset nor a pending delivery', () => {
    expect(listLines({ assets: [], pending: [], totalBytes: 0 })).toEqual(['nothing saved']);
  });
});

describe('narrowed: a team identity (docs/plans/archive/team-notes.md R15, R16)', () => {
  const file = (identity: string) => ({
    kind: 'team' as const,
    identity,
    asset: 'notes' as const,
    bytes: 1,
    savedAt: 't',
    full: false,
    tainted: false,
  });
  const NOTES: StateListResponse = {
    assets: [file('t1/server'), file('t1/user/main/aaaa'), file('t1/user/lab/bbbb'), file('t2/user/main/cccc')],
    pending: [],
    totalBytes: 4,
  };
  const ids = (selector: Parameters<typeof narrowed>[1], memoryOnly: boolean) =>
    narrowed(NOTES, selector, memoryOnly).assets.map((a) => a.identity);

  it('names every team file by all, the channel’s user files by channel=main in both modes, none by name=', () => {
    expect(ids({ all: true }, false)).toEqual([
      't1/server',
      't1/user/main/aaaa',
      't1/user/lab/bbbb',
      't2/user/main/cccc',
    ]);
    for (const memoryOnly of [false, true])
      expect([memoryOnly, ids({ channel: 'main' }, memoryOnly)]).toEqual([
        memoryOnly,
        ['t1/user/main/aaaa', 't2/user/main/cccc'],
      ]);
    expect(ids({ channel: 'main', name: 'a' }, false)).toEqual([]);
    expect(ids({ channel: 'main', name: 'a', team: 't1' }, true)).toEqual([]);
  });

  it("an erase's confirmation names a corrupt user file (unreadable, a user's key), never a stray (CR-1)", () => {
    const unreadable = (identity: string) => ({ ...file(identity), asset: 'unreadable' as const });
    const listed: StateListResponse = {
      assets: [unreadable('t1/user/main/0123456789abcdef'), unreadable('t1/user/main/junk'), file('t1/user/main/aaaa')],
      pending: [],
      totalBytes: 3,
    };
    expect(narrowed(listed, { channel: 'main' }, true).assets.map((a) => a.identity)).toEqual([
      't1/user/main/0123456789abcdef',
      't1/user/main/aaaa',
    ]);
  });
});

describe('narrowed', () => {
  it('keeps only what an agent name on a channel, a team respected, names', () => {
    const got = narrowed(LISTED, { channel: 'main', name: 'memo-1' }, false);
    expect(got.assets.map((a) => a.identity)).toEqual(['main/-/memo-1']);
    expect(got.pending).toEqual([]);
    expect(got.totalBytes).toBe(120);
  });

  it('keeps a team selector only when the identity carries the same team', () => {
    const teamped: StateListResponse = {
      assets: [
        {
          kind: 'agent',
          identity: 'main/blue/m',
          asset: 'memory',
          bytes: 5,
          savedAt: 't',
          full: false,
          tainted: false,
        },
      ],
      pending: [],
      totalBytes: 5,
    };
    expect(narrowed(teamped, { channel: 'main', name: 'm', team: 'blue' }, false).assets).toHaveLength(1);
    expect(narrowed(teamped, { channel: 'main', name: 'm', team: 'red' }, false).assets).toHaveLength(0);
  });

  it("keeps a channel selector for a channel's asset, and never an agent's", () => {
    // A channel asset's identity is the bare channel; it matches only a selector with no name, and an agent
    // asset never does (its kind is agent, so the channel branch is not taken).
    const got = narrowed(LISTED, { channel: 'main' }, false);
    expect(got.assets.filter((a) => a.kind === 'channel').map((a) => a.identity)).toEqual(['main']);
    expect(got.assets.every((a) => a.kind === 'agent' || a.asset === 'board')).toBe(true);
    // Agent assets of the channel stay, named only by their channel.
    expect(
      got.assets
        .filter((a) => a.kind === 'agent')
        .map((a) => a.identity)
        .sort(byCodeUnit),
    ).toEqual(['main/-/hewo-2', 'main/-/memo-1']);
  });

  it("'all' keeps everything", () => {
    const got = narrowed(LISTED, { all: true }, false);
    expect(got.assets).toHaveLength(3);
    expect(got.pending).toHaveLength(1);
    expect(got.totalBytes).toBe(167);
  });

  it("memoryOnly keeps a channel's transcript beside the memory, for an erase with no name= (inspectable-logs R6 (c))", () => {
    const transcript = {
      kind: 'channel',
      identity: 'main',
      asset: 'transcript',
      bytes: 900,
      savedAt: 't',
      full: false,
      tainted: false,
    } as const;
    const listed: StateListResponse = { ...LISTED, assets: [...LISTED.assets, transcript] };
    expect(narrowed(listed, { channel: 'main' }, true).assets.map((a) => [a.identity, a.asset])).toEqual([
      ['main/-/memo-1', 'memory'],
      ['main', 'transcript'],
    ]);
    expect(narrowed(listed, { channel: 'main', name: 'memo-1' }, true).assets.map((a) => a.asset)).toEqual(['memory']);
    expect(narrowed(listed, { channel: 'main' }, true).totalBytes).toBe(1020);
  });

  it('memoryOnly keeps a workspace the daemon marks erasable, and no other workspace (R197)', () => {
    const erasable = {
      kind: 'agent',
      identity: 'main/-/roomy',
      asset: 'workspace',
      bytes: 40,
      savedAt: 't',
      full: false,
      tainted: false,
      erasable: true,
    } as const;
    const listed: StateListResponse = { ...LISTED, assets: [...LISTED.assets, erasable] };
    expect(narrowed(listed, { channel: 'main' }, true).assets.map((a) => [a.identity, a.asset])).toEqual([
      ['main/-/memo-1', 'memory'],
      ['main/-/roomy', 'workspace'],
    ]);
    expect(narrowed(listed, { channel: 'main', name: 'roomy' }, true).totalBytes).toBe(40);
    expect(narrowed(listed, { channel: 'main', name: 'hewo-2' }, true).assets).toEqual([]);
  });

  it('memoryOnly keeps agent memory assets alone, and no pending', () => {
    const got = narrowed(LISTED, { all: true }, true);
    expect(got.assets.map((a) => a.identity)).toEqual(['main/-/memo-1']);
    expect(got.pending).toEqual([]);
    expect(got.totalBytes).toBe(120);
  });
});

describe('nothingMatchesLine and refusalLine', () => {
  it('describes the selector as typed', () => {
    expect(nothingMatchesLine({ all: true })).toBe('✗ nothing saved matches all');
    expect(nothingMatchesLine({ channel: 'main' })).toBe('✗ nothing saved matches channel=main');
    expect(nothingMatchesLine({ channel: 'main', name: 'memo1' })).toBe(
      '✗ nothing saved matches channel=main name=memo1',
    );
    expect(nothingMatchesLine({ channel: 'main', name: 'm', team: 'blue' })).toBe(
      '✗ nothing saved matches channel=main name=m team=blue',
    );
  });

  it('a 409 is its own detail; nothing_matches is the selector line', () => {
    expect(refusalLine('online', 'the daemon is busy', { all: true })).toBe('✗ the daemon is busy');
    expect(refusalLine('nothing_matches', 'ignored', { channel: 'lab' })).toBe('✗ nothing saved matches channel=lab');
  });
});

describe('removedLines', () => {
  it('one line per removal, with its bytes', () => {
    const removed: StateRemoved[] = [
      { kind: 'agent', identity: 'main/-/memo-1', asset: 'memory', bytes: 120 },
      { kind: 'channel', identity: 'main', asset: 'board', bytes: 10 },
    ];
    expect(removedLines(removed)).toEqual([
      'removed agent main/-/memo-1 memory (120 bytes)',
      'removed channel main board (10 bytes)',
    ]);
  });
});

describe('ErasePrinter', () => {
  it('an erased agent with pending says both; no_memory with none says one line', () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(p.handle({ type: 'erased', identity: 'memo-1', files: 2, bytes: 120, pendingMessages: 3 })).toBeUndefined();
    expect(p.handle({ type: 'erased', identity: 'hewo-3', files: 1, bytes: 5, pendingMessages: 0 })).toBeUndefined();
    expect(p.handle({ type: 'no_memory', identity: 'hewo-2', pendingMessages: 0 })).toBeUndefined();
    expect(out.out).toEqual([
      'erased user alice from agent memo-1 memory (2 files, 120 bytes)\n',
      'erased user alice from agent memo-1 pending (3 messages)\n',
      'erased user alice from agent hewo-3 memory (1 files, 5 bytes)\n',
      'no memory of user alice in agent hewo-2\n',
    ]);
    expect(out.err).toEqual([]);
  });

  it('an erase of a workspace says workspace where a memory erase says memory (docs/plans/chat.md 5.13; ruling R170)', () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(
      p.handle({
        type: 'erased',
        identity: 'main/-/roomy',
        asset: 'workspace',
        files: 2,
        bytes: 43,
        pendingMessages: 1,
      }),
    ).toBeUndefined();
    expect(
      p.handle({ type: 'no_memory', identity: 'main/-/tidy', asset: 'workspace', pendingMessages: 0 }),
    ).toBeUndefined();
    expect(
      p.handle({ type: 'erased', identity: 'main/-/keeper', asset: 'memory', files: 1, bytes: 5, pendingMessages: 0 }),
    ).toBeUndefined();
    expect(
      p.handle({ type: 'no_memory', identity: 'main/-/memo', asset: 'memory', pendingMessages: 0 }),
    ).toBeUndefined();
    expect(out.out).toEqual([
      'erased user alice from agent main/-/roomy workspace (2 files, 43 bytes)\n',
      'erased user alice from agent main/-/roomy pending (1 messages)\n',
      'no workspace of user alice in agent main/-/tidy\n',
      'erased user alice from agent main/-/keeper memory (1 files, 5 bytes)\n',
      'no memory of user alice in agent main/-/memo\n',
    ]);
    expect(out.err).toEqual([]);
  });

  it('no_memory with pending says the pending line too', () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(p.handle({ type: 'no_memory', identity: 'memo-1', pendingMessages: 1 })).toBeUndefined();
    expect(out.out).toEqual([
      'no memory of user alice in agent memo-1\n',
      'erased user alice from agent memo-1 pending (1 messages)\n',
    ]);
  });

  it("a failed erase is the ✗ line and turns erase_done's exit failed; pending said too; a failed pending line as well", () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(
      p.handle({ type: 'erase_failed', identity: 'memo-1', reason: 'erase_unsupported', pendingMessages: 0 }),
    ).toBeUndefined();
    expect(
      p.handle({ type: 'erase_failed', identity: 'hewo-2', reason: 'exit_nonzero', pendingMessages: 2 }),
    ).toBeUndefined();
    expect(p.handle({ type: 'erase_done' })).toBe(EXIT.failed);
    expect(out.err).toEqual([
      '✗ could not erase user alice from agent memo-1: erase_unsupported\n',
      '✗ could not erase user alice from agent hewo-2: exit_nonzero\n',
    ]);
    expect(out.out).toEqual(['erased user alice from agent hewo-2 pending (2 messages)\n']);
  });

  it("a channel transcript's erase says its lines and bytes (inspectable-logs R6 (c))", () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(p.handle({ type: 'transcript_erased', channel: 'main', lines: 7, bytes: 2048 })).toBeUndefined();
    expect(p.handle({ type: 'erase_done' })).toBe(EXIT.ok);
    expect(out.out).toEqual(['erased user alice from channel main transcript (7 lines, 2048 bytes)\n']);
    expect(out.err).toEqual([]);
  });

  it('shared assets are kept, said why; a clean erase_done exits ok', () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(p.handle({ type: 'kept', kind: 'channel', identity: 'main', asset: 'board' })).toBeUndefined();
    expect(p.handle({ type: 'erase_done' })).toBe(EXIT.ok);
    expect(out.out).toEqual(['kept channel main board: shared by every user of the channel, not erased\n']);
  });

  it('an error event is its own error line and exits failed; the closed marker is the ✗ line the stream ends with', () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(p.handle({ type: 'error', reason: 'internal', detail: 'stream cut' })).toBe(EXIT.failed);
    expect(out.err).toEqual(['✗ internal: stream cut\n']);
    expect(ERASE_CLOSED).toBe('✗ the daemon closed the erase before it finished; see its log\n');
  });

  it('an event that is none of the erase kinds is a defect, thrown', () => {
    const out = collect();
    const p = new ErasePrinter(out, 'alice');
    expect(() => p.handle({ type: 'mystery' } as unknown as StateEraseEvent)).toThrow('unknown erase event');
  });
});
