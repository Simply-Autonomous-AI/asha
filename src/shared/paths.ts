// Where the harness keeps its state on the host. Shared by the CLI (to find or
// start the daemon) and the daemon (to write it).

import { createHash } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { writePrivateFile } from '../daemon/private-file/index.js';

/** The licence agreement's name in ASHA_HOME (docs/plans/archive/licence-agreement.md R1). */
export const LICENCE_AGREEMENT_FILE = 'licence-agreement.json';

export interface HarnessPaths {
  readonly home: string;
  /**
   * The first 8 hex characters of the sha256 of the absolute home: names this
   * home's container network (`asha-<homeId>`) and tags its isolation rules.
   */
  readonly homeId: string;
  /** Held (pid inside) by the one daemon that owns this home. */
  readonly daemonLock: string;
  /** `{pid, port, credential}`, mode 0600, written once the daemon is listening. */
  readonly daemonFile: string;
  /** The key every llama-server this daemon starts requires; mode 0600. */
  readonly modelServerKey: string;
  /** `asha --portal`'s forwarding page (docs/plans/archive/portal.md R1): 0600, holding the credential in its URL fragment. */
  readonly portalFile: string;
  readonly logsDir: string;
  /** stdout/stderr of a daemon the CLI started in the background. */
  readonly serverLog: string;
  readonly agentLogsDir: string;
  readonly stagingDir: string;
  readonly modelsDir: string;
  /** Saved agent and channel state (docs/plans/archive/agent-persistence.md R2): created only by the first persisted save. */
  readonly stateDir: string;
  /** The files people sent that wait for a message (docs/plans/archive/applications.md R81a), 0700: src/daemon/files/held.ts. */
  readonly uploadsDir: string;
  /** Installed extension modules, one directory each (docs/plans/archive/extension-modules.md R1): written only by the CLI. */
  readonly modulesDir: string;
  /** Module secrets, one 0600 file per module in a 0700 directory (R7). */
  readonly secretsDir: string;
  /** Cloud Connect's folder (docs/plans/archive/cloud-connect-binding.md), 0700, and its binding file: present only while bound. */
  readonly cloudDir: string;
  readonly cloudBindingFile: string;
  /** The append-only audit of consequential calls (R14). */
  readonly auditDir: string;
  /** Metered modules' opt-in caps and spend (R18b): written by the daemon, or by --enable-module with no daemon. */
  readonly meteringFile: string;
  /**
   * This host's wall times of each ladder rung's ok calls, the last 5 per module, command and rung
   * (docs/plans/archive/image-generation.md R26): written by the daemon only.
   */
  readonly timingsFile: string;
  /** One line per start under launchd, epoch seconds (docs/plans/archive/persistent-macos.md R12): written by the launcher, read and pruned by the server. */
  readonly serviceStarts: string;
  /** Left by the start that gave up on a crash loop (R12), until a start succeeds. */
  readonly serviceGaveUp: string;
}

/**
 * `ASHA_HOME` defaults to ~/.simplyautonomous/harness and `ASHA_MODELS_DIR` to
 * <home>/models. Both are documented defaults for the common case (one harness
 * per user), not environment selection; tests set both explicitly.
 */
export function harnessPaths(env: NodeJS.ProcessEnv): HarnessPaths {
  const home = env['ASHA_HOME'] || join(homedir(), '.simplyautonomous', 'harness');
  const logsDir = join(home, 'logs');
  return {
    home,
    homeId: createHash('sha256').update(resolve(home)).digest('hex').slice(0, 8),
    daemonLock: join(home, 'daemon.lock'),
    daemonFile: join(home, 'daemon.json'),
    // Absolute (debt-paydown R13): every llama-server names it on its command line, where the orphan sweep finds this
    // home's servers by it; a relative path would name every home given the same relative ASHA_HOME.
    modelServerKey: join(resolve(home), 'model-server.key'),
    portalFile: join(home, 'portal.html'),
    logsDir,
    serverLog: join(logsDir, 'server.log'),
    agentLogsDir: join(logsDir, 'agents'),
    stagingDir: join(home, 'staging'),
    modelsDir: env['ASHA_MODELS_DIR'] || join(home, 'models'),
    stateDir: join(home, 'state'),
    uploadsDir: join(home, 'uploads'),
    modulesDir: join(home, 'modules'),
    secretsDir: join(home, 'secrets'),
    cloudDir: join(home, 'cloud'),
    cloudBindingFile: join(home, 'cloud', 'binding.json'),
    auditDir: join(home, 'audit'),
    meteringFile: join(home, 'metering.json'),
    timingsFile: join(home, 'rung-timings.json'),
    serviceStarts: join(home, 'service-starts'),
    serviceGaveUp: join(home, 'service-gave-up'),
  };
}

/**
 * Whether `path` is inside a git tree (docs/plans/archive/agent-persistence.md R2; extension-modules R7, R28): true when the
 * path, or any directory above it up to `/`, holds an entry named `.git` that is a directory (a repository) or a
 * regular file (a worktree's or a submodule's). Symbolic links are not followed. The path need not exist.
 */
export async function insideGitTree(path: string): Promise<boolean> {
  for (let dir = resolve(path); ; dir = dirname(dir)) {
    try {
      const entry = await lstat(join(dir, '.git'));
      if (entry.isDirectory() || entry.isFile()) return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Absent, or a parent absent or not a directory: nothing named .git here.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
    if (dirname(dir) === dir) return false;
  }
}

/**
 * The home's record that its leftovers in colima's shared VM are settled (docs/plans/archive/asha-vm.md R11): `profile` null
 * for a home that never ran there, else `"default"` with the sweep's three counts.
 */
export const VM_MOVED_FILE = 'vm-moved.json';

/**
 * Creates the home, when it does not exist, readable by this user only (0700),
 * since it holds the daemon's credential. An existing home keeps its mode.
 *
 * Then settles a new home at once (docs/plans/archive/asha-vm.md R11): a home with no `vm-moved.json` and no `staging/` gets the
 * marker, `profile` null, 0600. `staging/` is the one evidence that a home ran in colima's shared VM: every daemon's
 * start has made it, before it touched colima, since the first slice, and a module install's image build is made in
 * it; nothing else asha writes says so, and no log's age is read. Every path that makes or first writes a home — the
 * daemon, the CLI's auto-start, its offline commands — calls this first, so a home made since is marked before
 * anything else is in it; a home with `staging/` and no marker is from before asha had a VM of its own, left for the
 * daemon's one sweep. A crash before the marker leaves a home with no `staging/`, which the next call marks.
 */
export async function ensureHome(paths: HarnessPaths, now: () => Date = () => new Date()): Promise<void> {
  await mkdir(paths.home, { recursive: true, mode: 0o700 });
  const marker = join(paths.home, VM_MOVED_FILE);
  if ((await exists(marker)) || (await exists(paths.stagingDir))) return;
  await writePrivateFile(marker, `${JSON.stringify({ profile: null, at: now().toISOString() })}\n`);
}

/** Whether `path` names an entry, of any kind, not followed if a link; a missing parent is no entry. */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
