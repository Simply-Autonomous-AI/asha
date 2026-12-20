// The test wheel cache (docs/plans/archive/model-training-team.md, Status mt6m: the lead's call of 2026-11-29, recorded for
// the owner to overrule): a pack environment's hash-pinned wheels, downloaded once per machine by the setup command
// `npm run wheels:fetch` (fetch.mts, outside every suite, the one part that reaches the network), into a harness-owned
// folder named by the lock's sha256, verified and promoted by one rename. A test builds the environment's venv from it
// offline (tests/helpers/train-python.ts), so no suite reaches the network. This file holds what both read and check;
// it runs nothing.

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { byCodeUnit } from '../../src/shared/order.js';
import { canonicalName, type LockedDistribution } from '../../src/shared/python-lock.js';

/** The harness-owned folder every lock's wheels are cached under, one folder a lock. */
export const WHEELS_ROOT = join(homedir(), '.simplyautonomous', 'wheels');
/** The record a promoted cache folder holds beside its `wheels/`, written last before the rename. */
export const MANIFEST = 'manifest.json';

/** What a cache folder's manifest records. */
export interface WheelManifest {
  readonly lockSha256: string;
  readonly python: '3.13' | '3.14';
  /** Each wheel's file name with its sha256. */
  readonly wheels: Readonly<Record<string, string>>;
}

/** The sha256 of a lock's text, which names its cache folder. */
export const lockSha256 = (lockText: string): string => createHash('sha256').update(lockText).digest('hex');

/** The cache folder of a lock under `root`. */
export const cacheDirOf = (lockText: string, root: string = WHEELS_ROOT): string => join(root, lockSha256(lockText));

/** The setup command that fills a lock's cache, for a failure to name. */
export const fetchCommand = (envDir: string, python: string): string =>
  `npm run wheels:fetch -- ${envDir} --python ${python}`;

/**
 * The distribution a wheel file is of, as pip compares names: a wheel's name is `{distribution}-{version}(-{build})?-
 * {python}-{abi}-{platform}.whl` (the Python Packaging User Guide, "Binary distribution format"), its distribution
 * escaped with `_` for each run of `-`, `_` and `.`. Undefined for a name that is not a wheel's.
 */
export function wheelDistribution(file: string): string | undefined {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9._]*[A-Za-z0-9])?)-[^-]+(?:-\d[^-]*)?-[^-]+-[^-]+-[^-]+\.whl$/.exec(file);
  return m?.[1] === undefined ? undefined : canonicalName(m[1]);
}

/**
 * Why a set of wheels is not exactly the lock's: undefined when every file is a wheel of a pinned distribution, its
 * sha256 one the lock pins for it, and every pinned distribution has exactly one.
 */
export function wheelsProblem(
  lock: readonly LockedDistribution[],
  wheels: Readonly<Record<string, string>>,
): string | undefined {
  const pinned = new Map(lock.map((d) => [canonicalName(d.name), d]));
  const seen = new Map<string, string>();
  for (const [file, sha256] of Object.entries(wheels).sort(([x], [y]) => byCodeUnit(x, y))) {
    const name = wheelDistribution(file);
    if (name === undefined) return `${file} is not a wheel`;
    const d = pinned.get(name);
    if (d === undefined) return `${file} is of ${name}, which the lock does not pin`;
    if (!d.hashes.includes(sha256)) return `${file}: its sha256 ${sha256} is not one the lock pins for ${d.name}`;
    const other = seen.get(name);
    if (other !== undefined) return `${file} and ${other} are both of ${d.name}`;
    seen.set(name, file);
  }
  const missing = lock.find((d) => !seen.has(canonicalName(d.name)));
  return missing === undefined ? undefined : `no wheel of ${missing.name}`;
}

/** Whether two sets of wheels, each file name with its sha256, are the same, in any order. */
export function sameWheels(x: Readonly<Record<string, string>>, y: Readonly<Record<string, string>>): boolean {
  const sorted = (w: Readonly<Record<string, string>>): string =>
    JSON.stringify(Object.entries(w).sort(([a], [b]) => byCodeUnit(a, b)));
  return sorted(x) === sorted(y);
}
