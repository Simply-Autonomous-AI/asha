// A job's output, sealed (docs/plans/archive/resource-scheduler.md R22, R35): its `out/result.json` read, then `out/` renamed
// out of the sandbox's reach to `ASHA_HOME/jobs/<channel>/<id>/out/` and each file's path, size and sha256 recorded,
// sorted by path, bounded at 1,800,000 ms.

import { lstat, readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import { sha256Of } from '../images/index.js';

/** The sealing's bound (R35). */
const SEAL_TIMEOUT_MS = 1_800_000;
/** The most files a sealed output may hold (R35). */
const MAX_SEALED_FILES = 10_000;
/** `out/result.json`'s largest size (R22): 1 MiB. */
const MAX_RESULT_BYTES = 1_048_576;

/** One sealed file (the record's `outputs`). */
interface SealedFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/** A sealing's outcome: the files, or why the job fails, naming the path (R35). */
export type Sealed =
  | { readonly ok: true; readonly outputs: readonly SealedFile[]; readonly bytes: number }
  | { readonly ok: false; readonly reason: string };

/** A result's outcome (R22): the object, or why the job fails. */
export type ResultRead =
  | { readonly ok: true; readonly result: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly reason: string };

/** `out/result.json` (R22): a JSON object of at most 1 MiB, or why not. */
export async function readResult(out: string): Promise<ResultRead> {
  const file = join(out, 'result.json');
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, reason: `${file} was not written` };
    return { ok: false, reason: `${file} could not be read: ${(error as Error).message}` };
  }
  if (!info.isFile()) return { ok: false, reason: `${file} is not a regular file` };
  if (info.size > MAX_RESULT_BYTES)
    return { ok: false, reason: `${file} is ${String(info.size)} bytes, over ${String(MAX_RESULT_BYTES)}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    return { ok: false, reason: `${file} is not JSON: ${(error as Error).message}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return { ok: false, reason: `${file} is not a JSON object` };
  return { ok: true, result: parsed as Record<string, unknown> };
}

export interface SealProps {
  /** The job's `out/`, in its environment's work folder. */
  readonly out: string;
  /** `ASHA_HOME/jobs/<channel>/<id>/out/`, which must not exist yet. */
  readonly sealed: string;
  /** A file's sha256 (injected for the bound's test). */
  readonly digest?: (path: string) => Promise<string>;
  /** The bound; SEAL_TIMEOUT_MS by default. */
  readonly timeoutMs?: number;
  /** The daemon's stop (R26): the sealing is abandoned at once, answered as a failure. */
  readonly signal?: AbortSignal;
}

/** Thrown inside a walk that must stop: its message is the job's reason. */
class SealRefused extends Error {}

/** Every regular file below `dir`, relative to it, or SealRefused naming the first that is neither file nor folder. */
async function walk(root: string, dir: string, found: { path: string; size: number }[]): Promise<void> {
  const entries = await readdir(join(root, dir), { withFileTypes: true });
  for (const entry of entries) {
    const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
    const info = await lstat(join(root, rel));
    if (info.isDirectory()) await walk(root, rel, found);
    else if (info.isFile()) {
      // A second name for the file, anywhere, could change the sealed bytes after the seal (R35's "cannot be changed").
      if (info.nlink > 1)
        throw new SealRefused(`${join(root, rel)} has ${String(info.nlink)} links: a sealed file has one name (R35)`);
      found.push({ path: rel, size: info.size });
      if (found.length > MAX_SEALED_FILES)
        throw new SealRefused(`${root} holds more than ${String(MAX_SEALED_FILES)} files`);
    } else throw new SealRefused(`${join(root, rel)} is not a regular file or a folder`);
  }
}

/**
 * Seals the output (R35): renames `out` to `sealed` first, so nothing a sandbox runs can change it afterwards; then
 * walks the sealed copy, refusing anything that is not a regular file or a folder and more than 10,000 files; then
 * digests each file, sorted by path in code-unit order. Every failure, and a sealing still unfinished at its bound,
 * is answered as the job's reason; nothing is thrown.
 */
export async function sealOutput(props: SealProps): Promise<Sealed> {
  const { out, sealed, digest = (p: string) => sha256Of(p), timeoutMs = SEAL_TIMEOUT_MS, signal } = props;
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<Sealed>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ok: false, reason: `the sealing of ${out} did not finish in ${String(timeoutMs)} ms` });
    }, timeoutMs);
  });
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<Sealed>((resolve) => {
    onAbort = () => {
      resolve({ ok: false, reason: `the sealing of ${out} was stopped` });
    };
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
  const work = (async (): Promise<Sealed> => {
    // out/ itself is checked without following it: a link would be renamed as a link, and its target walked (R35).
    const notFolder = `${out} is not a folder: a sealed out/ is a folder, never a link (R35)`;
    try {
      if (!(await lstat(out)).isDirectory()) return { ok: false, reason: notFolder };
    } catch (error) {
      return { ok: false, reason: `${out} could not be read: ${(error as Error).message}` };
    }
    try {
      await rename(out, sealed);
    } catch (error) {
      return { ok: false, reason: `${out} could not be renamed to ${sealed}: ${(error as Error).message}` };
    }
    const found: { path: string; size: number }[] = [];
    try {
      // Checked again after the rename, unfollowed: what was renamed is what is walked.
      if (!(await lstat(sealed)).isDirectory()) return { ok: false, reason: notFolder };
      await walk(sealed, '', found);
    } catch (error) {
      if (error instanceof SealRefused) return { ok: false, reason: error.message };
      return { ok: false, reason: `${sealed} could not be read: ${(error as Error).message}` };
    }
    found.sort((a, b) => byCodeUnit(a.path, b.path));
    const outputs: SealedFile[] = [];
    try {
      for (const file of found)
        outputs.push({ path: file.path, size: file.size, sha256: await digest(join(sealed, file.path)) });
    } catch (error) {
      return { ok: false, reason: `${sealed} could not be digested: ${(error as Error).message}` };
    }
    return { ok: true, outputs, bytes: found.reduce((sum, f) => sum + f.size, 0) };
  })();
  try {
    return await Promise.race([work, bound, stopped]);
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
  }
}
