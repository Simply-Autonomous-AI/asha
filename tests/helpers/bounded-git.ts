// The one way a test helper runs plain git: bounded, and with its standard input a file. PRINCIPLES §9 and §11 make
// every wait bounded and loud. On 2026-11-26 a whole unit-suite run hung 14 minutes in `git hash-object -w --stdin`,
// called by git-repos.ts's stageLinks through execFileSync with an input pipe and no timeout; two older orphaned
// workers (07:07 and 08:50 that day) showed the same stack: git in `read(0)`, never sent end-of-file, while its
// parent node sat in SyncProcessRunner's nested event loop, entered from an earlier child's ProcessWrap::OnExit.
// The bound makes any stall a failure that names the command; a regular file for stdin cannot lack an end.

import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** How long one helper git call may run before it is killed: generous for an init, a commit or a hash of a link. */
export const GIT_BOUND_MS = 30_000;

export interface RunGitOptions {
  /** The call's whole environment: nothing of the caller's is added. */
  readonly env: NodeJS.ProcessEnv;
  /** Standard input; given, it is written to a file and git reads that file, never a pipe. */
  readonly input?: string | Buffer;
  /** The bound in milliseconds (GIT_BOUND_MS by default); tests of the bound set it small. */
  readonly boundMs?: number;
  /** The most standard output kept, in bytes (Node's 1 MiB by default); a listing of the whole tree needs more. */
  readonly maxBufferBytes?: number;
}

/** Runs `git args` in `cwd`; returns standard output. A call past its bound is killed with SIGKILL and throws. */
export function runGit(cwd: string, args: readonly string[], options: RunGitOptions): string {
  const boundMs = options.boundMs ?? GIT_BOUND_MS;
  const scratch = options.input === undefined ? undefined : mkdtempSync(join(tmpdir(), 'asha-git-input-'));
  let stdin: number | undefined;
  try {
    if (scratch !== undefined && options.input !== undefined) {
      const file = join(scratch, 'stdin');
      writeFileSync(file, options.input);
      stdin = openSync(file, 'r');
    }
    return execFileSync('git', [...args], {
      cwd,
      env: options.env,
      encoding: 'utf8',
      stdio: [stdin ?? 'ignore', 'pipe', 'pipe'],
      timeout: boundMs,
      killSignal: 'SIGKILL',
      ...(options.maxBufferBytes === undefined ? {} : { maxBuffer: options.maxBufferBytes }),
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT')
      throw new Error(`git ${args.join(' ')} in ${cwd} ran past its ${String(boundMs)} ms bound and was killed`, {
        cause: error,
      });
    throw error;
  } finally {
    if (stdin !== undefined) closeSync(stdin);
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}
