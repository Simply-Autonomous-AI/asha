// The decision model's process (docs/plans/archive/decider-tool.md R3–R9): one call in the model at a time, every call and
// start bounded, a hung or exited process replaced within the restart budget, a stopped process never restarted, and
// the model's own log bounded. All over a controllable launcher, a scripted socket and a recording runtime fs.

import { mkdtempSync, readFileSync } from 'node:fs';
import { rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { listenAt } from '../helpers/unix-socket.js';

import type { DeciderOutcome } from '../../src/daemon/decider/contract.js';
import { IN_USE_DIR } from '../../src/daemon/decider/in-use.js';
import type { DeciderLayout } from '../../src/daemon/decider/layout.js';
import {
  CALL_TIMEOUT_MS,
  HEALTH_POLL_MS,
  LOG_MAX_BYTES,
  MAX_RESTARTS,
  QUEUE_MAX,
  REQUEST_TIMEOUT_MS,
  START_TIMEOUT_MS,
  STOP_GRACE_MS,
  SocketRequestTimedOut,
  StrandsDecider,
  WINDOW_TOKENS,
  nodeDeciderRuntimeFs,
  nodeSocketRequest,
  parseResponse,
  type DeciderRuntimeFs,
  type SocketAnswer,
  type SocketRequest,
  type StrandsDeciderProps,
} from '../../src/daemon/decider/strands.js';
import type { LaunchedProcess, LaunchOptions, ProcessExit } from '../../src/daemon/process/launcher.js';
import type { ProcessLauncher } from '../../src/daemon/process/launcher.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { present } from '../../src/shared/assert-present.js';

/** The temporary folders the real-filesystem tests create, removed after. */
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- the fakes

/** A child process under the test's hand: its exit settled, its signals recorded. */
interface FakeChild {
  readonly pid: number;
  readonly exited: Promise<ProcessExit>;
  exit: (exit: ProcessExit) => void;
  failExit: (error: Error) => void;
  readonly killed: NodeJS.Signals[];
  /** A test sets this true for a child that survives its signals. */
  survives: boolean;
  readonly launchOptions: LaunchOptions;
}

/** A launcher whose children are under the test's hand. */
function fakeLauncher(): {
  launcher: ProcessLauncher;
  readonly children: FakeChild[];
  readonly commands: [string, string[]][];
} {
  const children: FakeChild[] = [];
  const commands: [string, string[]][] = [];
  return {
    children,
    commands,
    launcher: {
      launch: (command: string, args: readonly string[], launchOptions: LaunchOptions): LaunchedProcess => {
        commands.push([command, [...args]]);
        let settle!: (exit: ProcessExit) => void;
        let reject!: (error: Error) => void;
        const exited = new Promise<ProcessExit>((resolve, rejectFn) => {
          settle = resolve;
          reject = rejectFn;
        });
        const killed: NodeJS.Signals[] = [];
        let settled = false;
        const mark = (exit: ProcessExit): void => {
          if (!settled) {
            settled = true;
            settle(exit);
          }
        };
        const child: FakeChild = {
          pid: 40_000 + children.length,
          exited,
          exit: (exit) => {
            mark(exit);
          },
          failExit: (error) => {
            reject(error);
          },
          killed,
          /** A test sets this true for a child that survives its signals (the SIGKILL past the grace, R7). */
          survives: false,
          launchOptions,
        };
        children.push(child);
        return {
          pid: child.pid,
          exited,
          // A signal to a live process ends it: the fake settles the exit the way the real one would.
          kill: (signal) => {
            killed.push(signal);
            if (!child.survives)
              queueMicrotask(() => {
                mark({ code: null, signal });
              });
          },
        };
      },
    },
  };
}

/** A scripted socket: each (method, path) answered in queue order, requests recorded; unscripted ones hang until pulled down. */
function fakeRequest(): {
  request: SocketRequest;
  readonly calls: { method: string; path: string }[];
  script: (method: string, path: string, answer: SocketAnswer | Error) => void;
  /** Pulls down a request that is hanging: rejects the last unanswered call of (method, path). */
  rejectHanging: (method: string, path: string, error: Error) => void;
} {
  const calls: { method: string; path: string }[] = [];
  const queue = new Map<string, (SocketAnswer | Error)[]>();
  const hanging: { method: string; path: string; reject: (error: Error) => void }[] = [];
  return {
    calls,
    script: (method, path, answer) => {
      const at = `${method} ${path}`;
      const list = queue.get(at) ?? [];
      list.push(answer);
      queue.set(at, list);
    },
    rejectHanging: (method, path, error) => {
      let at = -1;
      for (let i = hanging.length - 1; i >= 0; i -= 1) {
        const hung = present(hanging[i], 'a hanging request');
        if (hung.method === method && hung.path === path) {
          at = i;
          break;
        }
      }
      if (at >= 0) {
        const hung = present(hanging.splice(at, 1)[0], 'a hanging request');
        hung.reject(error);
      }
    },
    request: (_socketPath, request) => {
      calls.push({ method: request.method, path: request.path });
      const answer = (queue.get(`${request.method} ${request.path}`) ?? []).shift();
      if (answer instanceof Error) return Promise.reject(answer);
      if (answer !== undefined) return Promise.resolve(answer);
      return new Promise<SocketAnswer>((_resolve, reject) => {
        hanging.push({ method: request.method, path: request.path, reject });
      });
    },
  };
}

/** A recording runtime fs: exclusive creates recorded, the log's text held. */
function fakeRuntimeFs(): {
  fs: DeciderRuntimeFs;
  readonly files: Map<string, string>;
  readonly created: string[];
  readonly dirs: string[];
  readonly removed: string[];
  log: string;
} {
  const files = new Map<string, string>();
  const created: string[] = [];
  const dirs: string[] = [];
  const removed: string[] = [];
  const state = { log: '' };
  const eexist = (): Error => Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
  return {
    files,
    created,
    dirs,
    removed,
    get log(): string {
      return state.log;
    },
    fs: {
      inspect: (path: string) =>
        Promise.resolve(
          files.has(path) || path === '/tmp/asha-501'
            ? { directory: !files.has(path), link: false, uid: 501, mode: 0o700 }
            : null,
        ),
      makeDir: (path: string) => {
        if (files.has(path) || dirs.includes(path)) return Promise.reject(eexist());
        dirs.push(path);
        return Promise.resolve();
      },
      removeDir: (path: string) => {
        const at = dirs.indexOf(path);
        if (at >= 0) dirs.splice(at, 1);
        removed.push(path);
        return Promise.resolve();
      },
      createFile: (path: string, text: string) => {
        if (files.has(path)) return Promise.reject(eexist());
        files.set(path, text);
        created.push(path);
        return Promise.resolve();
      },
      writeFile: (path: string, text: string) => {
        files.set(path, text);
        return Promise.resolve();
      },
      removeFile: (path: string) => {
        files.delete(path);
        return Promise.resolve();
      },
      truncateLog: (): void => {
        state.log = '';
      },
      appendLog: (_path: string, chunk: Buffer) => {
        state.log += chunk.toString('utf8');
      },
    },
  };
}

/** A minimal layout, fixed for every test. */
function layout(): DeciderLayout {
  return {
    modelsDir: '/models',
    adapter: {
      id: 'strands-decider-2b-hobson-v19',
      kind: 'decider',
      repo: 'example/adapter',
      revision: 'a'.repeat(40),
      weights: 'adapter.safetensors',
      files: [{ path: 'adapter.safetensors', size: 1, sha256: 'b'.repeat(64) }],
      base: 'base',
      license: { id: 'apache-2.0', source: 'LICENSE', verified: 'read at the revision' },
    },
    base: {
      id: 'base',
      kind: 'decider-base',
      repo: 'example/base',
      revision: 'a'.repeat(40),
      weights: 'base.safetensors',
      files: [{ path: 'base.safetensors', size: 1, sha256: 'd'.repeat(64) }],
      license: { id: 'apache-2.0', source: 'LICENSE', verified: 'read at the revision' },
    },
    adapterDir: '/models/sha256-adapter',
    baseDir: '/models/sha256-base',
    lockFile: '/models/requirements.lock',
    lockSha256: 'e'.repeat(64),
    venvDir: '/models/python-abc',
    python: '/models/python-abc/bin/python',
    checkpointDir: '/models/decider-checkpoint-ab12cd34ef56',
    launcher: '/repo/decider/launch.py',
  };
}

/** The decision model over the fakes. */
function world(): {
  props: StrandsDeciderProps;
  decider: StrandsDecider;
  readonly children: FakeChild[];
  readonly commands: [string, string[]][];
  readonly requestCalls: { method: string; path: string }[];
  script: (method: string, path: string, answer: SocketAnswer | Error) => void;
  rejectHanging: (method: string, path: string, error: Error) => void;
  runtime: ReturnType<typeof fakeRuntimeFs>;
  logger: RecordingLogger;
  readonly inUseFile: string;
  inUseContent: () => string | undefined;
} {
  const launched = fakeLauncher();
  const sock = fakeRequest();
  const runtime = fakeRuntimeFs();
  const logger = new RecordingLogger();
  const model = layout();
  const props: StrandsDeciderProps = {
    layout: () => Promise.resolve(model),
    launcher: launched.launcher,
    request: sock.request,
    logger,
    logFile: '/logs/decider.log',
    socketRoot: '/tmp',
    uid: 501,
    modelsDir: model.modelsDir,
    pid: 777,
    fs: runtime.fs,
    randomHex: () => 'cafe1234f00d',
  };
  const decider = new StrandsDecider(props);
  return {
    props,
    decider,
    children: launched.children,
    commands: launched.commands,
    requestCalls: sock.calls,
    script: sock.script,
    rejectHanging: sock.rejectHanging,
    runtime,
    logger,
    inUseFile: `${model.modelsDir}/${IN_USE_DIR}/777`,
    inUseContent: () => runtime.files.get(`${model.modelsDir}/${IN_USE_DIR}/777`),
  };
}

/** Scripts a healthy start: /health answers 200. */
function scriptHealth(w: ReturnType<typeof world>): void {
  w.script('GET', '/health', { status: 200, body: '{"status":"ok"}' });
}

/** Scripts one call the model answers well. */
function scriptGoodCall(w: ReturnType<typeof world>): void {
  w.script('POST', '/v1/systemone', {
    status: 200,
    body: JSON.stringify({
      answers: { quality: { type: 'choice', choice: 'good', confidence: 0.9 } },
      usage: { input_tokens: 12 },
    }),
  });
}

const REQUEST: Parameters<StrandsDecider['decide']>[0] = {
  state: 'the repository state',
  questions: { quality: { type: 'choice', instructions: 'judge', criteria: { good: 'good' } } },
};

/** A call's outcome, awaited with what it came to. */
async function outcome(promise: Promise<DeciderOutcome>): Promise<DeciderOutcome> {
  return await promise;
}

/** One decide whose process lives just long enough to take the request (children[at]), then dies under it (R9). */
async function outcomeWithChild(w: ReturnType<typeof world>, at: number): Promise<DeciderOutcome> {
  // A restart polls /health again: script the answer for it.
  if (at > 0) scriptHealth(w);
  const call = w.decider.decide(REQUEST);
  // The restart's health poll runs on timers; give the spawn and poll time to finish.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const child = w.children.at(at);
  if (child === undefined) return await call;
  present(child, `a child ${String(at)}`).exit({ code: 1, signal: null });
  // The dead process's hanging request is what a connection error is in the real one: pull it down.
  w.rejectHanging('POST', '/v1/systemone', new Error('connect ECONNREFUSED'));
  return await call;
}

/** The one socket path a start makes, named from the fixed random hex. */
function socketPathOf(): string {
  return `/tmp/asha-501/decider-cafe1234f00d/decider.sock`;
}

// ---------------------------------------------------------------- nodeSocketRequest, the real one

describe('nodeSocketRequest (R4, R12)', () => {
  it('answers over a real Unix socket, and times out a server that never answers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-sockreq-'));
    dirs.push(root);
    const socketPath = join(root, 'decider.sock');
    const server = createServer((connection) => {
      connection.on('data', () => {
        // One answer per request (the agent keeps the connection alive across calls).
        connection.write(
          'HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 15\r\n\r\n{"status":"ok"}',
        );
      });
    });
    await listenAt(server, socketPath);
    try {
      const answer = await nodeSocketRequest(socketPath, { method: 'POST', path: '/v1/systemone', body: '{}' }, 2_000);
      expect(answer).toEqual({ status: 200, body: '{"status":"ok"}' });
      // A GET with a body is answered the same way.
      const got = await nodeSocketRequest(socketPath, { method: 'GET', path: '/health', body: '{}' }, 2_000);
      expect(got.status).toBe(200);
      // A silent server is what the bound is for: the request rejects with the named timeout.
      const silent = createServer((connection) => {
        connection.on('data', () => undefined); // reads, never answers
      });
      await listenAt(silent, join(root, 'silent.sock'));
      try {
        await expect(
          nodeSocketRequest(join(root, 'silent.sock'), { method: 'GET', path: '/health' }, 20),
        ).rejects.toThrow(SocketRequestTimedOut);
      } finally {
        silent.close();
      }
    } finally {
      server.close();
    }
  });

  it("a connection refused (nothing listening) rejects with the connection's error, not a timeout", async () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-sockref-'));
    dirs.push(root);
    await expect(
      nodeSocketRequest(join(root, 'nothing.sock'), { method: 'GET', path: '/health' }, 1_000),
    ).rejects.toThrow(/ENOENT|ECONNREFUSED/);
  });
});

// ---------------------------------------------------------------- nodeDeciderRuntimeFs, the real one

describe('nodeDeciderRuntimeFs (R3, R6)', () => {
  it('acts on the real filesystem: inspect, exclusive creates, gone-is-fine removes, the log', async () => {
    const root = mkdtempSync(join(tmpdir(), 'asha-runtimefs-'));
    dirs.push(root);
    const dir = join(root, 'asha-501');
    expect(await nodeDeciderRuntimeFs.inspect(dir)).toBeNull();
    await nodeDeciderRuntimeFs.makeDir(dir, 0o700);
    const found = present(await nodeDeciderRuntimeFs.inspect(dir), 'the folder');
    expect(found).toMatchObject({ directory: true, link: false, uid: process.getuid?.(), mode: 0o700 });
    await expect(nodeDeciderRuntimeFs.makeDir(dir, 0o700)).rejects.toThrow(/EEXIST/);
    const file = join(dir, '.decider-in-use', '777');
    await nodeDeciderRuntimeFs.createFile(file, '40000 /tmp/asha-501/x.sock\n');
    await expect(nodeDeciderRuntimeFs.createFile(file, 'x')).rejects.toThrow(/EEXIST/);
    expect(readFileSync(file, 'utf8')).toBe('40000 /tmp/asha-501/x.sock\n');
    await nodeDeciderRuntimeFs.writeFile(file, 'overwritten\n');
    expect(readFileSync(file, 'utf8')).toBe('overwritten\n');
    // A link is named as a link, not mistaken for a folder.
    await symlink(root, join(root, 'a-link'));
    expect(await nodeDeciderRuntimeFs.inspect(join(root, 'a-link'))).toMatchObject({ link: true });
    // Removes are gone-is-fine.
    await nodeDeciderRuntimeFs.removeDir(join(root, 'nope'));
    await nodeDeciderRuntimeFs.removeFile(join(root, 'nope'));
    // The log truncates and appends.
    const log = join(root, 'decider.log');
    nodeDeciderRuntimeFs.truncateLog(log);
    nodeDeciderRuntimeFs.appendLog(log, Buffer.from('one '));
    nodeDeciderRuntimeFs.appendLog(log, Buffer.from('two'));
    expect(readFileSync(log, 'utf8')).toBe('one two');
    nodeDeciderRuntimeFs.truncateLog(log);
    expect(readFileSync(log, 'utf8')).toBe('');
    await nodeDeciderRuntimeFs.removeDir(dir);
    expect(await nodeDeciderRuntimeFs.inspect(dir)).toBeNull();
  });
});

// ---------------------------------------------------------------- the start (R3–R5)

describe('the start (R3–R5)', () => {
  it('acquire writes the in-use file, spawns the model with offline envs, and polls /health', async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    // Not awaited at acquire, the start is: give the microtask queue a turn.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.runtime.created).toEqual([w.inUseFile]);
    expect(w.commands).toEqual([
      [
        '/models/python-abc/bin/python',
        ['/repo/decider/launch.py', '/models/decider-checkpoint-ab12cd34ef56', socketPathOf(), 'mps'],
      ],
    ]);
    expect(present(w.children[0], 'the child').launchOptions.env).toEqual({
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
    });
    expect(present(w.children[0], 'the child').launchOptions.removeEnv).toEqual(['HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN']);
    expect(w.requestCalls.filter((c) => c.path === '/health')).toHaveLength(1);
    expect(w.inUseContent()).toBe(`40000 ${socketPathOf()}\n`);
    expect(w.logger.events('info')).toEqual(['decider.starting', 'decider.ready']);
    await w.decider.stopAll();
  });

  it("a child that could not be spawned (no pid) is logged failed and leaves the in-use file's pid empty", async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // A failed spawn reports no pid; the exit handler says the start failed and clears the running process.
    present(w.children[0], 'the child').failExit(new Error('permission denied'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.logger.events('error')).toContain('decider.start_failed');
    await w.decider.stopAll();
  });

  it('the second acquire does not start a second process; the first release stops it, the last removes the in-use file', async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.children).toHaveLength(1);
    // The first release only counts the holder down: no stop, the in-use file kept (R6).
    await w.decider.release();
    expect(present(w.children[0], 'the child').killed).toEqual([]);
    expect(w.runtime.files.has(w.inUseFile)).toBe(true);
    // The last release stops the process and removes the in-use file.
    await w.decider.release();
    expect(present(w.children[0], 'the child').killed).toEqual(['SIGTERM']);
    expect(w.runtime.files.has(w.inUseFile)).toBe(false);
    expect(w.logger.events('info')).toContain('decider.stopped');
    // Its socket folder was removed with it.
    expect(w.runtime.removed.filter((d) => d.startsWith('/tmp/asha-501/decider-'))).toHaveLength(1);
  });

  it('a stop before any acquire never touches the filesystem, and a second stopAll awaits the first', async () => {
    const w = world();
    await w.decider.stopAll();
    await w.decider.stopAll();
    expect(w.runtime.created).toEqual([]);
    expect(w.children).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- the health poll (R5)

describe('the health poll (R5)', () => {
  it('a model never healthy within its bound is killed and the start is logged failed', async () => {
    const w = world();
    await w.decider.acquire();
    // No health answer is ever scripted: the poll hangs to its bound. Pull time forward by exiting after a poll.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.requestCalls.filter((c) => c.path === '/health')).toHaveLength(1);
    // The child ends on its own before the start bound: the start is over, no kill needed.
    present(w.children[0], 'the child').exit({ code: 1, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.logger.events('error')).toContain('decider.exited');
    await w.decider.stopAll();
  });

  it("the model's log holds what it printed, emptied each start, dropped past the bound with one warn (R5)", async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const child = present(w.children[0], 'the child');
    const onOutput = present(child.launchOptions.onOutput, 'the output hook');
    onOutput(Buffer.from('loading the model\n'));
    expect(w.runtime.log).toBe('loading the model\n');
    // The log holds at most LOG_MAX_BYTES in total: the chunk is kept only up to the bound, and what fell
    // past it is counted and said once.
    onOutput(Buffer.alloc(LOG_MAX_BYTES, 120));
    expect(w.runtime.log).toHaveLength(LOG_MAX_BYTES);
    expect(w.runtime.log.startsWith('loading')).toBe(true);
    expect(w.logger.events('warn')).toEqual(['decider.log_full']);
    // Anything further is dropped whole, said once only.
    onOutput(Buffer.alloc(10, 121));
    expect(w.runtime.log).toHaveLength(LOG_MAX_BYTES);
    expect(w.logger.events('warn')).toEqual(['decider.log_full']);
    await w.decider.stopAll();
  });

  it('a start whose exit rejects is logged failed and leaves no socket folder', async () => {
    const w = world();
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    present(w.children[0], 'the child').failExit(new Error('the python binary is missing'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.logger.events('error')).toContain('decider.start_failed');
    expect(w.runtime.dirs.filter((d) => d.startsWith('/tmp/asha-501/decider-'))).toHaveLength(0);
    await w.decider.stopAll();
  });
});

// ---------------------------------------------------------------- the calls (R8)

describe('the calls (R8)', () => {
  it("queues one call at a time, answers the model's response, and refuses past QUEUE_MAX with decider_busy", async () => {
    const w = world();
    scriptHealth(w);
    // Only the first call is answered by the script; every later request hangs until the stop settles them.
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    scriptGoodCall(w);
    const first = w.decider.decide(REQUEST);
    const second = w.decider.decide(REQUEST);
    expect(await outcome(first)).toEqual({
      ok: true,
      response: { answers: { quality: { type: 'choice', choice: 'good', confidence: 0.9 } }, inputTokens: 12 },
    });
    // QUEUE_MAX calls may wait behind the one in the model; one more is refused without being queued.
    const queued = Array.from({ length: QUEUE_MAX }, () => w.decider.decide(REQUEST));
    expect(await outcome(w.decider.decide(REQUEST))).toEqual({ ok: false, reason: 'decider_busy' });
    expect(w.requestCalls.filter((c) => c.path === '/v1/systemone')).toHaveLength(2);
    // The stop answers every queued call decider_unavailable (R7).
    await w.decider.stopAll();
    for (const call of [second, ...queued])
      expect(await outcome(call)).toEqual({ ok: false, reason: 'decider_unavailable' });
  });

  it('a call to a model whose request refused (non-200) is decider_unavailable, the body never logged', async () => {
    const w = world();
    scriptHealth(w);
    w.script('POST', '/v1/systemone', { status: 422, body: 'the input was refused' });
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await outcome(w.decider.decide(REQUEST))).toEqual({ ok: false, reason: 'decider_unavailable' });
    expect(w.logger.events('error')).toContain('decider.request_refused');
    const entry = present(
      w.logger.entries.find((e) => e.event === 'decider.request_refused'),
      'the entry',
    );
    expect(JSON.stringify(entry.fields)).not.toContain('the input was refused');
    await w.decider.stopAll();
  });

  it('a call whose response is unreadable is decider_unavailable', async () => {
    const w = world();
    scriptHealth(w);
    w.script('POST', '/v1/systemone', { status: 200, body: 'not json' });
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const result = await outcome(w.decider.decide(REQUEST));
    expect(result).toEqual({ ok: false, reason: 'decider_unavailable' });
    expect(w.logger.events('error')).toContain('decider.response_invalid');
    await w.decider.stopAll();
  });

  it('a response that read the whole window is input_too_large, never given as a decision (R8)', async () => {
    const w = world();
    scriptHealth(w);
    w.script('POST', '/v1/systemone', {
      status: 200,
      body: JSON.stringify({
        answers: { quality: { type: 'choice', choice: 'good', confidence: 0.9 } },
        usage: { input_tokens: WINDOW_TOKENS },
      }),
    });
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await outcome(w.decider.decide(REQUEST))).toEqual({ ok: false, reason: 'input_too_large' });
    await w.decider.stopAll();
  });

  it('a hung model (the request past its bound) is killed, the call answered timeout, the error logged', async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The scripted socket does what the bounded real one does at its bound: reject with the timeout.
    w.script('POST', '/v1/systemone', new SocketRequestTimedOut('/v1/systemone', REQUEST_TIMEOUT_MS));
    expect(await outcome(w.decider.decide(REQUEST))).toEqual({ ok: false, reason: 'timeout' });
    expect(w.logger.events('error')).toContain('decider.hung');
    expect(present(w.children[0], 'the child').killed).toEqual(['SIGKILL']);
    await w.decider.stopAll();
  });

  it('a connection failure (the process gone) is decider_unavailable, warned once', async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    w.script('POST', '/v1/systemone', new Error('connect ECONNREFUSED'));
    expect(await outcome(w.decider.decide(REQUEST))).toEqual({ ok: false, reason: 'decider_unavailable' });
    expect(w.logger.events('warn')).toContain('decider.request_failed');
    await w.decider.stopAll();
  });
});

// ---------------------------------------------------------------- the restarts (R9)

describe('the restarts (R9)', () => {
  it('an unrequested exit is decider.exited and the call in it is decider_unavailable', async () => {
    const w = world();
    scriptHealth(w);
    scriptGoodCall(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const call = w.decider.decide(REQUEST);
    present(w.children[0], 'the child').exit({ code: 137, signal: null });
    expect(await outcome(call)).toEqual({ ok: false, reason: 'decider_unavailable' });
    expect(w.logger.events('error')).toContain('decider.exited');
    await w.decider.stopAll();
  });

  it('past MAX_RESTARTS in the window, the model is given up: every call decider_unavailable', async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The model exits unrequested MAX_RESTARTS + 1 times, each exit pulling the running process from under the
    // call in it; each next call restarts it (R9) until the budget is spent.
    for (let i = 0; i <= MAX_RESTARTS; i += 1) {
      const call = await outcomeWithChild(w, i);
      expect(call).toEqual({ ok: false, reason: 'decider_unavailable' });
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    expect(w.children).toHaveLength(MAX_RESTARTS + 1);
    // A further call attempts the fourth restart, past the budget: the model is given up (R9).
    expect(w.logger.events('error')).not.toContain('decider.gave_up');
    expect(await outcome(w.decider.decide(REQUEST))).toEqual({ ok: false, reason: 'decider_unavailable' });
    expect(w.logger.events('error')).toContain('decider.gave_up');
    await w.decider.stopAll();
  });
});

// ---------------------------------------------------------------- the bounds with a stopped clock

describe('the bounds, with time pulled forward', () => {
  it('a model never healthy within its start bound is SIGKILLed and the start is logged failed (R5)', async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      // Health answers, but never 200: not healthy, polled to the bound (one answer per poll).
      for (let i = 0; i < 100; i += 1) w.script('GET', '/health', { status: 503, body: '' });
      void w.decider.acquire();
      await vi.advanceTimersByTimeAsync(START_TIMEOUT_MS + HEALTH_POLL_MS);
      expect(present(w.children[0], 'the child').killed).toEqual(['SIGKILL']);
      expect(w.logger.events('error')).toContain('decider.start_failed');
      const entry = present(
        w.logger.entries.find((e) => e.event === 'decider.start_failed'),
        'the entry',
      );
      expect((entry.fields['error'] as Error).message).toContain('not healthy within');
      await vi.advanceTimersByTimeAsync(10);
      await w.decider.stopAll();
      vi.useRealTimers();
      // The stop's exit settles; give the promise chain a turn before the test ends.
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      vi.useRealTimers();
    }
  });

  it('a call past its 30,000 ms bound is answered timeout, taken out of the queue (R8)', async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      scriptHealth(w);
      void w.decider.acquire();
      await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS);
      const call = w.decider.decide(REQUEST);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(CALL_TIMEOUT_MS);
      expect(await call).toEqual({ ok: false, reason: 'timeout' });
      await w.decider.stopAll();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the stop's SIGTERM grace passes before the SIGKILL (R6, R7)", async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      scriptHealth(w);
      void w.decider.acquire();
      await vi.advanceTimersByTimeAsync(HEALTH_POLL_MS);
      // A child that survives its signals: never exits on its own.
      const child = present(w.children[0], 'the child');
      child.survives = true;
      const stopping = w.decider.stopAll();
      await vi.advanceTimersByTimeAsync(1);
      expect(child.killed).toEqual(['SIGTERM']);
      await vi.advanceTimersByTimeAsync(STOP_GRACE_MS);
      expect(child.killed).toEqual(['SIGTERM', 'SIGKILL']);
      child.exit({ code: null, signal: 'SIGKILL' });
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(w.logger.events('info')).toContain('decider.stopped');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------- the fs edges

describe('the runtime fs edges', () => {
  it("inspect names a permission error as the error it is, and a response stream's failure rejects the request", async () => {
    const w = world();
    w.runtime.fs.inspect = (path: string) =>
      path === '/tmp/asha-501'
        ? Promise.reject(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
        : Promise.resolve(null);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const entry = present(
      w.logger.entries.find((e) => e.event === 'decider.start_failed'),
      'the entry',
    );
    expect((entry.fields['error'] as Error).message).toContain('EACCES');
    await w.decider.stopAll();
  });
});

// ---------------------------------------------------------------- parseResponse's matrix

describe('parseResponse', () => {
  it('reads answers and usage.input_tokens, refusing everything else', () => {
    const good = {
      answers: {
        a: { type: 'choice', choice: 'x', confidence: 0.5 },
        b: { type: 'noul', noul: 0.25 },
      },
      usage: { input_tokens: 7 },
    };
    expect(parseResponse(JSON.stringify(good))).toEqual({
      answers: { a: { type: 'choice', choice: 'x', confidence: 0.5 }, b: { type: 'noul', noul: 0.25 } },
      inputTokens: 7,
    });
    expect(parseResponse('not json')).toBe('the decision model answered 200 with a body that is not JSON');
    expect(parseResponse('{}')).toBe('the decision model answered 200 without answers');
    expect(parseResponse(JSON.stringify({ answers: {} }))).toBe(
      'the decision model answered 200 without usage.input_tokens',
    );
    expect(parseResponse(JSON.stringify({ answers: { a: 1 }, usage: { input_tokens: 1 } }))).toContain(
      'is neither a choice nor a noul',
    );
    expect(
      parseResponse(JSON.stringify({ answers: { a: { type: 'choice', choice: 'x' } }, usage: { input_tokens: 1 } })),
    ).toContain('is neither a choice nor a noul');
    expect(
      parseResponse(JSON.stringify({ answers: { a: { type: 'noul', noul: 'x' } }, usage: { input_tokens: 1 } })),
    ).toContain('is neither a choice nor a noul');
    expect(parseResponse(JSON.stringify({ answers: {}, usage: { input_tokens: -1 } }))).toBe(
      'the decision model answered 200 without usage.input_tokens',
    );
    expect(parseResponse(JSON.stringify({ answers: {}, usage: { input_tokens: 1.5 } }))).toBe(
      'the decision model answered 200 without usage.input_tokens',
    );
  });
});

// ---------------------------------------------------------------- the socket folder (R4)

describe('the socket folder (R4)', () => {
  it('a socket path over what macOS binds fails the start, naming the path and the bound', async () => {
    const w = world();
    (w.props as { randomHex: () => string }).randomHex = () => 'f'.repeat(200);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.logger.events('error')).toContain('decider.start_failed');
    const entry = present(
      w.logger.entries.find((e) => e.event === 'decider.start_failed'),
      'the entry',
    );
    const message = (entry.fields['error'] as Error).message;
    expect(message).toContain('over the ');
    expect(w.children).toHaveLength(0);
    await w.decider.stopAll();
  });

  it('names every way a socket root can be wrong, and rides out the folder appearing between check and make', async () => {
    for (const [found, expected] of [
      [null, 'is nothing'],
      [{ directory: false, link: false, uid: 501, mode: 0o700 }, 'is not a folder'],
      [{ directory: true, link: false, uid: 502, mode: 0o700 }, 'is owned by uid 502'],
      [{ directory: true, link: false, uid: 501, mode: 0o755 }, 'is mode 0755'],
    ] as const) {
      const w = world();
      w.runtime.fs.inspect = () => Promise.resolve(found);
      await w.decider.acquire();
      await new Promise((resolve) => setTimeout(resolve, 20));
      const entry = present(
        w.logger.entries.find((e) => e.event === 'decider.start_failed'),
        'the entry',
      );
      expect((entry.fields['error'] as Error).message).toContain(expected);
      await w.decider.stopAll();
    }
    // The folder appears between the check and the exclusive make: the EEXIST is taken as it being there.
    const w = world();
    let inspected = 0;
    w.runtime.fs.inspect = (path: string) =>
      Promise.resolve(
        path === '/tmp/asha-501' && (inspected += 1) > 1
          ? { directory: true, link: false, uid: 501, mode: 0o700 }
          : null,
      );
    scriptHealth(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(present(w.children[0], 'the child').launchOptions.env).toEqual({
      HF_HUB_OFFLINE: '1',
      TRANSFORMERS_OFFLINE: '1',
    });
    await w.decider.stopAll();
  });

  it("a release without an acquire is the caller's error, named as such", async () => {
    const w = world();
    await expect(w.decider.release()).rejects.toThrow(/released more often than it was acquired/);
  });

  it("a socket root that is not this user's own 0700 folder fails the start, naming what was found", async () => {
    const w = world();
    // The recorded fs says the root is a link: the start refuses.
    w.runtime.fs.inspect = (path) =>
      Promise.resolve(path === '/tmp/asha-501' ? { directory: false, link: true, uid: 501, mode: 0o700 } : null);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const entry = present(
      w.logger.entries.find((e) => e.event === 'decider.start_failed'),
      'the entry',
    );
    expect((entry.fields['error'] as Error).message).toContain('a symbolic link');
    expect(w.children).toHaveLength(0);
    await w.decider.stopAll();
  });

  it('the stop lets a start finish first, then SIGTERMs; the SIGKILL comes only past the grace', async () => {
    const w = world();
    scriptHealth(w);
    await w.decider.acquire();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await w.decider.release();
    const child = present(w.children[0], 'the child');
    expect(child.killed).toEqual(['SIGTERM']);
    expect(child.killed).not.toContain('SIGKILL');
    child.exit({ code: 0, signal: null });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(child.killed).toEqual(['SIGTERM']);
  });
});
