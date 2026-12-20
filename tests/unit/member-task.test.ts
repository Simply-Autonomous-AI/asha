// docs/plans/archive/coding-team.md R12, R34 (A12's and A14's member half): a coding team member's session, one headless
// opencode session per consult, as uid 1001 in /repo with coding-agent R8's environment and R12's
// OPENCODE_PERMISSION; its final text's last line one of the member's forms; the answer file taken by lstat, a regular
// file of at most 1 MiB, written to /channel/<member>-<n>.<json|md> at 0444 and named by the form's line; every
// process of uid 1001 killed and confirmed gone before it answers. Injected processes and a fake clock, on real
// folders standing in for /tmp/opencode-task and /channel.

import { execFileSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { LoopShim } from '../../src/agent-sdk/loop-shim.js';
import { TaskProcessesLeft, type TaskDeps, type TaskSpawnOptions } from '../../src/agent-sdk/folder-task.js';
import {
  checkFolderTask,
  checkMemberTask,
  checkFolderTaskFits,
  DefinitionError,
  MEMBER_TASK_FIXED_MS,
  parseRecipe,
} from '../../src/daemon/definitions/index.js';
import {
  answerConsult,
  MEMBER_DOCUMENTS,
  MEMBER_FORMS,
  memberOf,
  memberTaskBounds,
  nextConsult,
  opencodePermission,
  roundOf,
  runMemberSession,
  type ConsultContext,
  type MemberName,
  type MemberSessionDeps,
} from '../../src/agent-sdk/member-task.js';
import type { CallAnswerRequest, Delivery } from '../../src/shared/protocol.js';
import { parseImageManifest } from '../../src/shared/tools.js';
import { RecordingAgentLog } from '../helpers/fakes.js';
import { thrownBy } from '../helpers/thrown.js';

const TRACEPARENT = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
const BOUNDS = {
  callLimit: 40,
  opencodeBoundMs: 600_000,
  headerTimeoutMs: 107_000,
  chunkTimeoutMs: 38_000,
  contextSize: 32_768,
  maxTokens: 4096,
};
const DOCUMENT = '# The code review workflow\n\nRead the files the director lists.';

interface Spawned {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: TaskSpawnOptions;
}

/** What opencode does in a scripted session: its final text, the answer file it writes, a hang. */
interface Session {
  readonly finalText?: string;
  readonly write?: (out: string) => Promise<void>;
  readonly hang?: true;
  readonly code?: number;
}

/** Each world's folder, removed after its test. */
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function world(
  session: Session,
  options: {
    left?: () => readonly string[];
    modelIds?: string[];
    /** A step's exit and stderr in place of 0 and none: `mkdir` or `rm`. */
    codes?: Readonly<Record<string, { readonly code: number; readonly stderr: string }>>;
    /** Thrown by the spawn of opencode, after it is recorded. */
    opencodeThrows?: Error;
    document?: string;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'asha-member-task-'));
  roots.push(root);
  const paths = { repo: join(root, 'repo'), taskDir: join(root, 'opencode-task'), channel: join(root, 'channel') };
  await mkdir(paths.repo);
  await mkdir(paths.channel);
  const spawned: Spawned[] = [];
  const logged: [string, string, Record<string, unknown>][] = [];
  const shim: unknown[] = [];
  const timers = new Set<{ readonly ms: number; readonly fire: () => void }>();
  const ids = [...(options.modelIds ?? ['gemma-4-12b-it-q8_0'])];
  let clock = 0;
  const deps: TaskDeps = {
    taskUid: process.getuid?.() ?? 0,
    spawn: (command, args, spawnOptions) => {
      spawned.push({ command, args, options: spawnOptions });
      if (command.endsWith('/opencode') && options.opencodeThrows !== undefined) throw options.opencodeThrows;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let settle!: (end: { code: number | null; signal: string | null }) => void;
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => (settle = resolve));
      void (async () => {
        if (command === 'mkdir') for (const dir of args.slice(1)) await mkdir(dir, { recursive: true });
        if (command.endsWith('/opencode')) {
          await session.write?.(join(paths.taskDir, 'out'));
          stdout.end(
            session.finalText === undefined
              ? ''
              : `${JSON.stringify({ type: 'text', part: { text: session.finalText } })}\n`,
          );
          stderr.end('');
          if (session.hang === true) {
            await new Promise((resolve) => setImmediate(resolve));
            for (const t of [...timers]) {
              timers.delete(t);
              clock += t.ms;
              t.fire();
            }
            return;
          }
          settle({ code: session.code ?? 0, signal: null });
          return;
        }
        const scripted = options.codes?.[command];
        stdout.end('');
        stderr.end(scripted?.stderr ?? '');
        settle({ code: scripted?.code ?? 0, signal: null });
      })();
      return {
        stdout,
        stderr,
        exited,
        kill: () => {
          settle({ code: null, signal: 'SIGKILL' });
        },
      };
    },
    processesLeft: () => Promise.resolve(options.left?.() ?? []),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    timer: (ms, fire) => {
      const t = { ms, fire };
      timers.add(t);
      return () => {
        timers.delete(t);
      };
    },
    log: {
      info: (event, fields) => logged.push(['info', event, fields]),
      warn: (event, fields) => logged.push(['warn', event, fields]),
      error: (event, fields) => logged.push(['error', event, fields]),
    },
  };
  const member: MemberSessionDeps = {
    ...deps,
    harness: { modelId: () => Promise.resolve(ids.shift() ?? 'none left') },
    shim: {
      startTask: (task) => shim.push(task),
      endTask: () => {
        shim.push('end');
        return 3;
      },
    },
    memberPaths: paths,
  };
  const run = (name: MemberName, n = 1, round: number | null = null) =>
    runMemberSession(
      {
        member: name,
        consult: n,
        round,
        document: options.document ?? DOCUMENT,
        text: 'Review round 1.',
        traceparent: TRACEPARENT,
      },
      BOUNDS,
      member,
    );
  /** The commands spawned, by name. */
  const commands = () => spawned.map((s) => s.command);
  return { root, paths, spawned, logged, shim, run, commands, member };
}

const OPENCODE = '/opt/opencode/bin/opencode';

const json = (content: string) => (out: string) => writeFile(join(out, 'answer.json'), content);
const mkfifo = (path: string) => {
  execFileSync('mkfifo', [path]);
  return Promise.resolve();
};

describe('the member forms (coding-team R12, A12; answers)', () => {
  it("is R12's table: each member's forms, the file a form names, and whose edit tools are denied", () => {
    expect(MEMBER_FORMS).toStrictEqual({
      analyst: { files: { PROFILE: 'json' }, done: false, blocked: true, editDenied: true },
      tester: { files: { TESTS: 'json' }, done: false, blocked: true, editDenied: false },
      coder: { files: { DISPUTE: 'md' }, done: true, blocked: true, editDenied: false },
      'code-reviewer': { files: { FINDINGS: 'json' }, done: false, blocked: false, editDenied: true },
      'test-reviewer': { files: { FINDINGS: 'json' }, done: false, blocked: false, editDenied: true },
      skeptic: { files: { VERDICTS: 'json' }, done: false, blocked: false, editDenied: true },
    });
  });

  it("is R12's OPENCODE_PERMISSION exactly: the round's entry only in a review round, edit denied only for a read-only member", () => {
    expect(opencodePermission({ member: 'code-reviewer', round: 2 })).toBe(
      '{"external_directory":{"*":"deny","/tmp/opencode-task/out/*":"allow","/channel/round-2/*":"allow"},"edit":"deny"}',
    );
    expect(opencodePermission({ member: 'coder', round: null })).toBe(
      '{"external_directory":{"*":"deny","/tmp/opencode-task/out/*":"allow"}}',
    );
    expect(opencodePermission({ member: 'tester', round: 3 })).toBe(
      '{"external_directory":{"*":"deny","/tmp/opencode-task/out/*":"allow","/channel/round-3/*":"allow"}}',
    );
    expect(opencodePermission({ member: 'analyst', round: null })).toBe(
      '{"external_directory":{"*":"deny","/tmp/opencode-task/out/*":"allow"},"edit":"deny"}',
    );
  });
});

describe('runMemberSession (coding-team R12, R34, A12, A14; answers)', () => {
  it('runs one session as uid 1001 in /repo, the document and the consult its one message, and answers the form naming the file it wrote', async () => {
    const w = await world({ finalText: 'Read it all.\nPROFILE', write: json('{"languages":["javascript"]}') });
    const answer = await w.run('analyst', 4);
    const file = join(w.paths.channel, 'analyst-4.json');
    expect(answer).toBe(`PROFILE: ${file}`);
    expect(await readFile(file, 'utf8')).toBe('{"languages":["javascript"]}');
    expect((await lstat(file)).mode & 0o777).toBe(0o444);
    const uid = process.getuid?.() ?? 0;
    expect(w.spawned.map((s) => [s.options.uid, s.command, ...s.args.slice(0, 4)])).toStrictEqual([
      [
        uid,
        'mkdir',
        '-p',
        join(w.paths.taskDir, 'data'),
        join(w.paths.taskDir, 'state'),
        join(w.paths.taskDir, 'cache'),
      ],
      [uid, '/opt/opencode/bin/opencode', 'run', '--format', 'json', '--title'],
      [uid, 'kill', '-9', '-1'],
      [uid, 'rm', '-rf', w.paths.taskDir],
    ]);
    expect(w.spawned[0]?.args.slice(4)).toStrictEqual([join(w.paths.taskDir, 'tmp'), join(w.paths.taskDir, 'out')]);
    const opencode = w.spawned[1];
    expect(opencode?.options.cwd).toBe(w.paths.repo);
    expect(opencode?.args.slice(4)).toStrictEqual(['analyst-4', '--', `${DOCUMENT}\n\nReview round 1.`]);
    expect(opencode?.options.env['OPENCODE_PERMISSION']).toBe(opencodePermission({ member: 'analyst', round: null }));
    expect(JSON.parse(opencode?.options.env['OPENCODE_CONFIG_CONTENT'] ?? '{}')).toMatchObject({
      model: 'asha/gemma-4-12b-it-q8_0',
    });
    expect('ASHA_TOKEN' in (opencode?.options.env ?? {})).toBe(false);
    expect(w.shim).toStrictEqual([
      { callLimit: 40, headerTimeoutMs: 107_000, chunkTimeoutMs: 38_000, traceparent: TRACEPARENT },
      'end',
    ]);
    expect(w.logged.find(([, e]) => e === 'opencode.exited')).toStrictEqual([
      'info',
      'opencode.exited',
      { delivery: 'analyst-4', exit: 0, signal: null, durationMs: 0, calls: 3 },
    ]);
  });

  it("answers each file form with its file, the coder's dispute as .md", async () => {
    const cases: [MemberName, string, string, string][] = [
      ['tester', 'TESTS', 'answer.json', 'tester-1.json'],
      ['coder', 'DISPUTE', 'answer.md', 'coder-1.md'],
      ['code-reviewer', 'FINDINGS', 'answer.json', 'code-reviewer-1.json'],
      ['test-reviewer', 'FINDINGS', 'answer.json', 'test-reviewer-1.json'],
      ['skeptic', 'VERDICTS', 'answer.json', 'skeptic-1.json'],
    ];
    for (const [member, word, written, named] of cases) {
      const w = await world({ finalText: word, write: (out) => writeFile(join(out, written), 'x') });
      expect(await w.run(member)).toBe(`${word}: ${join(w.paths.channel, named)}`);
    }
  });

  it('answers DONE and BLOCKED as given, writing no file', async () => {
    const done = await world({ finalText: 'All green.\nDONE' });
    expect(await done.run('coder')).toBe('DONE');
    const blocked = await world({ finalText: 'BLOCKED: the tests need a database' });
    expect(await blocked.run('tester')).toBe('BLOCKED: the tests need a database');
  });

  it('cuts a BLOCKED line to 1,000 characters, counting code points (Answered 27)', async () => {
    const long = await world({ finalText: `BLOCKED: ${'x'.repeat(1_200)}` });
    expect(await long.run('tester')).toBe(`BLOCKED: ${'x'.repeat(991)}`);
    const wide = await world({ finalText: `BLOCKED: ${'\u{1F600}'.repeat(1_200)}` });
    const cut = await wide.run('analyst');
    expect([cut, Array.from(cut).length]).toStrictEqual([`BLOCKED: ${'\u{1F600}'.repeat(991)}`, 1_000]);
  });

  it.each([
    ['a bare BLOCKED:', 'BLOCKED:'],
    ['BLOCKED: and spaces alone', 'BLOCKED:   '],
    ['BLOCKED with no colon', 'BLOCKED no database'],
    ['BLOCKED: with two spaces', 'BLOCKED:  x'],
  ])('refuses %s as no form, writing nothing', async (_, finalText) => {
    const w = await world({ finalText });
    expect(await w.run('tester')).toBe('session failed: its last line is no form of tester');
    expect(await readdir(w.paths.channel)).toStrictEqual([]);
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'reads %s, a key of every object, as no file form',
    async (finalText) => {
      const w = await world({ finalText });
      expect(await w.run('analyst')).toBe('session failed: its last line is no form of analyst');
      expect(await readdir(w.paths.channel)).toStrictEqual([]);
    },
  );

  it.each([
    ['a session that wrote no answer file', { finalText: 'PROFILE' }, 'it wrote no answer file'],
    [
      'an answer that is a symbolic link',
      { finalText: 'PROFILE', write: (out: string) => symlink('/etc/passwd', join(out, 'answer.json')) },
      'its answer file is not a regular file',
    ],
    [
      'an answer of 1 MiB and one byte',
      { finalText: 'PROFILE', write: json('x'.repeat(1_048_577)) },
      'its answer file is over 1,048,576 bytes',
    ],
    [
      'a last line that is no form',
      { finalText: 'PROFILE: /channel/mine.json' },
      'its last line is no form of analyst',
    ],
    ['a form of another member', { finalText: 'DONE' }, 'its last line is no form of analyst'],
    ['no final text', {}, 'its last line is no form of analyst'],
    ['opencode exiting non-zero', { finalText: 'PROFILE', write: json('{}'), code: 1 }, 'opencode exited 1'],
    [
      'an answer that is a FIFO',
      { finalText: 'PROFILE', write: (out: string) => mkfifo(join(out, 'answer.json')) },
      'its answer file is not a regular file',
    ],
    [
      'an answer folder swapped for a link to a folder holding an answer',
      {
        finalText: 'PROFILE',
        write: async (out: string) => {
          const elsewhere = join(dirname(dirname(out)), 'elsewhere');
          await mkdir(elsewhere);
          await writeFile(join(elsewhere, 'answer.json'), '{}');
          await rm(out, { recursive: true });
          await symlink(elsewhere, out);
        },
      },
      'its answer folder is a link',
    ],
    [
      'an answer folder that is a file',
      {
        finalText: 'PROFILE',
        write: async (out: string) => {
          await rm(out, { recursive: true });
          await writeFile(out, '{}');
        },
      },
      'its answer folder is not a folder',
    ],
    [
      'an answer folder removed',
      { finalText: 'PROFILE', write: (out: string) => rm(out, { recursive: true }) },
      'it wrote no answer file',
    ],
    [
      "the task's folder swapped for a link, its answer outside its own answer folder",
      {
        finalText: 'PROFILE',
        write: async (out: string) => {
          await writeFile(join(out, 'answer.json'), '{}');
          const taskDir = dirname(out);
          await rename(taskDir, `${taskDir}-moved`);
          await symlink(`${taskDir}-moved`, taskDir);
        },
      },
      'its answer file is not in its own answer folder',
    ],
  ])('fails %s, writing nothing to the channel', async (_, session, reason) => {
    const w = await world(session);
    expect(await w.run('analyst')).toBe(`session failed: ${reason}`);
    expect(await readdir(w.paths.channel)).toStrictEqual([]);
    expect(w.commands()).toStrictEqual(['mkdir', OPENCODE, 'kill', 'rm']);
  });

  it('fails a session whose channel file is there already, leaving that file as it was', async () => {
    const w = await world({ finalText: 'PROFILE', write: json('{"new":true}') });
    await writeFile(join(w.paths.channel, 'analyst-1.json'), 'earlier');
    expect(await w.run('analyst')).toBe('session failed: its channel file is there already');
    expect(await readFile(join(w.paths.channel, 'analyst-1.json'), 'utf8')).toBe('earlier');
    expect(w.commands()).toStrictEqual(['mkdir', OPENCODE, 'kill', 'rm']);
  });

  it('fails a message longer than one opencode prompt before anything runs', async () => {
    const w = await world({ finalText: 'DONE' }, { document: 'd'.repeat(100_000) });
    expect(await w.run('coder')).toBe(
      'session failed: its message is longer than one opencode prompt may be (100,000 bytes)',
    );
    expect([w.spawned, w.shim]).toStrictEqual([[], []]);
  });

  it("throws when the session's folders cannot be made, starting no opencode", async () => {
    const w = await world({ finalText: 'DONE' }, { codes: { mkdir: { code: 1, stderr: 'mkdir: No space left\n' } } });
    await expect(w.run('coder')).rejects.toStrictEqual(
      new Error("the session's folders could not be made (exit 1): mkdir: No space left"),
    );
    expect([w.commands(), w.shim]).toStrictEqual([['mkdir'], []]);
  });

  it("throws when the task's folder cannot be removed, after the kill", async () => {
    const w = await world({ finalText: 'DONE' }, { codes: { rm: { code: 1, stderr: 'rm: Device busy\n' } } });
    await expect(w.run('coder')).rejects.toStrictEqual(
      new Error(`${w.paths.taskDir} could not be removed (exit 1): rm: Device busy`),
    );
    expect(w.commands()).toStrictEqual(['mkdir', OPENCODE, 'kill', 'rm']);
  });

  it("an answer folder it cannot read (EACCES) still removes the task's folder, then is thrown, logged (the evening review's R1-RELIABILITY-003)", async () => {
    // chmod 000 does not stop root, so the case would pass for the wrong reason: it says so instead.
    expect(process.getuid?.()).not.toBe(0);
    let shut = '';
    const w = await world({
      finalText: 'PROFILE',
      write: async (out: string) => {
        await writeFile(join(out, 'answer.json'), '{}');
        await chmod(out, 0o000);
        shut = out;
      },
    });
    try {
      const failure = await w.run('analyst').then(
        () => undefined,
        (error: unknown) => error,
      );
      const path = join(shut, 'answer.json');
      expect(failure).toEqual(
        Object.assign(new Error(`EACCES: permission denied, open '${path}'`), {
          code: 'EACCES',
          errno: -13,
          syscall: 'open',
          path,
        }),
      );
      expect(w.commands()).toStrictEqual(['mkdir', OPENCODE, 'kill', 'rm']);
      expect(w.logged.filter(([level]) => level === 'error')).toStrictEqual([
        ['error', 'answer.failed', { delivery: 'analyst-1', error: failure }],
      ]);
      expect(await readdir(w.paths.channel)).toStrictEqual([]);
    } finally {
      await chmod(shut, 0o700);
    }
  });

  it("a throw from opencode's run still ends the shim's task, kills uid 1001's processes and removes the folder, then is thrown, logged", async () => {
    const error = new Error('spawn EAGAIN');
    const w = await world({ finalText: 'DONE' }, { opencodeThrows: error });
    await expect(w.run('coder')).rejects.toBe(error);
    expect(w.commands()).toStrictEqual(['mkdir', OPENCODE, 'kill', 'rm']);
    expect(w.shim).toStrictEqual([
      { callLimit: 40, headerTimeoutMs: 107_000, chunkTimeoutMs: 38_000, traceparent: TRACEPARENT },
      'end',
    ]);
    expect(w.logged).toStrictEqual([['error', 'opencode.failed', { delivery: 'coder-1', calls: 3, error }]]);
  });

  it('kills opencode at opencodeBoundMs and fails the session, then kills every uid-1001 process and removes the folder', async () => {
    const w = await world({ hang: true, finalText: 'PROFILE', write: json('{}') });
    expect(await w.run('analyst')).toBe('session failed: opencode ran past its bound of 600,000 ms');
    expect(w.commands()).toStrictEqual(['mkdir', OPENCODE, 'kill', 'rm']);
    expect(w.spawned.slice(2).map((s) => s.args)).toStrictEqual([
      ['-9', '-1'],
      ['-rf', w.paths.taskDir],
    ]);
    expect(w.logged.find(([, e]) => e === 'opencode.exited')).toStrictEqual([
      'info',
      'opencode.exited',
      { delivery: 'analyst-1', exit: null, signal: 'SIGKILL', durationMs: 600_000, calls: 3 },
    ]);
    expect(await readdir(w.paths.channel)).toStrictEqual([]);
  });

  it("throws when uid 1001's processes are not gone, before answering, naming them, and removes nothing", async () => {
    const w = await world({ finalText: 'DONE' }, { left: () => ['4242', '4243'] });
    await expect(w.run('coder')).rejects.toStrictEqual(new TaskProcessesLeft(['4242', '4243']));
    expect(new TaskProcessesLeft(['4242', '4243']).message).toBe(
      "processes of the task's uid were left after 10000 ms: 4242, 4243",
    );
    expect(w.commands()).toStrictEqual(['mkdir', OPENCODE, 'kill']);
    expect(await readdir(w.paths.channel)).toStrictEqual([]);
  });

  it("logs each consult's output, then its truncation past 1 MiB, and its exit, under the consult's own id (R32)", async () => {
    const line = (text: string): string => JSON.stringify({ type: 'text', part: { text } });
    const w = await world({ finalText: 'All green.\nDONE' });
    await w.run('coder', 2);
    expect(w.logged.filter(([, e]) => e.startsWith('opencode.'))).toStrictEqual([
      ['info', 'opencode.output', { delivery: 'coder-2', stream: 'stdout', line: line('All green.\nDONE') }],
      ['info', 'opencode.exited', { delivery: 'coder-2', exit: 0, signal: null, durationMs: 0, calls: 3 }],
    ]);
    const big = await world({ finalText: `${'x'.repeat(1_048_576)}\nDONE` });
    await big.run('coder', 3);
    expect(
      big.logged.filter(([, e]) => e.startsWith('opencode.')).map(([level, e, f]) => [level, e, f['delivery']]),
    ).toStrictEqual([
      ['warn', 'opencode.output_truncated', 'coder-3'],
      ['info', 'opencode.exited', 'coder-3'],
    ]);
  });

  it("reads the model id at each session's start, so two rungs' sessions name their own", async () => {
    const w = await world({ finalText: 'DONE' }, { modelIds: ['gemma-4-12b-it-q8_0', 'deepseek-v4.1-flash'] });
    await w.run('coder', 1);
    await w.run('coder', 2);
    const models = w.spawned
      .filter((s) => s.command.endsWith('/opencode'))
      .map((s) => (JSON.parse(s.options.env['OPENCODE_CONFIG_CONTENT'] ?? '{}') as { model: string }).model);
    expect(models).toStrictEqual(['asha/gemma-4-12b-it-q8_0', 'asha/deepseek-v4.1-flash']);
  });
});

// R12, R34 (A14's shim cases, A12's read-only member): the member's session through coding-agent's real loop shim,
// started and ended by runMemberSession. The fake opencode offers the tools opencode 1.19.4 offers under the
// permission it is given, as the probe recorded (evals/probes/coding-team-2026-11-25/README.md, findings 3:
// `"edit":"deny"` sends bash, glob, grep, read, todowrite; without it all seven).
describe("a member's session through the loop shim (coding-team R12, R34, A12, A14; answers)", () => {
  const TOKEN = 'run-token-7';
  const ALL_TOOLS = ['bash', 'edit', 'glob', 'grep', 'read', 'todowrite', 'write'];
  const offered = (permission: string): readonly string[] =>
    (JSON.parse(permission) as { edit?: string }).edit === 'deny'
      ? ALL_TOOLS.filter((t) => t !== 'edit' && t !== 'write')
      : ALL_TOOLS;
  let shim: LoopShim | undefined;
  afterEach(async () => {
    await shim?.close();
    shim = undefined;
  });

  /** A real shim on a free port, its harness a fake that records each forward and answers with usage. */
  async function shimmed() {
    const forwarded: { readonly url: string; readonly headers: Record<string, string>; readonly body: string }[] = [];
    const fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const body = init?.body;
      if (typeof body !== 'string') throw new TypeError('the shim sends a string body');
      forwarded.push({ url: input as string, headers: Object.fromEntries(new Headers(init?.headers).entries()), body });
      return Promise.resolve(Response.json({ id: 'c-1', choices: [], usage: { total_tokens: 4 } }));
    }) as typeof globalThis.fetch;
    shim = new LoopShim({
      harnessUrl: 'http://127.0.0.1:9999',
      agentToken: TOKEN,
      fetch,
      log: new RecordingAgentLog(),
      port: 0,
    });
    const address = await shim.listen();
    const url = `http://127.0.0.1:${String(address.port)}/v1/chat/completions`;
    const post = async (body: string): Promise<[number, string | undefined]> => {
      const res = await globalThis.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      const json = (await res.json()) as { error?: { code: string } };
      return [res.status, json.error?.code];
    };
    return { shim, forwarded, post };
  }

  it('forwards a request inside the session with the token and traceparent, its body unchanged; refuses one past callLimit and one after it', async () => {
    const s = await shimmed();
    const inside: [number, string | undefined][] = [];
    let body = '';
    const w = await world({
      finalText: 'All green.\nDONE',
      write: async () => {
        const permission = w.spawned.at(-1)?.options.env['OPENCODE_PERMISSION'] ?? '';
        body = JSON.stringify({
          model: 'm',
          messages: [],
          tools: offered(permission).map((name) => ({ function: { name } })),
        });
        inside.push(await s.post(body), await s.post(body));
      },
    });
    const answer = await runMemberSession(
      { member: 'coder', consult: 1, round: null, document: DOCUMENT, text: 'Make it pass.', traceparent: TRACEPARENT },
      { ...BOUNDS, callLimit: 1 },
      { ...w.member, shim: s.shim },
    );
    expect(answer).toBe('DONE');
    expect(inside).toStrictEqual([
      [200, undefined],
      [400, 'call_limit'],
    ]);
    expect(s.forwarded).toStrictEqual([
      {
        url: 'http://127.0.0.1:9999/agent/v1/chat/completions',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, traceparent: TRACEPARENT },
        body,
      },
    ]);
    expect(await s.post(body)).toStrictEqual([400, 'not_in_task']);
    expect(s.forwarded).toHaveLength(1);
    expect(w.logged.find(([, e]) => e === 'opencode.exited')?.[2]).toMatchObject({ delivery: 'coder-1', calls: 1 });
  });

  it("forwards a read-only member's requests offering exactly bash, glob, grep, read, todowrite, and a writer's all seven", async () => {
    const tools = async (member: MemberName, finalText: string): Promise<unknown> => {
      const s = await shimmed();
      const w = await world({
        finalText,
        write: async (out) => {
          const permission = w.spawned.at(-1)?.options.env['OPENCODE_PERMISSION'] ?? '';
          const body = { model: 'm', messages: [], tools: offered(permission).map((name) => ({ function: { name } })) };
          await s.post(JSON.stringify(body));
          await writeFile(join(out, 'answer.json'), '{}');
        },
      });
      await runMemberSession(
        { member, consult: 1, round: 1, document: DOCUMENT, text: 'Review round 1.', traceparent: TRACEPARENT },
        BOUNDS,
        { ...w.member, shim: s.shim },
      );
      await s.shim.close();
      shim = undefined;
      return s.forwarded.map((f) =>
        (JSON.parse(f.body) as { tools: { function: { name: string } }[] }).tools.map((t) => t.function.name),
      );
    };
    const readOnly = ['bash', 'glob', 'grep', 'read', 'todowrite'];
    expect(await tools('analyst', 'PROFILE')).toStrictEqual([readOnly]);
    expect(await tools('code-reviewer', 'FINDINGS')).toStrictEqual([readOnly]);
    expect(await tools('test-reviewer', 'FINDINGS')).toStrictEqual([readOnly]);
    expect(await tools('skeptic', 'VERDICTS')).toStrictEqual([readOnly]);
    expect(await tools('tester', 'TESTS')).toStrictEqual([ALL_TOOLS]);
  });
});

// R27, R34 (A14's recipe cases): a member's recipe carries memberTask, exactly coding-agent's folderTask keys and
// ranges — {callLimit, opencodeBoundMs, memoryGiB, cpus} — and a messageTimeoutMs of at least opencodeBoundMs + 30,000;
// memberTask only on a "workspace": true image, required there, and folderTask never there. The lead's calls under the
// owner's 2026-11-26 instruction (docs/plans/archive/coding-team.md Answered 34, 35).
describe("a member recipe's memberTask (R27, R34; A14's recipe cases)", () => {
  const FILE = 'modules/coding_team/code-reviewer.json';
  const TASK = { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4, cpus: 2 };
  const MEMBER = {
    id: 'code-reviewer',
    image: 'coding-team-member',
    description: 'Reviews code.',
    prompt: 'you review.',
    model: 'm-1',
    startupTimeoutMs: 1000,
    messageTimeoutMs: 600_000 + 30_000,
    chat: {},
    tools: [] as string[],
    memberTask: TASK,
  };
  const refused = (raw: unknown): string => {
    const error = thrownBy(() => parseRecipe(raw, FILE));
    expect((error as Error).constructor).toBe(DefinitionError);
    return (error as Error).message;
  };
  const image = (name: string, manifest: Record<string, unknown>) => ({
    name,
    manifest: parseImageManifest({ tools: [], ...manifest }, `images/${name}/image.json`),
  });
  const LOOP = [{ name: 'bash', class: 'container-command' }];
  const WORKSPACE = image('coding-team-member', { workspace: true, loopTools: LOOP });

  it('is 30,000 ms of fixed waits: two kills of 10,000 and 10,000 to take and answer the file', () => {
    expect(MEMBER_TASK_FIXED_MS).toBe(30_000);
  });

  it('parses exactly its four keys at both ends of their ranges, cpus a fraction; absent, no memberTask', () => {
    expect(parseRecipe(MEMBER, FILE).memberTask).toStrictEqual(TASK);
    const low = { callLimit: 1, opencodeBoundMs: 60_000, memoryGiB: 2, cpus: 1 };
    expect(parseRecipe({ ...MEMBER, memberTask: low, messageTimeoutMs: 90_000 }, FILE).memberTask).toStrictEqual(low);
    const top = { callLimit: 1000, opencodeBoundMs: 14_400_000, memoryGiB: 8, cpus: 4 };
    expect(parseRecipe({ ...MEMBER, memberTask: top, messageTimeoutMs: 14_430_000 }, FILE).memberTask).toStrictEqual(
      top,
    );
    expect(parseRecipe({ ...MEMBER, memberTask: { ...TASK, cpus: 1.5 } }, FILE).memberTask?.cpus).toBe(1.5);
    expect('memberTask' in parseRecipe({ ...MEMBER, memberTask: undefined }, FILE)).toBe(false);
  });

  it.each([
    ['callLimit', 0, 'a whole number in 1..1000'],
    ['callLimit', 1001, 'a whole number in 1..1000'],
    ['callLimit', 2.5, 'a whole number in 1..1000'],
    ['opencodeBoundMs', 59_999, 'a whole number in 60000..14400000'],
    ['opencodeBoundMs', 14_400_001, 'a whole number in 60000..14400000'],
    ['memoryGiB', 1, 'a whole number in 2..8'],
    ['memoryGiB', 9, 'a whole number in 2..8'],
    ['cpus', 0.5, 'a number in 1..4'],
    ['cpus', 4.5, 'a number in 1..4'],
    ['cpus', '2', 'a number in 1..4'],
  ])('refuses memberTask.%s %j, naming its range', (field, value, range) => {
    expect(refused({ ...MEMBER, messageTimeoutMs: 14_430_001, memberTask: { ...TASK, [field]: value } })).toBe(
      `${FILE}: memberTask.${field} must be ${range}, not ${JSON.stringify(value)}`,
    );
  });

  it.each([
    ['missing a key', { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4 }],
    ['with an extra key', { ...TASK, folder: true }],
    ['not an object', [40, 600_000, 4, 2]],
    ['null', null],
  ])('refuses a memberTask %s', (_, memberTask) => {
    expect(refused({ ...MEMBER, memberTask })).toBe(
      `${FILE}: memberTask must be exactly {callLimit, opencodeBoundMs, memoryGiB, cpus}`,
    );
  });

  it('refuses a messageTimeoutMs of opencodeBoundMs + 29,999 and takes + 30,000', () => {
    expect(refused({ ...MEMBER, messageTimeoutMs: 629_999 })).toBe(
      `${FILE}: messageTimeoutMs 629999 is under memberTask.opencodeBoundMs 600000 + 30000, the member's two kills of 10,000 ms and 10,000 ms to take and answer its file (docs/plans/archive/coding-team.md R27, R34)`,
    );
    expect(parseRecipe({ ...MEMBER, messageTimeoutMs: 630_000 }, FILE).messageTimeoutMs).toBe(630_000);
  });

  it('refuses a recipe naming both memberTask and folderTask, naming both keys', () => {
    expect(refused({ ...MEMBER, messageTimeoutMs: 2_490_000, folderTask: TASK })).toBe(
      `${FILE}: names both folderTask and memberTask: a folder task is the single coding agent's, a member task a coding team member's (docs/plans/archive/coding-team.md R34)`,
    );
  });

  /** The launch's two checks in its order: coding-agent R14's, then R34's; the refusal, or undefined. */
  const launchRefusal = (
    recipe: { folderTask?: typeof TASK; memberTask?: typeof TASK },
    img: ReturnType<typeof image>,
    inWorkspaceTeam = true,
  ): string | undefined => {
    let error: unknown;
    try {
      checkFolderTask({ recipe, recipeFile: FILE, image: img });
      checkMemberTask({ recipe, recipeFile: FILE, image: img, inWorkspaceTeam });
    } catch (e) {
      error = e;
    }
    if (error === undefined) return undefined;
    expect((error as Error).constructor).toBe(DefinitionError);
    return (error as Error).message;
  };

  it('refuses memberTask on a "folder": true image, folderTask on a "workspace": true one, and neither on it, each naming the key', () => {
    expect(launchRefusal({ memberTask: TASK }, image('coding', { folder: true, loopTools: LOOP }))).toBe(
      `${FILE}: names no folderTask: its image "coding" says "folder": true and declares loopTools (docs/plans/archive/coding-agent.md R14)`,
    );
    expect(launchRefusal({ memberTask: TASK }, image('coding-team-director', { folder: true }))).toBe(
      `${FILE}: memberTask is only for a recipe whose image says "workspace": true; image "coding-team-director" does not (docs/plans/archive/coding-team.md R34)`,
    );
    expect(launchRefusal({ folderTask: TASK }, WORKSPACE)).toBe(
      `${FILE}: folderTask is only for a recipe whose image says "folder": true and declares loopTools; image "coding-team-member" does not (docs/plans/archive/coding-agent.md R14)`,
    );
    expect(launchRefusal({}, WORKSPACE)).toBe(
      `${FILE}: names no memberTask: its image "coding-team-member" says "workspace": true (docs/plans/archive/coding-team.md R34)`,
    );
  });

  it('passes memberTask on a "workspace": true image in a workspace team, and neither key on a plain image', () => {
    expect(launchRefusal({ memberTask: TASK }, WORKSPACE)).toBeUndefined();
    expect(launchRefusal({}, image('plain', {}), false)).toBeUndefined();
    expect(launchRefusal({}, image('coding-team-director', { folder: true }))).toBeUndefined();
  });

  it("refuses a member task whose memoryGiB or cpus is over the VM's, naming the key; fits at the VM's own", () => {
    const fits = (memberTask: typeof TASK, vm: { memoryGiB: number; cpus: number }): true => {
      checkFolderTaskFits({ recipe: { memberTask }, recipeFile: FILE, vm });
      return true;
    };
    expect((thrownBy(() => fits({ ...TASK, memoryGiB: 9 }, { memoryGiB: 8, cpus: 4 })) as Error).message).toBe(
      `${FILE}: memberTask asks for memoryGiB 9 and cpus 2, over the colima VM's 8 GiB and 4 CPUs (docs/plans/archive/coding-team.md R34)`,
    );
    expect((thrownBy(() => fits({ ...TASK, cpus: 4 }, { memoryGiB: 8, cpus: 3 })) as Error).message).toBe(
      `${FILE}: memberTask asks for memoryGiB 4 and cpus 4, over the colima VM's 8 GiB and 3 CPUs (docs/plans/archive/coding-team.md R34)`,
    );
    expect(fits({ ...TASK, memoryGiB: 8, cpus: 4 }, { memoryGiB: 8, cpus: 4 })).toBe(true);
  });
});

// R12, R34 (A12's and A14's wiring half): what the member image's handler does with a delivery — the member its handle
// names, its recipe document from /workspace, its consult's number from the channel's files, the review round from
// the director's text, memberTask's bounds from the welcome, the session's answer through the call's answer route.
describe("a member's consult, as its image answers it (coding-team R12, R34)", () => {
  it("names each member's recipe document under /workspace, the build notes' file tree", () => {
    expect(MEMBER_DOCUMENTS).toStrictEqual({
      analyst: 'briefs/analyst.md',
      tester: 'briefs/tester.md',
      coder: 'briefs/coder.md',
      'code-reviewer': 'workflows/code-review.md',
      'test-reviewer': 'workflows/unit-tests-review.md',
      skeptic: 'workflows/skeptic.md',
    });
  });

  it('reads the member from its handle less its number, and refuses any other recipe id by name', () => {
    expect(memberOf('code-reviewer-1')).toBe('code-reviewer');
    expect(memberOf('skeptic-12')).toBe('skeptic');
    for (const handle of ['director-1', 'coder', 'constructor-1', 'tester-x'])
      expect(() => memberOf(handle)).toThrow(
        `the coding team's member image serves analyst, tester, coder, code-reviewer, test-reviewer and skeptic; this agent's handle "${handle}" names none (docs/plans/archive/coding-team.md R12)`,
      );
  });

  it("reads the review round from the line naming the round's folder, and none outside a round", () => {
    const text = ['workflow: code-review', 'round: 2', "the round's folder: /channel/round-2/", 'nonce: x'].join('\n');
    expect(roundOf(text)).toBe(2);
    expect(roundOf("a round's findings: round 3\nthe round's folder: /channel/round-3/")).toBe(3);
    expect(roundOf('Write tests for the task.')).toBeNull();
    expect(roundOf("the round's folder: /channel/round-0/")).toBeNull();
    expect(roundOf("the round's folder: /channel/round-2/x/")).toBeNull();
    expect(roundOf("  the round's folder: /channel/round-2/")).toBeNull();
  });

  it("numbers a consult one past the member's highest file in /channel, its own name's alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-member-consult-'));
    roots.push(dir);
    expect(await nextConsult(dir, 'tester')).toBe(1);
    for (const name of ['tester-1.json', 'tester-3.json', 'coder-7.md', 'tester-x.json', 'test-reviewer-9.json'])
      await writeFile(join(dir, name), '{}');
    await mkdir(join(dir, 'round-1'));
    expect(await nextConsult(dir, 'tester')).toBe(4);
    expect(await nextConsult(dir, 'coder')).toBe(8);
    expect(await nextConsult(dir, 'skeptic')).toBe(1);
  });

  it("takes memberTask's call limit and bound, the silence bounds plus the margin, the window and maxTokens", () => {
    expect(
      memberTaskBounds({
        memberTask: { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4, cpus: 2 },
        firstChunkBoundMs: 200_000,
        idleBoundMs: 60_000,
        contextSize: 32_768,
        maxTokens: 4096,
      }),
    ).toStrictEqual({
      callLimit: 40,
      opencodeBoundMs: 600_000,
      headerTimeoutMs: 205_000,
      chunkTimeoutMs: 65_000,
      contextSize: 32_768,
      maxTokens: 4096,
    });
  });

  it('refuses a context with no memberTask, naming what the welcome gave', () => {
    expect(() =>
      memberTaskBounds({ firstChunkBoundMs: 200_000, idleBoundMs: 60_000, contextSize: 32_768, maxTokens: 4096 }),
    ).toThrow(
      'a member session needs the welcome\'s memberTask, firstChunkBoundMs, idleBoundMs and contextSize; it gave {"firstChunkBoundMs":200000,"idleBoundMs":60000,"contextSize":32768}',
    );
  });

  /** A consult delivered to `handle`, its context's answers and posts recorded. */
  async function consulted(
    w: Awaited<ReturnType<typeof world>>,
    handle: string,
    text: string,
    options: { role?: 'question' | null; late?: true } = {},
  ) {
    const workspace = join(w.root, 'workspace');
    for (const path of Object.values(MEMBER_DOCUMENTS)) {
      await mkdir(dirname(join(workspace, path)), { recursive: true });
      await writeFile(join(workspace, path), `# ${path}`);
    }
    const answers: CallAnswerRequest[] = [];
    const posts: unknown[] = [];
    const logged: [string, Record<string, unknown>][] = [];
    const context: ConsultContext = {
      handle,
      memberTask: { callLimit: 40, opencodeBoundMs: 600_000, memoryGiB: 4, cpus: 2 },
      firstChunkBoundMs: 102_000,
      idleBoundMs: 33_000,
      contextSize: 32_768,
      maxTokens: 4096,
      answerCall: (request) => {
        answers.push(request);
        return Promise.resolve(
          options.late === true
            ? { ok: false, reason: 'call_closed' as const }
            : { ok: true, value: { message: {} as never } },
        );
      },
      post: (request) => {
        posts.push(request);
        return Promise.resolve({} as never);
      },
      log: {
        info: () => undefined,
        warn: (event, fields) => logged.push([event, fields]),
        error: () => undefined,
      },
    };
    const delivery = {
      deliveryId: 'd-7',
      traceparent: TRACEPARENT,
      message: {
        conversation: 'c-1',
        from: 'director-1',
        text,
        ...(options.role === null ? {} : { call: { role: options.role ?? 'question', id: 'k-1' } }),
      },
    } as unknown as Delivery;
    await answerConsult(delivery, context, { ...w.member, workspace });
    return { answers, posts, logged };
  }

  it("runs a review round's consult with its document, the round's folder allowed, and answers the call with the form's line", async () => {
    const w = await world({ finalText: 'FINDINGS', write: json('{"nonce":"n"}') });
    await writeFile(join(w.paths.channel, 'code-reviewer-1.json'), '{}');
    const text = "workflow: code-review\nround: 2\nthe round's folder: /channel/round-2/";
    const { answers, posts } = await consulted(w, 'code-reviewer-1', text);
    const file = join(w.paths.channel, 'code-reviewer-2.json');
    expect(answers).toStrictEqual([{ delivery: 'd-7', text: `FINDINGS: ${file}` }]);
    expect(posts).toStrictEqual([]);
    expect(await readFile(file, 'utf8')).toBe('{"nonce":"n"}');
    const opencode = w.spawned.find((s) => s.command === OPENCODE);
    expect(opencode?.options.env['OPENCODE_PERMISSION']).toBe(
      opencodePermission({ member: 'code-reviewer', round: 2 }),
    );
    expect(opencode?.args.at(-1)).toBe(`# workflows/code-review.md\n\n${text}`);
    expect(w.shim[0]).toStrictEqual({
      callLimit: 40,
      headerTimeoutMs: 107_000,
      chunkTimeoutMs: 38_000,
      traceparent: TRACEPARENT,
    });
  });

  it('answers a consult outside a round with no round entry, and a failed session with its reason', async () => {
    const w = await world({ finalText: 'no form here' });
    const { answers } = await consulted(w, 'tester-1', 'Write tests for the task.');
    expect(answers).toStrictEqual([{ delivery: 'd-7', text: 'session failed: its last line is no form of tester' }]);
    expect(w.spawned.find((s) => s.command === OPENCODE)?.options.env['OPENCODE_PERMISSION']).toBe(
      opencodePermission({ member: 'tester', round: null }),
    );
  });

  it("posts that it answers only the director's consults to a message that is no call question, running nothing", async () => {
    const w = await world({ finalText: 'DONE' });
    const { answers, posts } = await consulted(w, 'coder-1', 'hello', { role: null });
    expect(answers).toStrictEqual([]);
    expect(posts).toStrictEqual([
      {
        conversation: 'c-1',
        kind: 'output',
        text: "coder answers only the director's consults (docs/plans/archive/coding-team.md R12)",
      },
    ]);
    expect(w.spawned).toStrictEqual([]);
  });

  it('logs an answer to a call already closed as call.answer_late', async () => {
    const w = await world({ finalText: 'DONE' });
    const { answers, logged } = await consulted(w, 'coder-1', 'Make the tests pass.', { late: true });
    expect(answers).toStrictEqual([{ delivery: 'd-7', text: 'DONE' }]);
    expect(logged).toStrictEqual([
      ['call.answer_late', { conversation: 'c-1', delivery: 'd-7', reason: 'call_closed' }],
    ]);
  });
});
