// The container runtime of a test whose agents are real programs (docs/plans/chat.md, step 12a): FakeRuntime's every
// bookkeeping and hook, and for each agent container started, a `node` child process running that image's compiled agent
// (tests/helpers/agent-process-build.ts) against the daemon over HTTP, as a container would. What a container's own
// `/workspace` is, the child has in a folder of its own, restored into it from the daemon's saved state before it starts
// and copied out of it when the daemon asks (a checkpoint, a stop), as `docker cp` does, and refused once the container has
// exited, as a `--rm` container's is; a stop is the child's SIGTERM, or its SIGKILL for a kill, and the container's exit is
// the child's. Nothing here is a model or Docker.
//
// The folder every container's files are in is the test's own and is removed by `remove()`, which first kills every child
// still alive and waits for each to be gone, so a failing test leaves no process behind.

import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import type { ContainerSpec } from '../../src/daemon/container-runtime/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { TAR_BLOCK, tarDirectory, tarFile } from '../../src/shared/tar-write.js';
import type { BuiltAgents } from './agent-process-build.js';
import { FakeRuntime } from './daemon-fakes.js';

/** How an agent's `/workspace` is named to the child: the image reads it (images/suite-app-counter/src/counter.ts). */
const WORKSPACE_VARIABLE = 'SUITE_APP_WORKSPACE';

/** The exit codes a container's runtime reports for the signals that end a process: 128 plus the signal's number. */
const EXIT_AFTER_SIGTERM = 143;
const EXIT_AFTER_SIGKILL = 137;
const SIGNAL_EXIT = { SIGTERM: EXIT_AFTER_SIGTERM, SIGKILL: EXIT_AFTER_SIGKILL } as const;
/** How long a child may take to exit once it is sent a signal, before the test fails naming it. */
const EXIT_BOUND_MS = 20_000;
/** A header's own fields of a ustar archive: its name at 0, its size at 124 (octal), its type at 156, its prefix at 345. */
const NAME_AT = 0;
const NAME_LENGTH = 100;
const SIZE_AT = 124;
const SIZE_LENGTH = 12;
const TYPE_AT = 156;
const PREFIX_AT = 345;
const PREFIX_LENGTH = 155;
/** A tar archive ends with two empty blocks. */
const END_BLOCKS = 2;

/** One container's program. */
interface Run {
  readonly name: string;
  readonly child: ChildProcess;
  /** Resolves with the exit code once the child is gone. */
  readonly gone: Promise<number>;
  readonly folder: string;
  /** The child's `/workspace`. */
  readonly workspace: string;
}

function field(header: Buffer, at: number, length: number): string {
  const text = header.subarray(at, at + length).toString('utf8');
  const nul = text.indexOf('\0');
  return nul === -1 ? text : text.slice(0, nul);
}

/** Extracts a ustar archive of plain files and directories, as the daemon restores them, into `folder`. */
function extractTar(archive: Buffer, folder: string, at = 0): void {
  if (at + TAR_BLOCK > archive.length) return;
  const header = archive.subarray(at, at + TAR_BLOCK);
  if (header.every((byte) => byte === 0)) return;
  const prefix = field(header, PREFIX_AT, PREFIX_LENGTH);
  const name = (prefix === '' ? '' : `${prefix}/`) + field(header, NAME_AT, NAME_LENGTH);
  const size = Number.parseInt(field(header, SIZE_AT, SIZE_LENGTH).trim() || '0', 8);
  const type = field(header, TYPE_AT, 1);
  const target = join(folder, name);
  if (type === '5') mkdirSync(target, { recursive: true });
  else if (type === '0' || type === '') {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, archive.subarray(at + TAR_BLOCK, at + TAR_BLOCK + size));
  } else throw new Error(`extractTar: entry ${name} is of type ${type}, which a restore of /workspace has none of`);
  extractTar(archive, folder, at + TAR_BLOCK + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK);
}

/** A directory as `docker cp <container>:<root> -` gives it: its entry, then each file and folder below it. */
function tarOfFolder(root: string, folder: string): Buffer {
  const parts: Buffer[] = [tarDirectory(root, 1)];
  const walk = (dir: string): void => {
    readdirSync(dir)
      .toSorted(byCodeUnit)
      .forEach((entry) => {
        const path = join(dir, entry);
        const name = `${root}/${relative(folder, path)}`;
        try {
          if (statSync(path).isDirectory()) {
            parts.push(tarDirectory(name, 1));
            walk(path);
          } else parts.push(tarFile(name, readFileSync(path), 1));
        } catch (error) {
          // An agent writes a file beside its place and renames it into place (R52), so a name listed a moment ago may be
          // gone, renamed over its place: the copy has the place's file, which that rename made whole. Anything else is loud.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      });
  };
  walk(folder);
  parts.push(Buffer.alloc(END_BLOCKS * TAR_BLOCK));
  return Buffer.concat(parts);
}

// An agent container's image as the daemon names it, `asha-image-<name>:<64 hex>`: accepts
// "asha-image-suite-app-counter:" followed by 64 hex digits; rejects "suite-app-counter" and a tag of 63 digits.
// Tester: https://regex101.com/?flavor=javascript&regex=%5Easha-image-(.%2B)%3A%5B0-9a-f%5D%7B64%7D%24&testString=asha-image-suite-app-counter%3A0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
const IMAGE_REFERENCE = /^asha-image-(.+):[0-9a-f]{64}$/;

// A character a folder's name is not to hold: accepts "/" and " "; rejects "a", "7", "." and "-".
// Tester: https://regex101.com/?flavor=javascript&regex=%5B%5EA-Za-z0-9_.-%5D&testString=app-counter%2Fx
const NOT_A_FILE_NAME_CHARACTER = /[^A-Za-z0-9_.-]/g;

function imageNameOf(image: string): string {
  const match = IMAGE_REFERENCE.exec(image);
  return present(match?.[1], `the image name of ${image}`);
}

/**
 * Where a container's program starts, when it is not the image's compiled `main.js`: given the image's name, the
 * container's own folder and its `/workspace`, the file `node` runs (written by the caller, in that folder when it is
 * the container's own). Chat's world gives one that calls the image's `runChat({ workspace })` (R172, R175).
 */
export type ChildEntry = (run: {
  readonly image: string;
  readonly folder: string;
  readonly workspace: string;
}) => string;

export class ChildProcessRuntime extends FakeRuntime {
  /** Every program started, by container name: a name started again (a relaunch) is the newest. */
  readonly runs = new Map<string, Run>();
  /** Every program ever started, in order, and so every one a test must find gone. */
  readonly everStarted: Run[] = [];
  private readonly agents: BuiltAgents;
  private readonly folder: string;
  private readonly entry: ChildEntry | undefined;
  private started = 0;

  private constructor(agents: BuiltAgents, folder: string, entry: ChildEntry | undefined) {
    super('127.0.0.1');
    this.agents = agents;
    this.folder = folder;
    this.entry = entry;
    this.onStart = (spec) => {
      this.spawnFor(spec);
    };
    this.onStop = async (name, mode) => {
      await this.signal(name, mode === 'drain' ? 'SIGTERM' : 'SIGKILL');
    };
  }

  /** A runtime whose programs are `agents`' compiled agents, or what `options.entry` names for each. */
  static async make(agents: BuiltAgents, options: { readonly entry?: ChildEntry } = {}): Promise<ChildProcessRuntime> {
    return new ChildProcessRuntime(agents, await mkdtemp(join(tmpdir(), 'asha-containers-')), options.entry);
  }

  /** The names of the containers the daemon started, in order, each once. */
  get names(): string[] {
    return [...new Set(this.everStarted.map((run) => run.name))];
  }

  /** Sends `signal` to the container's program and waits for it to be gone, bounded. */
  async signal(name: string, signal: 'SIGTERM' | 'SIGKILL'): Promise<number> {
    const run = this.runs.get(name);
    if (run === undefined) return SIGNAL_EXIT[signal];
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill(signal);
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, EXIT_BOUND_MS);
    });
    try {
      const outcome = await Promise.race([run.gone, bound]);
      if (outcome === 'timeout')
        throw new Error(
          `ChildProcessRuntime: ${name} (pid ${String(run.child.pid)}) was not gone ${String(EXIT_BOUND_MS)} ms after ${signal}`,
        );
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether the container's program is still running. */
  alive(name: string): boolean {
    const run = this.runs.get(name);
    return run !== undefined && run.child.exitCode === null && run.child.signalCode === null;
  }

  /**
   * Called once a copy's last chunk has been given to the daemon, and before the copy is answered: lets a test end the
   * container at that moment, the copy being complete (a checkpoint whose container dies as it finishes).
   */
  afterCopy: (name: string, path: string) => Promise<void> = () => Promise.resolve();

  override async copyOut(
    name: string,
    path: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): ReturnType<FakeRuntime['copyOut']> {
    const run = this.runs.get(name);
    const gone = (): boolean => run !== undefined && (run.child.exitCode !== null || run.child.signalCode !== null);
    // A container is run with `--rm` and is removed as it exits (ColimaRuntime.start): its directories go with it, and
    // `docker cp` of it is refused, so a state that was not copied out before the exit is lost.
    const refused = {
      ok: false,
      detail: `docker cp ${name}:${path} - exited 1: Error response from daemon: No such container: ${name}`,
    } as const;
    if (gone()) {
      this.calls.push(`copyOut ${name} ${path}`);
      return refused;
    }
    // The workspace as it is now, made into the tar the fake serves a held container's directory from.
    if (run !== undefined && path === '/workspace')
      this.contents.get(name)?.set(path, tarOfFolder('workspace', run.workspace));
    // A container that exits while its copy is held or going is a copy that fails, as `docker cp` of a container that is
    // being removed does: no chunk is given to the daemon once the program is gone.
    const cut = { done: false };
    const outcome = await super.copyOut(
      name,
      path,
      (chunk) => {
        if (!gone()) return onChunk(chunk);
        cut.done = true;
        return Promise.resolve('stop');
      },
      signal,
      timeoutMs,
    );
    if (cut.done) return refused;
    if (outcome.ok) await this.afterCopy(name, path);
    return outcome;
  }

  /** Kills every program still alive, waits for each to be gone, and removes the folder. */
  async remove(): Promise<void> {
    this.everStarted.forEach((run) => {
      if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGKILL');
    });
    await Promise.all(this.everStarted.map((run) => run.gone));
    await rm(this.folder, { recursive: true, force: true });
  }

  /** The program of a container just started, its `/workspace` restored first. */
  private spawnFor(spec: ContainerSpec): void {
    this.started += 1;
    const folder = join(this.folder, `${String(this.started)}-${spec.name.replaceAll(NOT_A_FILE_NAME_CHARACTER, '_')}`);
    const workspace = join(folder, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const restored = this.contents.get(spec.name)?.get('/workspace');
    if (restored !== undefined) extractTar(restored, folder);
    mkdirSync(dirname(spec.logFile), { recursive: true });
    const log = openSync(spec.logFile, 'a');
    const image = imageNameOf(spec.image);
    const main = this.entry === undefined ? this.agents.main(image) : this.entry({ image, folder, workspace });
    const child = spawn(process.execPath, [main], {
      cwd: folder,
      env: { ...spec.env, [WORKSPACE_VARIABLE]: workspace },
      stdio: ['ignore', log, log],
    });
    closeSync(log);
    const gone = new Promise<number>((resolve) => {
      child.once('error', (error) => {
        this.lose(spec.name, error);
        resolve(1);
      });
      child.once('exit', (code, signal) => {
        // A container's exit is a code; one a signal ended is 128 plus its number. Only the two this runtime sends are
        // known: a program that a SIGSEGV or an out-of-memory kill ended is not told as a kill, but lost, loudly.
        if (code === null && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
          this.lose(
            spec.name,
            new Error(`the program of ${spec.name} was ended by ${String(signal)}, which no test sent`),
          );
          resolve(1);
          return;
        }
        const exit = code ?? SIGNAL_EXIT[signal === 'SIGTERM' ? 'SIGTERM' : 'SIGKILL'];
        this.exit(spec.name, exit);
        resolve(exit);
      });
    });
    const run: Run = { name: spec.name, child, gone, folder, workspace };
    this.runs.set(spec.name, run);
    this.everStarted.push(run);
  }
}
