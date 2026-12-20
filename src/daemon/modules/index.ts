// Extension modules on the daemon's side (docs/plans/archive/extension-modules.md): the public surface the composition root,
// the supervisor and the server use. Nothing here runs until a launch grants a module (R38).

import { installCommand } from './install-command.js';
import { randomBytes } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

import type { TeamPackManifest } from '../../shared/modules.js';
import type { HarnessPaths } from '../../shared/paths.js';
import type { ContainerRuntime } from '../container-runtime/index.js';
import type { FileSpaces } from '../files/index.js';
import { streamFile } from '../images/index.js';
import type { Logger } from '../log.js';
import { writePrivateFile } from '../private-file/index.js';
import type { SecretStore } from '../secrets/index.js';
import { isModelCached } from '../model-store/index.js';
import { Approvals } from './approvals.js';
import { AuditLog, type AppendOpen } from './audit.js';
import { ModuleHost, type SetTimer } from './host.js';
import { ModuleImages, type InstalledModule } from './images.js';
import { servedHostEntries } from './host-catalogue.js';
import { Meter } from './meter.js';
import { RungTimings } from './rung-timings.js';
import type { PythonCaller } from './plugins.js';
import { PluginRunner } from './plugins.js';
import type { HostEnvironment } from '../python/server.js';
import type { HostHoldings } from './ladder.js';

export * from './approvals.js';
export * from './audit.js';
export * from './cut.js';
export * from './host.js';
export * from './images.js';
export * from './installed.js';
export * from './launch.js';
export * from './meter.js';
export * from './paths.js';
export * from './plugins.js';
export * from './redact.js';
export * from './rung-timings.js';
export { buildArguments } from './arguments.js';

/** Everything the supervisor and the server use of the modules. */
export interface ModuleServices {
  readonly installed: ReadonlyMap<string, InstalledModule>;
  readonly host: ModuleHost;
  readonly plugins: PluginRunner;
  readonly approvals: Approvals;
  readonly meter: Meter;
  /**
   * The module secrets (R7): a launch reads which an optional module misses, and the application's setup route stores a
   * key the owner typed (docs/plans/chat.md, "Capabilities"), with the same writer as `asha --set-secret`.
   */
  readonly secrets: SecretStore;
  /** This host's times of each ladder rung (docs/plans/archive/image-generation.md R26): the launch's offer and a call's estimate. */
  readonly timings: RungTimings;
  readonly audit: AuditLog;
  /** Whether the image `<repository>:<digest hex>` exists (docs/plans/archive/nonneural-3d-modeler.md R4): a launch's env-image check. */
  readonly imagePresent: (repository: string, digest: string) => Promise<boolean>;
  /**
   * Whether this home's bundle of a host environment exists in its venv (3d-modeler R7; host-pack-auto-install R10):
   * a launch's host-environment check.
   */
  readonly hostBundlePresent: (lockSha256: string, pack: string, env: string) => Promise<boolean>;
  /**
   * The boot's tree-module ensure, settled when the start's own install finished and its result is adopted
   * (docs/plans/archive/boot-module-ensure.md R1, R3): a launch's module checks wait for it (R2), the ensure's progress
   * lines reaching the callback while it is in flight. It waits for the first stage always, and for the host packs'
   * second stage only when `grants` (a launch's recipes' `pack/tool` grants, and its team's id, a pack's own when the
   * team is a pack's — licence-agreement R3) names a tree host pack (host-pack-auto-install R3). Resolves at once when
   * this boot ran no ensure — the tests' services, and a daemon whose start composes none.
   */
  readonly ensured: (grants: readonly string[], onProgress?: (line: string) => void) => Promise<void>;
  /** The command that installs a module (host-pack-auto-install R5): its tree folder when the repository ships it. */
  readonly installCommand: (id: string) => string;
  /** A tree module's failure at the boot's latest install of it (R5 there), undefined when none. */
  readonly installFailure: (id: string) => Error | undefined;
  /** The error a pack's checked load refused it with at this start (model-builds R27), undefined for any other. */
  readonly loadRefusal: (id: string) => Error | undefined;
  /**
   * The catalogue ids a pack's `host` environment's server holds on this machine (docs/plans/archive/image-generation.md R6):
   * those its install takes ({@link servedHostEntries}) that are whole in the model cache. A launch offers a rung whose
   * models are not all here `fits: false`, and refuses its call `module_unavailable`.
   */
  readonly servedModels: (plugin: InstalledModule, envId: string) => Promise<ReadonlySet<string>>;
  /**
   * What each host environment's running server holds of its last call's rung (docs/plans/archive/film-crew.md R33): a
   * laddered call's refusal counts the others' against its budget, and records its own once it has returned.
   */
  readonly hostHoldings: HostHoldings;
}

export interface ModuleServicesProps {
  readonly runtime: ContainerRuntime;
  /** The repo or release root: harness-images/ and dist/. */
  readonly root: string;
  readonly paths: HarnessPaths;
  /** The home's realpath, from the composition root (the s2 review's R1-SECURITY-016): every ASHA_HOME
   * comparison against it must survive a symlinked ASHA_HOME (R30, R32). */
  readonly ashaHome: string;
  /** The user's home, from the composition root: a plugin call's failure names it `~` to the agent (R3-SECURITY-001). */
  readonly userHome: string;
  readonly logger: Logger;
  readonly installed: ReadonlyMap<string, InstalledModule>;
  readonly files: Pick<FileSpaces, 'readForPlugin' | 'writeFromPlugin' | 'boundsOf'>;
  readonly secrets: SecretStore;
  readonly setTimer: SetTimer;
  readonly now: () => number;
  /** The host executor's server (docs/plans/archive/nonneural-3d-modeler.md R7): a pack `host` command's call goes through it. */
  readonly pythonServer: PythonCaller;
  /** The same server's record of each environment's last rung (docs/plans/archive/film-crew.md R33). */
  readonly hostHoldings: HostHoldings;
  /** A pack `host` environment's server-side identity (R7), composed where the models dir and home are known. */
  readonly pythonHostEnv: (plugin: InstalledModule, envId: string) => Promise<HostEnvironment>;
  /** Whether this home's bundle of a host environment exists (R7, R10), for a launch's refusal of one without it. */
  readonly hostBundlePresent: (lockSha256: string, pack: string, env: string) => Promise<boolean>;
  /** The boot's tree-module ensure (docs/plans/archive/boot-module-ensure.md R2); absent where no boot ensure runs. */
  readonly ensured?: (grants: readonly string[], onProgress?: (line: string) => void) => Promise<void>;
  /** The ids of the modules the repository tree ships, whose refusals name `modules/<id>` (host-pack-auto-install R5). */
  readonly treeIds: ReadonlySet<string>;
  /** A tree module's failure at the boot's latest install of it, undefined when none (R5 there); absent with no ensure. */
  readonly installFailure?: (id: string) => Error | undefined;
  /** The packs this start's checked load refused, by id (model-builds R27); absent where none is loaded checked. */
  readonly loadRefused?: ReadonlyMap<string, Error>;
  /**
   * The memory a laddered host environment's rungs could have on this machine beside the pack's own team
   * (docs/plans/archive/image-generation.md R6): what {@link ModuleServices.servedModels} measures the rungs against.
   */
  readonly installBudgetGiB: (packDir: string, manifest: TeamPackManifest) => Promise<number>;
  /** Whether an agent's token is still a running agent's: an approval's agent_gone (R12 (b)). */
  readonly online: (token: string) => boolean;
  /** The audit file's only opening: to append (R14). */
  readonly appendOpen: AppendOpen;
}

/** The real append-only opening of the audit file. */
export const appendOpen: AppendOpen = (path, flags, mode) => open(path, flags, mode);

/** The real timer, cancellable. */
export const realSetTimer: SetTimer = (callback, ms) => {
  const timer = setTimeout(callback, ms);
  return () => {
    clearTimeout(timer);
  };
};

/** Waits for `promises` to settle, at most `ms` on `setTimer`'s clock; resolves with how many had not settled then (0: all). */
export async function settledWithin(
  promises: readonly Promise<unknown>[],
  ms: number,
  setTimer: SetTimer,
): Promise<number> {
  if (promises.length === 0) return 0;
  let settled = 0;
  for (const p of promises)
    void p.then(
      () => (settled += 1),
      () => (settled += 1),
    );
  let cancel: () => void = () => undefined;
  const late = new Promise<'late'>(
    (resolve) =>
      (cancel = setTimer(() => {
        resolve('late');
      }, ms)),
  );
  const outcome = await Promise.race([Promise.allSettled(promises).then(() => 'all' as const), late]);
  cancel();
  return outcome === 'all' ? 0 : promises.length - settled;
}

export function createModuleServices(props: ModuleServicesProps): ModuleServices {
  const newId = (): string => randomBytes(16).toString('hex');
  const images = new ModuleImages({
    runtime: props.runtime,
    root: props.root,
    stagingDir: props.paths.stagingDir,
    logger: props.logger,
    read: streamFile,
  });
  const host = new ModuleHost({
    runtime: props.runtime,
    images,
    installed: props.installed,
    secrets: props.secrets,
    logger: props.logger,
    homeId: props.paths.homeId,
    newId,
    setTimer: props.setTimer,
    now: props.now,
  });
  return {
    installed: props.installed,
    secrets: props.secrets,
    hostHoldings: props.hostHoldings,
    imagePresent: (repository, digest) => props.runtime.imagePresent(repository, digest),
    hostBundlePresent: props.hostBundlePresent,
    ensured: props.ensured ?? (() => Promise.resolve()),
    installCommand: (id) => installCommand(id, props.treeIds),
    installFailure: props.installFailure ?? (() => undefined),
    loadRefusal: (id) => props.loadRefused?.get(id),
    servedModels: async (plugin, envId) => {
      const manifest = plugin.manifest;
      if (manifest.kind !== 'TeamPack') throw new Error(`servedModels(${manifest.id}): not a TeamPack`);
      const entries = await servedHostEntries(
        plugin.dir,
        manifest,
        envId,
        () => props.installBudgetGiB(plugin.dir, manifest),
        props.root,
      );
      const cached = await Promise.all(entries.map((entry) => isModelCached(props.paths.modelsDir, entry)));
      return new Set(entries.filter((_, i) => cached[i]).map((entry) => entry.id));
    },
    host,
    plugins: new PluginRunner({
      runtime: props.runtime,
      imagePresent: (repository, digest) => props.runtime.imagePresent(repository, digest),
      pythonServer: props.pythonServer,
      pythonHostEnv: props.pythonHostEnv,
      installCommand: (id) => installCommand(id, props.treeIds),
      slot: (module, channel) => host.pluginSlot(module, channel),
      files: props.files,
      storedSecrets: () => props.secrets.allValues(),
      logger: props.logger,
      ashaHome: props.ashaHome,
      modelsDir: props.paths.modelsDir,
      checkout: props.root,
      userHome: props.userHome,
      stagingDir: props.paths.stagingDir,
      newId,
      now: props.now,
      setTimer: props.setTimer,
      afterChecks: () => Promise.resolve(),
    }),
    approvals: new Approvals({
      setTimer: props.setTimer,
      now: props.now,
      newId: () => randomBytes(8).toString('hex'),
      online: props.online,
    }),
    meter: new Meter({
      file: props.paths.meteringFile,
      logger: props.logger,
      now: () => new Date(props.now()),
      write: writePrivateFile,
    }),
    timings: new RungTimings({ file: props.paths.timingsFile, logger: props.logger, write: writePrivateFile }),
    audit: new AuditLog({ file: join(props.paths.auditDir, 'consequential.jsonl'), open: props.appendOpen }),
  };
}
export * from './provider.js';
export * from './live.js';
