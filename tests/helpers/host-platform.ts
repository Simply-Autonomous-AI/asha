// What a unit test may assume of the machine it runs on (debt D277). The product's host is macOS; the unit suite also
// runs on Linux, in the Coding Team's containers (docs/plans/archive/coding-team-on-harness.md), so a test is one of three:
//
//  - portable: it takes the machine's own answer through this file (the Python 3.14 of the host, below) or an injected
//    path or platform, and passes on both;
//  - macOS-only by what it tests: a darwin flag (O_NOFOLLOW_ANY), BSD `ps -axww`, a probe script written for the studio
//    Mac. It says so through `skipOffMacOS('<key>')`, the one place a test is left out for the platform, and the key is
//    in MACOS_ONLY below and named in D277's table (tests/unit/host-platform.test.ts fails on one that is not);
//  - needing a program the machine must have (zip, jq, gitleaks): it fails, naming the install, never a skip.

import { spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { HOST_PYTHONS } from '../../src/daemon/python/venv.js';

/**
 * What exists only on macOS, each the sentence D277's table gives for it (tests/unit/host-platform.test.ts fails on a key
 * D277 does not name, and on a skip that is not made through {@link skipOffMacOS}). A key is added only for behaviour that
 * cannot exist on Linux; a test whose only trouble is a path, a program or a platform it assumed is made portable.
 */
export const MACOS_ONLY = {
  noFollowAny:
    "darwin's O_NOFOLLOW_ANY (an open fails ELOOP when any component of the path is a link): Linux has no such open flag, and the job folders, host calls and sealed model files that use it run only on macOS",
  apfsBirthtime:
    "APFS moves a file's birth time back to an earlier modification time set by utimes; Linux's (statx btime) never changes",
  memoryPressure: "the studio's guard.sh reads macOS's memory_pressure, which Linux has not",
  numpyBuild:
    "review.py picks its still blocks by float noise that differs between numpy builds: the exact scores are the Mac's build's",
  caseInsensitiveVolume:
    "APFS, the Mac's default volume, does not tell upper and lower case apart, so a path spelled in capitals is the folder it names in lower case; Linux's file systems do tell them apart, and the same spelling names nothing there",
} as const;

/** A key of {@link MACOS_ONLY}. */
export type MacOnly = keyof typeof MACOS_ONLY;

/**
 * The keys of {@link MACOS_ONLY} that only tests the public export leaves out use (the film crew's and the video pack's, and
 * the stage placers': docs/plans/archive/oss-release.md R2, R12): tests/unit/host-platform.test.ts finds every other key in a
 * shipped test, and its internal twin, host-platform-tree.test.ts, these in the tests only this repository holds.
 */
export const INTERNAL_ONLY_KEYS: readonly MacOnly[] = ['memoryPressure', 'numpyBuild', 'caseInsensitiveVolume'];

/**
 * For `describe.skipIf(skipOffMacOS('<key>'))(…)` and `it.skipIf(…)(…)`: true off macOS. The key names what exists only
 * on macOS, in {@link MACOS_ONLY} and in D277's table.
 */
export function skipOffMacOS(only: MacOnly, platform: NodeJS.Platform = process.platform): boolean {
  if (!Object.hasOwn(MACOS_ONLY, only)) throw new Error(`skipOffMacOS: '${only}' is not a key of MACOS_ONLY`);
  return platform !== 'darwin';
}

/** Whether `file` is executable by this process. */
function executable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The first executable `name` on `path` (a PATH-style list), or undefined. */
const onPath = (name: string, path: string): string | undefined =>
  path
    .split(delimiter)
    .filter((dir) => dir !== '')
    .map((dir) => join(dir, name))
    .find(executable);

/**
 * The Python 3.14 a test runs a pack's scripts under: Homebrew's, the product's own pinned path, on macOS; on Linux
 * the `python3.14` on the PATH (Alpine's `python3` package installs `/usr/bin/python3.14`). Called when a test needs it,
 * never at import, so a test that does not run Python never fails for its absence; a Linux machine with none throws,
 * naming what to install.
 */
export function hostPython314(
  platform: NodeJS.Platform = process.platform,
  path: string = process.env['PATH'] ?? '',
): string {
  if (platform === 'darwin') return HOST_PYTHONS['3.14'];
  const found = onPath('python3.14', path);
  if (found === undefined)
    throw new Error(`python3.14 is not on the PATH (${path}): the unit suite needs Python 3.14 (apk add python3)`);
  return found;
}

/**
 * The flavour of the tar whose `--version` printed `text`: macOS's bsdtar or GNU tar (Linux; the Coding Team's containers
 * need `apk add tar`). Another, such as busybox's, writes no ustar or pax archive on request and lists differently, so a
 * test that reads or writes with the system tar as an independent writer or reader has none there: it fails naming the
 * install, as for a missing program.
 */
export function tarFlavourOf(text: string): 'bsdtar' | 'gnutar' {
  if (text.includes('bsdtar')) return 'bsdtar';
  if (text.includes('GNU tar')) return 'gnutar';
  throw new Error(`the host's tar is neither bsdtar nor GNU tar (apk add tar): ${text}`);
}

/** The system tar's flavour, from `tar --version`. */
export function tarFlavour(): 'bsdtar' | 'gnutar' {
  const version = spawnSync('tar', ['--version'], { encoding: 'utf8' });
  return tarFlavourOf(`${version.stdout}${version.stderr}`);
}

/**
 * A Python keg shaped as Homebrew's, in a folder of its own: `<prefix>/Cellar/python@3.14/3.14.0/bin`, with
 * `<prefix>/opt/python@3.14` linked to the keg as Homebrew does. `pyvenvHome` is the `home =` a venv's `pyvenv.cfg` names
 * (the daemon reads the keg's prefix from it to sign a bundle); `prefix` is its real path, the one an entitlement names.
 * A real Homebrew's prefix is /opt/homebrew, which a Linux machine has not, and a test that names it there cannot read
 * the keg: it makes its own.
 */
export function homebrewPythonKeg(): { readonly prefix: string; readonly pyvenvHome: string } {
  const prefix = join(realpathSync(mkdtempSync(join(tmpdir(), 'asha-brew-'))), 'homebrew');
  const keg = join(prefix, 'Cellar', 'python@3.14', '3.14.0');
  mkdirSync(join(keg, 'bin'), { recursive: true });
  mkdirSync(join(prefix, 'opt'));
  symlinkSync(keg, join(prefix, 'opt', 'python@3.14'));
  return { prefix, pyvenvHome: join(prefix, 'opt', 'python@3.14', 'bin') };
}

/** A program the unit suite runs, with the Alpine package that provides it (the Coding Team's image is Alpine). */
const PROGRAMS: readonly { readonly program: string; readonly install: string }[] = [
  { program: 'zsh', install: 'apk add zsh' },
  { program: 'curl', install: 'apk add curl' },
  { program: 'zip', install: 'apk add zip' },
  { program: 'jq', install: 'apk add jq' },
  { program: 'openssl', install: 'apk add openssl' },
  { program: 'perl', install: 'apk add perl' },
  { program: 'lsof', install: 'apk add lsof' },
  { program: 'gitleaks', install: "gitleaks 8.30.1's release binary (Alpine has no package; oss-release R5)" },
];

/**
 * On Linux, the flavour of a program the scripts and tests call with flags macOS's own or Homebrew's takes: what its
 * version output says, and the package that gives it. Busybox's `ps` has no `-ww` or `-o pid=,command=`, its `lsof`
 * lists every open file and ignores its arguments, its `tar` writes no ustar or pax archive, and its `timeout` is not
 * GNU's.
 */
const LINUX_FLAVOURS: readonly {
  readonly program: string;
  readonly args: readonly string[];
  readonly says: string;
  readonly install: string;
}[] = [
  { program: 'ps', args: ['--version'], says: 'procps-ng', install: 'apk add procps-ng' },
  { program: 'lsof', args: ['-v'], says: 'lsof version information', install: 'apk add lsof' },
  { program: 'tar', args: ['--version'], says: 'GNU tar', install: 'apk add tar' },
  { program: 'timeout', args: ['--version'], says: 'GNU coreutils', install: 'apk add coreutils' },
];

/**
 * What the machine lacks of the programs the unit suite runs, each with how to install it: a name for every program not
 * on `path`, and on Linux for every one that is busybox's where the suite needs the other flavour, and for no /bin/dash
 * (the process watch's shell). Empty when none is missing; a test fails on any, naming them all, never a skip.
 */
export function missingPrograms(
  platform: NodeJS.Platform = process.platform,
  path: string = process.env['PATH'] ?? '',
): string[] {
  const absent = PROGRAMS.filter(({ program }) => onPath(program, path) === undefined).map(
    ({ program, install }) => `${program} (${install})`,
  );
  if (platform !== 'linux') return absent;
  const wrong = LINUX_FLAVOURS.filter(({ program }) => onPath(program, path) !== undefined)
    .filter(({ program, args, says }) => {
      const ran = spawnSync(program, [...args], { encoding: 'utf8', env: { PATH: path } });
      return !`${ran.stdout}${ran.stderr}`.includes(says);
    })
    .map(({ program, says, install }) => `${program} is not ${says}'s (${install})`);
  const noDash = executable('/bin/dash') ? [] : ['/bin/dash (apk add dash, linked at /bin/dash)'];
  return [...absent, ...wrong, ...noDash];
}
