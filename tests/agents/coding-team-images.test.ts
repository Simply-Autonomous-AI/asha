// The coding team's two images, built (docs/plans/archive/coding-team.md R11, A11's built-image half): each staged as the
// daemon stages it (stageAgentImage, the 31 vendored Alpine files checked against their pins in the home's vendor
// cache, compose.ts's downloader) and built in asha's own VM by ColimaRuntime.ensureImage, to the tag a launch would
// run. Then, in a container of each with no network: the six tools of Q8 answer with their pinned versions, each
// image's folders are the build notes' list by `stat -c '%u:%g %a'`, and a new volume mounted at the director's /repo
// takes uid 1001's owner (Q11). Both images also answer each program the harness's unit suite needs (debt D277), by
// the version its pin names, one of them as uid 1001. No daemon and no model: the runtime is composed here as
// images.test.ts composes it, for a home id no daemon has, and reclaimed at the end; the images are left, being exactly
// what a launch builds.

import { randomBytes } from 'node:crypto';
import { execFile, type ExecFileException } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ColimaRuntime } from '../../src/daemon/container-runtime/index.js';
import { ASHA_VM_PROFILE, VM_SIZE_SETS } from '../../src/daemon/container-runtime/vm.js';
import { removeStagedTree, StagedContexts, stageAgentImage } from '../../src/daemon/images/index.js';
import { VENDOR_FILE_MAX_BYTES, fetchDownloader } from '../../src/daemon/images/vendor.js';
import { JsonLinesLogger } from '../../src/daemon/log.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { SpawnInteractiveLauncher, SpawnProcessLauncher } from '../../src/daemon/process/launcher.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { parseImageManifest } from '../../src/shared/tools.js';
import { ashaDockerHost } from '../helpers/asha-vm.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const IMAGES = ['coding-team-director', 'coding-team-member'] as const;
type TeamImage = (typeof IMAGES)[number];

/** Each docker call's bound: a container's few commands, or a volume's create or removal. */
const DOCKER_MS = 120_000;
/** A whole image's staging and build, the vendored files downloaded on a cold cache. */
const BUILD_MS = 1_200_000;

let dir: string;
let runtime: ColimaRuntime;
let dockerHost: string;
const tags = new Map<TeamImage, string>();
const volume = `asha-coding-team-images-${randomBytes(4).toString('hex')}`;

function execCode(error: ExecFileException | null): number {
  if (error === null) return 0;
  return typeof error.code === 'number' ? error.code : -1;
}

/** One docker call in asha's VM: its exit code, stdout and stderr. */
function docker(args: readonly string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) =>
    execFile(
      'docker',
      [...args],
      { env: { ...process.env, DOCKER_HOST: dockerHost }, timeout: DOCKER_MS },
      (error, stdout, stderr) => {
        resolve({ code: execCode(error), out: stdout, err: stderr });
      },
    ),
  );
}

/** `script` run by /bin/sh in a fresh container of `image`, with no network, as `user` (root); `mounts` as `-v` values. */
async function inImage(
  image: TeamImage,
  script: string,
  mounts: readonly string[] = [],
  user = '0:0',
): Promise<string> {
  const tag = tags.get(image);
  if (tag === undefined) throw new Error(`${image} was not built`);
  const ran = await docker([
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    user,
    ...mounts.flatMap((m) => ['-v', m]),
    '--entrypoint',
    '/bin/sh',
    tag,
    '-c',
    script,
  ]);
  if (ran.code !== 0) throw new Error(`${image}: \`${script}\` exited ${String(ran.code)}: ${ran.err}`);
  return ran.out;
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'asha-agents-coding-team-images-'));
  runtime = new ColimaRuntime({
    runner: new ExecCommandRunner(),
    launcher: new SpawnProcessLauncher(),
    interactive: new SpawnInteractiveLauncher(),
    logger: new JsonLinesLogger({ file: join(dir, 'runtime.jsonl'), echo: () => undefined, clock: () => new Date() }),
    profile: ASHA_VM_PROFILE,
    machine: () => ({ memoryGiB: Math.floor(totalmem() / 2 ** 30), cpus: cpus().length }),
    sizeSets: VM_SIZE_SETS,
    homeId: randomBytes(4).toString('hex'),
    clock: () => new Date(),
  });
  // Resolves the docker socket; the port is one nothing listens on, since no agent container is started.
  await runtime.ensureReady(9);
  dockerHost = await ashaDockerHost(new ExecCommandRunner());
  const vendor = {
    cacheDir: join(harnessPaths(process.env).home, 'vendor'),
    architecture: process.arch,
    download: fetchDownloader({ fetch: globalThis.fetch, stallTimeoutMs: 60_000, maxBytes: VENDOR_FILE_MAX_BYTES }),
  };
  const contexts = new StagedContexts();
  for (const name of IMAGES) {
    const imageDir = join(ROOT, 'images', name);
    const manifestFile = join(imageDir, 'image.json');
    const manifest = parseImageManifest(JSON.parse(await readFile(manifestFile, 'utf8')) as unknown, manifestFile);
    const staged = await stageAgentImage({
      root: ROOT,
      image: { name, dir: imageDir, repository: `asha-image-${name}`, manifest },
      stagingParent: dir,
      contexts,
      vendor,
    });
    try {
      tags.set(name, (await runtime.ensureImage(staged.spec)).tag);
    } finally {
      await staged.cleanup();
    }
  }
}, BUILD_MS);

afterAll(async () => {
  const removed = await docker(['volume', 'rm', '--force', volume]);
  await runtime.reclaim();
  // The staged contexts are immutable (debt D322): removed as the daemon removes one.
  await removeStagedTree(dir);
  expect([removed.code, removed.err]).toEqual([0, '']);
});

/**
 * What the harness's unit suite runs in the member image (debt D277; `missingPrograms()` of tests/helpers/host-platform.ts
 * names each program a machine lacks): a program, the command that makes it answer, and its answer whole.
 */
const UNIT_SUITE_PROGRAMS: readonly (readonly [string, string, RegExp])[] = [
  [
    'python3 with numpy and Pillow',
    "python3 -c 'import numpy, PIL; print(numpy.__version__, PIL.__version__)'",
    /^2\.4\.6 12\.2\.0\n$/,
  ],
  ['gitleaks', 'gitleaks version', /^8\.30\.1\n$/],
  ['dash, and the /bin/dash the process watch runs', 'dash -c true && /bin/dash -c "echo dash"', /^dash\n$/],
  ['zsh', 'zsh --version', /^zsh 5\.9 /],
  ['curl', 'curl --version | head -n 1', /^curl 8\.23\.0 /],
  ['jq', 'jq --version', /^jq-1\.8\.2\n$/],
  ['openssl', 'openssl version', /^OpenSSL 3\.5\.10 /],
  ['perl', `perl -e 'print "perl $^V\\n"'`, /^perl v5\.42\.3\n$/],
  ["lsof, not busybox's", 'lsof -v 2>&1 | grep revision', /revision: +4\.99\.6/],
  ["procps-ng's ps", 'ps --version', /^ps from procps-ng 4\.0\.6\n$/],
  ['GNU tar', 'tar --version | head -n 1', /^tar \(GNU tar\) 1\.35\n$/],
  ['zip', 'zip -v | grep -m 1 "This is Zip"', /^This is Zip 3\.0 /],
  ['GNU coreutils', 'timeout --version | head -n 1', /^timeout \(GNU coreutils\) 9\.11\n$/],
];

describe("the coding team's images, built (coding-team R11, A11)", () => {
  it.each(IMAGES)('%s answers the six tools with their pinned versions, with no network', async (image) => {
    const out = await inImage(
      image,
      'git --version && bash --version | head -n 1 && rg --version | head -n 1 && node --version && python3 --version && python3 -m venv /tmp/v && echo venv',
    );
    const lines = out.trimEnd().split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe('git version 2.54.1');
    expect(lines[1]).toMatch(/^GNU bash, version 5\.3\.9\(/);
    expect(lines[2]).toMatch(/^ripgrep 15\.1\.0\b/);
    expect(lines[3]).toBe('v24.22.3');
    expect(lines[4]).toBe('Python 3.14.11');
    expect(lines[5]).toBe('venv');
  });

  it.each(UNIT_SUITE_PROGRAMS)('gives the member %s, answering with no network', async (_, command, answer) => {
    expect(await inImage('coding-team-member', command)).toMatch(answer);
  });

  it('gives uid 1001 in the member image a passwd entry, so os.userInfo() answers instead of throwing', async () => {
    expect(
      await inImage(
        'coding-team-member',
        `node -e 'const u = require("os").userInfo(); console.log(u.uid, u.gid, u.username, u.homedir, u.shell)'`,
        [],
        '1001:1001',
      ),
    ).toBe('1001 1001 opencode /home/opencode /bin/bash\n');
  });

  it("extracts gitleaks as root's own file, runnable by uid 1001, and leaves opencode as it was", async () => {
    expect(
      await inImage(
        'coding-team-member',
        "stat -c '%n %u:%g %a' /usr/local/bin/gitleaks /opt/opencode/bin/opencode && /usr/local/bin/gitleaks version",
        [],
        '1001:1001',
      ),
    ).toBe('/usr/local/bin/gitleaks 0:0 755\n/opt/opencode/bin/opencode 0:0 755\n8.30.1\n');
  });

  // D277's director half (2026-11-29): the director runs the commands of record (R13), the harness's unit suite among
  // them, as uid 1001, so its image answers each program the member's does, and gives uid 1001 a passwd entry.
  it.each(UNIT_SUITE_PROGRAMS)('gives the director %s, answering with no network', async (_, command, answer) => {
    expect(await inImage('coding-team-director', command)).toMatch(answer);
  });

  it("gives uid 1001 in the director image a passwd entry named for R13's HOME and the image's sh", async () => {
    expect(
      await inImage(
        'coding-team-director',
        `node -e 'const u = require("os").userInfo(); console.log(u.uid, u.gid, u.username, u.homedir, u.shell)'`,
        [],
        '1001:1001',
      ),
    ).toBe('1001 1001 runner /tmp /bin/sh\n');
  });

  it("extracts gitleaks in the director image as root's own file, runnable by uid 1001", async () => {
    expect(
      await inImage(
        'coding-team-director',
        "stat -c '%n %u:%g %a' /usr/local/bin/gitleaks && /usr/local/bin/gitleaks version",
        [],
        '1001:1001',
      ),
    ).toBe('/usr/local/bin/gitleaks 0:0 755\n8.30.1\n');
  });

  it("gives the director's folders the build notes' owners and modes", async () => {
    const folders = [
      '/repo',
      '/director',
      '/director/home',
      '/director/no-hooks',
      '/director/record',
      '/director/installed',
      '/packages',
      '/bundle',
      '/result',
    ];
    expect(await inImage('coding-team-director', `stat -c '%n %u:%g %a' ${folders.join(' ')}`)).toBe(
      [
        '/repo 1001:1001 755',
        '/director 0:0 700',
        '/director/home 0:0 700',
        '/director/no-hooks 0:0 700',
        '/director/record 0:0 700',
        '/director/installed 0:0 700',
        '/packages 1001:1001 755',
        '/bundle 0:0 755',
        '/result 0:0 700',
        '',
      ].join('\n'),
    );
    // A11's own line: /repo and /director, exactly.
    expect(await inImage('coding-team-director', "stat -c '%u:%g %a' /repo /director")).toBe(
      '1001:1001 755\n0:0 700\n',
    );
  });

  it("gives the member's folders the build notes' owners and modes, and no /work or /bundle", async () => {
    expect(
      await inImage(
        'coding-team-member',
        'stat -c \'%n %u:%g %a\' /repo /etc/opencode/opencode.json /home/opencode /home/opencode/.config && for f in /work /bundle; do [ -e $f ] && echo "$f present" || echo "$f absent"; done',
      ),
    ).toBe(
      [
        '/repo 1001:1001 755',
        '/etc/opencode/opencode.json 0:0 444',
        '/home/opencode 0:0 555',
        '/home/opencode/.config 0:0 555',
        '/work absent',
        '/bundle absent',
        '',
      ].join('\n'),
    );
  });

  it("mounts a new volume at the director's /repo as uid 1001's, 0755 (Q11)", async () => {
    const created = await docker(['volume', 'create', '--label', 'asha.test=coding-team-images', volume]);
    expect([created.code, created.err]).toEqual([0, '']);
    expect(await inImage('coding-team-director', "stat -c '%u:%g %a' /repo", [`${volume}:/repo`])).toBe(
      '1001:1001 755\n',
    );
  });
});
