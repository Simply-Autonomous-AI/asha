// A TeamPack Python environment's lock and licences in the tree (docs/plans/archive/nonneural-3d-modeler.md R8; A4): every
// `modules/<pack>/python/<env>/` and every repository-level `python/<env>/` has a lock whose every distribution
// carries `--hash=sha256:`, and a licences.json naming every distribution of the lock with a licence id on the
// owner's list — the four OpenCascade-based distributions refused by name. Each refusal is proven on a synthetic
// environment, since the tree's own environments (the plan's step 6 adds the first) must pass as they are.

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { lockLicencesProblem, parseLock } from '../../src/shared/python-lock.js';

const ROOT = join(import.meta.dirname, '..', '..');

const HASH = 'b'.repeat(64);
const GOOD_LOCK = `manifold3d==3.5.4 \\\n  --hash=sha256:${HASH}\nnumpy==2.4.4 \\\n  --hash=sha256:${HASH}\n`;
const GOOD_LICENCES = JSON.stringify([
  {
    distribution: 'manifold3d',
    version: '3.5.4',
    licence: 'Apache-2.0',
    url: 'https://github.com/elalish/manifold/blob/v3.5.4/LICENSE',
    read: '2026-10-25',
  },
  {
    distribution: 'numpy',
    version: '2.4.4',
    licence: 'BSD-3-Clause',
    url: 'https://github.com/numpy/numpy/blob/v2.4.4/LICENSE.txt',
    read: '2026-10-25',
  },
]);

/** A4's check of one environment folder: its lock parses, and its licences match it. */
async function envProblem(dir: string): Promise<string | undefined> {
  const lock = parseLock(await readFile(join(dir, 'requirements.lock'), 'utf8'));
  if (lock.problem !== undefined) return lock.problem;
  return lockLicencesProblem(lock.distributions, JSON.parse(await readFile(join(dir, 'licences.json'), 'utf8')));
}

/** A synthetic environment folder holding the given lock and licences (helper of the refusal proofs). */
async function makeEnv(lock: string, licences: string): Promise<string> {
  const dir = join(await mkdtemp(join(tmpdir(), 'asha-py-env-')), 'env');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'requirements.lock'), lock);
  await writeFile(join(dir, 'licences.json'), licences);
  made.push(dir);
  return dir;
}

/** Every synthetic environment this file made, removed after each test. */
const made: string[] = [];

describe('every Python environment in the tree (R8; A4)', () => {
  afterEach(async () => {
    for (const dir of made.splice(0)) await rm(join(dir, '..'), { recursive: true, force: true });
  });

  it('has a hashed lock and a licences file on the allow-list, or holds no environment yet', async () => {
    // The plan's step 6 ships the first environment (python/csg under modules/modeler_3d/); until then the tree
    // holds none, and this test passes over an empty set — the refusal proofs below are what make it able to fail.
    const dirs: string[] = [];
    for (const modules of [join(ROOT, 'modules'), ROOT]) {
      const parents =
        modules === ROOT
          ? [ROOT]
          : (await readdir(modules, { withFileTypes: true }))
              .filter((e) => e.isDirectory())
              .map((e) => join(modules, e.name));
      for (const parent of parents) {
        let envs: string[] = [];
        try {
          envs = (await readdir(join(parent, 'python'), { withFileTypes: true }))
            .filter((e) => e.isDirectory())
            .map((e) => join(parent, 'python', e.name));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        dirs.push(...envs);
      }
    }
    for (const dir of dirs) await expect(envProblem(dir), dir).resolves.toBeUndefined();
  });

  it('a lock entry without a hash is refused naming the distribution and the rule', async () => {
    const dir = await makeEnv('manifold3d==3.5.4\n', GOOD_LICENCES);
    await expect(envProblem(dir)).resolves.toBe('line 1 manifold3d carries no --hash=sha256: pin (R8)');
  });

  it('a licence id off the list is refused, and one the owner refused is refused by name', async () => {
    const gpl = await makeEnv(GOOD_LOCK, GOOD_LICENCES.replace('"BSD-3-Clause"', '"GPL-3.0-only"'));
    await expect(envProblem(gpl)).resolves.toMatch(/numpy: licence GPL-3.0-only is off the allow-list/);
    const eupl = await makeEnv(GOOD_LOCK, GOOD_LICENCES.replace('"Apache-2.0"', '"EUPL-1.2"'));
    await expect(envProblem(eupl)).resolves.toMatch(/manifold3d: licence EUPL-1.2 is off the allow-list/);
    const occt = await makeEnv(`${GOOD_LOCK}cadquery-ocp==8.0.1.1.0 \\\n  --hash=sha256:${HASH}\n`, GOOD_LICENCES);
    await expect(envProblem(occt)).resolves.toMatch(
      /cadquery-ocp names an OpenCascade-based distribution \(cadquery\), which the owner excluded/,
    );
  });

  it('admits certifi, tqdm and regex by name under their licences, and nothing else under them (text-to-image R3)', () => {
    const one = (name: string, licence: string): string | undefined => {
      const lock = parseLock(`${name}==1.0 \\\n  --hash=sha256:${HASH}\n`);
      if (lock.problem !== undefined) return lock.problem;
      return lockLicencesProblem(lock.distributions, [
        { distribution: name, version: '1.0', licence, url: 'https://x', read: '2026-11-03' },
      ]);
    };
    expect(one('certifi', 'MPL-2.0')).toBeUndefined();
    expect(one('tqdm', 'MPL-2.0 AND MIT')).toBeUndefined();
    expect(one('regex', 'Apache-2.0 AND CNRI-Python')).toBeUndefined();
    expect(one('requests', 'MPL-2.0')).toBe(
      "requests: licence MPL-2.0 is off the allow-list (adding an id is the owner's decision)",
    );
    expect(one('tqdm', 'MPL-2.0')).toBe(
      "tqdm: licence MPL-2.0 is off the allow-list (adding an id is the owner's decision)",
    );
    expect(one('certifi', 'Apache-2.0 AND CNRI-Python')).toBe(
      "certifi: licence Apache-2.0 AND CNRI-Python is off the allow-list (adding an id is the owner's decision)",
    );
  });

  it('admits soxr, frozendict and cffi by name under their own licences, and nothing else under them (film-crew-v2 R9; A9)', () => {
    // The owner, 2026-11-22: "LGPL licenses should be treated like every other license. The user agrees and then
    // we're good." R9 admits exactly these three wheels of the audio pack's closure, each under its own string.
    const one = (name: string, licence: string): string | undefined => {
      const lock = parseLock(`${name}==1.0 \\\n  --hash=sha256:${HASH}\n`);
      if (lock.problem !== undefined) return lock.problem;
      return lockLicencesProblem(lock.distributions, [
        { distribution: name, version: '1.0', licence, url: 'https://x', read: '2026-11-26' },
      ]);
    };
    expect([
      one('soxr', 'LGPL-2.1-or-later'),
      one('frozendict', 'LGPL-3.0-only'),
      one('cffi', 'MIT-0'),
      one('FrozenDict', 'LGPL-3.0-only'),
    ]).toEqual([undefined, undefined, undefined, undefined]);
    expect([
      one('librosa', 'LGPL-2.1-or-later'),
      one('chardet', 'LGPL-3.0-only'),
      one('pycparser', 'MIT-0'),
      one('soxr', 'LGPL-2.1-only'),
      one('frozendict', 'LGPL-2.1-or-later'),
      one('cffi', 'MIT-0 AND GPL-2.0-only'),
    ]).toEqual([
      "librosa: licence LGPL-2.1-or-later is off the allow-list (adding an id is the owner's decision)",
      "chardet: licence LGPL-3.0-only is off the allow-list (adding an id is the owner's decision)",
      "pycparser: licence MIT-0 is off the allow-list (adding an id is the owner's decision)",
      "soxr: licence LGPL-2.1-only is off the allow-list (adding an id is the owner's decision)",
      "frozendict: licence LGPL-2.1-or-later is off the allow-list (adding an id is the owner's decision)",
      "cffi: licence MIT-0 AND GPL-2.0-only is off the allow-list (adding an id is the owner's decision)",
    ]);
  });

  it('compares names as pip does: case and every run of - _ . are one name (the packaging name normalization)', () => {
    const one = (lockName: string, entryName: string, licence = 'Apache-2.0'): string | undefined => {
      const lock = parseLock(`${lockName}==1.0 \\\n  --hash=sha256:${HASH}\n`);
      if (lock.problem !== undefined) return lock.problem;
      return lockLicencesProblem(lock.distributions, [
        { distribution: entryName, version: '1.0', licence, url: 'https://x', read: '2026-11-03' },
      ]);
    };
    for (const spelling of ['cadquery_ocp', 'CadQuery-OCP', 'cadquery.ocp', 'cadquery--ocp']) {
      expect(one(spelling, spelling)).toBe(
        `${spelling} names an OpenCascade-based distribution (cadquery), which the owner excluded (record modeler-occt-licence, 2026-10-24)`,
      );
    }
    expect(one('CadQuery', 'CadQuery')).toMatch(/^CadQuery names an OpenCascade-based distribution \(cadquery\)/);
    expect(one('Build123d', 'Build123d')).toMatch(/^Build123d names an OpenCascade-based distribution \(build123d\)/);
    expect(one('pythonocc_core', 'pythonocc_core')).toMatch(/\(pythonocc-core\), which the owner excluded/);
    expect(one('Typing_Extensions', 'typing-extensions')).toBeUndefined();
    expect(one('typing.extensions', 'TYPING_EXTENSIONS')).toBeUndefined();
    expect(one('Certifi', 'certifi', 'MPL-2.0')).toBeUndefined();
    expect(one('requests', 'certifi')).toBe('requests has no entry in licences.json');
  });

  // model-training-team Answered 33 (A42): the twin's environment is the bare interpreter, its lock pinning nothing.
  it('a lock that pins nothing parses, with no distribution, and its empty licences agree with it', () => {
    expect([parseLock(''), parseLock('# pins nothing: the standard library alone\n\n')]).toEqual([
      { distributions: [] },
      { distributions: [] },
    ]);
    expect(lockLicencesProblem([], [])).toBeUndefined();
    // Every other refusal is unchanged: a pin without a hash, after nothing else, is still refused.
    expect(parseLock('# header\nnumpy==2.0.0\n')).toEqual({
      problem: 'line 2 numpy carries no --hash=sha256: pin (R8)',
    });
  });

  it('refuses the lines pip reads otherwise: a comment ending in \\, a \\ with no space before it, a comment after a pin (R5-SECURITY-002)', () => {
    // The reviewer's lock: parseLock joined the comment with the cadquery-ocp line and skipped both, while pip ends a
    // comment at its line and installed cadquery-ocp.
    expect(
      parseLock(`# note \\\ncadquery-ocp==7.7.2 --hash=sha256:${HASH}\nnumpy==2.0.0 --hash=sha256:${HASH}\n`),
    ).toEqual({
      problem:
        'line 1 is a comment ending in a backslash, which pip does not continue: pip reads the next line as an entry of its own',
    });
    expect(
      parseLock(`numpy==2.0.0 --hash=sha256:${HASH}\n  # via x \\\ncadquery==2.4.0 --hash=sha256:${HASH}\n`),
    ).toEqual({
      problem:
        'line 2 is a comment ending in a backslash, which pip does not continue: pip reads the next line as an entry of its own',
    });
    expect(parseLock(`numpy==2.0\\\n0 --hash=sha256:${HASH}\n`)).toEqual({
      problem: 'line 1 ends in a backslash with no space before it: pip would join it to the next line with none',
    });
    expect(parseLock(`numpy==2.0.0 \\\n  --hash=sha256:${HASH}\\\n  --hash=sha256:${HASH}\n`)).toEqual({
      problem: 'line 2 ends in a backslash with no space before it: pip would join it to the next line with none',
    });
    expect(parseLock(`numpy==2.0.0 --hash=sha256:${HASH} # \\\ncadquery==2.4.0 --hash=sha256:${HASH}\n`)).toEqual({
      problem: 'line 1 carries a comment after its pin, from which pip drops the rest of the entry',
    });
    expect(parseLock(`numpy==2.0.0 \\\n# a comment line ends pip's entry\n  --hash=sha256:${HASH}\n`)).toEqual({
      problem: 'line 1 carries a comment after its pin, from which pip drops the rest of the entry',
    });
    // What pip-compile writes still reads: a comment line after an entry's last hash, a comment with no backslash.
    expect(
      parseLock(
        `# header\nnumpy==2.0.0 \\\n    --hash=sha256:${HASH} \\\n    --hash=sha256:${HASH}\n    # via\n    #   x\n`,
      ),
    ).toEqual({ distributions: [{ name: 'numpy', version: '2.0.0', hashes: [HASH, HASH] }] });
  });

  it('refuses every line break pip splits a lock at besides \\n, naming the line and the code point; a CRLF still reads (R6-SECURITY-001)', () => {
    // pip 26.2.1 splits the lock with Python's str.splitlines(): these nine code points end a line there too.
    for (const [char, name] of [
      ['\r', 'U+000D'],
      ['\v', 'U+000B'],
      ['\f', 'U+000C'],
      ['\x1c', 'U+001C'],
      ['\x1d', 'U+001D'],
      ['\x1e', 'U+001E'],
      ['\x85', 'U+0085'],
      ['\u2028', 'U+2028'],
      ['\u2029', 'U+2029'],
    ] as const) {
      // The reviewer's lock: one distribution to a \n split, two to pip, which installed the hidden cadquery-ocp.
      expect(
        parseLock(`numpy==2.0.0 --hash=sha256:${HASH}${char}cadquery-ocp==7.8.1 --hash=sha256:${HASH}\n`),
        name,
      ).toEqual({
        problem: `line 1 holds ${name}, at which pip ends a line: pip would read what follows as a line of its own`,
      });
    }
    expect(parseLock(`# header\nnumpy==2.0.0 --hash=sha256:${HASH}\npillow==12.0.0 \f--hash=sha256:${HASH}\n`)).toEqual(
      {
        problem: 'line 3 holds U+000C, at which pip ends a line: pip would read what follows as a line of its own',
      },
    );
    // A CRLF ends the line under both readers; a \r that ends the file with no \n too.
    expect(
      parseLock(`# header\r\nnumpy==2.0.0 \\\r\n    --hash=sha256:${HASH}\r\npillow==12.0.0 --hash=sha256:${HASH}\r`),
    ).toEqual({
      distributions: [
        { name: 'numpy', version: '2.0.0', hashes: [HASH] },
        { name: 'pillow', version: '12.0.0', hashes: [HASH] },
      ],
    });
  });

  it('a lock and a licences file that disagree are refused, in both directions', async () => {
    const missing = await makeEnv(GOOD_LOCK, GOOD_LICENCES.replace(/,\s*\{[^}]*numpy[^}]*\}/s, ''));
    await expect(envProblem(missing)).resolves.toBe('numpy has no entry in licences.json');
    const extra = await makeEnv(
      GOOD_LOCK,
      `${GOOD_LICENCES.slice(0, -1)},\n  {"distribution":"pillow","version":"12.0.0","licence":"MIT-CM","url":"https://x","read":"2026-10-25"}]`,
    );
    await expect(envProblem(extra)).resolves.toBe('licences.json names pillow, which the lock does not pin');
    const version = await makeEnv(GOOD_LOCK, GOOD_LICENCES.replace('"2.4.4"', '"2.4.5"'));
    await expect(envProblem(version)).resolves.toBe('numpy: the lock pins 2.4.4, licences.json says 2.4.5');
  });
});
