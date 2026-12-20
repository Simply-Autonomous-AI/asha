// The coding team's install route (docs/plans/archive/coding-team.md R36; the build notes' "Types and keys"): what the folder
// member asks the daemon for, once a run, by `POST /agent/v1/workspace/install`, and what the daemon answers. The
// request names a manager and the manifest and lock files it reads, never an argument list: the harness holds those.
// The rule for the files is the profile's (images/coding-team-director/src/profile.ts reads its install with it), so
// the director and the daemon cannot read one profile differently. The daemon and the director share these.

import { posix } from 'node:path';

import { byCodeUnit } from './order.js';

/** The two managers an install may name (R36). */
export type InstallManager = 'npm' | 'pip';

/** An install reads at most this many files (R36), each at most 1 MiB. */
const INSTALL_INPUTS_MAX = 64;
export const INSTALL_INPUT_MAX_BYTES = 1_048_576;
/** The two stages' one bound, the profile's, from 1,000 to 1,800,000 ms (R36, the build notes' profile). */
const INSTALL_TIMEOUT_MIN_MS = 1_000;
const INSTALL_TIMEOUT_MAX_MS = 1_800_000;

/**
 * The file names each manager reads (R36): a last path component must be one of them. npm's matches
 * "package-lock.json" and not "package-lock.json.bak"; pip's matches "requirements-dev.txt" and "constraints.txt", not
 * "setup.py" or "requirements.txt/x".
 */
const MANAGER_FILES: Readonly<Record<InstallManager, { readonly names: string; readonly test: RegExp }>> = {
  npm: {
    names: 'package.json, package-lock.json, npm-shrinkwrap.json',
    // One of npm's three names whole: "package-lock.json" matches, "package-lock.json.bak" does not.
    test: /^(package\.json|package-lock\.json|npm-shrinkwrap\.json)$/,
  },
  pip: {
    names: 'requirements*.txt, constraints*.txt',
    // "requirements-dev.txt" and "constraints.txt" match, "setup.py" does not.
    test: /^(requirements|constraints)[^/]*\.txt$/,
  },
};

/** Whether `raw` is a path relative to /repo, normalized, with no `..`, no leading or trailing `/`, and not `.` (R36). */
function isRelativePath(raw: unknown): raw is string {
  return (
    typeof raw === 'string' &&
    raw !== '' &&
    raw !== '.' &&
    !raw.startsWith('/') &&
    !raw.endsWith('/') &&
    posix.normalize(raw) === raw &&
    !raw.split('/').includes('..')
  );
}

/**
 * The install's inputs read for `manager`, or why they are refused, `field` naming them in the reason (R36): 1 to 64
 * normalized relative paths, none twice, each last component a file the manager reads; npm's must include a
 * `package-lock.json` and pip's a requirements file.
 */
export function readInstallInputs(
  manager: InstallManager,
  inputs: unknown,
  field: string,
): { readonly paths: readonly string[] } | { readonly problem: string } {
  if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > INSTALL_INPUTS_MAX)
    return { problem: `${field} must be a list of 1 to 64 paths` };
  const files = MANAGER_FILES[manager];
  const list: readonly unknown[] = inputs;
  const bad = list.findIndex((p) => !isRelativePath(p));
  if (bad >= 0) return { problem: `${field}[${String(bad)}] must be a normalized relative path` };
  const paths = list as readonly string[];
  const foreign = paths.findIndex((p) => !files.test.test(posix.basename(p)));
  if (foreign >= 0)
    return {
      problem: `${field}[${String(foreign)}] "${paths[foreign] ?? ''}" is not a file ${manager} reads: ${files.names}`,
    };
  if (new Set(paths).size !== paths.length) return { problem: `${field} names a file twice` };
  const names = paths.map((p) => posix.basename(p));
  if (manager === 'npm' && !names.includes('package-lock.json'))
    return { problem: `${field} must include a package-lock.json for npm` };
  if (manager === 'pip' && !names.some((n) => n.startsWith('requirements')))
    return { problem: `${field} must include a requirements file for pip` };
  return { paths };
}

/** The install's body (R36): the manager, its inputs and the profile's bound for the two stages together. */
export interface InstallRequest {
  readonly manager: InstallManager;
  readonly inputs: readonly string[];
  readonly timeoutMs: number;
}

/** One stage's end: its exit code (null past its bound), its duration and at most 1 MiB of its output. */
export interface InstallStage {
  readonly exit: number | null;
  readonly ms: number;
  readonly output: string;
  readonly boundHit: boolean;
}

/** The install's answer: the fetch's stage, and the build's, which is null when the fetch failed or used the bound. */
export interface InstallAnswer {
  readonly ok: true;
  readonly fetch: InstallStage;
  readonly build: InstallStage | null;
}

const REQUEST_KEYS = ['inputs', 'manager', 'timeoutMs'];

/** The install's body read from JSON, or why it is refused: exactly {manager, inputs, timeoutMs} (R36). */
export function parseInstallRequest(body: unknown): InstallRequest | { readonly problem: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return { problem: 'the body must be exactly {manager, inputs, timeoutMs}' };
  const fields = body as Record<string, unknown>;
  const keys = Object.keys(fields).sort(byCodeUnit);
  if (keys.length !== REQUEST_KEYS.length || keys.some((k, i) => k !== REQUEST_KEYS[i]))
    return { problem: 'the body must be exactly {manager, inputs, timeoutMs}' };
  const { manager, inputs, timeoutMs } = fields;
  if (manager !== 'npm' && manager !== 'pip') return { problem: 'manager must be "npm" or "pip"' };
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < INSTALL_TIMEOUT_MIN_MS ||
    timeoutMs > INSTALL_TIMEOUT_MAX_MS
  )
    return { problem: 'timeoutMs must be a whole number from 1,000 to 1,800,000' };
  const read = readInstallInputs(manager, inputs, 'inputs');
  if ('problem' in read) return read;
  return { manager, inputs: read.paths, timeoutMs };
}
