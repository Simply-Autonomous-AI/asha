// The thumbnail container's runner (web plan cloud-connect-artifacts R42, debt D274): `docker run` against asha's own VM,
// the one file's bytes on standard input, standard output read to the bound the maker gives and no further, the
// docker client ended at the container's own bound, and the container removed by its name on every path, so that a
// decoder a crafted file hung is gone at 10 seconds and not when its client is. The arguments are the maker's
// (thumbnail.ts: R42's flags, the exact tag); this module adds nothing to them and starts nothing else.

import type { Logger } from '../log.js';
import { DOCKER_TIMEOUT_MS } from '../container-runtime/index.js';
import { CommandTimedOut, type CommandRunner } from '../process/index.js';
import type { ThumbnailRun, ThumbnailRunner } from './thumbnail.js';

/** The names the maker gives a thumbnail container: `asha-thumb-` and hexadecimal digits, nothing else. */
const NAME_PATTERN = /^asha-thumb-[0-9a-f]+$/;
/** How much of a failed removal's standard error is logged. */
const STDERR_LOGGED = 500;
/** What docker says of a container already gone, which `--rm` makes the usual case of a run that ended by itself. */
const ALREADY_GONE = /No such container/i;

export interface DockerThumbnailRunnerProps {
  readonly runner: CommandRunner;
  /** The Docker socket of asha's VM as `DOCKER_HOST` takes it; throws before the VM has been readied (DockerSocketUnknown). */
  readonly dockerSocket: () => string;
  readonly logger: Logger;
}

/** The container name in a `docker run` argument list, refused unless it is the maker's. */
function containerName(args: readonly string[]): string {
  const flag = args.indexOf('--name');
  const name = flag < 0 ? undefined : args[flag + 1];
  if (name === undefined || !NAME_PATTERN.test(name))
    throw new Error(`the thumbnail container must be named asha-thumb-<hex> with --name, not ${JSON.stringify(name)}`);
  return name;
}

/** One chunk: the whole file, as the container's standard input. */
async function* wholeInput(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  await Promise.resolve();
  yield bytes;
}

/** Runs the thumbnail container's `docker run` in asha's VM (the maker's ThumbnailRunner). */
export class DockerThumbnailRunner implements ThumbnailRunner {
  constructor(private readonly props: DockerThumbnailRunnerProps) {}

  async run(
    args: readonly string[],
    input: Uint8Array,
    maxStdoutBytes: number,
    timeoutMs: number,
  ): Promise<ThumbnailRun> {
    const name = containerName(args);
    const env = { DOCKER_HOST: this.props.dockerSocket() };
    const kept: Buffer[] = [];
    let size = 0;
    let overflow = false;
    try {
      const result = await this.props.runner.stream('docker', args, {
        timeoutMs,
        env,
        stdin: wholeInput(input),
        onStdout: (chunk) => {
          const room = maxStdoutBytes - size;
          if (chunk.length <= room) {
            kept.push(chunk);
            size += chunk.length;
            return Promise.resolve('more');
          }
          // The first byte over the bound: what fits is kept, the client is ended, and the maker reads an over-size result.
          kept.push(chunk.subarray(0, room));
          size += room;
          overflow = true;
          return Promise.resolve('stop');
        },
      });
      return { kind: 'exited', code: result.code, stdout: Buffer.concat(kept), overflow };
    } catch (error) {
      if (error instanceof CommandTimedOut) return { kind: 'timeout' };
      throw error;
    } finally {
      await this.remove(name, env);
    }
  }

  /** `docker rm --force`, which kills what still runs; a failure is logged and never replaces the run's own outcome. */
  private async remove(name: string, env: Readonly<Record<string, string>>): Promise<void> {
    try {
      const removed = await this.props.runner.stream('docker', ['rm', '--force', name], {
        timeoutMs: DOCKER_TIMEOUT_MS,
        env,
      });
      if (removed.code !== 0 && !ALREADY_GONE.test(removed.stderr))
        this.props.logger.error('cloud.thumbnail_remove_failed', {
          name,
          code: removed.code,
          stderr: removed.stderr.slice(0, STDERR_LOGGED),
          error: new Error(`docker rm --force ${name} exited ${String(removed.code)}`),
        });
    } catch (error) {
      this.props.logger.error('cloud.thumbnail_remove_failed', { name, error });
    }
  }
}
