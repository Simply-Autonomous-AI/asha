// ExecCommandRunner.run, a command run to completion: its exit, data whatever its code; a missing binary, a command
// that cannot run and one past its bound, each thrown as its own error; and its standard input, written whole and
// closed, an exit 0 that did not read all of it a failure. Real processes, but over a fake execFile where Node's own
// timer, or which of a command's exit and its input's write comes first, would decide the outcome. And its two options
// (docs/plans/archive/model-builds.md R24): an exact environment, and a process group killed whole at the bound or an abort.

import type { ChildProcess, ExecFileException, ExecFileOptions, SpawnOptions } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CommandNotFound, CommandTimedOut, ExecCommandRunner } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';

type ExecCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void;

/**
 * A command's standard input as the test has it behave, each write recorded: taken, failed with `fails` (the command
 * closed its end: EPIPE), or `held` — never called back, a pipe the command does not read.
 */
class FakePipe extends Writable {
  readonly written: string[] = [];

  constructor(behaviour: { readonly fails?: Error; readonly held?: true } = {}) {
    super({
      write: (chunk: Buffer, _encoding, callback) => {
        this.written.push(chunk.toString('utf8'));
        if (behaviour.held === undefined) callback(behaviour.fails);
      },
    });
  }
}

/** The child a fake execFile returns: its standard input, or none, as Node's has when no pipe could be made. */
class FakeExecChild extends EventEmitter {
  constructor(readonly stdin: FakePipe | undefined) {
    super();
  }
}

// An armed child is what the next execFile returns, the call recorded and its callback kept for the test to answer;
// every other call is the real one, its options and the child it started recorded, so a test can read how that child
// ended rather than time it.
const armed = vi.hoisted(() => ({
  child: undefined as FakeExecChild | undefined,
  calls: [] as unknown[][],
  callback: undefined as ExecCallback | undefined,
  real: [] as { readonly options: ExecFileOptions; readonly child: ChildProcess }[],
  spawned: [] as { readonly options: SpawnOptions; readonly child: ChildProcess }[],
}));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    // A run with `killGroup` spawns (docs/plans/archive/model-builds.md R24): the real spawn, each child recorded.
    spawn: (file: string, args: readonly string[], options: SpawnOptions) => {
      const started = real.spawn(file, args, options);
      armed.spawned.push({ options, child: started });
      return started;
    },
    execFile: (file: string, args: readonly string[], options: ExecFileOptions, callback: ExecCallback) => {
      const child = armed.child;
      if (child === undefined) {
        const started = real.execFile(file, args, options, callback);
        armed.real.push({ options, child: started });
        return started;
      }
      armed.child = undefined;
      armed.calls.push(['execFile', file, args, options]);
      armed.callback = callback;
      return child;
    },
  };
});

afterEach(() => {
  armed.child = armed.callback = undefined;
  armed.calls = [];
  armed.real = [];
  armed.spawned = [];
});

/** Every callback node has queued — its next ticks, the promises they settle, its immediates — has run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The command's end as execFile reports it, to the armed call's callback. */
const answer = (error: ExecFileException | null, stdout: string, stderr: string): void => {
  present(armed.callback, "the fake execFile's callback")(error, stdout, stderr);
};

/**
 * An error as execFile hands its callback one: a command that ran and failed, or was killed, gets `code`, `killed`,
 * `signal` and `cmd` (its exithandler); one that could not start gets the spawn's own error, `cmd` added (its
 * errorhandler) — lib/child_process.js, Node v22.13.1's source, read 2026-10-23.
 */
const execError = (error: Error, fields: Readonly<Record<string, unknown>>): ExecFileException =>
  Object.assign(error, fields);

/** The options every run gives execFile: its bound, SIGKILL at it, 64 MiB of output, the daemon's environment. */
const EXEC_OPTIONS = (timeout: number) => ({
  timeout,
  killSignal: 'SIGKILL',
  maxBuffer: 64 * 1024 * 1024,
  env: { ...process.env },
});

/**
 * Each real execFile's options, whether Node sent its child a kill, and the child's exit code and signal once it has
 * exited: awaited on its own 'exit' event, never timed, as execFile calls back on an abort before the kill's exit.
 */
async function realRuns(): Promise<[ExecFileOptions, boolean, number | null, NodeJS.Signals | null][]> {
  return Promise.all(
    armed.real.map(async ({ options, child }) => {
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
      return [options, child.killed, child.exitCode, child.signalCode];
    }),
  );
}

const runner = new ExecCommandRunner();

describe('ExecCommandRunner.run', () => {
  it('returns an exit 0 with its whole standard output and standard error', async () => {
    expect(await runner.run('sh', ['-c', 'echo out; echo err >&2'], { timeoutMs: 10_000 })).toEqual({
      code: 0,
      stdout: 'out\n',
      stderr: 'err\n',
    });
  });

  it('returns a non-zero exit as data, with its output', async () => {
    expect(await runner.run('sh', ['-c', 'echo half; echo broke >&2; exit 3'], { timeoutMs: 10_000 })).toEqual({
      code: 3,
      stdout: 'half\n',
      stderr: 'broke\n',
    });
  });

  it("gives the command its environment over the daemon's", async () => {
    expect(
      await runner.run('sh', ['-c', 'echo "$ASHA_RUN_TEST"'], { timeoutMs: 10_000, env: { ASHA_RUN_TEST: 'given' } }),
    ).toEqual({ code: 0, stdout: 'given\n', stderr: '' });
  });

  it('writes its standard input whole, then closes it', async () => {
    expect(await runner.run('cat', [], { timeoutMs: 10_000, stdin: 'one\ntwo\n' })).toEqual({
      code: 0,
      stdout: 'one\ntwo\n',
      stderr: '',
    });
  });

  it("rejects with the caller's reason when its signal aborts, the command killed by SIGKILL, not at its bound (host-pack-auto-install R8)", async () => {
    const stop = new AbortController();
    const reason = new Error('the daemon is stopping');
    // A real sleep, started with no shell between, so the kill is the real one and nothing outlives it: it would run
    // 30 s, and the bound is 60 s. The abort comes once run() has returned, the child already spawned.
    const running = runner.run('sleep', ['30'], { timeoutMs: 60_000, signal: stop.signal });
    stop.abort(reason);
    expect(await running.catch((e: unknown) => e)).toBe(reason);
    expect(await realRuns()).toEqual([[EXEC_OPTIONS(60_000), true, null, 'SIGKILL']]);
  });

  it("an abort ends the run at the command's own exit, though a process it started still holds its output: the pipes are destroyed (R8)", async () => {
    const stop = new AbortController();
    const reason = new Error('the daemon is stopping');
    // A shell that starts a sleep holding the shell's stdout and stderr, says its pid, and waits for it — as pip's
    // subprocesses hold pip's pipes. execFile calls back on 'close', once every holder of the pipes has closed them:
    // only their destruction lets the run end when the shell is killed, not when the sleep ends 30 s later.
    const running = runner.run('sh', ['-c', 'sleep 30 & echo $!; wait'], { timeoutMs: 60_000, signal: stop.signal });
    const { child } = present(armed.real[0], 'the real shell');
    const [said] = (await once(present(child.stdout, "the shell's stdout"), 'data')) as [Buffer];
    const sleeper = Number.parseInt(said.toString('utf8'), 10);
    try {
      stop.abort(reason);
      expect(await running.catch((e: unknown) => e)).toBe(reason);
      // The shell killed by SIGKILL; the sleep it started still alive (signal 0 only asks), its output pipes ours no more.
      expect(await realRuns()).toEqual([[EXEC_OPTIONS(60_000), true, null, 'SIGKILL']]);
      expect(process.kill(sleeper, 0)).toBe(true);
    } finally {
      process.kill(sleeper, 'SIGKILL');
    }
  });

  it('rejects at once for a signal aborted before the run, starting nothing', async () => {
    const stop = new AbortController();
    const reason = new Error('stopped first');
    stop.abort(reason);
    await expect(runner.run('sleep', ['30'], { timeoutMs: 60_000, signal: stop.signal })).rejects.toBe(reason);
    expect(armed.real).toEqual([]);
  });

  it('throws CommandNotFound for a missing binary', async () => {
    await expect(runner.run('asha-no-such-binary', [], { timeoutMs: 1_000 })).rejects.toEqual(
      new CommandNotFound('asha-no-such-binary'),
    );
  });

  it('throws for a command that cannot run (a file not executable: EACCES), the spawn error its cause', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-run-'));
    const script = join(dir, 'not-executable.sh');
    try {
      await writeFile(script, 'echo never\n');
      await chmod(script, 0o644);
      const error = await runner.run(script, [], { timeoutMs: 10_000 }).catch((e: unknown) => e);
      const refused = execError(new Error(`spawn ${script} EACCES`), {
        errno: -13,
        code: 'EACCES',
        syscall: `spawn ${script}`,
        path: script,
        spawnargs: [],
        cmd: script,
      });
      expect(error).toEqual(new Error(`${script} failed to run: spawn ${script} EACCES`, { cause: refused }));
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('throws CommandTimedOut for a command past its bound, which execFile kills with SIGKILL', async () => {
    armed.child = new FakeExecChild(undefined);
    const running = runner.run('sleep', ['5'], { timeoutMs: 100 });
    // As execFile ends a command it killed at its timeout (lib/child_process.js, exithandler: Node v22.13.1's source,
    // read 2026-10-23).
    answer(
      execError(new Error('Command failed: sleep 5\n'), {
        code: null,
        killed: true,
        signal: 'SIGKILL',
        cmd: 'sleep 5',
      }),
      '',
      '',
    );

    const error = await running.catch((e: unknown) => e);
    expect(error).toEqual(new CommandTimedOut('sleep', ['5'], 100));
    expect((error as Error).message).toBe('sleep 5 did not finish within 100 ms');
    expect(armed.calls).toEqual([['execFile', 'sleep', ['5'], EXEC_OPTIONS(100)]]);
  });

  it("fails an exit 0 that closed its standard input unread (EPIPE), the pipe's error its cause", async () => {
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
    const pipe = new FakePipe({ fails: epipe });
    armed.child = new FakeExecChild(pipe);
    const running = runner.run('docker', ['cp', '-', 'holder:/'], { timeoutMs: 10_000, stdin: 'archive' });
    await settle();
    answer(null, '', '');

    const error = await running.catch((e: unknown) => e);
    expect(error).toEqual(
      new Error('docker exited 0 without reading all of its standard input: write EPIPE', { cause: epipe }),
    );
    expect((error as Error).cause).toBe(epipe);
    expect(pipe.written).toEqual(['archive']);
    expect(armed.calls).toEqual([['execFile', 'docker', ['cp', '-', 'holder:/'], EXEC_OPTIONS(10_000)]]);
  });

  it('fails an exit 0 that came before its standard input was written, its pipe destroyed at the exit', async () => {
    const pipe = new FakePipe({ held: true });
    armed.child = new FakeExecChild(pipe);
    const running = runner.run('docker', ['cp', '-', 'holder:/'], { timeoutMs: 10_000, stdin: 'archive' });
    await settle();
    // As Node's ChildProcess destroys a command's standard input at its exit, a write still under way (its onexit).
    pipe.destroy();
    answer(null, '', '');

    await expect(running).rejects.toEqual(new Error('docker exited 0 without reading all of its standard input'));
    expect({ written: pipe.written, ended: pipe.writableEnded }).toEqual({ written: ['archive'], ended: true });
    expect(armed.calls).toEqual([['execFile', 'docker', ['cp', '-', 'holder:/'], EXEC_OPTIONS(10_000)]]);
  });

  it("returns a non-zero exit that left its standard input unread as data, the pipe's error after its standard error", async () => {
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' });
    armed.child = new FakeExecChild(new FakePipe({ fails: epipe }));
    const running = runner.run('docker', ['cp', '-', 'holder:/'], { timeoutMs: 10_000, stdin: 'archive' });
    await settle();
    answer(
      execError(new Error('Command failed: docker cp - holder:/\nno such container\n'), {
        code: 1,
        killed: false,
        signal: null,
        cmd: 'docker cp - holder:/',
      }),
      '',
      'no such container\n',
    );

    expect(await running).toEqual({
      code: 1,
      stdout: '',
      stderr: 'no such container\n\n(its standard input was not read: write EPIPE)',
    });
    expect(armed.calls).toEqual([['execFile', 'docker', ['cp', '-', 'holder:/'], EXEC_OPTIONS(10_000)]]);
  });

  it('throws for a command that could not start for want of descriptors (EMFILE), with no pipe to write its input to', async () => {
    armed.child = new FakeExecChild(undefined);
    const running = runner.run('docker', ['cp', '-', 'holder:/'], { timeoutMs: 10_000, stdin: 'archive' });
    const emfile = execError(new Error('spawn docker EMFILE'), {
      errno: -24,
      code: 'EMFILE',
      syscall: 'spawn docker',
      path: 'docker',
      spawnargs: ['cp', '-', 'holder:/'],
      cmd: 'docker cp - holder:/',
    });
    answer(emfile, '', '');

    const error = await running.catch((e: unknown) => e);
    expect(error).toEqual(new Error('docker failed to run: spawn docker EMFILE', { cause: emfile }));
    expect((error as Error).cause).toBe(emfile);
    expect(armed.calls).toEqual([['execFile', 'docker', ['cp', '-', 'holder:/'], EXEC_OPTIONS(10_000)]]);
  });
});

/** Whether `pid` is gone, or a zombie its new parent has yet to reap: `ps` lists no live process by that pid. */
async function dead(pid: number): Promise<boolean> {
  const listed = await runner.run('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { timeoutMs: 10_000 });
  const stat = listed.stdout.trim();
  return stat === '' || stat.startsWith('Z');
}

/** The pid a shell wrote to `file`, waited for within 10 s: the shell says it before the step the test needs. */
async function pidIn(file: string): Promise<number> {
  const until = Date.now() + 10_000;
  for (;;) {
    const said = await readFile(file, 'utf8').catch(() => '');
    if (said.endsWith('\n')) return Number.parseInt(said, 10);
    if (Date.now() > until) throw new Error(`no pid in ${file} within 10 s`);
    await new Promise((settle) => setTimeout(settle, 20));
  }
}

/** Each SIGKILL the run sent to the group of `leader` (a negative pid), as `process.kill` was called. */
function groupKills(
  kill: { readonly mock: { readonly calls: readonly unknown[][] } },
  leader: number | undefined,
): unknown[][] {
  return kill.mock.calls.filter(([pid]) => leader !== undefined && pid === -leader);
}

describe('ExecCommandRunner.run, its two options (docs/plans/archive/model-builds.md R24, A26)', () => {
  it("exact environment: the command's environment is `env` and nothing of the daemon's", async () => {
    const before = process.env['B'];
    process.env['B'] = '2';
    try {
      expect(await runner.run('/usr/bin/env', [], { timeoutMs: 10_000, exactEnv: true, env: { A: '1' } })).toEqual({
        code: 0,
        stdout: 'A=1\n',
        stderr: '',
      });
      // Without it, the daemon's own environment is the command's too, beneath `env`.
      const inherited = await runner.run('/usr/bin/env', [], { timeoutMs: 10_000, env: { A: '1' } });
      expect(inherited.stdout.split('\n')).toEqual(expect.arrayContaining(['A=1', 'B=2']));
      expect(armed.real.map((r) => r.options.env)).toEqual([{ A: '1' }, { ...process.env, A: '1' }]);
    } finally {
      if (before === undefined) delete process.env['B'];
      else process.env['B'] = before;
    }
  });

  it('exact environment with no `env`: the command has an empty environment', async () => {
    expect(await runner.run('/usr/bin/env', [], { timeoutMs: 10_000, exactEnv: true })).toEqual({
      code: 0,
      stdout: '',
      stderr: '',
    });
  });

  it('group kill: at its bound the whole process group is sent SIGKILL, a background sleep of that group included', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-run-group-'));
    const said = join(dir, 'sleeper');
    try {
      // A shell that starts a sleep in the background, says its pid in a file, and waits for it: 60 s, bound 200 ms.
      const args = ['-c', `sleep 60 & echo $! > '${said}'; wait`];
      const error = await runner.run('/bin/sh', args, { timeoutMs: 200, killGroup: true }).catch((e: unknown) => e);
      expect(error).toEqual(new CommandTimedOut('/bin/sh', args, 200));
      const { options, child } = present(armed.spawned[0], 'the spawned shell');
      expect(armed.spawned).toHaveLength(1);
      expect(options).toEqual({ env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      const sleeper = Number.parseInt(await readFile(said, 'utf8'), 10);
      // No process of the shell's group is alive: each is gone, or a zombie its new parent has yet to reap.
      const live = await runner.run('/bin/ps', ['-A', '-o', 'pid=,pgid=,stat='], { timeoutMs: 10_000 });
      const ofGroup = live.stdout
        .split('\n')
        .map((line) => line.trim().split(/\s+/))
        .filter(([, pgid, stat]) => pgid === String(child.pid) && stat !== undefined && !stat.startsWith('Z'));
      expect(ofGroup).toEqual([]);
      expect(Number.isInteger(sleeper) && sleeper !== child.pid).toBe(true);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('group kill: a command that ends within its bound returns its exit, output and standard input as without it', async () => {
    expect(
      await runner.run('/bin/sh', ['-c', 'cat; echo err >&2; exit 4'], {
        timeoutMs: 10_000,
        killGroup: true,
        stdin: 'in\n',
      }),
    ).toEqual({ code: 4, stdout: 'in\n', stderr: 'err\n' });
    expect(armed.real).toEqual([]);
  });

  it("group kill: an abort sends the group SIGKILL, a background sleep of that group included, and rejects with the caller's reason", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-run-group-'));
    const said = join(dir, 'sleeper');
    try {
      const stop = new AbortController();
      const reason = new Error('the daemon is stopping');
      const running = runner.run('/bin/sh', ['-c', `sleep 60 & echo $! > '${said}'; wait`], {
        timeoutMs: 60_000,
        killGroup: true,
        signal: stop.signal,
      });
      const sleeper = await pidIn(said);
      stop.abort(reason);
      expect(await running.catch((e: unknown) => e)).toBe(reason);
      expect(await dead(sleeper)).toBe(true);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it('group kill: a leader that exits within its bound takes its group with it, a background sleep included', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-run-group-'));
    const said = join(dir, 'sleeper');
    const kill = vi.spyOn(process, 'kill');
    try {
      // The sleep holds the shell's stdout for 60 s; the shell exits 3 at once. Bound 30 s.
      const started = Date.now();
      const ran = await runner.run('/bin/sh', ['-c', `sleep 60 & echo $! > '${said}'; exit 3`], {
        timeoutMs: 30_000,
        killGroup: true,
      });
      expect(ran).toEqual({ code: 3, stdout: '', stderr: '' });
      expect(Date.now() - started).toBeLessThan(10_000);
      const { child } = present(armed.spawned[0], 'the spawned shell');
      expect(groupKills(kill, child.pid)).toEqual([[-present(child.pid, 'its pid'), 'SIGKILL']]);
      expect(await dead(Number.parseInt(await readFile(said, 'utf8'), 10))).toBe(true);
    } finally {
      kill.mockRestore();
      await rm(dir, { recursive: true });
    }
  });

  it('group kill: a leader gone before its bound is not signalled again there; a process that left its group cannot hold the run past it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-run-group-'));
    const said = join(dir, 'escaped');
    const realKill = process.kill.bind(process);
    const order: string[] = [];
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      order.push(`kill ${String(pid)}`);
      return realKill(pid, signal);
    });
    let escaped: number | undefined;
    try {
      // perl leaves the group (setsid), says its pid and holds the shell's stdout; the shell exits once perl has said
      // it, so the group perl left is empty when the leader goes. Bound 2 s.
      const program = `use POSIX; POSIX::setsid(); open(my $f, ">", "${said}"); print $f "$$\\n"; close($f); sleep 30`;
      const perl = `/usr/bin/perl -e '${program}' & while [ ! -s '${said}' ]; do sleep 0.02; done; exit 0`;
      const running = runner.run('/bin/sh', ['-c', perl], { timeoutMs: 2_000, killGroup: true });
      const { child } = present(armed.spawned[0], 'the spawned shell');
      child.once('exit', () => order.push('exit'));
      expect(await running.catch((e: unknown) => e)).toEqual(new CommandTimedOut('/bin/sh', ['-c', perl], 2_000));
      escaped = await pidIn(said);
      // One SIGKILL, to the group, as its leader's exit was seen: none at the bound, after it.
      expect(groupKills(kill, child.pid)).toEqual([[-present(child.pid, 'its pid'), 'SIGKILL']]);
      expect(
        order.filter((step) => step === 'exit' || step === `kill ${String(-present(child.pid, 'its pid'))}`),
      ).toEqual([`kill ${String(-present(child.pid, 'its pid'))}`, 'exit']);
    } finally {
      kill.mockRestore();
      // The test's own perl, by its pid: it left the group, so nothing of the run ends it.
      if (escaped !== undefined) process.kill(escaped, 'SIGKILL');
      await rm(dir, { recursive: true });
    }
  });

  it('group kill: a command killed by a signal it did not get from the run fails, naming the signal', async () => {
    await expect(runner.run('/bin/sh', ['-c', 'kill -9 $$'], { timeoutMs: 10_000, killGroup: true })).rejects.toEqual(
      new Error('/bin/sh -c kill -9 $$ was killed by SIGKILL'),
    );
  });

  it('group kill: more than 64 MiB on one output fails the run, the group sent SIGKILL once, a background sleep included', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-run-group-'));
    const said = join(dir, 'sleeper');
    const kill = vi.spyOn(process, 'kill');
    try {
      // Well past the bound, so many chunks come after it.
      const args = ['-c', `sleep 60 & echo $! > '${said}'; head -c 134217728 /dev/zero`];
      await expect(runner.run('/bin/sh', args, { timeoutMs: 60_000, killGroup: true })).rejects.toEqual(
        new Error('/bin/sh wrote more than 67108864 bytes to one output'),
      );
      const { child } = present(armed.spawned[0], 'the spawned shell');
      expect(groupKills(kill, child.pid)).toEqual([[-present(child.pid, 'its pid'), 'SIGKILL']]);
      expect(await dead(Number.parseInt(await readFile(said, 'utf8'), 10))).toBe(true);
    } finally {
      kill.mockRestore();
      await rm(dir, { recursive: true });
    }
  });

  it("group kill: a group left with only an unreaped zombie when its leader exits is no failure (macOS's EPERM)", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-run-group-'));
    const said = join(dir, 'parent');
    let parent: number | undefined;
    try {
      // perl forks a child that exits at once and is never waited for, a zombie in the shell's group; then perl leaves
      // the group (setsid) and says its pid. The shell exits once it has, its group holding the zombie alone.
      const program = `use POSIX; if (fork() == 0) { POSIX::_exit(0) } select(undef, undef, undef, 0.3); POSIX::setsid(); open(my $f, ">", "${said}"); print $f "$$\\n"; close($f); sleep 30`;
      const script = `/usr/bin/perl -e '${program}' >/dev/null 2>&1 & while [ ! -s '${said}' ]; do sleep 0.02; done; exit 0`;
      const ran = runner
        .run('/bin/sh', ['-c', script], { timeoutMs: 10_000, killGroup: true })
        .catch((e: unknown) => e);
      parent = await pidIn(said);
      expect(await ran).toEqual({ code: 0, stdout: '', stderr: '' });
    } finally {
      // The test's own perl, by its pid; its zombie child is reaped once it ends.
      if (parent !== undefined) process.kill(parent, 'SIGKILL');
      await rm(dir, { recursive: true });
    }
  });

  it('group kill: a missing binary is CommandNotFound', async () => {
    await expect(runner.run('asha-no-such-binary', [], { timeoutMs: 1_000, killGroup: true })).rejects.toEqual(
      new CommandNotFound('asha-no-such-binary'),
    );
  });
});
