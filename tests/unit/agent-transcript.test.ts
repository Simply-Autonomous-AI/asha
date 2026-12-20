// The agent suite reads ./asha's stderr back into channel events. These tests
// feed the parser what the CLI's real ConversationTracker prints — not a copy
// of its formats — so a change to the CLI's output breaks here, not silently
// in the agent suite's assertions.

import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationTracker } from '../../src/cli/commands.js';
import { everyKnownItem, knownItems, readLicenceAgreement } from '../../src/daemon/licences/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { LICENCE_AGREEMENT_FILE } from '../../src/shared/paths.js';
import { knownListsWhere } from '../helpers/known-items-split.js';
import type { ChannelMessage, ConversationEvent, ConversationMessage } from '../../src/shared/protocol.js';
import {
  REPO,
  agentSuite,
  outputs,
  parseTranscript,
  requireAdmitted,
  requireProgress,
  requireUser,
  toAll,
} from '../agents/support.js';

const msg = (over: Partial<ConversationMessage>): ConversationMessage => ({
  id: 'm1',
  channel: 'duo',
  conversation: 'm1',
  user: 'user-1',
  from: 'user-1',
  to: null,
  kind: 'input',
  text: 'hi',
  at: '2026-09-26T00:00:00.000Z',
  ...over,
});

/** What ./asha prints for these events: the real tracker, writing to strings. */
function printed(events: ConversationEvent[]): { stderr: string; stdout: string } {
  let stderr = '';
  let stdout = '';
  const t = new ConversationTracker(
    { stderr: (s) => (stderr += s), stdout: (s) => (stdout += s), progress: (s) => (stderr += s) },
    { sameBuild: true, deltas: null },
  );
  for (const e of events) t.handle(e);
  return { stderr, stdout };
}

describe("parseTranscript, against the CLI tracker's own output", () => {
  it('reads the status of a team member whose name holds a hyphen (stage-a-1)', () => {
    const { stderr } = printed([
      { type: 'posted', message: msg({ to: 'stage-a-1', text: 'Build the colour list.' }), working: ['stage-a-1'] },
      {
        type: 'message',
        message: msg({ from: 'stage-a-1', kind: 'status', text: 'pass: not mine' }),
        working: ['stage-a-1'],
      },
    ]);
    expect(parseTranscript(stderr, 'duo')).toEqual([
      { type: 'posted', from: 'user-1', to: 'stage-a-1', text: 'Build the colour list.' },
      { type: 'status', from: 'stage-a-1', text: 'pass: not mine' },
    ]);
  });

  it('reads the post of a user who named themselves (user=alice), not only user-<n>', () => {
    const { stderr } = printed([
      {
        type: 'posted',
        message: msg({ user: 'alice', from: 'alice', to: 'lead-1', text: 'Please ask greeter-1 to say Hello World.' }),
        working: ['lead-1'],
      },
    ]);
    expect(parseTranscript(stderr, 'duo')).toEqual([
      { type: 'posted', from: 'alice', to: 'lead-1', text: 'Please ask greeter-1 to say Hello World.' },
    ]);
  });

  it("reads a two-agent hand-off: the user's post, statuses, an addressed internal message and the output", () => {
    const { stderr } = printed([
      {
        type: 'announced',
        message: { ...msg({ from: 'hewo-1', kind: 'status', text: 'Hi' }), conversation: null } as ChannelMessage,
      },
      {
        type: 'posted',
        message: msg({ to: 'hewo-1', text: 'Please ask hewo-2 to say Hello World.' }),
        working: ['hewo-1'],
      },
      { type: 'message', message: msg({ from: 'hewo-1', kind: 'status', text: 'ok' }), working: ['hewo-1'] },
      {
        type: 'message',
        message: msg({ from: 'hewo-1', to: 'hewo-2', kind: 'internal', text: 'Say Hello World' }),
        working: ['hewo-2'],
      },
      {
        type: 'message',
        message: msg({ from: 'hewo-2', to: 'user-1', kind: 'output', text: 'Hello World' }),
        working: [],
      },
    ]);
    const events = parseTranscript(stderr, 'duo');
    expect(events).toEqual([
      { type: 'status', from: 'hewo-1', text: 'Hi' },
      { type: 'posted', from: 'user-1', to: 'hewo-1', text: 'Please ask hewo-2 to say Hello World.' },
      { type: 'status', from: 'hewo-1', text: 'ok' },
      { type: 'internal', from: 'hewo-1', to: 'hewo-2', text: 'Say Hello World' },
      { type: 'output', from: 'hewo-2', to: 'user-1' },
    ]);
    expect(outputs(events)).toEqual([{ from: 'hewo-2', to: 'user-1' }]);
    expect(toAll(events)).toEqual([]);
  });

  it('reads a post to everyone, a message to all agents, a multi-line message and a failure line', () => {
    const { stderr } = printed([
      { type: 'posted', message: msg({ text: 'Hi' }), working: ['hewo-1'] },
      { type: 'message', message: msg({ from: 'hewo-1', kind: 'status', text: 'ok' }), working: ['hewo-1'] },
      { type: 'message', message: msg({ from: 'hewo-1', kind: 'internal', text: 'Hi\nanyone there?' }), working: [] },
    ]);
    const events = parseTranscript(stderr, 'duo');
    expect(events).toEqual([
      { type: 'posted', from: 'user-1', to: null, text: 'Hi' },
      { type: 'status', from: 'hewo-1', text: 'ok' },
      { type: 'internal', from: 'hewo-1', to: null, text: 'Hi\nanyone there?' },
      {
        type: 'failure',
        text: "the conversation ended with no reply at all, not even the harness's: a defect in the daemon; see its log",
      },
    ]);
    expect(toAll(events)).toEqual([{ type: 'internal', from: 'hewo-1', to: null, text: 'Hi\nanyone there?' }]);
    expect(outputs(events)).toEqual([]);
  });

  it('keeps a line it does not recognise as progress instead of dropping it', () => {
    const { stderr } = printed([{ type: 'phase', phase: 'model', detail: 'qwen3-8b-q4_k_m downloaded' }]);
    expect(parseTranscript(stderr, 'duo')).toEqual([{ type: 'progress', text: 'model: qwen3-8b-q4_k_m downloaded' }]);
  });
});

describe('requireAdmitted: a run refused for memory is a failed precondition, never retried (resource-scheduler R38)', () => {
  const detail =
    "insufficient resources: team film needs 60.0 GiB and 22.8 GiB is free (512 GiB less the system's 4, colima's 64)";

  it("throws naming the run and R7's detail when stderr holds the ✗ insufficient_resources line", () => {
    expect(() => {
      requireAdmitted({
        args: ['--verbose', '--launch', 'team=film'],
        stderr: `› starting the team\n✗ insufficient_resources: ${detail}\n`,
      });
    }).toThrow(
      new Error(
        `failed precondition: asha --verbose --launch team=film was refused insufficient_resources, and is not retried: ${detail}`,
      ),
    );
  });

  it('passes any other run, another refusal among them', () => {
    expect(
      ['› online\n', '✗ unknown_handle: no agent "x"\n', `› a line that names insufficient_resources: ${detail}\n`].map(
        (stderr) => {
          requireAdmitted({ args: ['--launch', 'recipe=greeter'], stderr });
          return 'passed';
        },
      ),
    ).toEqual(['passed', 'passed', 'passed']);
  });
});

describe('requireProgress: a recorded run must show its progress (cli-interactive R15, A14)', () => {
  const events: ConversationEvent[] = [
    { type: 'posted', message: msg({ text: 'Hi' }), working: ['hewo-1'] },
    {
      type: 'message',
      message: msg({ id: 'm2', from: 'hewo-1', to: 'user-1', kind: 'output', text: 'Hello.' }),
      working: [],
    },
  ];

  it('fails a run whose stderr has no › line — what the CLI prints without --verbose — naming its arguments', () => {
    let stderr = '';
    // The real tracker with progress off, as runCli wires it without --verbose.
    const t = new ConversationTracker(
      { stderr: (s) => (stderr += s), stdout: () => undefined, progress: () => undefined },
      { sameBuild: true, deltas: null },
    );
    for (const e of events) t.handle(e);
    expect(stderr).toBe('');
    expect(() => {
      requireProgress({ args: ['channel=duo', 'message=Hi'], stderr });
    }).toThrow(
      new Error(
        'asha channel=duo message=Hi printed no progress (no › line on stderr): run it with --verbose\nstderr: ',
      ),
    );
    expect(() => {
      requireProgress({ args: ['message=Hi'], stderr: '✗ unknown_handle: no agent "x"\n' });
    }).toThrow(
      new Error(
        'asha message=Hi printed no progress (no › line on stderr): run it with --verbose\nstderr: ✗ unknown_handle: no agent "x"\n',
      ),
    );
  });

  // D32's payoff (completion review, finding 5): the login-name line is printed without --verbose, so it is no proof
  // that progress was on.
  it('does not count the always-printed login-name line as progress', () => {
    const stderr = '› your login name "John.Smith" is sent as user ID "john-smith"\n';
    expect(() => {
      requireProgress({ args: ['message=Hi'], stderr });
    }).toThrow(
      new Error(`asha message=Hi printed no progress (no › line on stderr): run it with --verbose\nstderr: ${stderr}`),
    );
    expect(() => {
      requireProgress({ args: ['--verbose', 'message=Hi'], stderr: `${stderr}› john-smith → main: Hi\n` });
    }).not.toThrow();
  });

  it('passes a run with progress, as the CLI prints it with --verbose', () => {
    expect(() => {
      requireProgress({ args: ['--verbose', 'message=Hi'], stderr: printed(events).stderr });
    }).not.toThrow();
  });
});

describe('a message send names its user (cli-interactive R16, A15)', () => {
  it('requireUser refuses a message without user=, and lets a launch or a named message through', () => {
    expect(() => {
      requireUser(['channel=duo', 'message=Hi']);
    }).toThrow(new Error('send(): a message needs user='));
    expect(() => {
      requireUser(['--launch', 'recipe=hello-world']);
    }).not.toThrow();
    expect(() => {
      requireUser(['user=sam', 'message=Hi']);
    }).not.toThrow();
  });

  it("the suite's send refuses it before anything is spawned", async (ctx) => {
    const suite = await agentSuite('unit-send', 'duo');
    try {
      suite.begin(ctx, { id: 'unit-send', title: 'refused', agents: [], expectation: 'refused before running' });
      // A timeout of 1 ms: had ./asha been spawned, the run would fail as killed, not with this message.
      await expect(suite.send(ctx, ['channel=duo', 'message=Hi'], 1)).rejects.toThrow(
        new Error('send(): a message needs user='),
      );
      // Nothing ran: the suite's fresh home holds only the agreement it was made with (licence-agreement R7).
      expect(await readdir(suite.home)).toEqual([LICENCE_AGREEMENT_FILE]);
    } finally {
      await rm(suite.home, { recursive: true, force: true });
    }
  });

  it("the suite's home has agreed, before any ./asha run, to every licence and notice the tree makes known: one entry through the production writer, how flag, 0600 (licence-agreement R7, A7)", async () => {
    const suite = await agentSuite('unit-agreed', 'main');
    try {
      const file = join(suite.home, LICENCE_AGREEMENT_FILE);
      expect(await readdir(suite.home)).toEqual([LICENCE_AGREEMENT_FILE]);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const known = await knownItems(REPO, new Map());
      const lists = everyKnownItem(known);
      // What the shipped tree makes known today: its catalogue's and the Image Generation pack's apache-2.0 and MIT
      // models, Llama 3.1's own licence (the HiDream rungs' text encoder, docs/plans/archive/image-generation.md R7), the image
      // pack's notice (shipped from 0.2.11) and the harness's own, the thumbnail container's (R11). The items of the
      // pack the public export leaves out are asserted by the internal agent-transcript-tree.test.ts.
      const shipped = knownListsWhere(REPO, known, false);
      expect([shipped.licences.map((l) => l.id), shipped.notices.map((n) => n.pack)]).toEqual([
        ['apache-2.0', 'llama3.1', 'mit'],
        ['image_generation', 'thumbnailer'],
      ]);
      expect(await readLicenceAgreement(file)).toEqual({
        agreements: [{ agreedAt: '2026-11-04T00:00:00.000Z', how: 'flag', harnessVersion: 'test', ...lists }],
      });
    } finally {
      await rm(suite.home, { recursive: true, force: true });
    }
  });

  it('parseTranscript reads a posted line of a named user, as the CLI prints it', () => {
    const { stderr } = printed([
      { type: 'posted', message: msg({ user: 'sam', from: 'sam', text: 'Hi' }), working: ['hewo-1'] },
      {
        type: 'message',
        message: msg({ id: 'm2', user: 'sam', from: 'hewo-1', to: 'sam', kind: 'output', text: 'Hello.' }),
        working: [],
      },
    ]);
    expect(parseTranscript(stderr, 'duo')).toEqual([
      { type: 'posted', from: 'sam', to: null, text: 'Hi' },
      { type: 'output', from: 'hewo-1', to: 'sam' },
    ]);
  });
});

describe('modelCalls: the latency record in every agent-suite results file (agent-tools completion review, finding 6)', () => {
  it('keeps exactly the model calls of a daemon log, in order, with their durations', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { modelCalls } = await import('../agents/support.js');
    const home = await mkdtemp(join(tmpdir(), 'asha-calls-'));
    await mkdir(join(home, 'logs'));
    const lines = [
      { ts: 't1', level: 'info', event: 'agent.online', handle: 'hewo-1' },
      {
        ts: 't2',
        level: 'info',
        event: 'model.chat',
        handle: 'hewo-1',
        channel: 'c',
        model: 'm',
        ms: 812,
        promptTokens: 2069,
        cachedTokens: 1984,
      },
      {
        ts: 't3',
        level: 'error',
        event: 'model.chat_failed',
        handle: 'memo-6',
        channel: 'c',
        model: 'm',
        ms: 55855,
        reason: 'unavailable',
      },
      { ts: 't4', level: 'info', event: 'model.embed', handle: 'memo-1', channel: 'c', model: 'e', texts: 1, ms: 40 },
      { ts: 't5', level: 'info', event: 'model_server.ready', model: 'm' },
    ];
    await writeFile(join(home, 'logs', 'daemon.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    expect(modelCalls(home)).toEqual([
      {
        at: 't2',
        event: 'model.chat',
        channel: 'c',
        handle: 'hewo-1',
        model: 'm',
        ms: 812,
        promptTokens: 2069,
        cachedTokens: 1984,
      },
      { at: 't3', event: 'model.chat_failed', channel: 'c', handle: 'memo-6', model: 'm', ms: 55855 },
      { at: 't4', event: 'model.embed', channel: 'c', handle: 'memo-1', model: 'e', ms: 40 },
    ]);
    const missing = join(home, 'nowhere', 'logs', 'daemon.jsonl');
    expect(() => modelCalls(join(home, 'nowhere'))).toThrow(
      Object.assign(new Error(`ENOENT: no such file or directory, open '${missing}'`), {
        errno: -2,
        code: 'ENOENT',
        syscall: 'open',
        path: missing,
      }),
    );
  });

  it('refuses a model.chat record without both prompt token counts (prompt-prefix R10, A6)', async () => {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { modelCalls } = await import('../agents/support.js');
    for (const [fields, missing] of [
      [{ promptTokens: 2069 }, 'cachedTokens'],
      [{ cachedTokens: 3 }, 'promptTokens'],
      [{ promptTokens: -1, cachedTokens: 0 }, 'promptTokens'],
    ] as const) {
      const home = await mkdtemp(join(tmpdir(), 'asha-calls-'));
      await mkdir(join(home, 'logs'));
      await writeFile(
        join(home, 'logs', 'daemon.jsonl'),
        `${JSON.stringify({ ts: 't2', level: 'info', event: 'model.chat', handle: 'memo-2', channel: 'c', model: 'm', ms: 5, ...fields })}\n`,
      );
      expect(() => modelCalls(home), JSON.stringify(fields)).toThrow(`model.chat at t2 (memo-2) has no ${missing}`);
    }
  });
});

describe("memory-crowd's cache-hit count (prompt-prefix R13)", () => {
  it("takes each handle's first model.chat on the channel since the message, and counts those at least 90 % cached", async () => {
    const { cacheHits, firstChatCalls } = await import('../agents/support.js');
    const call = (at: string, handle: string, cachedTokens: number, over: Record<string, unknown> = {}) =>
      ({
        at,
        event: 'model.chat',
        channel: 'crowd',
        handle,
        model: 'q',
        ms: 1,
        promptTokens: 2000,
        cachedTokens,
        ...over,
      }) as const;
    const calls = [
      call('2026-09-28T10:00:00.000Z', 'memo-1', 2000), // before the message: not its turn
      call('2026-09-28T10:00:05.000Z', 'memo-1', 0),
      call('2026-09-28T10:00:06.000Z', 'memo-1', 1990), // memo-1's second call: not its first
      call('2026-09-28T10:00:07.000Z', 'memo-2', 1800), // exactly 90 %
      call('2026-09-28T10:00:08.000Z', 'memo-3', 1799),
      call('2026-09-28T10:00:09.000Z', 'memo-4', 1990, { channel: 'other' }),
      call('2026-09-28T10:00:10.000Z', 'memo-4', 1990, { event: 'model.embed' }),
    ];
    const firsts = firstChatCalls(calls, 'crowd', ['memo-1', 'memo-2', 'memo-3', 'memo-4'], '2026-09-28T10:00:01.000Z');
    expect(firsts.map((c) => [c.handle, c.cachedTokens])).toEqual([
      ['memo-1', 0],
      ['memo-2', 1800],
      ['memo-3', 1799],
    ]);
    expect(cacheHits(firsts).map((c) => c.handle)).toEqual(['memo-2']);
  });
});

describe("the agent suite's stop-time check: what a stop, or an agent, lost (stopTimeErrors)", () => {
  async function home(agentLines: readonly string[], daemonRecords: readonly Record<string, unknown>[] = []) {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'asha-stoptime-'));
    await mkdir(join(dir, 'logs', 'agents'), { recursive: true });
    await writeFile(join(dir, 'logs', 'daemon.jsonl'), daemonRecords.map((r) => JSON.stringify(r)).join('\n') + '\n');
    await writeFile(join(dir, 'logs', 'agents', 'asha-x-memo-1.log'), agentLines.join('\n') + '\n');
    return dir;
  }

  it.each([
    'agent.drain_incomplete',
    'agent.background_failed',
    'memory.write_failed',
    'memory.save_failed',
    'memory.file_malformed',
    'memory.records_dropped',
  ])("names an agent log's %s, with its file", async (event) => {
    const { stopTimeErrors } = await import('../agents/support.js');
    const dir = await home([
      'joining the channel as memo',
      JSON.stringify({ level: 'error', event, scope: 'ab12' }),
      JSON.stringify({ level: 'info', event: 'memory.saved' }),
    ]);

    const found = stopTimeErrors(dir);

    expect(found).toEqual([
      `${join(dir, 'logs', 'agents', 'asha-x-memo-1.log')}: ${JSON.stringify({ level: 'error', event, scope: 'ab12' })}`,
    ]);
  });

  it('names an error in the daemon log after its stop began, and nothing before it or after a start', async () => {
    const { stopTimeErrors } = await import('../agents/support.js');
    const dir = await home(
      [],
      [
        { level: 'error', event: 'model.chat_failed' },
        { level: 'info', event: 'daemon.stopping' },
        { level: 'error', event: 'agent.stop_killed' },
        { level: 'info', event: 'daemon.started' },
        { level: 'error', event: 'model.chat_failed' },
      ],
    );

    expect(stopTimeErrors(dir)).toEqual([
      `${join(dir, 'logs', 'daemon.jsonl')}: ${JSON.stringify({ level: 'error', event: 'agent.stop_killed' })}`,
    ]);
  });

  // A home whose daemon never started — the CLI's own records only, as `--install-module` writes them — has no
  // logs/agents: the daemon makes it as it starts, and no agent ran (A18's csg-checker suite).
  /** A home holding only a daemon log of `daemonRecords`, and no logs/agents folder. */
  async function noAgentLogs(daemonRecords: readonly Record<string, unknown>[]) {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'asha-stoptime-'));
    await mkdir(join(dir, 'logs'), { recursive: true });
    await writeFile(join(dir, 'logs', 'daemon.jsonl'), daemonRecords.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return dir;
  }

  it('finds nothing in a home whose daemon never started, which has no agent logs', async () => {
    const { stopTimeErrors } = await import('../agents/support.js');
    const dir = await noAgentLogs([{ level: 'info', event: 'module.installed' }]);
    expect(stopTimeErrors(dir)).toEqual([]);
  });

  it('names the missing logs/agents of a home whose daemon started', async () => {
    const { stopTimeErrors } = await import('../agents/support.js');
    const dir = await noAgentLogs([{ level: 'info', event: 'daemon.started' }]);
    expect(stopTimeErrors(dir)).toEqual([
      `${join(dir, 'logs', 'agents')}: missing, though the daemon started in this home and makes it as it starts`,
    ]);
  });

  it('throws on any other failure to read logs/agents: a file in its place is ENOTDIR', async () => {
    const { stopTimeErrors } = await import('../agents/support.js');
    const { writeFile } = await import('node:fs/promises');
    const dir = await noAgentLogs([]);
    await writeFile(join(dir, 'logs', 'agents'), '');
    expect(() => stopTimeErrors(dir)).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });
});

describe("the agent suite's margin check, through finishSuite (prompt-prefix R14, A9)", () => {
  const HOME_KEY = (home: string) => `${home}/model-server.key`;
  const OWNER_KEY = '/Users/someone/.simplyautonomous/harness/model-server.key';

  /** The other llama-servers the fixture lists, as a margin failure prints them: pid, port and weights' file name, no
   * command line, so no path, key or token. */
  const OTHER_SERVERS = [
    "Other llama-server processes running (not this suite's daemon's; stop them and re-run):",
    '  pid 777, port 0, weights q.gguf',
    '  pid 778, no --port, weights e.gguf',
    '  pid 779, port 1, no -m',
    '  pid 780, port 2, no -m',
  ];
  /** finishSuite's clock, faked: the results file's finishedAt and the kept logs' staging name read it. */
  const FINISHED_AT = '2026-11-04T12:00:00.000Z';
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * A suite's home holding `records` as its daemon log, and its finish: the stop answers `stopped` (a clean stop when
   * omitted) and the home's agent log holds `agentLines`; each stop and bundle removal is recorded, in order, in `stops`.
   */
  async function fixture(
    records: readonly Record<string, unknown>[],
    stopped: { code: number; stdout: string; stderr: string } = { code: 0, stdout: '', stderr: '' },
    agentLines: readonly string[] = [],
    expectedLosses: (home: string) => readonly string[] = () => [],
  ) {
    const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(FINISHED_AT));
    const home = await mkdtemp(join(tmpdir(), 'asha-margin-'));
    await mkdir(join(home, 'logs', 'agents'), { recursive: true });
    await writeFile(join(home, 'logs', 'daemon.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    if (agentLines.length > 0)
      await writeFile(join(home, 'logs', 'agents', 'asha-x-memo-1.log'), agentLines.join('\n') + '\n');
    const resultsDir = join(home, 'results');
    const stops: number[] = [];
    const { finishSuite } = await import('../agents/support.js');
    const finish = (volumesLeft: readonly string[] = []) =>
      finishSuite({
        volumesLeft: () => Promise.resolve(volumesLeft),
        name: 'crowd-fixture',
        home,
        expectedLosses: expectedLosses(home),
        commit: 'abc1234',
        dirty: false,
        startedAt: 't0',
        scenarios: [],
        stop: () => {
          stops.push(1);
          return Promise.resolve(stopped);
        },
        // After the stop: the home's bundles in the shared host venvs (host-pack-auto-install R10).
        removeBundles: () => {
          stops.push(2);
          return Promise.resolve();
        },
        resultsDir,
        llamaServers: () => [
          // This suite's own server names its home in --api-key-file: never listed.
          {
            pid: 101,
            command: `/opt/homebrew/bin/llama-server --model /m/own.gguf --api-key-file ${HOME_KEY(home)} --port 0`,
          },
          {
            pid: 777,
            command: `/opt/homebrew/bin/llama-server --model /m/q.gguf --alias q --api-key-file ${OWNER_KEY} --port 0`,
          },
          { pid: 778, command: 'llama-server --model /m/e.gguf --api-key=0123abcd --embeddings' },
          // A Hugging Face token on the command line (llama-server's --hf-token / -hft): never printed.
          { pid: 779, command: 'llama-server -hf org/m --hf-token hf_SECRET1 --port 1' },
          { pid: 780, command: 'llama-server -hf org/m -hft=hf_SECRET2 --port 2' },
        ],
      });
    return { home, resultsDir, stops, finish };
  }
  const chat = (handle: string, ms: number, event = 'model.chat') => ({
    ts: `at-${handle}`,
    level: event === 'model.chat' ? 'info' : 'error',
    event,
    handle,
    channel: 'crowd',
    model: 'q',
    ms,
    ...(event === 'model.chat' ? { promptTokens: 2085, cachedTokens: 1990 } : {}),
  });

  it('fails a model.chat at 1,665,001 ms, naming the suite, the handle and the duration, and lists the other llama-servers without their key paths or tokens', async () => {
    const { readFile } = await import('node:fs/promises');
    const f = await fixture([chat('memo-1', 12_000), chat('memo-3', 1_665_001)]);
    const error = await f.finish().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error).toStrictEqual(
      new Error(
        [
          'crowd-fixture: 1 model call(s) took more than 1,665,000 ms, 75 % of the 2,220,000 ms chat bound:',
          '  memo-3 model.chat 1,665,001 ms at at-memo-3',
          ...OTHER_SERVERS,
        ].join('\n'),
      ),
    );
    expect(error?.message).not.toContain(OWNER_KEY);
    expect(error?.message).not.toContain('0123abcd');
    expect(error?.message).not.toMatch(/hf_SECRET/);
    expect(error?.message).not.toContain('/opt/homebrew');
    // The results file is written first, so the evidence of a failed margin is kept.
    expect(JSON.parse(await readFile(join(f.resultsDir, 'crowd-fixture.json'), 'utf8'))).toEqual({
      suite: 'crowd-fixture',
      commit: 'abc1234',
      dirty: false,
      startedAt: 't0',
      finishedAt: FINISHED_AT,
      modelCalls: [
        {
          at: 'at-memo-1',
          event: 'model.chat',
          channel: 'crowd',
          handle: 'memo-1',
          model: 'q',
          ms: 12_000,
          promptTokens: 2085,
          cachedTokens: 1990,
        },
        {
          at: 'at-memo-3',
          event: 'model.chat',
          channel: 'crowd',
          handle: 'memo-3',
          model: 'q',
          ms: 1_665_001,
          promptTokens: 2085,
          cachedTokens: 1990,
        },
      ],
      scenarios: [],
    });
    expect(f.stops).toEqual([1, 2]);
  });

  it("keeps the home's logs under the results folder's logs/<name>/, replacing the last run's, before any check fails", async () => {
    const { readFile, writeFile } = await import('node:fs/promises');
    const f = await fixture([chat('memo-1', 1_665_001)]);
    await writeFile(join(f.home, 'logs', 'agents', 'memo-1.log'), 'memo-1 said this\n');
    const kept = join(f.resultsDir, 'logs', 'crowd-fixture');
    await expect(f.finish()).rejects.toThrow(
      new Error(
        [
          'crowd-fixture: 1 model call(s) took more than 1,665,000 ms, 75 % of the 2,220,000 ms chat bound:',
          '  memo-1 model.chat 1,665,001 ms at at-memo-1',
          ...OTHER_SERVERS,
        ].join('\n'),
      ),
    );
    expect((await readdir(kept, { recursive: true })).sort(byCodeUnit)).toEqual([
      'agents',
      'agents/memo-1.log',
      'daemon.jsonl',
    ]);
    expect(await readFile(join(kept, 'agents', 'memo-1.log'), 'utf8')).toBe('memo-1 said this\n');
    // A second run's logs replace the first's whole: nothing of the first is left, and no staged copy beside them.
    await writeFile(join(f.home, 'logs', 'agents', 'memo-1.log'), 'the second run\n');
    const second = `${JSON.stringify(chat('memo-1', 12_000))}\n`;
    await writeFile(join(f.home, 'logs', 'daemon.jsonl'), second);
    await expect(f.finish()).resolves.toBeUndefined();
    expect(await readFile(join(kept, 'agents', 'memo-1.log'), 'utf8')).toBe('the second run\n');
    expect(await readFile(join(kept, 'daemon.jsonl'), 'utf8')).toBe(second);
    expect(await readdir(join(f.resultsDir, 'logs'))).toEqual(['crowd-fixture']);
    // Each finish stopped the daemon once, then removed the home's bundles once.
    expect(f.stops).toEqual([1, 2, 1, 2]);
  });

  it("fails when a volume labelled with the suite's home is left after its stop, naming it (agent-files R10a)", async () => {
    const f = await fixture([chat('memo-1', 12_000)]);
    const error = await f.finish(['asha-abcd1234-0123abcd-lab']).then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toBe(
      "volumes labelled with crowd-fixture's home after its stop: expected [ 'asha-abcd1234-0123abcd-lab' ] to deeply equal []",
    );
    await expect(f.finish([])).resolves.toBeUndefined();
    expect(f.stops).toEqual([1, 2, 1, 2]);
  });

  it('passes a model.chat at exactly 1,665,000 ms, and an embedding slower than that (only chat calls have the chat bound)', async () => {
    const f = await fixture([chat('memo-1', 1_665_000), { ...chat('memo-2', 1_700_000, 'model.embed'), texts: 1 }]);
    await expect(f.finish()).resolves.toBeUndefined();
    expect(f.stops).toEqual([1, 2]);
  });

  it('fails a model.chat_failed at 2,220,002 ms', async () => {
    const f = await fixture([chat('memo-6', 2_220_002, 'model.chat_failed')]);
    await expect(f.finish()).rejects.toThrow(
      new Error(
        [
          'crowd-fixture: 1 model call(s) took more than 1,665,000 ms, 75 % of the 2,220,000 ms chat bound:',
          '  memo-6 model.chat_failed 2,220,002 ms at at-memo-6',
          ...OTHER_SERVERS,
        ].join('\n'),
      ),
    );
    expect(f.stops).toEqual([1, 2]);
  });

  it('fails a stop that did not exit 0, its results file and logs kept first (enterprise-targets F2)', async () => {
    const { readFile } = await import('node:fs/promises');
    const f = await fixture([chat('memo-1', 12_000)], { code: 1, stdout: '', stderr: 'x' });
    const error = await f.finish().then(
      () => null,
      (e: unknown) => e as Error,
    );
    // vitest's own assertion, failed: the message names the stop's whole result; the code is what it compared.
    expect([error?.name, error?.message, (error as Error & { actual?: unknown }).actual]).toEqual([
      'AssertionError',
      "expected { code: 1, stdout: '', stderr: 'x' } to match object { code: +0 }\n(2 matching properties omitted from actual)",
      { code: 1 },
    ]);
    expect([
      JSON.parse(await readFile(join(f.resultsDir, 'crowd-fixture.json'), 'utf8')),
      (await readdir(join(f.resultsDir, 'logs', 'crowd-fixture'), { recursive: true })).sort(byCodeUnit),
      f.stops,
    ]).toEqual([
      {
        suite: 'crowd-fixture',
        commit: 'abc1234',
        dirty: false,
        startedAt: 't0',
        finishedAt: FINISHED_AT,
        modelCalls: [
          {
            at: 'at-memo-1',
            event: 'model.chat',
            channel: 'crowd',
            handle: 'memo-1',
            model: 'q',
            ms: 12_000,
            promptTokens: 2085,
            cachedTokens: 1990,
          },
        ],
        scenarios: [],
      },
      ['agents', 'daemon.jsonl'],
      [1, 2],
    ]);
  });

  it("fails a stop that lost an agent's started work, naming the log line, its results file and logs kept first (enterprise-targets F2)", async () => {
    const { readFile } = await import('node:fs/promises');
    const lost = JSON.stringify({ level: 'error', event: 'agent.drain_incomplete', scope: 'ab12' });
    const f = await fixture([chat('memo-1', 12_000)], undefined, ['joining the channel as memo', lost]);
    const error = await f.finish().then(
      () => null,
      (e: unknown) => e as Error,
    );
    // vitest's own assertion, failed: the lost line, with its file, is what it compared.
    expect([error?.name, error?.message, (error as Error & { actual?: unknown }).actual]).toEqual([
      'AssertionError',
      'expected [ Array(1) ] to deeply equal []',
      [`${join(f.home, 'logs', 'agents', 'asha-x-memo-1.log')}: ${lost}`],
    ]);
    expect([
      JSON.parse(await readFile(join(f.resultsDir, 'crowd-fixture.json'), 'utf8')),
      (await readdir(join(f.resultsDir, 'logs', 'crowd-fixture'), { recursive: true })).sort(byCodeUnit),
      await readFile(join(f.resultsDir, 'logs', 'crowd-fixture', 'agents', 'asha-x-memo-1.log'), 'utf8'),
      f.stops,
    ]).toEqual([
      {
        suite: 'crowd-fixture',
        commit: 'abc1234',
        dirty: false,
        startedAt: 't0',
        finishedAt: FINISHED_AT,
        modelCalls: [
          {
            at: 'at-memo-1',
            event: 'model.chat',
            channel: 'crowd',
            handle: 'memo-1',
            model: 'q',
            ms: 12_000,
            promptTokens: 2085,
            cachedTokens: 1990,
          },
        ],
        scenarios: [],
      },
      ['agents', 'agents/asha-x-memo-1.log', 'daemon.jsonl'],
      `joining the channel as memo\n${lost}\n`,
      [1, 2],
    ]);
  });

  // The D2 suite's memory record (image-generation R33): this home's servers only, by `ps -Ao pid=,rss=,args=`.
  it('passes a loss a scenario declared, matched whole and once, and fails one it declared that the logs do not hold', async () => {
    const lost = JSON.stringify({ level: 'error', event: 'agent.drain_incomplete', drainMs: 15_000 });
    const line = (home: string): string => `${join(home, 'logs', 'agents', 'asha-x-memo-1.log')}: ${lost}`;
    const declared = await fixture([chat('memo-1', 12_000)], undefined, [lost], (home) => [line(home)]);
    await expect(declared.finish()).resolves.toBeUndefined();
    const missing = await fixture([chat('memo-1', 12_000)], undefined, ['joining'], (home) => [line(home)]);
    const error = await missing.finish().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect([error?.message, (error as Error & { actual?: unknown }).actual]).toEqual([
      'losses a scenario declared that the logs do not hold: expected [ Array(1) ] to deeply equal []',
      [line(missing.home)],
    ]);
  });

  it('still fails a second loss beside a declared one: a declaration covers its own line only', async () => {
    const first = JSON.stringify({ level: 'error', event: 'agent.drain_incomplete', drainMs: 15_000 });
    const second = JSON.stringify({ level: 'error', event: 'memory.write_failed' });
    const log = (home: string): string => join(home, 'logs', 'agents', 'asha-x-memo-1.log');
    const f = await fixture([chat('memo-1', 12_000)], undefined, [first, second], (home) => [`${log(home)}: ${first}`]);
    const error = await f.finish().then(
      () => null,
      (e: unknown) => e as Error,
    );
    expect((error as Error & { actual?: unknown }).actual).toEqual([`${log(f.home)}: ${second}`]);
  });

  it('reads a home’s llama-servers’ memory from ps: its own only, rss in GiB to two decimals, the weights’ name', async () => {
    const { modelServersOf } = await import('../agents/support.js');
    const ps = [
      '  101 15728640 /opt/homebrew/bin/llama-server --model /m/snap/Qwen3VL-8B-Instruct-Q4_K_M.gguf --api-key-file /h/one/k --mmproj /m/snap/mm.gguf',
      '  102 20971520 /opt/homebrew/bin/llama-server --model /m/snap/Pico.gguf --api-key-file /h/other/k',
      '  103 1048576 sh -c llama-server --model /m/x.gguf --api-key-file /h/one/k',
      '  104   524288 llama-server -m /m/small.gguf --api-key-file /h/one/k',
      'not a process line',
      '',
    ].join('\n');
    expect(modelServersOf(ps, '/h/one')).toEqual([
      { pid: 101, weights: 'Qwen3VL-8B-Instruct-Q4_K_M.gguf', residentGiB: 15 },
      { pid: 104, weights: 'small.gguf', residentGiB: 0.5 },
    ]);
    // Two decimals, by the KiB ps gives: 1,500,000 KiB is 1.43 GiB.
    expect(modelServersOf('7 1500000 llama-server --model /m/a.gguf /h/one', '/h/one')).toEqual([
      { pid: 7, weights: 'a.gguf', residentGiB: 1.43 },
    ]);
    expect(() => modelServersOf('9 10 llama-server --mmproj /m/mm.gguf /h/one', '/h/one')).toThrow(
      'a llama-server of /h/one names no weights: llama-server --mmproj /m/mm.gguf /h/one',
    );
  });

  it('takes each server’s largest sample by pid, in the order first seen; a sample without it changes nothing', async () => {
    const { peakResident } = await import('../agents/support.js');
    const at = (pid: number, residentGiB: number) => ({ pid, weights: `${String(pid)}.gguf`, residentGiB });
    expect(peakResident([[at(2, 5), at(1, 9)], [], [at(1, 7), at(2, 6)], [at(3, 1)]])).toEqual([
      at(2, 6),
      at(1, 9),
      at(3, 1),
    ]);
  });

  it('says so when no other llama-server is running', async () => {
    const { marginFailure } = await import('../agents/support.js');
    expect(
      marginFailure(
        's',
        [{ at: 'a', event: 'model.chat', channel: 'c', handle: 'h-1', model: 'q', ms: 1_700_000 }],
        [],
      ),
    ).toBe(
      's: 1 model call(s) took more than 1,665,000 ms, 75 % of the 2,220,000 ms chat bound:\n  h-1 model.chat 1,700,000 ms at a\nNo other llama-server was running when the suite finished.',
    );
  });
});
