// Warms asha's own colima VM (docs/plans/archive/asha-vm.md R15): pulls into it every base image a Dockerfile under images/ or
// harness-images/ names in a `FROM <name>@sha256:<digest>` line, so the first image build there finds its base. A new
// VM holds no image, and no gate step pulls: this is run by hand, once on a machine, after its VM is created and
// before the first agent suite there, with the network.
//
//   node --experimental-transform-types --disable-warning=ExperimentalWarning \
//     --import ./tools/demos/register.mjs tools/vm/warm.mts
//
// (The plan's A21 writes `node --experimental-strip-types tools/vm/warm.mts`; the daemon's modules this imports use
// parameter properties, which strip-only mode refuses, so it runs as the repository's other tools that import them do.)
//
// Each pull is bounded at 600,000 ms and goes through the VM's own socket (DOCKER_HOST from `ashaDockerHost()`), never
// a Docker context's name. It exits non-zero naming the first base that fails, and pulls nothing after it.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ExecCommandRunner, type CommandRunner } from '../../src/daemon/process/index.js';
import { ashaDockerHost } from '../../tests/helpers/asha-vm.js';

/** Bound on one `docker pull` (R15). */
const PULL_TIMEOUT_MS = 600_000;
/** The folders whose Dockerfiles asha builds its images from. */
const IMAGE_FOLDERS = ['images', 'harness-images'] as const;

/** One `FROM` line's pinned base: the Dockerfile that names it, relative to the root, and `<name>@sha256:<digest>`. */
export interface PinnedBase {
  readonly dockerfile: string;
  readonly ref: string;
}

/** Every file named `Dockerfile` under `folder` of `root`, relative to `root`, in code-unit order. */
function dockerfilesUnder(root: string, folder: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) found.push(...dockerfilesUnder(root, path));
    else if (entry.name === 'Dockerfile') found.push(path);
  }
  return found;
}

/** Every Dockerfile under `images/` and `harness-images/` of `root`, relative to it. */
export function dockerfiles(root: string): string[] {
  return IMAGE_FOLDERS.flatMap((folder) => dockerfilesUnder(root, folder)).sort((a, b) => (a < b ? -1 : Number(a > b)));
}

/**
 * The image a `FROM` line builds on, undefined for a line that is not one: `FROM [--platform=<p>] <image> [AS <name>]`,
 * the instruction in either case.
 */
export function fromImage(line: string): { readonly image: string; readonly stage?: string } | undefined {
  const words = line.trim().split(/\s+/);
  if (words[0]?.toUpperCase() !== 'FROM') return undefined;
  const rest = words.slice(1).filter((word) => !word.startsWith('--'));
  const image = rest[0];
  if (image === undefined) return undefined;
  return rest[1]?.toUpperCase() === 'AS' && rest[2] !== undefined ? { image, stage: rest[2] } : { image };
}

/**
 * Every pinned base the tree's Dockerfiles name, a `FROM` line each, in the Dockerfiles' order. A `FROM` that names an
 * earlier stage of its own Dockerfile, or `scratch`, is no image to pull; any other that is not
 * `<name>@sha256:<64 hex>` throws, naming the Dockerfile and the line: a base pulled by tag is not the one the build
 * pins.
 */
export function pinnedBases(root: string): PinnedBase[] {
  const bases: PinnedBase[] = [];
  for (const dockerfile of dockerfiles(root)) {
    const stages = new Set<string>();
    for (const line of readFileSync(join(root, dockerfile), 'utf8').split('\n')) {
      const from = fromImage(line);
      if (from === undefined) continue;
      if (from.stage !== undefined) stages.add(from.stage);
      if (from.image === 'scratch' || stages.has(from.image)) continue;
      if (!/^[^\s@]+@sha256:[0-9a-f]{64}$/.test(from.image))
        throw new Error(`${dockerfile}: "${line.trim()}" names a base that is not <name>@sha256:<digest>`);
      bases.push({ dockerfile, ref: from.image });
    }
  }
  return bases;
}

/** What `warm` runs with: the tree, the runner, where asha's VM's socket is read from, and where its lines go. */
export interface WarmProps {
  readonly root: string;
  readonly runner: Pick<CommandRunner, 'run'>;
  readonly dockerHost: () => Promise<string>;
  readonly say: (line: string) => void;
}

/**
 * Pulls each pinned base once, in the tree's order, into the VM whose socket `dockerHost` gives; resolves with the
 * exit code: 0 when every pull exited 0, 1 at the first that fails or passes its bound, which is named with its
 * output, and nothing is pulled after it.
 */
export async function warm(props: WarmProps): Promise<number> {
  const refs = [...new Set(pinnedBases(props.root).map((base) => base.ref))];
  const dockerHost = await props.dockerHost();
  for (const ref of refs) {
    let failure: string | undefined;
    try {
      const result = await props.runner.run('docker', ['pull', ref], {
        timeoutMs: PULL_TIMEOUT_MS,
        env: { DOCKER_HOST: dockerHost },
      });
      if (result.code !== 0)
        failure = `exit ${String(result.code)}: ${[result.stdout, result.stderr].join('\n').trim()}`;
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (failure !== undefined) {
      props.say(`✗ docker pull ${ref} failed: ${failure}`);
      return 1;
    }
    props.say(`✓ ${ref}`);
  }
  props.say(`${String(refs.length)} base images are in asha's VM`);
  return 0;
}

/**
 * The tool as it runs: this repository's tree (the root two folders above this file), each pull through the socket
 * `ashaDockerHost` reads from colima's status of asha's VM with the same runner. Resolves with the exit code.
 */
export function main(runner: Pick<CommandRunner, 'run'>, say: (line: string) => void): Promise<number> {
  return warm({
    root: join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
    runner,
    dockerHost: () => ashaDockerHost(runner),
    say,
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(new ExecCommandRunner(), (line) => process.stdout.write(`${line}\n`));
}
