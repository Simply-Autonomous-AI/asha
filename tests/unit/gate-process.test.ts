// The gate runner's real child process and file read (docs/plans/archive/gate-modes.md R12), against short-lived real children:
// the exit code, the output, stdin, the process group, the R11 variable and the decisions of kill and readIfPresent.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StepSpawn } from '../../tools/gate/gate.mjs';
import { readIfPresent, spawnStep } from '../../tools/gate/process.mjs';
import { PROGRESS_VARIABLE } from '../../tools/gate/reporter.mjs';

const ROOT = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');

function node(script: string, progressPath: string | null = null): StepSpawn {
  return { file: process.execPath, args: ['-e', script], progressPath };
}

// Runs a step to its end and returns its exit code and the output it sent, in the order received.
async function runToEnd(spec: StepSpawn): Promise<{ code: number; output: string[] }> {
  const output: string[] = [];
  const proc = spawnStep(spec, (text) => output.push(text));
  return { code: await proc.done, output };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('spawnStep', () => {
  it('resolves 0 for a child that exits 0, with its stdout and stderr sent to onOutput', async () => {
    const { code, output } = await runToEnd(node('process.stdout.write("to-out"); process.stderr.write("to-err")'));
    expect(code).toBe(0);
    expect([...output].sort((a, b) => a.localeCompare(b))).toEqual(['to-err', 'to-out']);
  });

  it('resolves 3 for a child that exits 3', async () => {
    expect(await runToEnd(node('process.exit(3)'))).toEqual({ code: 3, output: [] });
  });

  it('runs the child in the repository root', async () => {
    expect(await runToEnd(node('process.stdout.write(process.cwd())'))).toEqual({ code: 0, output: [ROOT] });
  });

  it('gives the child no stdin: it reads end of file at once', async () => {
    const script = 'process.stdout.write("stdin:" + require("node:fs").readFileSync(0, "utf8").length)';
    expect(await runToEnd(node(script))).toEqual({ code: 0, output: ['stdin:0'] });
  });

  it('makes the child the leader of a process group of its own', async () => {
    const spec: StepSpawn = { file: '/bin/sh', args: ['-c', 'ps -o pid=,pgid= -p $$'], progressPath: null };
    const { code, output } = await runToEnd(spec);
    const [pid, pgid] = output.join('').trim().split(/\s+/);
    expect(code).toBe(0);
    expect(pgid).toBe(pid);
  });

  it('sets the R11 variable to the progress path when there is one', async () => {
    vi.stubEnv(PROGRESS_VARIABLE, 'inherited');
    const script = `process.stdout.write(String(process.env.${PROGRESS_VARIABLE}))`;
    expect(await runToEnd(node(script, '.gate/progress.json'))).toEqual({ code: 0, output: ['.gate/progress.json'] });
  });

  it('leaves the environment as it is when there is no progress path', async () => {
    vi.stubEnv(PROGRESS_VARIABLE, 'inherited');
    vi.stubEnv('ASHA_GATE_PROCESS_TEST', 'kept');
    const script = `process.stdout.write(process.env.${PROGRESS_VARIABLE} + "," + process.env.ASHA_GATE_PROCESS_TEST)`;
    expect(await runToEnd(node(script))).toEqual({ code: 0, output: ['inherited,kept'] });
  });

  it('resolves 127 with a message when the file cannot be started', async () => {
    const file = '/nonexistent/asha-gate-no-such-binary';
    const spec: StepSpawn = { file, args: [], progressPath: null };
    expect(await runToEnd(spec)).toEqual({
      code: 127,
      output: [`gate: could not start ${file}: spawn ${file} ENOENT\n`],
    });
  });

  it('resolves 1 for a child ended by a signal', async () => {
    expect(await runToEnd(node('process.kill(process.pid, "SIGKILL")'))).toEqual({ code: 1, output: [] });
  });

  it('kill signals the whole process group: the child and a grandchild both end', async () => {
    // The child starts a grandchild that prints its pid, then both wait; killing the group must end both.
    const script =
      'const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });' +
      'process.stdout.write("grandchild:" + c.pid); setInterval(() => {}, 1000);';
    const output: string[] = [];
    const proc = spawnStep(node(script), (text) => output.push(text));
    await vi.waitFor(() => {
      expect(output).toHaveLength(1);
    });
    const grandchild = Number((output[0] as string).replace('grandchild:', ''));
    proc.kill('SIGTERM');
    expect(await proc.done).toBe(1);
    // The group is gone with the child, so the grandchild ends too; signal 0 only probes that it exists.
    await vi.waitFor(() => {
      expect(() => process.kill(grandchild, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    });
  });

  it('kill on a group that is already gone sends the signal and throws nothing', async () => {
    const proc = spawnStep(node('0'), () => undefined);
    await proc.done;
    const kill = vi.spyOn(process, 'kill');
    expect(() => {
      proc.kill('SIGTERM');
    }).not.toThrow();
    expect(kill).toHaveBeenCalledTimes(1);
    const [target, signal] = kill.mock.calls[0] as [number, string];
    expect(target).toBeLessThan(0);
    expect(signal).toBe('SIGTERM');
  });

  it('kill sends nothing for a child that never started: there is no process group to signal', async () => {
    const spec: StepSpawn = { file: '/nonexistent/asha-gate-no-such-binary', args: [], progressPath: null };
    const proc = spawnStep(spec, () => undefined);
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    expect(() => {
      proc.kill('SIGTERM');
    }).not.toThrow();
    expect(kill).not.toHaveBeenCalled();
    expect(await proc.done).toBe(127);
  });

  it("kill takes EPERM as a group already gone: on macOS, a group left with only exited, unreaped processes (release-checks' shuffled run, 2026-11-03)", async () => {
    const output: string[] = [];
    const proc = spawnStep(node('process.stdout.write(String(process.pid))'), (text) => output.push(text));
    await proc.done;
    const pid = Number(output.join(''));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    expect(() => {
      proc.kill('SIGKILL');
    }).not.toThrow();
    expect(kill.mock.calls).toEqual([[-pid, 'SIGKILL']]);
  });

  it('kill rethrows an error that is neither ESRCH nor EPERM', async () => {
    const { promise: started, resolve: printed } = Promise.withResolvers<number>();
    const proc = spawnStep(node('setInterval(() => {}, 1000); process.stdout.write(String(process.pid))'), (text) => {
      printed(Number(text));
    });
    const pid = await started;
    const failure = Object.assign(new Error('invalid signal'), { code: 'EINVAL' });
    const kill = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
      throw failure;
    });
    try {
      expect(() => {
        proc.kill('SIGTERM');
      }).toThrow(failure);
      expect(kill.mock.calls).toEqual([[-pid, 'SIGTERM']]);
    } finally {
      // The child's group is ended for real whatever the assertions found, so a failing run leaves nothing running.
      kill.mockRestore();
      process.kill(-pid, 'SIGKILL');
    }
    expect(await proc.done).toBe(1);
  });
});

describe('readIfPresent', () => {
  const dirs: string[] = [];
  function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'asha-gate-process-'));
    dirs.push(dir);
    return dir;
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('returns the text of a file that exists', () => {
    const path = join(tmp(), 'f.txt');
    writeFileSync(path, 'héllo\n');
    expect(readIfPresent(path)).toBe('héllo\n');
  });

  it('returns null for a file that does not exist', () => {
    expect(readIfPresent(join(tmp(), 'missing.txt'))).toBeNull();
  });

  it('rethrows any other error: a directory is EISDIR', () => {
    expect(() => readIfPresent(tmp())).toThrow(expect.objectContaining({ code: 'EISDIR' }));
  });
});
