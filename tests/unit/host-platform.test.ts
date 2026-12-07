// What the unit suite leaves out for the platform, and what it assumes of the machine (debt D277): the helper's answers
// with the platform and PATH injected, and the guard that no test is left out for a platform any other way, or for a
// reason D277 does not name.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { HOST_PYTHONS } from '../../src/daemon/python/venv.js';
import {
  hostPython314,
  INTERNAL_ONLY_KEYS,
  MACOS_ONLY,
  missingPrograms,
  skipOffMacOS,
  tarFlavourOf,
} from '../helpers/host-platform.js';
import { shipsPublicly } from '../helpers/oss-tree.js';

const ROOT = join(import.meta.dirname, '..', '..');
/** A file's mode: read and write for its owner, read for others (no one may run it); and run by anyone. */
const NOT_RUNNABLE = 0o644;
const RUNNABLE = 0o755;

describe('skipOffMacOS', () => {
  it('is true on every platform but darwin, for a key it names', () => {
    expect(
      (['darwin', 'linux', 'win32', 'freebsd'] as const).map((platform) => skipOffMacOS('noFollowAny', platform)),
    ).toEqual([false, true, true, true]);
  });

  it('takes the machine it runs on when no platform is given', () => {
    expect(skipOffMacOS('memoryPressure')).toBe(process.platform !== 'darwin');
  });
});

describe('hostPython314', () => {
  const folders: string[] = [];
  afterEach(() => {
    folders.splice(0).forEach((made) => {
      rmSync(made, { recursive: true, force: true });
    });
  });
  const folder = (): string => {
    const made = mkdtempSync(join(tmpdir(), 'asha-host-python-'));
    folders.push(made);
    return made;
  };
  const program = (dir: string, name: string, mode: number): string => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, '#!/bin/sh\n');
    chmodSync(file, mode);
    return file;
  };

  it("is Homebrew's pinned path on darwin, whatever the PATH holds", () => {
    expect(hostPython314('darwin', '/nowhere')).toBe(HOST_PYTHONS['3.14']);
    expect(HOST_PYTHONS['3.14']).toBe('/opt/homebrew/bin/python3.14');
  });

  it('is the first executable python3.14 of the PATH elsewhere, an unexecutable one passed over', () => {
    const root = folder();
    const plain = program(join(root, 'plain'), 'python3.14', NOT_RUNNABLE);
    const first = program(join(root, 'first'), 'python3.14', RUNNABLE);
    const second = program(join(root, 'second'), 'python3.14', RUNNABLE);
    expect(plain).not.toBe(first);
    expect(hostPython314('linux', ['', join(root, 'plain'), join(root, 'first'), join(root, 'second')].join(':'))).toBe(
      first,
    );
    expect(hostPython314('linux', [join(root, 'second'), join(root, 'first')].join(':'))).toBe(second);
  });

  it('throws on Linux with none on the PATH, naming the PATH and what to install', () => {
    const empty = folder();
    expect(() => hostPython314('linux', empty)).toThrow(
      `python3.14 is not on the PATH (${empty}): the unit suite needs Python 3.14 (apk add python3)`,
    );
  });
});

describe('tarFlavourOf', () => {
  it('names the two tars the suite is written for, by their --version', () => {
    expect([
      tarFlavourOf('bsdtar 3.5.3 - libarchive 3.5.3 zlib/1.2.12 liblzma/5.4.3 bz2lib/1.0.8\n'),
      tarFlavourOf('tar (GNU tar) 1.35\nCopyright (C) 2023 Free Software Foundation, Inc.\n'),
    ]).toEqual(['bsdtar', 'gnutar']);
  });

  it("refuses busybox's, which writes neither ustar nor pax on request, naming the install", () => {
    const busybox = 'tar: unrecognized option: version\nBusyBox v1.37.0 (2024-10-17 11:03:23 UTC) multi-call binary.\n';
    expect(() => tarFlavourOf(busybox)).toThrow(
      `the host's tar is neither bsdtar nor GNU tar (apk add tar): ${busybox}`,
    );
  });
});

describe('missingPrograms', () => {
  it('names every program of the suite, with its install, for a PATH that holds none', () => {
    expect(missingPrograms('darwin', '/nowhere')).toEqual([
      'zsh (apk add zsh)',
      'curl (apk add curl)',
      'zip (apk add zip)',
      'jq (apk add jq)',
      'openssl (apk add openssl)',
      'perl (apk add perl)',
      'lsof (apk add lsof)',
      "gitleaks (gitleaks 8.30.1's release binary (Alpine has no package; oss-release R5))",
    ]);
  });

  it('adds on Linux a /bin/dash the machine has not, and judges the flavour of no program that is absent', () => {
    expect(missingPrograms('linux', '/nowhere')).toEqual([
      ...missingPrograms('darwin', '/nowhere'),
      ...(existsSync('/bin/dash') ? [] : ['/bin/dash (apk add dash, linked at /bin/dash)']),
    ]);
  });

  it("finds none missing of this machine's own: the programs the suite runs are installed", () => {
    expect(missingPrograms()).toEqual([]);
  });
});

/** The unit suite's test files. */
const unitFiles = (): string[] => readdirSync(join(ROOT, 'tests', 'unit')).filter((f) => f.endsWith('.ts'));

/**
 * A test or suite left out or made the only one, however it is written: "it.skip", "describe.skipIf", "test.only",
 * "xit(", "fdescribe(". It matches none of "taken.skip(n)" or "skipOffMacOS(".
 */
const LEFT_OUT = /\b(?:it|test|describe)\.(?:skip|skipIf|runIf|only|todo)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\(/g;

/**
 * What must follow "skipIf" for it to be the one way, blanks allowed where prettier breaks the line:
 * "(skipOffMacOS('noFollowAny'))" is accepted, "(!ready)" and "(skipOffMacOS(reason))" are not.
 */
const THROUGH_HELPER = /^\(\s*skipOffMacOS\(\s*'[A-Za-z]+'\s*\)\s*\)/;

/** The test files other than this one, which names the forms it forbids, with their text. */
const sourcesOfOthers = (): { file: string; text: string }[] =>
  unitFiles()
    .filter((file) => file !== 'host-platform.test.ts')
    .map((file) => ({ file, text: readFileSync(join(ROOT, 'tests', 'unit', file), 'utf8') }));

describe('what the unit suite leaves out for the platform (D277)', () => {
  it('leaves nothing out but through skipOffMacOS, naming a key of MACOS_ONLY', () => {
    const offenders = sourcesOfOthers().flatMap(({ file, text }) =>
      [...text.matchAll(LEFT_OUT)]
        .filter((found) => {
          const after = text.slice(found.index + found[0].length);
          return !found[0].endsWith('skipIf') || !THROUGH_HELPER.test(after);
        })
        .map((found) => `${file}:${String(text.slice(0, found.index).split('\n').length)}: ${found[0]}`),
    );
    expect(offenders).toEqual([]);
  });

  it('uses each key of MACOS_ONLY in a shipped test but the two only internal tests use (D277 names each, and they are used: tests/unit/host-platform-tree.test.ts)', () => {
    const sources = sourcesOfOthers()
      .filter(({ file }) => shipsPublicly(`tests/unit/${file}`))
      .map(({ text }) => text)
      .join('\n');
    expect(Object.keys(MACOS_ONLY).filter((key) => !sources.includes(`'${key}'`))).toEqual(INTERNAL_ONLY_KEYS);
  });
});
