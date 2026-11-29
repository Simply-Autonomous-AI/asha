// Warming asha's VM (docs/plans/archive/asha-vm.md R12, R15; A21's unit half): the base images tools/vm/warm.mts derives from
// the tree's Dockerfiles — every FROM line of the tree is in its list, seen to fail on a fixture tree given one more —
// its pulls, each through the VM's own socket and bounded, stopping at the first that fails; and ashaDockerHost, the
// one place a suite or a tool reads that socket.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ContainerRuntimeError } from '../../src/daemon/container-runtime/index.js';
import { CommandTimedOut } from '../../src/daemon/process/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { dockerfiles, fromImage, main, pinnedBases, warm, type PinnedBase } from '../../tools/vm/warm.mjs';
import { ashaDockerHost } from '../helpers/asha-vm.js';
import { FakeRunner, fail, ok } from '../helpers/fakes.js';
import { thrownBy } from '../helpers/thrown.js';

const ROOT = join(import.meta.dirname, '..', '..');
const SOCKET = 'unix:///Users/u/.colima/asha/docker.sock';
const NODE = `node:22-alpine@sha256:${'a'.repeat(64)}`;
const PYTHON = `python:3.14-slim-bookworm@sha256:${'b'.repeat(64)}`;
const DEBIAN = `debian:bookworm-slim@sha256:${'c'.repeat(64)}`;

/**
 * Every line of a Dockerfile under images/ or harness-images/ of `root` that begins FROM, read by this test's own
 * walk, each as its Dockerfile and the line trimmed.
 */
function fromLines(root: string): { readonly dockerfile: string; readonly line: string }[] {
  const found: { dockerfile: string; line: string }[] = [];
  const walk = (folder: string): void => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = `${folder}/${entry.name}`;
      if (entry.isDirectory()) walk(path);
      if (!entry.isFile() || entry.name !== 'Dockerfile') continue;
      for (const line of readFileSync(join(root, path), 'utf8').split('\n'))
        if (/^\s*from\s/i.test(line)) found.push({ dockerfile: path, line: line.trim() });
    }
  };
  walk('images');
  walk('harness-images');
  return found;
}

/**
 * The guard (R15): every FROM line of `root`'s walk whose image is not in `list` for that Dockerfile — each as
 * `<Dockerfile>: <line>`.
 */
function fromLinesNotListed(root: string, list: readonly PinnedBase[]): string[] {
  return fromLines(root)
    .filter(({ dockerfile, line }) => !list.some((base) => base.dockerfile === dockerfile && line.includes(base.ref)))
    .map(({ dockerfile, line }) => `${dockerfile}: ${line}`);
}

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fixture tree: `files` by path relative to it, with images/ and harness-images/ always there. */
function tree(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(tmpdir(), 'asha-vm-warm-'));
  made.push(root);
  mkdirSync(join(root, 'images'));
  mkdirSync(join(root, 'harness-images'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe('the base images the tool derives from the tree (R15)', () => {
  it("holds every FROM line of this repository's Dockerfiles, each pinned by digest", () => {
    const list = pinnedBases(ROOT);
    expect(fromLinesNotListed(ROOT, list)).toEqual([]);
    // Exactly one entry a FROM line of the walk, each `FROM <ref>`, and none more (R1-ASR-005); no ref but
    // name@sha256:<64 hex>; the Dockerfiles the tool finds are the walk's.
    const listed = list.map((base) => `${base.dockerfile}: FROM ${base.ref}`);
    const walked = fromLines(ROOT).map(({ dockerfile, line }) => `${dockerfile}: ${line}`);
    expect(listed.toSorted(byCodeUnit)).toEqual(walked.toSorted(byCodeUnit));
    expect(list.filter((base) => !/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(base.ref))).toEqual([]);
    expect(dockerfiles(ROOT)).toEqual(
      [...new Set(fromLines(ROOT).map(({ dockerfile }) => dockerfile))].sort(byCodeUnit),
    );
  });

  it('fails naming the Dockerfile when a FROM line is added to a tree and not to the list', () => {
    const root = tree({
      'images/one/Dockerfile': `FROM ${NODE}\nUSER node\n`,
      'harness-images/two/Dockerfile': `FROM ${PYTHON}\n`,
    });
    const list = pinnedBases(root);
    expect(list).toEqual([
      { dockerfile: 'harness-images/two/Dockerfile', ref: PYTHON },
      { dockerfile: 'images/one/Dockerfile', ref: NODE },
    ]);
    expect(fromLinesNotListed(root, list)).toEqual([]);

    // One more FROM line in a Dockerfile already there, and a new Dockerfile: the list derived before is short by both.
    writeFileSync(join(root, 'images/one/Dockerfile'), `FROM ${NODE}\nUSER node\nFROM ${DEBIAN}\n`);
    mkdirSync(join(root, 'images/three'));
    writeFileSync(join(root, 'images/three/Dockerfile'), `FROM ${DEBIAN}\n`);
    expect(fromLinesNotListed(root, list)).toEqual([
      `images/one/Dockerfile: FROM ${DEBIAN}`,
      `images/three/Dockerfile: FROM ${DEBIAN}`,
    ]);
    // Derived again, the list has them, and the guard passes.
    expect(fromLinesNotListed(root, pinnedBases(root))).toEqual([]);
  });

  it('finds a Dockerfile at any depth, reads FROM in either case and past a flag, and takes nothing else for one', () => {
    const root = tree({
      'images/a/Dockerfile': `# FROM a comment\n  from --platform=linux/arm64 ${NODE} AS build\nRUN echo FROM here\nFROM build\nFROM scratch\nFROM ${PYTHON}\n`,
      'images/a/deep/er/Dockerfile': `FROM ${DEBIAN}\n`,
      'images/a/Dockerfile.txt': 'FROM ignored:latest\n',
      'images/a/notes.md': 'FROM ignored:latest\n',
    });
    expect(dockerfiles(root)).toEqual(['images/a/Dockerfile', 'images/a/deep/er/Dockerfile']);
    expect(pinnedBases(root)).toEqual([
      { dockerfile: 'images/a/Dockerfile', ref: NODE },
      { dockerfile: 'images/a/Dockerfile', ref: PYTHON },
      { dockerfile: 'images/a/deep/er/Dockerfile', ref: DEBIAN },
    ]);
  });

  it.each([
    ['a tag alone', 'FROM node:22-alpine'],
    ['a short digest', 'FROM node@sha256:abc'],
    ['a stage named only later', 'FROM later'],
  ])('throws on a base that is %s, naming the Dockerfile and the line', (_, line) => {
    const root = tree({ 'harness-images/x/Dockerfile': `${line}\nFROM ${NODE} AS later\n` });
    const error = thrownBy(() => pinnedBases(root)) as Error;
    expect([error.constructor, error.message]).toEqual([
      Error,
      `harness-images/x/Dockerfile: "${line}" names a base that is not <name>@sha256:<digest>`,
    ]);
  });

  it('fromImage reads the image and the stage of a FROM line, and nothing of any other', () => {
    expect([
      fromImage('FROM a@sha256:1'),
      fromImage('from a AS b'),
      fromImage('FROM --platform=$BUILDPLATFORM a as b'),
      fromImage('RUN FROM'),
      fromImage('FROM'),
      fromImage(''),
    ]).toEqual([
      { image: 'a@sha256:1' },
      { image: 'a', stage: 'b' },
      { image: 'a', stage: 'b' },
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("warm: each base pulled once into asha's VM, through its socket (R15)", () => {
  const twoImages = () =>
    tree({
      'images/one/Dockerfile': `FROM ${NODE}\n`,
      'images/two/Dockerfile': `FROM ${NODE}\n`,
      'harness-images/three/Dockerfile': `FROM ${PYTHON}\n`,
    });
  const pull = (ref: string) => ({
    command: 'docker',
    args: ['pull', ref],
    options: { timeoutMs: 600_000, env: { DOCKER_HOST: SOCKET } },
  });

  it('pulls each distinct base once, in the tree order, bounded at 600,000 ms, and exits 0', async () => {
    const runner = new FakeRunner().on('docker pull', ok('Status: Downloaded'));
    const said: string[] = [];
    let asked = 0;
    const code = await warm({
      root: twoImages(),
      runner,
      dockerHost: () => {
        asked += 1;
        return Promise.resolve(SOCKET);
      },
      say: (line) => said.push(line),
    });

    expect({ code, asked, calls: runner.calls, said }).toEqual({
      code: 0,
      asked: 1,
      calls: [pull(PYTHON), pull(NODE)],
      said: [`✓ ${PYTHON}`, `✓ ${NODE}`, "2 base images are in asha's VM"],
    });
    // No call names a Docker context.
    expect(runner.lines().filter((line) => line.includes('--context'))).toEqual([]);
  });

  it('exits 1 naming the first base whose pull fails, with its output, and pulls nothing after it', async () => {
    const runner = new FakeRunner().on('docker pull', fail(1, 'Error response from daemon: manifest unknown'));
    const said: string[] = [];
    const code = await warm({
      root: twoImages(),
      runner,
      dockerHost: () => Promise.resolve(SOCKET),
      say: (line) => said.push(line),
    });

    expect({ code, calls: runner.calls, said }).toEqual({
      code: 1,
      calls: [pull(PYTHON)],
      said: [`✗ docker pull ${PYTHON} failed: exit 1: Error response from daemon: manifest unknown`],
    });
  });

  it('exits 1 naming a base whose pull passes its bound, after the ones before it', async () => {
    const runner = new FakeRunner().on('docker pull', ok(), new CommandTimedOut('docker', ['pull', NODE], 600_000));
    const said: string[] = [];
    const code = await warm({
      root: twoImages(),
      runner,
      dockerHost: () => Promise.resolve(SOCKET),
      say: (line) => said.push(line),
    });

    expect({ code, calls: runner.calls, said }).toEqual({
      code: 1,
      calls: [pull(PYTHON), pull(NODE)],
      said: [`✓ ${PYTHON}`, `✗ docker pull ${NODE} failed: docker pull ${NODE} did not finish within 600000 ms`],
    });
  });

  it("pulls nothing when the VM's socket cannot be read: the failure is the caller's", async () => {
    const runner = new FakeRunner();
    const unreadable = new Error('colima status --profile asha --json failed');
    await expect(
      warm({ root: twoImages(), runner, dockerHost: () => Promise.reject(unreadable), say: () => undefined }),
    ).rejects.toBe(unreadable);
    expect(runner.calls).toEqual([]);
  });
});

describe('main: the tool as it runs, on this repository and through the socket of asha’s VM (R15)', () => {
  const STATUS = { command: 'colima', args: ['status', '--profile', 'asha', '--json'], options: { timeoutMs: 30_000 } };

  it("reads the socket from colima's status of asha with the runner it is given, then pulls each base of this repository's Dockerfiles through it", async () => {
    const runner = new FakeRunner()
      .on('colima status', ok(JSON.stringify({ runtime: 'docker', docker_socket: SOCKET })))
      .on('docker pull', ok());
    const said: string[] = [];

    const code = await main(runner, (line) => said.push(line));

    // The root is this repository: the bases are the ones its own Dockerfiles pin, each once, in its order.
    const refs = [...new Set(pinnedBases(ROOT).map((base) => base.ref))];
    expect(refs.length).toBeGreaterThan(0);
    expect({ code, calls: runner.calls, said }).toEqual({
      code: 0,
      calls: [
        STATUS,
        ...refs.map((ref) => ({
          command: 'docker',
          args: ['pull', ref],
          options: { timeoutMs: 600_000, env: { DOCKER_HOST: SOCKET } },
        })),
      ],
      said: [...refs.map((ref) => `✓ ${ref}`), `${String(refs.length)} base images are in asha's VM`],
    });
  });

  it('pulls nothing and rejects with the status when the VM is not running', async () => {
    const runner = new FakeRunner().on('colima status', fail(1, 'colima [profile=asha] is not running'));
    const error = (await main(runner, () => undefined).catch((e: unknown) => e)) as Error;
    expect([error.constructor, error.message]).toEqual([
      Error,
      'colima status --profile asha --json failed (exit 1): \ncolima [profile=asha] is not running',
    ]);
    expect(runner.calls).toEqual([STATUS]);
  });
});

describe("ashaDockerHost: the socket of asha's VM, read from colima's status of it (R12)", () => {
  const STATUS_CALL = {
    command: 'colima',
    args: ['status', '--profile', 'asha', '--json'],
    options: { timeoutMs: 30_000 },
  };

  it('runs exactly colima status --profile asha --json, within 30,000 ms, and returns its docker_socket', async () => {
    const runner = new FakeRunner().on(
      'colima status',
      ok(JSON.stringify({ runtime: 'docker', docker_socket: SOCKET })),
    );
    await expect(ashaDockerHost(runner)).resolves.toBe(SOCKET);
    expect(runner.calls).toEqual([STATUS_CALL]);
  });

  it('throws with the status and its output when the VM is not running, and starts nothing', async () => {
    const runner = new FakeRunner().on(
      'colima status',
      fail(1, 'level=fatal msg="colima [profile=asha] is not running"'),
    );
    const error = (await ashaDockerHost(runner).catch((e: unknown) => e)) as Error;
    expect([error.constructor, error.message]).toEqual([
      Error,
      'colima status --profile asha --json failed (exit 1): \nlevel=fatal msg="colima [profile=asha] is not running"',
    ]);
    expect(runner.calls).toEqual([STATUS_CALL]);
  });

  it('throws on a status with no docker socket', async () => {
    const runner = new FakeRunner().on('colima status', ok('{"runtime":"containerd"}'));
    const error = (await ashaDockerHost(runner).catch((e: unknown) => e)) as Error;
    expect([error.constructor, error.message]).toEqual([
      ContainerRuntimeError,
      'colima status --json has no docker_socket (is the runtime docker?): {"runtime":"containerd"}',
    ]);
  });
});
