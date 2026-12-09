// The thumbnail container's runner and its image (web plan cloud-connect-artifacts R30, R42; A3 and A18's runtime
// part; licence-agreement R11's gate; debt D274): what is run against asha's VM, how its input and output are bounded,
// that the container is removed on every path, and when the image's exact tag is given out and when it is not.

import { describe, expect, it } from 'vitest';

import {
  DOCKER_TIMEOUT_MS,
  DockerSocketUnknown,
  type EnsuredImage,
  type ImageSpec,
} from '../../src/daemon/container-runtime/index.js';
import { ThumbnailImage, type ThumbnailImageDeps } from '../../src/daemon/cloud/thumbnail-image.js';
import { DockerThumbnailRunner } from '../../src/daemon/cloud/thumbnail-runner.js';
import type { StagedImage } from '../../src/daemon/images/index.js';
import type { LogFields } from '../../src/daemon/log.js';
import {
  CommandTimedOut,
  type CommandRunner,
  type StreamOptions,
  type StreamResult,
} from '../../src/daemon/process/index.js';

/** `bytes` as the runner is given a file: a stream of chunks of at most `size` bytes. */
async function* chunks(bytes: Buffer, size = Math.max(1, bytes.length)): AsyncIterable<Uint8Array> {
  for (let at = 0; at < bytes.length; at += size) yield await Promise.resolve(bytes.subarray(at, at + size));
}
const SOCKET = 'unix:///colima/docker.sock';
const NAME = 'asha-thumb-0123456789abcdef';
const TAG = `asha-image-thumbnailer:${'d'.repeat(64)}`;
const ARGS = ['run', '--rm', '-i', '--name', NAME, '--network', 'none', TAG, 'png', '80'];

interface Logged {
  readonly level: string;
  readonly event: string;
  readonly fields: LogFields | undefined;
}

function logger(into: Logged[]) {
  return {
    info: (event: string, fields?: LogFields) => into.push({ level: 'info', event, fields }),
    warn: (event: string, fields?: LogFields) => into.push({ level: 'warn', event, fields }),
    error: (event: string, fields?: LogFields) => into.push({ level: 'error', event, fields }),
  };
}

interface Recorded {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs: number;
  readonly stdin: Buffer | undefined;
}

/** A command runner whose `stream` is scripted: it sees each call, with its standard input read whole. */
class ScriptedRunner implements CommandRunner {
  readonly calls: Recorded[] = [];

  constructor(private readonly script: (call: Recorded, options: StreamOptions) => Promise<StreamResult>) {}

  run(): never {
    throw new Error('the thumbnail runner uses stream only');
  }

  async stream(command: string, args: readonly string[], options: StreamOptions): Promise<StreamResult> {
    const chunks: Buffer[] = [];
    if (options.stdin !== undefined) for await (const chunk of options.stdin) chunks.push(Buffer.from(chunk));
    const call: Recorded = {
      command,
      args,
      env: options.env,
      timeoutMs: options.timeoutMs,
      stdin: options.stdin === undefined ? undefined : Buffer.concat(chunks),
    };
    this.calls.push(call);
    return this.script(call, options);
  }
}

const done = (code = 0, stderr = '', stopped = false): StreamResult => ({ code, stderr, stopped });

function runnerWorld(script: (call: Recorded, options: StreamOptions) => Promise<StreamResult>) {
  const commands = new ScriptedRunner(script);
  const logged: Logged[] = [];
  const runner = new DockerThumbnailRunner({ runner: commands, dockerSocket: () => SOCKET, logger: logger(logged) });
  return { commands, logged, runner };
}

const isRun = (call: Recorded): boolean => call.args[0] === 'run';
const REMOVE = ['rm', '--force', NAME];

describe('the runner (R42, A18): docker against asha’s own VM, the one file on standard input', () => {
  it('runs the arguments it is given with the VM’s socket, the file on standard input and the bound, then removes the container by its name', async () => {
    const { commands, runner, logged } = runnerWorld(async (call, options) => {
      if (isRun(call)) {
        await options.onStdout?.(Buffer.from('ab'));
        await options.onStdout?.(Buffer.from('cd'));
      }
      return done();
    });
    const run = await runner.run(ARGS, chunks(Buffer.from('picture-bytes')), 102_401, 10_000);
    expect(run).toEqual({ kind: 'exited', code: 0, stdout: Buffer.from('abcd'), overflow: false });
    expect(commands.calls).toEqual([
      {
        command: 'docker',
        args: ARGS,
        env: { DOCKER_HOST: SOCKET },
        timeoutMs: 10_000,
        stdin: Buffer.from('picture-bytes'),
      },
      { command: 'docker', args: REMOVE, env: { DOCKER_HOST: SOCKET }, timeoutMs: DOCKER_TIMEOUT_MS, stdin: undefined },
    ]);
    expect(logged).toEqual([]);
  });

  it('keeps exactly the bound of standard output, stops the client at the first byte over, and says so', async () => {
    const { runner, commands } = runnerWorld(async (call, options) => {
      if (!isRun(call)) return done(1, `Error response from daemon: No such container: ${NAME}\n`);
      expect(await options.onStdout?.(Buffer.alloc(60, 1))).toBe('more');
      expect(await options.onStdout?.(Buffer.alloc(60, 2))).toBe('stop');
      return done(137, '', true);
    });
    const run = await runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000);
    expect(run).toEqual({
      kind: 'exited',
      code: 137,
      stdout: Buffer.concat([Buffer.alloc(60, 1), Buffer.alloc(40, 2)]),
      overflow: true,
    });
    expect(commands.calls.at(-1)?.args).toEqual(REMOVE);
  });

  it('does not call exactly the bound an overflow: a result of exactly its size is whole', async () => {
    const { runner } = runnerWorld(async (call, options) => {
      if (isRun(call)) expect(await options.onStdout?.(Buffer.alloc(100, 7))).toBe('more');
      return done();
    });
    expect(await runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000)).toEqual({
      kind: 'exited',
      code: 0,
      stdout: Buffer.alloc(100, 7),
      overflow: false,
    });
  });

  it('answers a run past its bound as a timeout, and removes the container', async () => {
    const { runner, commands } = runnerWorld((call) =>
      isRun(call) ? Promise.reject(new CommandTimedOut('docker', call.args, 10_000)) : Promise.resolve(done()),
    );
    expect(await runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000)).toEqual({ kind: 'timeout' });
    expect(commands.calls.map((c) => c.args)).toEqual([ARGS, REMOVE]);
  });

  it('passes a failure of the docker call on, after removing the container', async () => {
    const { runner, commands } = runnerWorld((call) =>
      isRun(call) ? Promise.reject(new Error('docker is gone')) : Promise.resolve(done()),
    );
    await expect(runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000)).rejects.toThrow('docker is gone');
    expect(commands.calls.map((c) => c.args)).toEqual([ARGS, REMOVE]);
  });

  it('takes a container already gone at its removal as no failure, and logs any other', async () => {
    const gone = runnerWorld((call) =>
      Promise.resolve(isRun(call) ? done() : done(1, `Error response from daemon: No such container: ${NAME}\n`)),
    );
    await gone.runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000);
    expect(gone.logged).toEqual([]);

    const stuck = runnerWorld((call) =>
      Promise.resolve(isRun(call) ? done() : done(1, 'Error: conflict: removal in progress\n')),
    );
    expect(await stuck.runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000)).toEqual({
      kind: 'exited',
      code: 0,
      stdout: Buffer.alloc(0),
      overflow: false,
    });
    expect(stuck.logged).toEqual([
      {
        level: 'error',
        event: 'cloud.thumbnail_remove_failed',
        fields: {
          name: NAME,
          code: 1,
          stderr: 'Error: conflict: removal in progress\n',
          error: expect.any(Error) as unknown,
        },
      },
    ]);

    const thrown = runnerWorld((call) =>
      isRun(call)
        ? Promise.resolve(done())
        : Promise.reject(new CommandTimedOut('docker', call.args, DOCKER_TIMEOUT_MS)),
    );
    await thrown.runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000);
    expect(thrown.logged.map((l) => [l.level, l.event])).toEqual([['error', 'cloud.thumbnail_remove_failed']]);
  });

  it('refuses arguments that name no thumbnail container, starting nothing', async () => {
    const { runner, commands } = runnerWorld(() => Promise.resolve(done()));
    for (const args of [
      ['run', '--rm', TAG, 'png', '80'],
      ['run', '--name', 'agent-one', TAG],
      ['run', '--name', `${NAME}; rm -rf /`, TAG],
      ['run', '--name'],
    ]) {
      await expect(runner.run(args, chunks(Buffer.from('x')), 100, 10_000)).rejects.toThrow(
        /the thumbnail container must be named asha-thumb-/,
      );
    }
    expect(commands.calls).toEqual([]);
  });

  it('starts nothing while asha’s VM has not been readied in this daemon’s life', async () => {
    const commands = new ScriptedRunner(() => Promise.resolve(done()));
    const runner = new DockerThumbnailRunner({
      runner: commands,
      dockerSocket: () => {
        throw new DockerSocketUnknown();
      },
      logger: logger([]),
    });
    await expect(runner.run(ARGS, chunks(Buffer.from('x')), 100, 10_000)).rejects.toBeInstanceOf(DockerSocketUnknown);
    expect(commands.calls).toEqual([]);
  });
});

describe('the image (R42, licence-agreement R11): its exact tag, never built on a file’s time, never without the agreement', () => {
  const HEX = 'a'.repeat(64);
  const SPEC: ImageSpec = {
    repository: 'asha-image-thumbnailer',
    contextDir: '/staging/thumbnailer-1',
    sourceDigest: `sha256:${HEX}`,
    labels: {},
  };

  interface World {
    readonly image: ThumbnailImage;
    readonly logged: Logged[];
    readonly events: string[];
    agreed: boolean;
    vmKnown: boolean;
    present: boolean;
    now: number;
    /** Resolves the build in flight, or rejects it. */
    finishBuild: (error?: Error) => void;
    stageError: Error | undefined;
    /** When set, the inspection of the staged context rejects with it. */
    presentError: Error | undefined;
  }

  function world(): World {
    const logged: Logged[] = [];
    const events: string[] = [];
    const build: { finish: (error?: Error) => void } = {
      finish: () => {
        throw new Error('no build is in flight');
      },
    };
    const state = {
      agreed: true,
      vmKnown: true,
      present: false,
      now: 1_000,
      stageError: undefined as Error | undefined,
      presentError: undefined as Error | undefined,
    };
    const deps: ThumbnailImageDeps = {
      agreed: () => Promise.resolve(state.agreed),
      vmKnown: () => state.vmKnown,
      stage: (): Promise<StagedImage> => {
        events.push('stage');
        if (state.stageError !== undefined) return Promise.reject(state.stageError);
        return Promise.resolve({
          spec: SPEC,
          phasesMs: { sources: 0, digest: 0, materialize: 0 },
          agentPackages: { files: 0, bytes: 0 },
          cleanup: () => {
            events.push('cleanup');
            return Promise.resolve();
          },
        });
      },
      images: {
        imagePresent: (repository, digest) => {
          events.push(`present ${repository} ${digest}`);
          if (state.presentError !== undefined) return Promise.reject(state.presentError);
          return Promise.resolve(state.present);
        },
        ensureImage: (spec): Promise<EnsuredImage> => {
          events.push(`ensure ${spec.repository}`);
          return new Promise((resolve, reject) => {
            build.finish = (error) => {
              if (error === undefined) resolve({ tag: `${spec.repository}:${HEX}`, status: 'built', labels: {} });
              else reject(error);
            };
          });
        },
      },
      now: () => state.now,
      logger: logger(logged),
    };
    const w: World = {
      image: new ThumbnailImage(deps),
      logged,
      events,
      get agreed() {
        return state.agreed;
      },
      set agreed(value: boolean) {
        state.agreed = value;
      },
      get vmKnown() {
        return state.vmKnown;
      },
      set vmKnown(value: boolean) {
        state.vmKnown = value;
      },
      get present() {
        return state.present;
      },
      set present(value: boolean) {
        state.present = value;
      },
      get now() {
        return state.now;
      },
      set now(value: number) {
        state.now = value;
      },
      finishBuild: (error) => {
        build.finish(error);
      },
      get stageError() {
        return state.stageError;
      },
      set stageError(value: Error | undefined) {
        state.stageError = value;
      },
      get presentError() {
        return state.presentError;
      },
      set presentError(value: Error | undefined) {
        state.presentError = value;
      },
    };
    return w;
  }

  /** Lets the build's `finally` run. */
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  };

  it('is the exact digest tag of the image present, found by one inspect and remembered', async () => {
    const w = world();
    w.present = true;
    expect(await w.image.tag()).toBe(`asha-image-thumbnailer:${HEX}`);
    expect(await w.image.tag()).toBe(`asha-image-thumbnailer:${HEX}`);
    expect(w.events).toEqual(['stage', `present asha-image-thumbnailer sha256:${HEX}`, 'cleanup']);
    expect(w.logged).toEqual([]);
  });

  it('is none, with nothing staged, inspected or built, while the notice is not agreed, and again if it stops being agreed', async () => {
    const w = world();
    w.agreed = false;
    expect(await w.image.tag()).toBeNull();
    expect(w.events).toEqual([]);
    w.agreed = true;
    w.present = true;
    expect(await w.image.tag()).toBe(`asha-image-thumbnailer:${HEX}`);
    w.agreed = false;
    expect(await w.image.tag()).toBeNull();
    expect(w.logged).toEqual([
      { level: 'info', event: 'cloud.thumbnail_image', fields: { code: 'not_agreed' } },
      { level: 'info', event: 'cloud.thumbnail_image', fields: { code: 'not_agreed' } },
    ]);
  });

  it('is none, with nothing staged, while the VM has not been readied in this daemon’s life', async () => {
    const w = world();
    w.vmKnown = false;
    expect(await w.image.tag()).toBeNull();
    expect(w.events).toEqual([]);
    expect(w.logged).toEqual([{ level: 'info', event: 'cloud.thumbnail_image', fields: { code: 'vm_unknown' } }]);
  });

  it('builds a missing image once, in the background, answering none until it is there, and cleans the context after', async () => {
    const w = world();
    expect(await w.image.tag()).toBeNull();
    expect(await w.image.tag()).toBeNull();
    expect(w.events).toEqual([
      'stage',
      `present asha-image-thumbnailer sha256:${HEX}`,
      'ensure asha-image-thumbnailer',
    ]);
    w.finishBuild();
    await settle();
    expect(w.events.at(-1)).toBe('cleanup');
    expect(await w.image.tag()).toBe(`asha-image-thumbnailer:${HEX}`);
    expect(w.events.filter((e) => e === 'stage')).toHaveLength(1);
    expect(w.logged).toEqual([{ level: 'info', event: 'cloud.thumbnail_image', fields: { code: 'building' } }]);
  });

  it('stages once for files that ask at the same moment', async () => {
    const w = world();
    w.present = true;
    const tags = await Promise.all([w.image.tag(), w.image.tag(), w.image.tag()]);
    expect(tags).toEqual(new Array<string>(3).fill(`asha-image-thumbnailer:${HEX}`));
    expect(w.events.filter((e) => e === 'stage')).toHaveLength(1);
  });

  it('logs a failed build, answers none, and tries again only after ten minutes', async () => {
    const w = world();
    await w.image.tag();
    w.finishBuild(new Error('docker build failed'));
    await settle();
    expect(w.logged.map((l) => [l.level, l.event])).toEqual([
      ['info', 'cloud.thumbnail_image'],
      ['error', 'cloud.thumbnail_image_build_failed'],
    ]);
    w.now += 9 * 60_000;
    expect(await w.image.tag()).toBeNull();
    expect(w.events.filter((e) => e === 'stage')).toHaveLength(1);
    w.now += 61_000;
    expect(await w.image.tag()).toBeNull();
    expect(w.events.filter((e) => e === 'stage')).toHaveLength(2);
    expect(w.events.filter((e) => e.startsWith('ensure'))).toHaveLength(2);
  });

  it('logs a context that cannot be staged once and answers none, staging nothing again for ten minutes (the switches read it every 5 s)', async () => {
    const w = world();
    w.stageError = new Error('dist/ does not exist');
    expect(await w.image.tag()).toBeNull();
    w.now += 5_000;
    expect(await w.image.tag()).toBeNull();
    w.stageError = undefined;
    w.present = true;
    w.now = 1_000 + 599_999;
    expect(await w.image.tag()).toBeNull();
    expect(w.logged.map((l) => [l.level, l.event, l.fields?.['code']])).toEqual([
      ['error', 'cloud.thumbnail_image_stage_failed', undefined],
      ['info', 'cloud.thumbnail_image', 'stage_failed'],
    ]);
    expect(w.events.filter((e) => e === 'stage')).toHaveLength(1);
    w.now = 1_000 + 600_000;
    expect(await w.image.tag()).toBe(`asha-image-thumbnailer:${HEX}`);
    expect(w.events.filter((e) => e === 'stage')).toHaveLength(2);
  });

  it('logs a context that cannot be inspected once, cleans it, and stages or inspects nothing again for exactly ten minutes', async () => {
    const w = world();
    const error = new Error('docker image inspect: Cannot connect to the Docker daemon');
    w.presentError = error;
    expect(await w.image.tag()).toBeNull();
    const inspect = `present asha-image-thumbnailer sha256:${HEX}`;
    expect(w.events).toEqual(['stage', inspect, 'cleanup']);
    expect(w.logged).toEqual([{ level: 'error', event: 'cloud.thumbnail_image_stage_failed', fields: { error } }]);
    w.presentError = undefined;
    w.present = true;
    w.now = 1_000 + 5_000;
    expect(await w.image.tag()).toBeNull();
    w.now = 1_000 + 599_999;
    expect(await w.image.tag()).toBeNull();
    expect(w.events).toEqual(['stage', inspect, 'cleanup']);
    expect(w.logged).toEqual([
      { level: 'error', event: 'cloud.thumbnail_image_stage_failed', fields: { error } },
      { level: 'info', event: 'cloud.thumbnail_image', fields: { code: 'stage_failed' } },
    ]);
    w.now = 1_000 + 600_000;
    expect(await w.image.tag()).toBe(`asha-image-thumbnailer:${HEX}`);
    expect(w.events).toEqual(['stage', inspect, 'cleanup', 'stage', inspect, 'cleanup']);
    expect(w.logged).toHaveLength(2);
  });
});
