// The thumbnail container's runner over the real command runner and a real child process (web plan
// cloud-connect-artifacts R30, R42; A18's runtime part; debt D274): a stand-in `docker`, a shell script on PATH, takes the
// place of the Docker client, so what the scripted-runner cases cannot show is run for real — the file on standard
// input past a pipe's capacity, standard output cut at the bound with the client ended, a client that hangs ended at
// its bound, a non-zero exit as data, a missing client — and `docker rm --force <name>` follows each. What the real
// Docker client and a real container do remains the studio probe's (D274).

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DockerThumbnailRunner } from '../../src/daemon/cloud/thumbnail-runner.js';
import { containerArgs } from '../../src/daemon/cloud/thumbnail.js';
import { CommandNotFound, ExecCommandRunner } from '../../src/daemon/process/index.js';
import { RecordingLogger } from '../helpers/fakes.js';

const SOCKET = 'unix:///colima/asha/docker.sock';
const NAME = 'asha-thumb-0123456789abcdef';
const TAG = `asha-image-thumbnailer:${'a'.repeat(64)}`;
const ARGS = containerArgs(TAG, NAME, 'png', 80);
/** Larger than a pipe holds, so the input and the output must both flow while the child runs. */
const INPUT_BYTES = 300_000;
const BOUND = 1_000;
const HANG_BOUND_MS = 1_000;
const TEST_MS = 20_000;

/** A stand-in for `docker`: records its socket and arguments, then behaves as `FAKE_DOCKER_MODE` says. */
const FAKE_DOCKER = `#!/bin/sh
printf '%s|%s\\n' "$DOCKER_HOST" "$*" >> "$FAKE_DOCKER_LOG"
if [ "$1" = rm ]; then exit 0; fi
case "$FAKE_DOCKER_MODE" in
  echo) cat ;;
  flood) cat > /dev/null; exec head -c 400000 /dev/zero ;;
  hang) cat > /dev/null; exec sleep 60 ;;
  fail) cat > /dev/null; echo refused >&2; exit 5 ;;
  *) echo "unknown mode $FAKE_DOCKER_MODE" >&2; exit 99 ;;
esac
`;

let dir: string;
let log: string;
let logger: RecordingLogger;
let runner: DockerThumbnailRunner;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'asha-fake-docker-'));
  log = join(dir, 'calls.log');
  await writeFile(log, '');
  await writeFile(join(dir, 'docker'), FAKE_DOCKER);
  await chmod(join(dir, 'docker'), 0o755);
  vi.stubEnv('PATH', `${dir}:${process.env['PATH'] ?? ''}`);
  vi.stubEnv('FAKE_DOCKER_LOG', log);
  logger = new RecordingLogger();
  runner = new DockerThumbnailRunner({
    runner: new ExecCommandRunner(),
    dockerSocket: () => SOCKET,
    logger,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

const calls = async (): Promise<string[]> =>
  (await readFile(log, 'utf8')).split('\n').filter((line) => line.length > 0);

const removal = `${SOCKET}|rm --force ${NAME}`;

describe('DockerThumbnailRunner over the real command runner (R30, R42; D274)', () => {
  it(
    'gives the child the whole file on standard input, past a pipe, and reads its output whole, then removes the container',
    async () => {
      vi.stubEnv('FAKE_DOCKER_MODE', 'echo');
      const input = Buffer.alloc(INPUT_BYTES, 0xa5);
      const ran = await runner.run(ARGS, input, INPUT_BYTES + 1, TEST_MS);
      expect(ran).toEqual({ kind: 'exited', code: 0, stdout: input, overflow: false });
      expect(await calls()).toEqual([`${SOCKET}|${ARGS.join(' ')}`, removal]);
      expect(logger.entries).toEqual([]);
    },
    TEST_MS,
  );

  it(
    'cuts standard output at the bound, ends the client there (137) and reports the overflow, then removes the container',
    async () => {
      vi.stubEnv('FAKE_DOCKER_MODE', 'flood');
      const ran = await runner.run(ARGS, Buffer.from('x'), BOUND, TEST_MS);
      expect(ran).toEqual({ kind: 'exited', code: 137, stdout: Buffer.alloc(BOUND), overflow: true });
      expect(await calls()).toEqual([`${SOCKET}|${ARGS.join(' ')}`, removal]);
    },
    TEST_MS,
  );

  it(
    'ends a client that hangs at its bound, reports a timeout, and removes the container',
    async () => {
      vi.stubEnv('FAKE_DOCKER_MODE', 'hang');
      const ran = await runner.run(ARGS, Buffer.from('x'), BOUND, HANG_BOUND_MS);
      expect(ran).toEqual({ kind: 'timeout' });
      expect(await calls()).toEqual([`${SOCKET}|${ARGS.join(' ')}`, removal]);
    },
    TEST_MS,
  );

  it(
    "returns a client's non-zero exit as data, with no output, and removes the container",
    async () => {
      vi.stubEnv('FAKE_DOCKER_MODE', 'fail');
      const ran = await runner.run(ARGS, Buffer.from('x'), BOUND, TEST_MS);
      expect(ran).toEqual({ kind: 'exited', code: 5, stdout: Buffer.alloc(0), overflow: false });
      expect(await calls()).toEqual([`${SOCKET}|${ARGS.join(' ')}`, removal]);
    },
    TEST_MS,
  );

  it(
    'throws CommandNotFound when there is no docker on PATH, and logs the removal it could not make',
    async () => {
      vi.stubEnv('PATH', await mkdtemp(join(dir, 'empty-')));
      await expect(runner.run(ARGS, Buffer.from('x'), BOUND, TEST_MS)).rejects.toThrow(CommandNotFound);
      expect(await calls()).toEqual([]);
      expect(logger.entries.map((e) => [e.level, e.event, e.fields['name']])).toEqual([
        ['error', 'cloud.thumbnail_remove_failed', NAME],
      ]);
    },
    TEST_MS,
  );
});
