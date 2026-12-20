// A `host` environment's App-Sandbox bundle (docs/plans/archive/nonneural-3d-modeler.md R7, B7): the Homebrew interpreter copied into a
// shallow bundle inside the venv, one per home and environment (docs/plans/archive/host-pack-auto-install.md R10), signed ad hoc with entitlements rendered from the environment's lock and paths —
// `com.apple.security.app-sandbox`, read-only exceptions for what the server reads, a read-write exception for its
// work folder, no network entitlement and no other key — so the kernel refuses every read, write and connection
// outside them, and the restriction is inherited by every child. Built and signed at install, in the CLI's process
// (`codesign` and `plutil` are part of macOS; no Xcode); verified by the daemon before every start.

import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

import { present } from '../../shared/assert-present.js';
import { byCodeUnit } from '../../shared/order.js';
import { tail, type CommandRunner } from '../process/index.js';

/** Bound on `codesign`'s sign (B7). */
export const SIGN_TIMEOUT_MS = 30_000;
/** Bound on each `codesign` of a verification (B7). */
export const VERIFY_TIMEOUT_MS = 10_000;

/**
 * The home's key for one environment's bundle (docs/plans/archive/host-pack-auto-install.md R10, paying D121): 12 hex of the
 * sha256 of the real `ASHA_HOME`, the pack id and the environment id, each NUL-terminated — so each home, pack and
 * environment signs a bundle of its own, never one another home's install re-signs.
 */
export function bundleKeyFor(realHome: string, pack: string, env: string): string {
  return createHash('sha256').update(`${realHome}\0${pack}\0${env}\0`).digest('hex').slice(0, 12);
}

/**
 * The bundle's identifier (B7; host-pack-auto-install R10): `ai.simplyautonomous.asha.python.<key>` — per home, pack
 * and environment, so each has its own sandbox container, and so its own socket. The lock is not in it: the socket's
 * path, `~/Library/Containers/<id>/Data/python.sock`, must stay under the 104 bytes macOS allows an AF_UNIX path, and
 * the lock already names the venv the bundle sits in (and the bundle's version).
 */
export function bundleIdFor(key: string): string {
  if (!/^[0-9a-f]{12}$/.test(key)) throw new Error(`the bundle key ${JSON.stringify(key)} is not 12 hex`);
  return `ai.simplyautonomous.asha.python.${key}`;
}

/** Where one home's bundle of one environment is, and its identifier (R10). */
export interface HostBundle {
  /** `<venv>/Python-<key>.app/`: inside the venv, so the executable's parent is the venv and `pyvenv.cfg` is found. */
  readonly bundle: string;
  readonly bundleId: string;
}

/**
 * The home's bundle of an environment (R10): in the shared venv, under the home's key. `home` is resolved to its
 * real path first, so two spellings of one home are one key.
 */
export async function hostBundleOf(venv: string, home: string, pack: string, env: string): Promise<HostBundle> {
  const key = bundleKeyFor(await realpath(home), pack, env);
  return { bundle: join(venv, `Python-${key}.app`), bundleId: bundleIdFor(key) };
}

/** The paths the entitlements admit, each absolute, real and ending in `/` (B7). */
export interface BundlePaths {
  /** Read-only: the venv, the Homebrew Python keg, the pack's `python/<env>/` folder, each model folder the environment's catalogue entries name. */
  readonly readOnly: readonly string[];
  /** Read-write: `<ASHA_HOME>/python-work/<pack>/<env>/`. */
  readonly readWrite: readonly string[];
  /**
   * Read-only too: the environment's engine tools (docs/plans/archive/model-builds.md R26), each
   * `<real ASHA_HOME>/engines/<engine folder>/bin/llama-quantize` or `.../convert/`, computed from its pack's engine
   * files at the install and at every start, so the same list each time. They are not asked to exist: an engine is
   * compiled at the first launch that needs it, after the bundle is signed (the owner's answer (d) to
   * `model-builds-engine-sandbox-path`; the sandbox honours such a path once it is made, as the probe
   * evals/probes/model-builds-2026-11-26/sandbox-path/ showed).
   */
  readonly engineTools?: readonly string[];
}

/** An engine tool's path (R26): `/…/engines/<one folder>/bin/llama-quantize` or `/…/engines/<one folder>/convert/`. */
const ENGINE_TOOL_PATH = /^\/(?:[^/]+\/)*engines\/(?!\.\.?\/)[^/]+\/(?:bin\/llama-quantize|convert\/)$/;

/** One engine tool path refused unless it has one of the two forms, naming it (helper of {@link renderEntitlements}). */
function checkedToolPath(path: string): string {
  if (!isAbsolute(path)) throw new Error(`an engine tool path must be absolute: ${JSON.stringify(path)}`);
  if (!ENGINE_TOOL_PATH.test(path) || path.split('/').some((part) => part === '..' || part === '.'))
    throw new Error(
      `an engine tool path must be <home>/engines/<engine folder>/bin/llama-quantize or <home>/engines/<engine folder>/convert/ (model-builds R26): ${JSON.stringify(path)}`,
    );
  return path;
}

/** One entitlement path refused, naming it (helper of {@link renderEntitlements}). */
async function checkedPath(path: string, kind: string, present: (path: string) => Promise<boolean>): Promise<string> {
  if (!isAbsolute(path)) throw new Error(`an entitlement path must be absolute: ${kind} ${JSON.stringify(path)}`);
  if (!path.endsWith('/')) throw new Error(`an entitlement path must end in "/": ${kind} ${JSON.stringify(path)}`);
  if (!(await present(path))) throw new Error(`an entitlement path does not exist: ${kind} ${JSON.stringify(path)}`);
  return path;
}

const PLIST_HEADER = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">`;

/**
 * The entitlements (B7), byte for byte as the fixture holds them: the sandbox, the read-only exceptions (deduplicated,
 * in code-unit order, the engine tools' among them) and the read-write ones — no network entitlement, no other key,
 * no `inherit`. A relative, missing or non-folder path is refused, naming it; an engine tool's path is checked for its
 * form alone.
 */
export async function renderEntitlements(
  paths: BundlePaths,
  present: (path: string) => Promise<boolean> = (p) =>
    stat(p).then(
      (s) => s.isDirectory(),
      () => false,
    ),
): Promise<string> {
  const checked = (list: readonly string[], kind: string) =>
    Promise.all([...new Set(list)].map((p) => checkedPath(p, kind, present)));
  const tools = (paths.engineTools ?? []).map(checkedToolPath);
  const readOnly = [...new Set([...(await checked(paths.readOnly, 'a read-only path')), ...tools])].toSorted(
    byCodeUnit,
  );
  const readWrite = (await checked(paths.readWrite, 'a read-write path')).toSorted(byCodeUnit);
  const array = (items: readonly string[], indent: string): string =>
    items.length === 0
      ? '<array/>'
      : ['<array>', ...items.map((p) => `${indent}\t<string>${p}</string>`), `${indent}</array>`].join('\n');
  return [
    PLIST_HEADER,
    '<dict>',
    '\t<key>com.apple.security.app-sandbox</key>',
    '\t<true/>',
    '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-only</key>',
    `\t${array(readOnly, '\t')}`,
    '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-write</key>',
    `\t${array(readWrite, '\t')}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** The bundle's `Info.plist` (B7): the identifier, the executable, the package type, the name and the version. */
export function renderInfoPlist(bundleId: string, version: string): string {
  return [
    PLIST_HEADER,
    '<dict>',
    `\t<key>CFBundleIdentifier</key>`,
    `\t<string>${bundleId}</string>`,
    `\t<key>CFBundleExecutable</key>`,
    `\t<string>Python</string>`,
    `\t<key>CFBundlePackageType</key>`,
    `\t<string>APPL</string>`,
    `\t<key>CFBundleName</key>`,
    `\t<string>Python</string>`,
    `\t<key>CFBundleVersion</key>`,
    `\t<string>${version}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface SignProps {
  /** The bundle folder, {@link hostBundleOf}'s: `<venv>/Python-<key>.app/`. */
  readonly bundle: string;
  /** The framework interpreter copied into the bundle (B7): `<keg>/Frameworks/Python.framework/Versions/<v>/bin/python3.14`. */
  readonly frameworkPython: string;
  /** The bundle identifier, `bundleIdFor`'s. */
  readonly bundleId: string;
  /** The version in `Info.plist`, the lock's sha256's 12 hex (B7). */
  readonly version: string;
  /** The entitlements, `renderEntitlements`' output, kept beside the bundle for verification. */
  readonly entitlements: string;
  /** Kills the sign when aborted (host-pack-auto-install R8): the daemon's stop. */
  readonly signal?: AbortSignal;
}

/** What `codesign` runs under; the tests' fake records, production runs the real one. */
export type SignRunner = Pick<CommandRunner, 'run'>;

/**
 * Builds and signs the bundle (B7): the interpreter copied to `<bundle>/Python`, `Info.plist` and the entitlements
 * file (`<bundle>.entitlements`) written, `codesign -s - -f --entitlements … <bundle>` bounded 30,000 ms. A non-zero
 * exit fails, naming the bundle.
 */
export async function writeAndSignBundle(runner: SignRunner, props: SignProps): Promise<void> {
  const bundle = props.bundle;
  await mkdir(bundle, { recursive: true });
  await copyFile(props.frameworkPython, join(bundle, 'Python'));
  await writeFile(join(bundle, 'Info.plist'), renderInfoPlist(props.bundleId, props.version), 'utf8');
  const entitlementsFile = `${bundle}.entitlements`;
  await writeFile(entitlementsFile, props.entitlements, 'utf8');
  const result = await runner.run('/usr/bin/codesign', ['-s', '-', '-f', '--entitlements', entitlementsFile, bundle], {
    timeoutMs: SIGN_TIMEOUT_MS,
    ...(props.signal === undefined ? {} : { signal: props.signal }),
  });
  if (result.code !== 0) throw new Error(`codesign ${bundle} exited ${String(result.code)}:\n${tail(result.stderr)}`);
}

/**
 * The daemon's verification before every start (R7, B7): the signature verifies strictly, and the embedded
 * entitlements are the rendered ones. `codesign -d --entitlements :-` re-serializes what it prints (one line, its
 * DOCTYPE's https), so both sides are normalized to JSON by `plutil` and compared as that — the same entitlements,
 * whatever their serialization. Any failure throws, naming the bundle.
 */
export async function verifyBundle(runner: SignRunner, bundle: string, entitlements: string): Promise<void> {
  const verify = await runner.run('/usr/bin/codesign', ['--verify', '--strict', bundle], {
    timeoutMs: VERIFY_TIMEOUT_MS,
  });
  if (verify.code !== 0)
    throw new Error(`the bundle ${bundle} does not verify: codesign exited ${String(verify.code)}`);
  const print = await runner.run('/usr/bin/codesign', ['-d', '--entitlements', ':-', bundle], {
    timeoutMs: VERIFY_TIMEOUT_MS,
  });
  if (print.code !== 0)
    throw new Error(`the bundle ${bundle}'s entitlements do not read: codesign exited ${String(print.code)}`);
  const dir = await mkdtemp(join(tmpdir(), 'asha-entitlements-'));
  try {
    const printed = join(dir, 'printed.plist');
    const rendered = join(dir, 'rendered.plist');
    await writeFile(printed, print.stdout, 'utf8');
    await writeFile(rendered, entitlements, 'utf8');
    const asJson = async (file: string): Promise<string> => {
      const result = await runner.run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], {
        timeoutMs: VERIFY_TIMEOUT_MS,
      });
      if (result.code !== 0)
        throw new Error(`the bundle ${bundle}'s entitlements do not read as a plist: ${tail(result.stderr)}`);
      return result.stdout;
    };
    if ((await asJson(printed)) !== (await asJson(rendered)))
      throw new Error(`the bundle ${bundle}'s entitlements are not the rendered ones: it must be re-signed at install`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The entitlements key of the read-only exceptions, as {@link renderEntitlements} writes it. */
const READ_ONLY_KEY = 'com.apple.security.temporary-exception.files.absolute-path.read-only';

/**
 * The engine tools' paths a bundle's signature admits (model-builds R26), in code-unit order: its embedded
 * entitlements printed by `codesign -d --entitlements :-`, read as JSON by `plutil`, and the read-only paths of an
 * engine tool's form kept — what the install signed, for the boot to compare with what the engine files give now.
 * Each command is bounded by `timeoutMs`; any failure throws, naming the bundle.
 */
export async function signedEngineTools(
  runner: SignRunner,
  bundle: string,
  timeoutMs: number,
): Promise<readonly string[]> {
  const print = await runner.run('/usr/bin/codesign', ['-d', '--entitlements', ':-', bundle], { timeoutMs });
  if (print.code !== 0)
    throw new Error(`the bundle ${bundle}'s entitlements do not read: codesign exited ${String(print.code)}`);
  const dir = await mkdtemp(join(tmpdir(), 'asha-entitlements-'));
  try {
    const signed = join(dir, 'signed.plist');
    await writeFile(signed, print.stdout, 'utf8');
    const result = await runner.run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', signed], { timeoutMs });
    if (result.code !== 0)
      throw new Error(`the bundle ${bundle}'s entitlements do not read as a plist: ${tail(result.stderr)}`);
    const readOnly = (JSON.parse(result.stdout) as Record<string, unknown>)[READ_ONLY_KEY];
    if (!Array.isArray(readOnly)) throw new Error(`the bundle ${bundle}'s entitlements list no read-only paths`);
    return readOnly
      .filter((path): path is string => typeof path === 'string' && ENGINE_TOOL_PATH.test(path))
      .toSorted(byCodeUnit);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The path's real location, with its trailing `/` (B7's "real"): the sandbox matches an exception against the
 * resolved path, so a symlinked path — the Homebrew `opt` spelling of a keg, a temporary folder's `/var` spelling —
 * admits nothing; its realpath does.
 */
export async function realDir(path: string): Promise<string> {
  const real = await realpath(path);
  return real.endsWith('/') ? real : `${real}/`;
}

/** The bundle's identifier's sandbox container (B6, B7): where the server binds its socket, and the daemon connects. */
export function sandboxSocketPath(bundleId: string, home: string): string {
  return join(home, 'Library', 'Containers', present(bundleId, 'the bundle id'), 'Data', 'python.sock');
}

/**
 * The Homebrew prefix a keg sits under (P3's record: the sandbox admits the prefix read-only, not
 * the keg alone — the interpreter's stdlib modules load dylibs from sibling kegs, `_lzma` from the
 * lzma keg among them, and a keg-only exception stops the import with a dlopen error).
 */
export function homebrewPrefixOf(keg: string): string {
  const at = keg.indexOf('/Cellar/');
  if (at <= 0) throw new Error(`${keg} is not a Homebrew Cellar keg, so no prefix can be derived`);
  return keg.slice(0, at);
}

/**
 * The Homebrew Python keg a venv was made from (B7's read-only exception): its `pyvenv.cfg`'s `home` names the base
 * interpreter's bin folder, whose parent is the keg. A venv whose config does not read so is refused.
 */
export async function kegOfVenv(venv: string): Promise<string> {
  const config = await readFile(join(venv, 'pyvenv.cfg'), 'utf8');
  const home = /^home = (.+)$/m.exec(config)?.[1]?.trim();
  if (home === undefined || home === '')
    throw new Error(`${join(venv, 'pyvenv.cfg')} names no home: the keg cannot be found`);
  return realpath(dirname(home));
}
