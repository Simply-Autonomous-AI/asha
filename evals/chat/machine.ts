/**
 * The machine the chat comparison runs on, as the studio gives it (docs/plans/chat.md 6.2): the real model store, the
 * real llama-server and the admission the daemon applies to a start, the tree's git state, the clock and the words the
 * person watching reads. The engine (run.ts) asks of it only what `Machine` names; this file is the one place where the
 * engine meets the machine, the same wiring as evals/routing/run.ts.
 *
 * Nothing here starts before the engine asks: the GPU lock the caller gives is the engine's first act, and the logger,
 * the model server and the admission are built at the first `serve`, so a run that finds the lock held has touched
 * nothing on the machine.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { homedir, totalmem } from 'node:os';
import { join } from 'node:path';

import { standaloneResources } from '../../src/daemon/compose.js';
import { Definitions, type ChatModelEntry } from '../../src/daemon/definitions/index.js';
import { JsonLinesLogger } from '../../src/daemon/log.js';
import { LlamaCppServer, realOrphanSweep, type ModelEndpoint } from '../../src/daemon/model-server/index.js';
import { HuggingFaceModelStore, volumeFreeBytes } from '../../src/daemon/model-store/index.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { SpawnProcessLauncher } from '../../src/daemon/process/launcher.js';
import { isAlive } from '../../src/daemon/process/pid-lock.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { llamaServerVersion, sha256 } from '../routing/record.js';
import type { Git, Machine } from './run.js';

const KIB = 1024;
const BYTES_PER_GIB = KIB * KIB * KIB;
const SHA256_HEX = 64;
const MODEL_STALL_MS = 60_000;
const READY_MS = 180_000;
/** The digest a clean tree has: nothing differs from its commit. */
export const CLEAN_DIFF = '0'.repeat(SHA256_HEX);
/** What the run writes under the tree itself: not a change of the tree the commit names. */
export const RESULTS_FOLDER = 'evals/chat/results';
const SKIP_RESULTS = `:(exclude)${RESULTS_FOLDER}`;
const NUL = '\u0000';

export interface RealProps {
  readonly root: string;
  /** Where the run keeps its logs and the llama-server key: a folder of its own, outside any other run's. */
  readonly workDir: string;
  /** The GPU lock, as `takeGpuLock` of the studio's helpers gives it. */
  readonly takeLock: () => Promise<() => Promise<void>>;
  readonly say: (line: string) => void;
  /** The environment the studio's models and home come from. */
  readonly env: NodeJS.ProcessEnv;
}

/** A git command's output at the tree's root, as it ran: a failure is the run's failure. */
function git(root: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: BYTES_PER_GIB,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** A digest of bytes, which are no text and are not read as any. */
const sha256Bytes = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/**
 * What an untracked path adds to the tree's digest: its bytes for a file; where it points for a link, which is never
 * followed (a folder, or nothing at all, may lie there); and only that it is there for a folder, which git lists for a
 * repository inside the tree and whose contents are that repository's own.
 */
function untrackedDigest(root: string, path: string): string {
  const full = join(root, path);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) return `${path}${NUL}link${NUL}${sha256(readlinkSync(full))}`;
  if (stat.isDirectory()) return `${path}${NUL}folder`;
  return `${path}${NUL}${sha256Bytes(readFileSync(full))}`;
}

/**
 * The tree's state: its commit, whether anything but the run's own results differs from it, and, when it does, the
 * digest of what differs: the diff against the commit and every untracked file's path and bytes, so two dirty trees are
 * the same tree only when they hold the same changes.
 */
export function gitOf(root: string): Git {
  const commit = git(root, ['rev-parse', 'HEAD']).trim();
  const status = git(root, ['status', '--porcelain', '--', '.', SKIP_RESULTS]);
  if (status === '') return { commit, dirty: false, diffSha256: CLEAN_DIFF };
  const diff = git(root, ['diff', 'HEAD', '--binary', '--', '.', SKIP_RESULTS]);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.', SKIP_RESULTS])
    .split(NUL)
    .filter((path) => path !== '')
    .map((path) => untrackedDigest(root, path));
  return { commit, dirty: true, diffSha256: sha256([diff, ...untracked].join(NUL)) };
}

/** What the first `serve` builds. */
interface Parts {
  readonly server: LlamaCppServer;
  readonly store: HuggingFaceModelStore;
  readonly stopResources: () => Promise<void>;
}

/** The machine of the studio run: real, and lazy about everything the lock has to come before. */
export class RealMachine implements Machine {
  readonly fetch: typeof fetch = globalThis.fetch;
  private readonly definitions: Definitions;
  private readonly runner = new ExecCommandRunner();
  private parts: Promise<Parts> | undefined;

  constructor(private readonly props: RealProps) {
    this.definitions = new Definitions(props.root);
  }

  takeLock(): Promise<() => Promise<void>> {
    return this.props.takeLock();
  }

  git(): Git {
    return gitOf(this.props.root);
  }

  llamaServer(): Promise<string> {
    return llamaServerVersion(this.runner);
  }

  memoryGiB(): number {
    return Math.round(totalmem() / BYTES_PER_GIB);
  }

  entry(model: string): Promise<ChatModelEntry> {
    return this.definitions.chatModel(model);
  }

  async serve(model: string): Promise<ModelEndpoint> {
    const { server, store } = await this.built();
    const entry = await this.definitions.chatModel(model);
    this.props.say(`${model}: ensuring the model, then the server`);
    return server.ensureServing(entry, await store.ensure(entry));
  }

  /**
   * Ends a model's turn: every server that serves is stopped and its exit seen, and the machine stays able to serve the
   * next model. It is not the model server's `stopAll`, which refuses every start from then on (the cleanup review's
   * R2-DESIGN-010) and so belongs to the end of the whole run, `close`: the engine stops after each model, and with
   * `stopAll` here the second model never started ("failed to start": leftover 36, found on the studio on 17 December).
   * `stopIdle` with nothing in use is that stop: it waits for a server still starting, takes each out of the served ones
   * before it signals it, and sets no flag.
   */
  async stop(): Promise<void> {
    if (this.parts === undefined) return;
    await (await this.parts).server.stopIdle(() => new Set<string>());
  }

  /**
   * Ends the machine for good, whatever ended the run: stops what the run started, the admission's scheduler with it,
   * and refuses every later start; nothing when nothing was started. The caller that made the machine calls it once, in
   * a `finally` after the engine returns or throws.
   */
  async close(): Promise<void> {
    if (this.parts === undefined) return;
    const { server, stopResources } = await this.parts;
    await server.stopAll();
    await stopResources();
  }

  now(): number {
    return Date.now();
  }

  isAlive(pid: number): boolean {
    return isAlive(pid);
  }

  say(line: string): void {
    this.props.say(line);
  }

  /** The store, the server and its admission, built once, at the first start of a model. */
  private built(): Promise<Parts> {
    this.parts ??= this.build();
    return this.parts;
  }

  private async build(): Promise<Parts> {
    const { env, workDir } = this.props;
    const home = env['ASHA_HOME'] || join(homedir(), '.simplyautonomous', 'harness');
    await mkdir(workDir, { recursive: true });
    const logger = new JsonLinesLogger({
      file: join(workDir, 'eval.jsonl'),
      echo: () => undefined,
      clock: () => new Date(),
    });
    const store = new HuggingFaceModelStore({
      modelsDir: env['ASHA_MODELS_DIR'] || join(homedir(), '.simplyautonomous', 'harness', 'models'),
      baseUrl: 'https://huggingface.co',
      fetch: globalThis.fetch,
      logger,
      stallTimeoutMs: MODEL_STALL_MS,
      pid: process.pid,
      isAlive,
      freeBytes: volumeFreeBytes,
      now: () => Date.now(),
      rateFile: join(home, 'model-fetch-rate.json'),
    });
    // As the daemon does: a fresh key per run in a 0600 file of its own, never on llama-server's command line.
    const server = new LlamaCppServer({
      runner: this.runner,
      launcher: new SpawnProcessLauncher(),
      logger,
      fetch: globalThis.fetch,
      logDir: workDir,
      readyTimeoutMs: READY_MS,
      keyFile: join(workDir, 'model-server.key'),
      writeKeyFile: writePrivateFile,
      orphans: realOrphanSweep,
      now: () => Date.now(),
    });
    // Admitted as the daemon admits a start (resource-scheduler R6): refused, naming the memory, when it does not fit.
    const resources = standaloneResources(this.runner, logger, home, {
      model: { evict: (model) => server.unloadNow(model) },
      environment: { evict: () => Promise.resolve(false) },
    });
    server.admitWith({ admit: (request) => resources.scheduler.admit(request), startedAtOf: resources.startedAtOf });
    return { server, store, stopResources: () => resources.scheduler.stop() };
  }
}
