// A TeamPack `container` environment's image (docs/plans/archive/nonneural-3d-modeler.md R5): the environment's tag is computed from
// the lock, the wheels' declared hashes and the pack's checks/ — before any download — so an install skips the
// download and the build when colima already holds the tag (R2 (c), the gate's network-free install); and a build
// installs the downloaded wheels with --no-index, reaching no network (the base image's own build aside, which the
// daemon's ensureImage builds --network=none from the pinned base).

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ModuleManifest } from '../../shared/modules.js';
import { byCodeUnit } from '../../shared/order.js';
import { parseLock, type LockedDistribution } from '../../shared/python-lock.js';
import { hashDirectory } from '../images/index.js';

/**
 * The image's repository, `asha-env-<pack>-<env>`; its tag is the environment's digest (R5). The pack is in the name
 * because the image prune keeps only a repository's newest version: two packs declaring one environment id
 * (a reference pack and its suite variant, say, with different checks/: two digests) would otherwise be two versions
 * of one repository, and the prune would remove the older pack's image. Neither id holds a `-`
 * (`^[a-z][a-z0-9_]{0,31}$`), so the name is one pair's alone.
 */
export function envRepository(pack: string, env: string): string {
  return `asha-env-${pack}-${env}`;
}

/** The sha256 over the checks/ folder's files, as `hashDirectory` reads them; `''` hashes a pack that holds none. */
export function checksDigestLine(checks: ReadonlyMap<string, string>): string {
  return [...checks.keys()]
    .toSorted(byCodeUnit)
    .map((path) => `${path}\t${checks.get(path) ?? ''}`)
    .join('\n');
}

/**
 * The environment's digest (R5): sha256 over the lock's text, its declared wheels' hashes and the checks digest —
 * computed before any download, so the tag exists before the wheels do.
 */
export function envSourceDigest(lockText: string, wheels: readonly LockedDistribution[], checks: string): string {
  const hash = createHash('sha256');
  hash.update(lockText);
  hash.update('\0');
  for (const d of [...wheels].toSorted((a, b) => byCodeUnit(a.name, b.name)))
    hash.update(`${d.name}==${d.version}:${d.hashes.join(',')}\n`);
  hash.update('\0');
  hash.update(checks);
  return `sha256:${hash.digest('hex')}`;
}

/** The lock, parsed, or the refusal naming the lock (helper of the installer's pack step (c)). */
export function envLock(
  lockText: string,
): { readonly problem: string } | { readonly problem?: undefined; readonly wheels: readonly LockedDistribution[] } {
  const lock = parseLock(lockText);
  if (lock.problem !== undefined) return { problem: lock.problem };
  return { wheels: lock.distributions };
}

/**
 * The digest of a pack's environment as installed (R4): the lock and `checks/` read from the pack's folder — the
 * tree's or `ASHA_HOME/modules/<id>/`'s, the same bytes the installer hashed — so the launch and the call name the
 * same tag the installer built.
 */
export async function installedEnvDigest(packDir: string, lock: string): Promise<string> {
  const lockText = await readFile(join(packDir, lock), 'utf8');
  const lockRead = parseLock(lockText);
  if (lockRead.problem !== undefined) throw new Error(`${lock} ${lockRead.problem}`);
  let checks = '';
  try {
    checks = checksDigestLine(await hashDirectory(join(packDir, 'checks')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return envSourceDigest(lockText, lockRead.distributions, checks);
}

/** A pack's `container` environment whose installed digest did not read: the prune keeps its whole repository. */
export interface EnvImageUnread {
  readonly pack: string;
  readonly env: string;
  readonly repository: string;
  readonly error: unknown;
}

/**
 * The environment images the packs need now (debt-paydown-2 R2 (g), 2026-11-26): each `container` environment's
 * `envRepository:<digest hex>`, its digest read from the pack's folder as the launch reads it (`installedEnvDigest`);
 * an environment whose digest does not read is `unread`, its repository named for the prune to keep whole — never
 * left out, which would let the prune remove the tag the pack needs.
 */
export async function envImagesNeeded(
  packs: readonly { readonly manifest: ModuleManifest; readonly dir: string }[],
): Promise<{ readonly refs: Set<string>; readonly unread: readonly EnvImageUnread[] }> {
  const refs = new Set<string>();
  const unread: EnvImageUnread[] = [];
  for (const { manifest, dir } of packs) {
    if (manifest.kind !== 'TeamPack') continue;
    for (const env of manifest.python) {
      if (env.mode !== 'container') continue;
      const repository = envRepository(manifest.id, env.id);
      try {
        const digest = await installedEnvDigest(dir, env.lock);
        refs.add(`${repository}:${digest.slice('sha256:'.length)}`);
      } catch (error) {
        unread.push({ pack: manifest.id, env: env.id, repository, error });
      }
    }
  }
  return { refs, unread };
}

/**
 * The sha256 of a pack's lock as installed (R7): the venv's folder name is `python-<12 hex>` of it — the lock alone,
 * not the digest over the wheels and `checks/` a `container` environment's image tag is.
 */
export async function installedLockSha256(packDir: string, lock: string): Promise<string> {
  const lockText = await readFile(join(packDir, lock), 'utf8');
  return createHash('sha256').update(lockText).digest('hex');
}

/**
 * `pip download`'s arguments (R5): every distribution by hash, binary only, for the colima VM's architecture and the
 * environment's Python version — the wheels the image's build installs with --no-index.
 */
export function wheelDownloadArgs(
  lockPath: string,
  dir: string,
  python: '3.13' | '3.14',
  arch: string,
): readonly string[] {
  const minor = python === '3.13' ? '313' : '314';
  return [
    'download',
    '--require-hashes',
    '--no-deps',
    '--only-binary=:all:',
    `--platform=manylinux_2_28_${arch}`,
    `--python-version=${python}`,
    '--implementation=cp',
    `--abi=cp${minor}`,
    '-r',
    lockPath,
    '-d',
    dir,
  ];
}
