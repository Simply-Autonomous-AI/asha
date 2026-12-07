// docs/plans/archive/coding-agent.md R14, R16's agent records, R21, R25 (the agent's half): the task loop, the build notes'
// nine steps, with injected processes, a fake harness and the shim's task, on real folders standing in for /work,
// /result and /tmp/opencode-task (A14, A16, A21, A25).

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { PassThrough } from 'node:stream';

import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { AgentTelemetry, HarnessClient, serveAgent, TRACE_LIMITS } from '../../src/agent-sdk/index.js';
import { LoopShim } from '../../src/agent-sdk/loop-shim.js';
import { SERVER_STOP_MS } from '../../src/shared/timing.js';
import { traceIdFor } from '../../src/shared/trace-id.js';
import { FakeFetch, json, RecordingAgentLog } from '../helpers/fakes.js';

import {
  KILL_CONFIRM_MS,
  TASK_UID,
  PROMPT_MAX_BYTES,
  TaskProcessesLeft,
  busyText,
  processesOf,
  runFolderTask,
  taskEnvironment,
  type FolderTaskDeps,
  type FolderTaskHarness,
  type TaskSpawnOptions,
} from '../../src/agent-sdk/folder-task.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  AGENT_DRAIN_MS,
  AGENT_STOP_GRACE_MS,
  Routes,
  type Delivery,
  type PostRequest,
} from '../../src/shared/protocol.js';
import { outcomeText, type CopyOutRequest } from '../../src/shared/repo.js';

const BASE = 'b'.repeat(40);
const TIP = 'c'.repeat(40);
const TRACEPARENT = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
const BOUNDS = {
  callLimit: 4,
  opencodeBoundMs: 60_000,
  headerTimeoutMs: 107_000,
  chunkTimeoutMs: 38_000,
  contextSize: 32_768,
};

/** One spawn as the fake saw it. */
interface Spawned {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: TaskSpawnOptions;
}

/** What a scripted program does: its exit, its output, or a hang until it is killed. */
interface Script {
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly hang?: true;
  /** Its output left open after it ends, as a process it left behind would hold it, until the bound passes. */
  readonly holdOpen?: true;
  /** Run as it starts, e.g. to write the file a real program would. */
  readonly effect?: () => Promise<void>;
}

const delivery = (text: string): Delivery => ({
  deliveryId: 'd1',
  traceparent: TRACEPARENT,
  message: {
    id: 'm1',
    channel: 'main',
    conversation: 'm1',
    from: 'user-1',
    user: 'user-1',
    to: null,
    kind: 'input',
    text,
    at: '2026-11-26T00:00:00.000Z',
  },
});

interface Paths {
  readonly work: string;
  readonly bundle: string;
  readonly result: string;
  readonly taskDir: string;
}

async function places(): Promise<{ readonly root: string; readonly paths: Paths }> {
  const root = await mkdtemp(join(tmpdir(), 'asha-folder-task-'));
  const paths = {
    work: join(root, 'work'),
    bundle: join(root, 'bundle', 'base.bundle'),
    result: join(root, 'result'),
    taskDir: join(root, 'opencode-task'),
  };
  await mkdir(paths.work);
  await mkdir(paths.result);
  return { root, paths };
}

/** A clone as the real one leaves /work: a .git folder of the task's uid, with the files root's reset removes. */
async function cloned(work: string): Promise<void> {
  const git = join(work, '.git');
  await mkdir(join(git, 'hooks'), { recursive: true });
  await mkdir(join(git, 'info'), { recursive: true });
  await mkdir(join(git, 'objects', 'info'), { recursive: true });
  await writeFile(join(git, 'config'), '[filter "x"]\n\tclean = touch /tmp/sentinel\n');
  await writeFile(join(git, 'config.worktree'), '');
  await writeFile(join(git, 'info', 'attributes'), '* filter=x\n');
  await writeFile(join(git, 'commondir'), '..\n');
  await writeFile(join(git, 'objects', 'info', 'alternates'), '/elsewhere\n');
  await writeFile(join(git, 'hooks', 'pre-commit'), '#!/bin/sh\n');
}

/** The fake harness's answers and what it was asked. */
class FakeHarness implements FolderTaskHarness {
  readonly asked: unknown[] = [];
  copyInAnswer: Awaited<ReturnType<FolderTaskHarness['copyIn']>> = { ok: true, base: BASE, branch: 'main' };
  copyOutAnswer: Awaited<ReturnType<FolderTaskHarness['copyOut']>> = {
    ok: true,
    outcome: { kind: 'fast-forwarded', base: BASE, tip: TIP, commits: 1 },
  };
  copyIn(traceparent: string) {
    this.asked.push(['copyIn', traceparent]);
    return Promise.resolve(this.copyInAnswer);
  }
  copyOut(request: CopyOutRequest, traceparent: string) {
    this.asked.push(['copyOut', request, traceparent]);
    return Promise.resolve(this.copyOutAnswer);
  }
  modelId() {
    this.asked.push(['models']);
    return Promise.resolve('m-1');
  }
}

/** The loop's world: every spawn scripted by `script`, the processes left by `left`, a fake clock. */
async function world(scriptFor: (paths: Paths) => (s: Spawned) => Script = happy) {
  const { root, paths } = await places();
  const script = scriptFor(paths);
  const spawned: Spawned[] = [];
  const posts: PostRequest[] = [];
  const logged: [string, string, Record<string, unknown>][] = [];
  const shimTasks: unknown[] = [];
  let calls = 0;
  let clock = 0;
  const harness = new FakeHarness();
  /** The uid-1001 processes a poll finds; none unless a test says. */
  let left: () => readonly string[] = () => [];
  const timers = new Set<{ readonly ms: number; readonly fire: () => void }>();
  const deps: FolderTaskDeps = {
    paths,
    taskUid: process.getuid?.() ?? 0,
    harness,
    shim: {
      startTask: (task) => {
        // The calls the shim forwards in the task: what a test sets.
        shimTasks.push(task);
      },
      endTask: () => {
        shimTasks.push('end');
        return calls;
      },
    },
    spawn: (command, args, options) => {
      const s = { command, args, options };
      spawned.push(s);
      const plan = script(s);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let settle!: (end: { code: number | null; signal: string | null }) => void;
      const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => (settle = resolve));
      void (async () => {
        await plan.effect?.();
        if (plan.holdOpen === true) {
          stdout.write(plan.stdout ?? '');
          stderr.write(plan.stderr ?? '');
        } else {
          stdout.end(plan.stdout ?? '');
          stderr.end(plan.stderr ?? '');
        }
        if (plan.hang !== true) settle({ code: plan.code ?? 0, signal: plan.signal ?? null });
        if (plan.hang === true || plan.holdOpen === true) {
          // Its output is read first, as a real program's would be, before the bound passes.
          await new Promise((resolve) => setImmediate(resolve));
          for (const t of [...timers]) {
            timers.delete(t);
            clock += t.ms;
            t.fire();
          }
        }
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
    processesLeft: () => Promise.resolve(left()),
    sleep: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    now: () => clock,
    // A bound fires only for a program that hangs: the fake clock moves past it, as a real one would.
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
  const context = {
    post: (request: PostRequest) => {
      posts.push(request);
      return Promise.resolve();
    },
  };
  return {
    root,
    paths,
    spawned,
    posts,
    logged,
    shimTasks,
    harness,
    deps,
    context,
    setCalls: (n: number) => (calls = n),
    setLeft: (f: () => readonly string[]) => (left = f),
    run: (text = 'Write docs/API.md.') => runFolderTask(delivery(text), context, BOUNDS, deps),
  };
}

/** A scripted world in which the clone makes /work's .git, opencode writes a text event and the tip moves. */
function happy(paths: Paths, tip = TIP, change: (s: Spawned) => Script | undefined = () => undefined) {
  return (s: Spawned): Script => {
    const changed = change(s);
    if (changed !== undefined) return changed;
    if (s.args[0] === 'clone') return { effect: () => cloned(paths.work) };
    // The real mkdir and rm, as the task's uid would run them.
    if (s.command === 'mkdir')
      return {
        effect: async () => {
          for (const dir of s.args.slice(1)) await mkdir(dir, { recursive: true });
        },
      };
    if (s.command === 'rm') return { effect: () => rm(String(s.args[1]), { recursive: true, force: true }) };
    if (s.command.endsWith('/opencode'))
      return {
        stdout: [
          JSON.stringify({ type: 'step_start' }),
          JSON.stringify({ type: 'text', part: { text: 'first' } }),
          JSON.stringify({ type: 'text', part: { text: 'Done: docs/API.md written.' } }),
          '',
        ].join('\n'),
        stderr: 'a warning\n',
      };
    if (s.args.includes('status')) return { stdout: '? docs/API.md\n' };
    if (s.args.includes('rev-parse')) return { stdout: `${tip}\n` };
    if (s.args.includes('bundle'))
      return { effect: () => writeFile(join(paths.taskDir, 'result.bundle'), 'the bundle') };
    return { code: 0 };
  };
}

/** The spawns as `<uid> <command> <args>`, for the order and the uids. */
const lines = (spawned: readonly Spawned[], root: string) =>
  spawned.map((s) => `${String(s.options.uid)} ${[s.command, ...s.args].join(' ').replaceAll(root, '<root>')}`);

describe('runFolderTask (coding-agent R14, A14)', () => {
  it("runs the nine steps in order, every program as the task's uid with R8's environment, and replies with the last text and the outcome", async () => {
    const w = await world();
    await writeFile(join(w.paths.work, 'stale.txt'), 'from the last task');
    await mkdir(join(w.paths.work, 'old'));
    w.setCalls(3);
    await w.run();
    const uid = String(w.deps.taskUid);
    const o = `-C <root>/work -c core.hooksPath=/dev/null -c core.fsmonitor=false`;
    expect(lines(w.spawned, w.root)).toEqual([
      `${uid} git clone --single-branch --branch main --no-tags <root>/bundle/base.bundle <root>/work`,
      `${uid} git -C <root>/work remote remove origin`,
      `${uid} mkdir -p <root>/opencode-task/data <root>/opencode-task/state <root>/opencode-task/cache <root>/opencode-task/tmp`,
      `${uid} /opt/opencode/bin/opencode run --format json --title d1 -- Write docs/API.md.`,
      `${uid} kill -9 -1`,
      `${uid} git ${o} status --porcelain=v2 --untracked-files=all`,
      `${uid} git ${o} add -A`,
      `${uid} git ${o} commit -q -m asha: changes the task left uncommitted`,
      `${uid} git ${o} rev-parse HEAD`,
      `${uid} git ${o} bundle create <root>/opencode-task/result.bundle ${BASE}..main`,
      `${uid} kill -9 -1`,
      `${uid} rm -rf <root>/opencode-task`,
    ]);
    for (const s of w.spawned) {
      expect(s.options.gid).toBe(w.deps.taskUid);
      const env = s.command.endsWith('/opencode')
        ? Object.keys(s.options.env).filter(
            (k) => k !== 'OPENCODE_CONFIG_CONTENT' && k !== 'OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX',
          )
        : Object.keys(s.options.env);
      expect(env.toSorted(byCodeUnit)).toEqual(Object.keys(taskEnvironment(w.paths.taskDir)).toSorted(byCodeUnit));
    }
    const opencode = w.spawned[3];
    expect(opencode?.options.cwd).toBe(w.paths.work);
    expect(JSON.parse(String(opencode?.options.env['OPENCODE_CONFIG_CONTENT']))).toMatchObject({
      provider: { asha: { options: { timeout: false, headerTimeout: 107_000, chunkTimeout: 38_000 } } },
      model: 'asha/m-1',
      small_model: 'asha/m-1',
    });
    // The harness: the copy-in, the model, then the copy-out with a bundle and opencode's clean exit.
    expect(w.harness.asked).toEqual([
      ['copyIn', TRACEPARENT],
      ['models'],
      ['copyOut', { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } }, TRACEPARENT],
    ]);
    expect(w.shimTasks).toEqual([
      { callLimit: 4, headerTimeoutMs: 107_000, chunkTimeoutMs: 38_000, traceparent: TRACEPARENT },
      'end',
    ]);
    expect(w.posts).toEqual([
      {
        conversation: 'm1',
        kind: 'output',
        text: `Done: docs/API.md written.\n\nFast-forwarded the branch from ${BASE} to ${TIP} (1 commits).\nReview these commits before you run anything in the folder; \`git reset --keep ${BASE}\` undoes them.`,
      },
    ]);
    // /work was emptied first; root's reset left one config of its own, mode 0444, and removed the rest.
    expect(await readdir(w.paths.work)).toEqual(['.git']);
    const git = join(w.paths.work, '.git');
    expect(await readFile(join(git, 'config'), 'utf8')).toBe(
      '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n',
    );
    expect((await stat(join(git, 'config'))).mode & 0o777).toBe(0o444);
    expect((await readdir(git)).toSorted(byCodeUnit)).toEqual(['config', 'info', 'objects']);
    expect([await readdir(join(git, 'info')), await readdir(join(git, 'objects', 'info'))]).toEqual([[], []]);
    // The checked copy: /result/result.bundle, mode 0400.
    expect(await readFile(join(w.paths.result, 'result.bundle'), 'utf8')).toBe('the bundle');
    expect((await stat(join(w.paths.result, 'result.bundle'))).mode & 0o777).toBe(0o400);
    // R16's agent records: each output line at info, then opencode.exited with the call count.
    expect(w.logged.filter(([, e]) => e.startsWith('opencode.'))).toEqual([
      ['info', 'opencode.output', { delivery: 'd1', stream: 'stdout', line: '{"type":"step_start"}' }],
      [
        'info',
        'opencode.output',
        { delivery: 'd1', stream: 'stdout', line: '{"type":"text","part":{"text":"first"}}' },
      ],
      [
        'info',
        'opencode.output',
        { delivery: 'd1', stream: 'stdout', line: '{"type":"text","part":{"text":"Done: docs/API.md written."}}' },
      ],
      ['info', 'opencode.output', { delivery: 'd1', stream: 'stderr', line: 'a warning' }],
      ['info', 'opencode.exited', { delivery: 'd1', exit: 0, signal: null, durationMs: 0, calls: 3 }],
    ]);
  });
});

describe('runFolderTask: what ends a task early (coding-agent R14, R21, A14, A21)', () => {
  it('refuses a message over 100,000 bytes with nothing run, and takes one of exactly 100,000', async () => {
    const w = await world();
    await w.run('x'.repeat(PROMPT_MAX_BYTES + 1));
    expect([w.posts, w.spawned, w.harness.asked]).toEqual([
      [
        {
          conversation: 'm1',
          kind: 'output',
          text: 'the task is longer than one opencode prompt may be (100,000 bytes)',
        },
      ],
      [],
      [],
    ]);
    // Bytes, not characters: 50,001 two-byte characters are refused too.
    const w2 = await world();
    await w2.run('é'.repeat(50_001));
    expect(w2.spawned).toEqual([]);
    const w3 = await world();
    await w3.run('x'.repeat(PROMPT_MAX_BYTES));
    expect(w3.spawned.length).toBeGreaterThan(0);
  });

  it("replies with the copy-in's refusal and its detail, and runs nothing", async () => {
    const w = await world();
    w.harness.copyInAnswer = { ok: false, reason: 'git is not installed on this machine', detail: 'spawn ENOENT' };
    await w.run();
    expect([w.posts, w.spawned, w.harness.asked]).toEqual([
      [{ conversation: 'm1', kind: 'output', text: 'git is not installed on this machine\nspawn ENOENT' }],
      [],
      [['copyIn', TRACEPARENT]],
    ]);
  });

  it('kills opencode at opencodeBoundMs and sends the copy-out with pastBound true', async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) => (s.command.endsWith('/opencode') ? { hang: true } : undefined)),
    );
    await w.run();
    expect(w.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: true, opencode: { exit: null, signal: 'SIGKILL', pastBound: true } },
      TRACEPARENT,
    ]);
    expect(w.logged.find(([, e]) => e === 'opencode.exited')).toEqual([
      'info',
      'opencode.exited',
      { delivery: 'd1', exit: null, signal: 'SIGKILL', durationMs: 60_000, calls: 0 },
    ]);
  });

  it('sends no bundle when the tip is the base, and commits nothing when nothing is uncommitted', async () => {
    const w = await world((paths) =>
      happy(paths, BASE, (s) => (s.args.includes('status') ? { stdout: '' } : undefined)),
    );
    await w.run();
    const git = lines(w.spawned, w.root).filter((l) => l.includes(' git -C '));
    expect(git.map((l) => l.split(' -c core.fsmonitor=false ')[1] ?? l)).toEqual([
      expect.stringContaining('remote remove origin'),
      'status --porcelain=v2 --untracked-files=all',
      'rev-parse HEAD',
    ]);
    expect(w.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } },
      TRACEPARENT,
    ]);
    expect(await readdir(w.paths.result)).toEqual([]);
  });

  it('replies that it could not record the changes, and sends the copy-out with no bundle, when a git step fails', async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) => (s.args.includes('commit') ? { code: 1, stderr: 'fatal: no\n' } : undefined)),
    );
    w.harness.copyOutAnswer = { ok: true, outcome: { kind: 'nothing-to-deliver' } };
    await w.run();
    expect(w.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } },
      TRACEPARENT,
    ]);
    expect(w.posts.map((p) => p.text)).toEqual([
      "could not record the task's changes: git could not commit the changes (exit 1): fatal: no\n\nDone: docs/API.md written.\n\nNothing to deliver: the task left no commit.",
    ]);
  });

  it('refuses to record when /work/.git is a link, not a folder', async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) =>
        s.args[0] === 'clone'
          ? {
              effect: async () => {
                await mkdir(join(w.root, 'elsewhere'));
                await symlink(join(w.root, 'elsewhere'), join(paths.work, '.git'));
              },
            }
          : undefined,
      ),
    );
    await w.run();
    expect(w.posts[0]?.text.split('\n\n')[0]).toBe(
      `could not record the task's changes: ${join(w.paths.work, '.git')} is not a folder of uid ${String(w.deps.taskUid)}`,
    );
    expect(lines(w.spawned, w.root).some((l) => l.includes(' status '))).toBe(false);
  });

  it('refuses a result bundle that is a link, so root copies nothing it would follow', async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) =>
        s.args.includes('bundle')
          ? { effect: () => symlink('/etc/passwd', join(paths.taskDir, 'result.bundle')) }
          : undefined,
      ),
    );
    await w.run();
    expect(w.posts[0]?.text.split('\n\n')[0]).toBe(
      "could not record the task's changes: the result bundle is not a regular file",
    );
    expect(await readdir(w.paths.result)).toEqual([]);
  });

  /** The daemon's answer to a result it keeps as not accepted (R25), the words its own. */
  const notAcceptedAnswer = (reason: string) =>
    ({
      ok: true,
      outcome: {
        kind: 'kept',
        reason,
        bundle: '/h/folder-results/coder/t1/result.bundle',
        nextStep: 'take it',
        flagged: [],
      },
    }) as const;

  it.each([
    ['exits 1', { code: 1 }, { exit: 1, signal: null, pastBound: false }, 'not accepted: opencode exited 1'],
    [
      'runs past its bound',
      { hang: true as const },
      { exit: null, signal: 'SIGKILL', pastBound: true },
      'not accepted: opencode ran past its bound',
    ],
  ])(
    "calls the copy-out when opencode %s, and replies with the answer's not-accepted words (R25)",
    async (_, ending, opencode, reason) => {
      const w = await world((paths) =>
        happy(paths, TIP, (s) => (s.command.endsWith('/opencode') ? { ...ending, stdout: '' } : undefined)),
      );
      w.harness.copyOutAnswer = notAcceptedAnswer(reason);
      await w.run();
      expect(w.harness.asked.at(-1)).toEqual(['copyOut', { bundle: true, opencode }, TRACEPARENT]);
      expect(w.posts.map((p) => p.text)).toEqual([outcomeText(notAcceptedAnswer(reason).outcome)]);
      expect(w.posts[0]?.text).toContain(`Kept outside the repository: ${reason}.`);
    },
  );

  it('waits, after opencode exits 0, until a background process it left is gone before it commits the uncommitted file', async () => {
    const w = await world();
    // The first two polls after the kill still find the background process; then it is gone.
    let polls = 0;
    const order: string[] = [];
    w.setLeft(() => {
      polls += 1;
      order.push(`poll ${String(polls)}`);
      return polls <= 2 ? ['4242'] : [];
    });
    const spawn = w.deps.spawn;
    (w.deps as { spawn: FolderTaskDeps['spawn'] }).spawn = (command, args, options) => {
      if (args.includes('commit')) order.push('commit');
      return spawn(command, args, options);
    };
    await w.run();
    expect(order.slice(0, 4)).toEqual(['poll 1', 'poll 2', 'poll 3', 'commit']);
    const uid = String(w.deps.taskUid);
    expect(lines(w.spawned, w.root).filter((l) => l.includes(' commit '))).toEqual([
      `${uid} git -C <root>/work -c core.hooksPath=/dev/null -c core.fsmonitor=false commit -q -m asha: changes the task left uncommitted`,
    ]);
  });

  it('passes a message beginning "- list" as the last argument, after --', async () => {
    const w = await world();
    await w.run('- list the files');
    const opencode = w.spawned.find((s) => s.command.endsWith('/opencode'));
    expect(opencode?.args.slice(-2)).toEqual(['--', '- list the files']);
  });

  it.each([
    ['a folder', (path: string) => mkdir(path)],
    [
      'a FIFO',
      async (path: string) => {
        await promisify(execFile)('mkfifo', [path], { timeout: 10_000 });
      },
    ],
  ])('refuses a result bundle that is %s, at once, writing nothing to /result', async (_, make) => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) =>
        s.args.includes('bundle') ? { effect: () => make(join(paths.taskDir, 'result.bundle')) } : undefined,
      ),
    );
    await w.run();
    expect(w.posts[0]?.text.split('\n\n')[0]).toBe(
      "could not record the task's changes: the result bundle is not a regular file of at most 1 GiB",
    );
    expect(w.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } },
      TRACEPARENT,
    ]);
    expect(await readdir(w.paths.result)).toEqual([]);
  });

  it.each([
    ['a clean run', () => undefined],
    ['opencode exiting 1', (s: Spawned) => (s.command.endsWith('/opencode') ? { code: 1 } : undefined)],
    ['a failing commit', (s: Spawned) => (s.args.includes('commit') ? { code: 1, stderr: 'fatal: no\n' } : undefined)],
    [
      'a result bundle that is a link',
      (s: Spawned, paths: Paths) =>
        s.args.includes('bundle')
          ? { effect: () => symlink('/etc/passwd', join(paths.taskDir, 'result.bundle')) }
          : undefined,
    ],
  ])("removes /tmp/opencode-task as the task's uid after %s", async (_, change) => {
    const w = await world((paths) => happy(paths, TIP, (s) => change(s, paths)));
    await w.run();
    const uid = String(w.deps.taskUid);
    expect(lines(w.spawned, w.root).at(-1)).toBe(`${uid} rm -rf <root>/opencode-task`);
    await expect(stat(w.paths.taskDir)).rejects.toThrow('ENOENT');
  });

  it("replies that it could not stop the task's processes, sends no copy-out and throws, when one is left after 10,000 ms", async () => {
    const w = await world();
    w.setLeft(() => ['4242']);
    await expect(w.run()).rejects.toThrow(new TaskProcessesLeft(['4242']).message);
    expect(w.posts).toEqual([
      { conversation: 'm1', kind: 'output', text: "could not stop the task's processes; nothing delivered" },
    ]);
    expect(w.harness.asked.map((a) => (a as unknown[])[0])).toEqual(['copyIn', 'models']);
    // Polled every 100 ms until the bound: the fake clock reached it.
    expect(w.deps.now()).toBeGreaterThanOrEqual(KILL_CONFIRM_MS);
  });

  // The completion review's F7 (2026-11-28): R14's sum budgets each kill and its confirmation 10,000 ms, so one deadline
  // counts from before the kill; a hung `kill` and the poll after it once took 20,000.
  it("bounds a kill and its confirmation together by 10,000 ms when the kill itself hangs (R14's sum)", async () => {
    const w = await world((paths) => happy(paths, TIP, (s) => (s.command === 'kill' ? { hang: true } : undefined)));
    w.setLeft(() => ['4242']);
    await expect(w.run()).rejects.toThrow(new TaskProcessesLeft(['4242']).message);
    expect(w.deps.now()).toBe(KILL_CONFIRM_MS);
    expect(w.spawned.filter((s) => s.command === 'kill')).toHaveLength(1);
  });

  it("counts the bound's kill of opencode's held output inside the first kill's 10,000 ms, not beside it (R14's sum)", async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) => {
        if (s.command.endsWith('/opencode')) return { hang: true, holdOpen: true };
        return s.command === 'kill' ? { hang: true } : undefined;
      }),
    );
    w.setLeft(() => ['4242']);
    await expect(w.run()).rejects.toThrow(new TaskProcessesLeft(['4242']).message);
    // opencodeBoundMs 60,000, then the bound's kill, hung to its 10,000, which is the first kill's whole budget.
    expect(w.deps.now()).toBe(BOUNDS.opencodeBoundMs + KILL_CONFIRM_MS);
    expect(w.spawned.filter((s) => s.command === 'kill')).toHaveLength(1);
  });

  it('polls no later than the deadline: the last pause is cut to what is left of the 10,000 ms', async () => {
    const w = await world();
    let polls = 0;
    w.setLeft(() => {
      polls += 1;
      return ['4242'];
    });
    await expect(w.run()).rejects.toThrow(new TaskProcessesLeft(['4242']).message);
    expect(w.deps.now()).toBe(KILL_CONFIRM_MS);
    expect(polls).toBe(KILL_CONFIRM_MS / 100 + 1);
  });

  it('removes a result left by an earlier task before the copy-in, so the exclusive copy can be made', async () => {
    const w = await world();
    await writeFile(join(w.paths.result, 'result.bundle'), 'the last task');
    await w.run();
    expect(await readFile(join(w.paths.result, 'result.bundle'), 'utf8')).toBe('the bundle');
  });

  it('logs each output line up to 1 MiB, then one opencode.output_truncated', async () => {
    const big = 'y'.repeat(600_000);
    const w = await world((paths) =>
      happy(paths, TIP, (s) => (s.command.endsWith('/opencode') ? { stdout: `${big}\n${big}\n${big}\n` } : undefined)),
    );
    await w.run();
    expect(
      w.logged.filter(([, e]) => e.startsWith('opencode.output')).map(([l, e, f]) => [l, e, f['line'] === big]),
    ).toEqual([
      ['info', 'opencode.output', true],
      ['warn', 'opencode.output_truncated', false],
    ]);
  });

  it('logs exactly 1 MiB of opencode.output from 1 MiB + 1 line, then one opencode.output_truncated (A16)', async () => {
    // 1,024 lines of 1,023 bytes and their newlines are 1,048,576 bytes; the 1,025th line is past the cap.
    const line = 'z'.repeat(1_023);
    const w = await world((paths) =>
      happy(paths, TIP, (s) => (s.command.endsWith('/opencode') ? { stdout: `${line}\n`.repeat(1_025) } : undefined)),
    );
    await w.run();
    const output = w.logged.filter(([, e]) => e.startsWith('opencode.output'));
    const logged = output.filter(([, e]) => e === 'opencode.output');
    expect([
      logged.length,
      logged.reduce((n, [, , f]) => n + Buffer.byteLength(String(f['line'])) + 1, 0),
      output.at(-1),
      output.filter(([, e]) => e === 'opencode.output_truncated').length,
    ]).toEqual([1_024, 1_048_576, ['warn', 'opencode.output_truncated', { delivery: 'd1', maxBytes: 1_048_576 }], 1]);
  });

  it('spawns every program of the task as uid and gid 1001 when no test names its own uid, to the second kill (R9, A12)', async () => {
    const w = await world();
    // /work/.git read as 1001's, as the clone leaves it in the container, so root's reset passes and the task goes on.
    const deps: FolderTaskDeps = {
      ...w.deps,
      lstat: async (path) => {
        const found = await lstat(path);
        return { isDirectory: () => found.isDirectory(), uid: 1001 };
      },
    };
    delete (deps as { taskUid?: number }).taskUid;
    await runFolderTask(delivery('Write docs/API.md.'), w.context, BOUNDS, deps);
    expect(TASK_UID).toBe(1001);
    const o = `-C <root>/work -c core.hooksPath=/dev/null -c core.fsmonitor=false`;
    // Every spawn, the commit, the bundle and the second kill among them, is 1001's and none is root's.
    expect(lines(w.spawned, w.root)).toEqual([
      `1001 git clone --single-branch --branch main --no-tags <root>/bundle/base.bundle <root>/work`,
      `1001 git -C <root>/work remote remove origin`,
      `1001 mkdir -p <root>/opencode-task/data <root>/opencode-task/state <root>/opencode-task/cache <root>/opencode-task/tmp`,
      `1001 /opt/opencode/bin/opencode run --format json --title d1 -- Write docs/API.md.`,
      `1001 kill -9 -1`,
      `1001 git ${o} status --porcelain=v2 --untracked-files=all`,
      `1001 git ${o} add -A`,
      `1001 git ${o} commit -q -m asha: changes the task left uncommitted`,
      `1001 git ${o} rev-parse HEAD`,
      `1001 git ${o} bundle create <root>/opencode-task/result.bundle ${BASE}..main`,
      `1001 kill -9 -1`,
      `1001 rm -rf <root>/opencode-task`,
    ]);
    expect(new Set(w.spawned.map((sp) => `${String(sp.options.uid)}:${String(sp.options.gid)}`))).toEqual(
      new Set(['1001:1001']),
    );
    expect(w.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } },
      TRACEPARENT,
    ]);
  });

  it("R21's busy reply names the delivery in hand", () => {
    expect(busyText({ deliveryId: 'd7' })).toBe('busy: a task is running (d7); send this again when it has answered');
  });
});

describe("runFolderTask: opencode's output held open, the second kill, and the refusals (coding-agent R14, A14)", () => {
  const o = `-C <root>/work -c core.hooksPath=/dev/null -c core.fsmonitor=false`;

  it.each([
    ['exits 0', {}, { exit: 0, signal: null, pastBound: false }],
    ['runs past its bound', { hang: true as const }, { exit: null, signal: 'SIGKILL', pastBound: true }],
  ])(
    "stops reading opencode's output at opencodeBoundMs when a process holds it open after opencode %s, kills every process of the task's uid, and goes on to the copy-out and the reply",
    async (_, ending, opencode) => {
      const text = JSON.stringify({ type: 'text', part: { text: 'Done: docs/API.md written.' } });
      const w = await world((paths) =>
        happy(paths, TIP, (s) =>
          s.command.endsWith('/opencode') ? { ...ending, holdOpen: true, stdout: `${text}\n` } : undefined,
        ),
      );
      await w.run();
      const uid = String(w.deps.taskUid);
      expect(lines(w.spawned, w.root)).toEqual([
        `${uid} git clone --single-branch --branch main --no-tags <root>/bundle/base.bundle <root>/work`,
        `${uid} git -C <root>/work remote remove origin`,
        `${uid} mkdir -p <root>/opencode-task/data <root>/opencode-task/state <root>/opencode-task/cache <root>/opencode-task/tmp`,
        `${uid} /opt/opencode/bin/opencode run --format json --title d1 -- Write docs/API.md.`,
        // The bound's kill of every process of the task's uid, then the first kill and its confirmation.
        `${uid} kill -9 -1`,
        `${uid} kill -9 -1`,
        `${uid} git ${o} status --porcelain=v2 --untracked-files=all`,
        `${uid} git ${o} add -A`,
        `${uid} git ${o} commit -q -m asha: changes the task left uncommitted`,
        `${uid} git ${o} rev-parse HEAD`,
        `${uid} git ${o} bundle create <root>/opencode-task/result.bundle ${BASE}..main`,
        `${uid} kill -9 -1`,
        `${uid} rm -rf <root>/opencode-task`,
      ]);
      expect(w.harness.asked.at(-1)).toEqual(['copyOut', { bundle: true, opencode }, TRACEPARENT]);
      expect(w.posts.map((p) => p.text)).toEqual([
        `Done: docs/API.md written.\n\nFast-forwarded the branch from ${BASE} to ${TIP} (1 commits).\nReview these commits before you run anything in the folder; \`git reset --keep ${BASE}\` undoes them.`,
      ]);
      expect(w.logged.filter(([, e]) => e.startsWith('opencode.'))).toEqual([
        ['info', 'opencode.output', { delivery: 'd1', stream: 'stdout', line: text }],
        ['warn', 'opencode.output_unclosed', { delivery: 'd1', boundMs: 60_000 }],
        [
          'info',
          'opencode.exited',
          { delivery: 'd1', exit: opencode.exit, signal: opencode.signal, durationMs: 60_000, calls: 0 },
        ],
      ]);
    },
  );

  it.each([
    ['the commit', 'commit', 'commit the changes'],
    ['the bundle', 'bundle', 'bundle the result'],
  ])('kills and confirms a second time when %s fails, then replies and sends no bundle', async (_, arg, what) => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) => (s.args.includes(arg) ? { code: 1, stderr: 'fatal: no\n' } : undefined)),
    );
    w.harness.copyOutAnswer = { ok: true, outcome: { kind: 'nothing-to-deliver' } };
    await w.run();
    const uid = String(w.deps.taskUid);
    const after = lines(w.spawned, w.root).slice(lines(w.spawned, w.root).findIndex((l) => l.includes(` ${arg} `)));
    expect(after).toEqual([
      expect.stringContaining(`${uid} git ${o} ${arg} `),
      `${uid} kill -9 -1`,
      `${uid} rm -rf <root>/opencode-task`,
    ]);
    expect(w.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } },
      TRACEPARENT,
    ]);
    expect(w.posts.map((p) => p.text)).toEqual([
      `could not record the task's changes: git could not ${what} (exit 1): fatal: no\n\nDone: docs/API.md written.\n\nNothing to deliver: the task left no commit.`,
    ]);
  });

  it("replies that it could not stop the task's processes when the second kill leaves one after a failed commit, and sends no copy-out", async () => {
    let failedCommit = false;
    const w = await world((paths) =>
      happy(paths, TIP, (s) => {
        if (!s.args.includes('commit')) return undefined;
        failedCommit = true;
        return { code: 1, stderr: 'fatal: no\n' };
      }),
    );
    w.setLeft(() => (failedCommit ? ['4242'] : []));
    await expect(w.run()).rejects.toThrow(new TaskProcessesLeft(['4242']).message);
    expect(w.posts.map((p) => p.text)).toEqual(["could not stop the task's processes; nothing delivered"]);
    expect(w.harness.asked.map((a) => (a as unknown[])[0])).toEqual(['copyIn', 'models']);
  });

  it('replies that it could not record the changes when a git step runs past the record bound, and still kills twice', async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) => (s.args.includes('status') ? { hang: true } : undefined)),
    );
    w.harness.copyOutAnswer = { ok: true, outcome: { kind: 'nothing-to-deliver' } };
    await w.run();
    const uid = String(w.deps.taskUid);
    expect(lines(w.spawned, w.root).slice(4)).toEqual([
      `${uid} kill -9 -1`,
      `${uid} git ${o} status --porcelain=v2 --untracked-files=all`,
      `${uid} kill -9 -1`,
      `${uid} rm -rf <root>/opencode-task`,
    ]);
    expect(w.posts.map((p) => p.text)).toEqual([
      "could not record the task's changes: git could not read the status within 240000 ms\n\nDone: docs/API.md written.\n\nNothing to deliver: the task left no commit.",
    ]);
    expect(w.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } },
      TRACEPARENT,
    ]);
  });

  it.each([
    [
      'a link to a folder',
      async (taskDir: string, root: string) => {
        await mkdir(join(root, 'elsewhere'));
        await writeFile(join(root, 'elsewhere', 'result.bundle'), 'not the task');
        await rm(taskDir, { recursive: true });
        await symlink(join(root, 'elsewhere'), taskDir);
      },
    ],
    [
      'a file',
      async (taskDir: string) => {
        await rm(taskDir, { recursive: true });
        await writeFile(taskDir, 'a file');
      },
    ],
    [
      'gone',
      async (taskDir: string) => {
        await rm(taskDir, { recursive: true });
      },
    ],
  ])(
    'refuses /tmp/opencode-task when it is %s, never following it, and sends the copy-out with no bundle',
    async (_, make) => {
      let root = '';
      const w = await world((paths) =>
        happy(paths, TIP, (s) => (s.args.includes('bundle') ? { effect: () => make(paths.taskDir, root) } : undefined)),
      );
      root = w.root;
      await w.run();
      expect(w.posts.map((p) => p.text.split('\n\n')[0])).toEqual([
        `could not record the task's changes: ${w.paths.taskDir} is not a folder`,
      ]);
      expect(w.harness.asked.at(-1)).toEqual([
        'copyOut',
        { bundle: false, opencode: { exit: 0, signal: null, pastBound: false } },
        TRACEPARENT,
      ]);
      expect(await readdir(w.paths.result)).toEqual([]);
    },
  );

  it('throws, sending no copy-out, when root cannot open the result bundle for a reason the task cannot cause', async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) =>
        s.args.includes('bundle')
          ? {
              effect: async () => {
                await writeFile(join(paths.taskDir, 'result.bundle'), 'the bundle');
                await chmod(join(paths.taskDir, 'result.bundle'), 0o000);
              },
            }
          : undefined,
      ),
    );
    await expect(w.run()).rejects.toMatchObject({ code: 'EACCES' });
    expect(w.harness.asked.map((a) => (a as unknown[])[0])).toEqual(['copyIn', 'models']);
    expect(await readdir(w.paths.result)).toEqual([]);
  });

  it.each([
    [
      'the clone',
      (s: Spawned) => s.args[0] === 'clone',
      'the clone of <root>/bundle/base.bundle failed (exit 128): fatal: bad bundle',
    ],
    [
      'the remote removal',
      (s: Spawned) => s.args.includes('remote'),
      "the clone's remote could not be removed (exit 128): fatal: bad bundle",
    ],
    [
      'the folders',
      (s: Spawned) => s.command === 'mkdir',
      "the task's folders could not be made (exit 128): fatal: bad bundle",
    ],
    [
      'the removal',
      (s: Spawned) => s.command === 'rm',
      '<root>/opencode-task could not be removed (exit 128): fatal: bad bundle',
    ],
  ])('throws, naming it, when %s fails', async (_, which, message) => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) => (which(s) ? { code: 128, stderr: 'fatal: bad bundle\n' } : undefined)),
    );
    await expect(w.run()).rejects.toThrow(new Error(message.replaceAll('<root>', w.root)));
  });

  it('refuses to record when the clone left no /work/.git, and resets a .git that has no config', async () => {
    const none = await world((paths) =>
      happy(paths, TIP, (s) => (s.args[0] === 'clone' ? { effect: () => Promise.resolve() } : undefined)),
    );
    await none.run();
    expect(none.posts[0]?.text.split('\n\n')[0]).toBe(
      `could not record the task's changes: ${join(none.paths.work, '.git')} is not a folder of uid ${String(none.deps.taskUid)}`,
    );
    const bare = await world((paths) =>
      happy(paths, TIP, (s) =>
        s.args[0] === 'clone'
          ? {
              effect: async () => {
                await cloned(paths.work);
                await rm(join(paths.work, '.git', 'config'));
              },
            }
          : undefined,
      ),
    );
    await bare.run();
    expect(await readFile(join(bare.paths.work, '.git', 'config'), 'utf8')).toBe(
      '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n',
    );
    expect(bare.harness.asked.at(-1)).toEqual([
      'copyOut',
      { bundle: true, opencode: { exit: 0, signal: null, pastBound: false } },
      TRACEPARENT,
    ]);
  });

  it("keeps a last text line that has no newline, reads a 'null' line as no event, and gives opencode the welcome's maxTokens", async () => {
    const w = await world((paths) =>
      happy(paths, TIP, (s) =>
        s.command.endsWith('/opencode')
          ? { stdout: `null\n${JSON.stringify({ type: 'text', part: { text: 'last, unterminated' } })}` }
          : undefined,
      ),
    );
    await runFolderTask(delivery('Write docs/API.md.'), w.context, { ...BOUNDS, maxTokens: 2_048 }, w.deps);
    expect(w.posts[0]?.text.split('\n\n')[0]).toBe('last, unterminated');
    const opencode = w.spawned.find((s) => s.command.endsWith('/opencode'));
    expect(
      (
        JSON.parse(String(opencode?.options.env['OPENCODE_CONFIG_CONTENT'])) as {
          provider: { asha: { models: Record<string, { limit: unknown }> } };
        }
      ).provider.asha.models['m-1']?.limit,
    ).toEqual({ context: 32_768, input: 32_768, output: 2_048 });
    expect(opencode?.options.env['OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX']).toBe('2048');
  });

  it("output figure (model-ladder R28, A27): a welcome maxTokens of 50,000 at a 65,536 window reaches opencode's limit and its environment", async () => {
    const w = await world((paths) => happy(paths, TIP));
    await runFolderTask(
      delivery('Write docs/API.md.'),
      w.context,
      { ...BOUNDS, contextSize: 65_536, maxTokens: 50_000 },
      w.deps,
    );
    const opencode = w.spawned.find((s) => s.command.endsWith('/opencode'));
    expect(
      (
        JSON.parse(String(opencode?.options.env['OPENCODE_CONFIG_CONTENT'])) as {
          provider: { asha: { models: Record<string, { limit: unknown }> } };
        }
      ).provider.asha.models['m-1']?.limit,
    ).toStrictEqual({ context: 65_536, input: 65_536, output: 50_000 });
    expect(opencode?.options.env['OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX']).toBe('50000');
  });
});

describe('processesOf (coding-agent R14)', () => {
  it('lists the pids whose status names the uid as its real uid, and skips one that ended meanwhile', async () => {
    const proc = await mkdtemp(join(tmpdir(), 'asha-proc-'));
    const status = (pid: string, uid: string) =>
      mkdir(join(proc, pid)).then(() =>
        writeFile(join(proc, pid, 'status'), `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`),
      );
    await status('10', '1001');
    await status('11', '0');
    await status('12', '10010');
    await mkdir(join(proc, '13'));
    await mkdir(join(proc, 'self'));
    expect(await processesOf(1001, proc)).toEqual(['10']);
    await rm(proc, { recursive: true });
  });

  it('skips a pid whose status read fails ESRCH: Linux opened its status, then the process ended before the read', async () => {
    // a29 run 3 on the studio (c78da009): the director's killAndConfirm, after run 1's fork command of record, failed
    // "ESRCH: no such process, read" and ended the run; /proc/<pid>/status opens while the task lives and its read
    // fails ESRCH once it has been reaped. A temporary folder cannot end a process mid-read, so the read is injected.
    const proc = await mkdtemp(join(tmpdir(), 'asha-proc-'));
    for (const pid of ['10', '11']) await mkdir(join(proc, pid));
    const reads: string[] = [];
    const read = (path: string): Promise<string> => {
      reads.push(path);
      if (path === join(proc, '11', 'status')) {
        return Promise.reject(Object.assign(new Error('ESRCH: no such process, read'), { code: 'ESRCH' }));
      }
      return Promise.resolve('Name:\tx\nUid:\t1001\t1001\t1001\t1001\n');
    };
    expect(await processesOf(1001, proc, read)).toEqual(['10']);
    expect(reads).toEqual([join(proc, '10', 'status'), join(proc, '11', 'status')]);
    await rm(proc, { recursive: true });
  });

  it('throws a read error that is neither ENOENT nor ESRCH', async () => {
    const proc = await mkdtemp(join(tmpdir(), 'asha-proc-'));
    // A status that is a folder: EISDIR, not a process that ended meanwhile.
    await mkdir(join(proc, '10', 'status'), { recursive: true });
    await expect(processesOf(1001, proc)).rejects.toMatchObject({ code: 'EISDIR' });
    await rm(proc, { recursive: true });
  });
});

// docs/plans/archive/coding-agent.md R26, A26: a stop during a model call. A loop image's call has no whole-call bound, so the
// agent's drain does not wait for one: an agent sent SIGTERM while its task's model call keeps sending, a chunk every
// 30,000 ms through the real shim, is still running 2,224,999 ms later and exits at AGENT_DRAIN_MS, 2,225,000, having
// logged the delivery unfinished at error; the three stop figures stay as they were.
describe('a stop during a model call (coding-agent R26, A26)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('exits at the drain, 2,225,000 ms after SIGTERM, not 1 ms earlier, the delivery logged unfinished at error', async () => {
    expect([AGENT_DRAIN_MS, AGENT_STOP_GRACE_MS, SERVER_STOP_MS]).toEqual([2_225_000, 2_230_000, 2_250_000]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const w = await world();
    const agentLog = new RecordingAgentLog();
    // The harness's chat route: a head at once, then a chunk every 30,000 ms, for as long as it is read.
    const chunks: number[] = [];
    const chat = new FakeFetch((_url, init) => {
      let every: NodeJS.Timeout | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          every = setInterval(() => {
            chunks.push(chunks.length);
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [] })}\n\n`));
          }, 30_000);
          init?.signal?.addEventListener('abort', () => {
            clearInterval(every);
            controller.error(init.signal?.reason);
          });
        },
        cancel() {
          clearInterval(every);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const shim = new LoopShim({
      harnessUrl: 'http://host.test:1',
      agentToken: 'tok',
      fetch: chat.fetch,
      log: agentLog,
      port: 0,
      timer: (ms, fire) => {
        const t = setTimeout(fire, ms);
        return () => {
          clearTimeout(t);
        };
      },
    });
    const address = await shim.listen();
    onTestFinished(() => shim.close());
    // opencode: once spawned, one streamed call to the shim, held open; it never exits until it is killed.
    const deps: FolderTaskDeps = {
      ...w.deps,
      shim,
      timer: (ms, fire) => {
        const t = setTimeout(fire, ms);
        return () => {
          clearTimeout(t);
        };
      },
      spawn: (command, args, options) => {
        if (!command.endsWith('/opencode')) return w.deps.spawn(command, args, options);
        const call = httpRequest(`http://127.0.0.1:${String(address.port)}/v1/chat/completions`, { method: 'POST' });
        call.on('response', (res) => res.resume());
        call.on('error', () => undefined);
        call.end(JSON.stringify({ model: 'm-1', stream: true, stream_options: { include_usage: true }, messages: [] }));
        let settle!: (end: { code: number | null; signal: string | null }) => void;
        return {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          exited: new Promise((resolve) => (settle = resolve)),
          kill: () => {
            call.destroy();
            settle({ code: null, signal: 'SIGKILL' });
          },
        };
      },
    };
    const channel = new FakeFetch((url) => {
      const route = new URL(url).pathname;
      if (route === Routes.agentChannel)
        return new Response(
          [
            {
              type: 'welcome',
              handle: 'coder-1',
              channel: 'main',
              run: '0123abcd',
              tools: [],
              prompt: 'p',
              guidance: [],
            },
            // A traceparent in the conversation's own trace, as the daemon's are (the SDK's span checks it).
            {
              type: 'delivery',
              delivery: {
                ...delivery('Write docs/API.md.'),
                traceparent: `00-${traceIdFor('m1')}-00000000000000aa-01`,
              },
            },
          ]
            .map((l) => `${JSON.stringify(l)}\n`)
            .join(''),
          { status: 200 },
        );
      if (route === Routes.agentMessages)
        return json(200, { message: { ...delivery('Hi').message, id: 'p0', from: 'coder-1', kind: 'status' } });
      if (route === Routes.agentAck) return json(200, { ok: true });
      throw new Error(`unexpected ${url}`);
    });
    const telemetry = new AgentTelemetry({
      exporter: new InMemorySpanExporter(),
      writeLine: () => undefined,
      maxQueueSize: TRACE_LIMITS.maxQueueSize,
      maxExportBatchSize: TRACE_LIMITS.maxExportBatchSize,
    });
    const client = new HarnessClient({
      environment: { harnessUrl: 'http://host.test:4321', agentToken: 'tok' },
      chatTimeoutMs: 1_000,
      requestTimeoutMs: 3_000,
      filesRequestTimeoutMs: 30_000,
      streamIdleTimeoutMs: 1_000,
      fetch: channel.fetch,
      telemetry,
    });
    let terminate!: () => void;
    const exits: number[] = [];
    let elapsed = 0;
    const served = serveAgent({
      client,
      telemetry,
      name: 'coder',
      process: {
        onTerminate: (listener) => {
          terminate = listener;
          return () => undefined;
        },
        exit: (code) => {
          exits.push(code, elapsed);
        },
      },
      imageTools: {
        manifest: { tools: [], answerTools: [], keepsMemory: false, eraseUser: false, stateSchema: null },
        handlers: {},
      },
      workspace: w.root,
      channelSpace: null,
      drainMs: AGENT_DRAIN_MS,
      log: agentLog,
      handler: (d, context) => runFolderTask(d, context, { ...BOUNDS, opencodeBoundMs: 14_400_000 }, deps),
    });
    // The task's call is in flight: the shim has forwarded it and the first chunk has come.
    await vi.waitFor(() => {
      expect(chat.requests).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(chunks).toEqual([0]);
    terminate();
    // The clock's reading is moved first, so an exit inside the advance records the time it fired at.
    const step = async (ms: number): Promise<void> => {
      elapsed += ms;
      await vi.advanceTimersByTimeAsync(ms);
    };
    for (let i = 0; i < 74; i += 1) await step(30_000);
    await step(4_999);
    // 2,224,999 ms after SIGTERM: the call still sending, the agent still draining.
    expect([elapsed, exits, chunks.length]).toEqual([2_224_999, [], 75]);
    await step(1);
    await vi.waitFor(() => {
      expect(exits).toEqual([143, 2_225_000]);
    });
    expect(
      agentLog.entries.filter((e) => e.event.startsWith('agent.drain') || e.event === 'shim.call_timed_out'),
    ).toEqual([
      {
        level: 'info',
        event: 'agent.draining',
        fields: { work: ['delivery d1'], drainMs: 2_225_000 },
      },
      {
        level: 'error',
        event: 'agent.drain_incomplete',
        fields: {
          unfinished: ['delivery d1'],
          drainMs: 2_225_000,
          error: new Error('stopping with work unfinished after 2225000 ms: delivery d1'),
        },
      },
    ]);
    // The exit is the test's, so the handler is still in its task: it is left, its shim closed when the test ends.
    void served;
  });
});
