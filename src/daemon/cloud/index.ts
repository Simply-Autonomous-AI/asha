// Cloud Connect 1's daemon side (docs/plans/archive/cloud-connect-binding.md): the one call the daemon's composition makes at
// start, and the stop it makes at its stop. Everything here is built from the daemon's own paths, logger and identity;
// the network is `fetch` to the bound cloud's address only, and only while a binding exists (the web plan's R21).

import { statfs } from 'node:fs/promises';
import { arch, cpus, freemem, loadavg, platform, totalmem } from 'node:os';
import { join } from 'node:path';
import type { Agent } from 'node:https';

import type { HarnessPaths } from '../../shared/paths.js';
import type { Logger } from '../log.js';
import { timerSchedule } from '../refusal-log/index.js';
import { FileSecretStore } from '../secrets/index.js';
import { BindingStore } from './binding.js';
import { HttpsCloudClient } from './client.js';
import { ExecCommandRunner } from '../process/index.js';
import { HostMetrics, machineMemory, type MetricSources } from './host-metrics.js';
import type { CatalogueEntry } from '../definitions/index.js';
import type { LoadedModel } from './loaded-models.js';
import { OtherModels } from './other-models.js';
import { CheckinHardware, HostFactsFile, HostFactsReader, UsageAgreement } from './host-facts.js';
import { GpuPoller, HostUsage, type UsageLifecycle } from './host-usage.js';
import { settingsSources } from './settings-state.js';
import { usageGrant } from './usage-grant.js';
import { MemoryPressure } from './memory-pressure.js';
import type { MemoryParts, MemoryPartsWanted } from '../resources/scheduler.js';
import { relayTokenRequest } from './relay-api.js';
import { RelayFiles } from './relay-settings.js';
import type { OpenSocket, RelayClock, SocketLike } from './relay-socket.js';
import { Relay } from './relay.js';
import { TranscriptFolder, nodeTranscriptFiles, transcriptsDir } from '../transcripts/index.js';
import { ChannelRelay, type AccessHook } from './channel-relay.js';
import { InstalledApps } from './app-frames.js';
import type { JobView } from './app-jobs.js';
import type { ModuleManifest } from '../../shared/modules.js';
import { StartedFile } from './started-record.js';
import { LoopbackControl } from './channel-control.js';
import { DiskSpool } from './spool.js';
import {
  ChannelFiles,
  channelHistory,
  channelReporter,
  effectiveMode,
  type ChannelSettings,
} from './channel-settings.js';
import type { Uploader } from './artifacts.js';
import { newUploader } from './artifacts-wiring.js';
import { thumbnailMaker, thumbnailsReady, type ThumbnailHooks } from './thumbnail-wiring.js';
import { CheckinScheduler } from './scheduler.js';
import { intervalEvery, type ChatBounds } from '../model-gateway/serve.js';
import { InferenceRelay, type RemoteChat } from './inference.js';
import { InferenceFiles, InferenceSwitch } from './inference-settings.js';
import { AppsFiles, appsSwitch } from './apps-settings.js';
import { ArtifactFiles, FILES_AGREEMENT_NUMBER, storageState } from './artifacts-settings.js';
import { directReady, manageReady, SwitchesHook, switchesReader } from './switches.js';
import { HostSigner, webOrigin } from './client.js';
import { HttpsObjectGet, HttpsUploadsCloud } from './uploads-cloud.js';
import { BoundedWebSocket, WEBSOCKET_DEPS } from './relay-websocket.js';
import { ApiRelay, type ApiRelayDeps, type OwnRoute } from './api-relay.js';
import type { ApiSink } from './api-frames.js';
import { HAND_OVER_ROUTE, handOverRoute, isHandOver, type HandOverDeps } from './direct-handover.js';

/**
 * The one place an AppSync socket is made (relay-websocket.ts's client, TLS at node's floor): the daemon's relay and
 * the connector's session. Never Node's own `WebSocket`, whose close waits for the peer with no bound (debt D385).
 */
export const openRelaySocket: OpenSocket = (url, protocols): SocketLike =>
  new BoundedWebSocket(url, protocols, WEBSOCKET_DEPS);
import type { RelayInference } from './relay.js';

/** This machine's platform as the cloud is told it: `darwin arm64`. */
export function hostPlatform(): string {
  return `${platform()} ${arch()}`;
}

/** The binding store of a home: the CLI's and the daemon's one way to it. */
export function bindingStore(
  paths: HarnessPaths,
  logger: Logger,
  pid: number,
  isAlive: (pid: number) => boolean,
  insideGitTree: (path: string) => Promise<boolean>,
): BindingStore {
  return new BindingStore({
    dir: paths.cloudDir,
    file: paths.cloudBindingFile,
    secrets: new FileSecretStore({ home: paths.home, dir: paths.secretsDir, logger, pid, isAlive, insideGitTree }),
    pid,
    isAlive,
    logger,
  });
}

export interface StartCloudProps {
  readonly paths: HarnessPaths;
  readonly logger: Logger;
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly insideGitTree: (path: string) => Promise<boolean>;
  readonly version: string;
  readonly build: string;
  /** The daemon's last-activity time, ms (DaemonLifetime.lastActivity). */
  readonly lastActivity: () => number;
  /** Whether the daemon's stop has been requested already: then nothing is started, and nothing need be stopped. */
  readonly stopping?: () => boolean;
  /**
   * The reader of the machine's description (host-facts R1). The daemon gives none and the machine's own is built
   * (`system_profiler`, `ioreg`, `sw_vers`, `os` and `statfs`); a test gives its own, so no test runs a command.
   */
  readonly hardwareReader?: Pick<HostFactsReader, 'read'>;
  /**
   * How the relay opens its AppSync socket. The daemon gives none and {@link openRelaySocket} is used; only the relay's
   * integration test gives its own, which opens a stand-in of the Event API on loopback (the web plan stage-e2e.md R19).
   */
  readonly openSocket?: OpenSocket;
  /**
   * Test seam only: the usage sampler startCloud starts and stops without relay hooks. The daemon always gives relay
   * hooks and builds its own sampler in newRelay; a unit test of the daemon's start through an unbound or live-off home
   * gives this to observe that the sampler opens and closes with the daemon, not with a bound relay (FM-E02-S01-T02 A1).
   */
  readonly usage?: UsageLifecycle;
  /**
   * What the relay (Cloud Connect 2) needs of the daemon: without it no relay runs, and a check-in reports `idle` as
   * Cloud Connect 1's does. With it, the relay still holds no doorbell unless the mint's answer and the stored `live`
   * switch both allow one.
   */
  readonly relay?: RelayHooks;
}

/** The daemon's side of the relay: its lifetime's work count, and what a sample reads. */
interface RelayHooks {
  /** DaemonLifetime.begin: held while a session is open (R17). */
  readonly begin: () => () => void;
  /** The agents running now. */
  readonly agents: () => number;
  /** Every model loaded now (`loadedModels`): the chat models llama.cpp serves and each pack's pipeline. */
  readonly models: () => readonly LoadedModel[];
  /**
   * The catalogue entry `id` of this harness, or undefined where it has none: how a model server this daemon does not
   * own is named, where it serves one of the catalogue's (other-models.ts).
   */
  readonly catalogueEntry: (id: string) => Promise<CatalogueEntry | undefined>;
  /** Cloud Connect 3's live channels (the web plan cloud-connect-live-channels): what its relay needs of the daemon. */
  readonly channels: {
    /** The control API's loopback port. */
    readonly port: () => number;
    /** The relay's own credential for that API (docs/plans/chat.md R4): never the control credential. */
    readonly credential: string;
    /** What no relayed text may hold: the transcripts' secrets (R29). */
    readonly secrets: () => readonly string[];
    readonly consequential: (channel: string, handle: string, tool: string) => boolean;
    /** The user a binding with no stored fields is read with; never posted as, since its mode is off (R1). */
    readonly loginUser: string;
    /** Each channel's newest message's time, or null (docs/plans/archive/console-live-fields.md R7, R8). */
    readonly lastAt: (channel: string) => string | null;
    /**
     * The website sessions' keys (session-keys.ts): the relay key of a session and an application is issued there at
     * the session's first call to it, and the session's keys end with it (docs/plans/chat.md, the Part 2 list S1, S3).
     */
    readonly sessionKeys: ApiRelayDeps['keys'];
    /**
     * The website's access to the applications with an API (docs/plans/chat.md, Part 2, T9): which have one, the access
     * at each change, and each shared person whose share the mint's list no longer names. The daemon's rules for a
     * session key, its keys and its held prompts follow them (compose.ts).
     */
    readonly access: Pick<AccessHook, 'hasApi' | 'changed' | 'left'>;
    /**
     * The website's direct path (docs/plans/chat.md 5.8a, Part 2, T11): the store an opening code is made in, the
     * proofs, and the box the binding's website origin is kept in, which the relay sets at each read of the binding
     * and the daemon's server reads (R183, R193). The hand-over is answered from them.
     */
    readonly direct: Pick<HandOverDeps, 'codes' | 'proofs'> & { readonly site: { current: string | undefined } };
  };
  /** Low memory (fleet-readings R19, R21): one reading of who holds the memory, and the login user's short name. */
  readonly memory: { readonly parts: (wanted: MemoryPartsWanted) => Promise<MemoryParts>; readonly loginName: string };
  /** The console's applications (console-live-fields R1, R2, R4): the installed modules' manifests, and their jobs. */
  readonly apps: {
    readonly modules: () => Iterable<ModuleManifest>;
    readonly jobs: (listener: (job: JobView) => void) => () => void;
  };
  /** Cloud Connect 4's thumbnail maker: the image's exact tag or none, and the runner (thumbnail-wiring.ts). */
  readonly thumbnails: ThumbnailHooks;
  /** Cloud Connect 4's uploads through a proxy the daemon's environment names, or straight (upload-proxy.ts). */
  readonly uploadAgent: (target: URL) => Agent | undefined;
  /**
   * Cloud Connect 6's remote inference (the web plan cloud-connect-inference, R40): the supervisor's call for a remote
   * caller and its bounds from the catalogue. Every inference session is answered through them, while the switch at
   * the machine is on.
   */
  readonly inference: {
    readonly call: RemoteChat;
    readonly bounds: (modelId: string) => Promise<ChatBounds>;
  };
}

/** The check-in of a daemon already stopping: none. */
const NOT_STARTED: CloudCheckin = { stop: () => Promise.resolve() };

/** The running check-in: stopped once, by the daemon's stop. */
export interface CloudCheckin {
  stop(): Promise<void>;
}

/**
 * Starts the check-in loop: a bound home checks in at once and then at the cloud's interval; an unbound one reads its
 * binding file once and does nothing more. Its timers are unref'd, and it is never counted as the daemon's activity.
 */
export function startCloud(props: StartCloudProps): CloudCheckin {
  if (props.stopping?.() === true) return NOT_STARTED;
  const store = bindingStore(props.paths, props.logger, props.pid, props.isAlive, props.insideGitTree);
  const box: { relay?: Relay } = {};
  // host-facts R1, R5, R21: the machine's description, read at the first check-in of a binding made after the
  // hardware notice, and by no other daemon.
  const hardware = new CheckinHardware(
    new HostFactsFile(props.paths.cloudDir),
    props.hardwareReader ?? machineFacts(props),
    props.logger,
    CLOCK,
  );
  const scheduler = new CheckinScheduler({
    store,
    client: new HttpsCloudClient({ fetch: globalThis.fetch, schedule: timerSchedule, now: () => Date.now() }),
    schedule: timerSchedule,
    now: () => Date.now(),
    logger: props.logger,
    report: { version: props.version, build: props.build, platform: hostPlatform() },
    startedAt: Date.now(),
    lastActivity: props.lastActivity,
    hardware: (hostId) => hardware.of(hostId),
    ...(props.relay === undefined
      ? {}
      : {
          state: () => box.relay?.checkinState() ?? 'off',
          sharing: () => box.relay?.sharingOn === true,
          afterCheckin: () => box.relay?.atCheckin(),
        }),
  });
  if (props.relay === undefined) {
    if (props.usage === undefined) {
      scheduler.start();
      return scheduler;
    }
    startUsage(props.usage, props.logger);
    scheduler.start();
    return {
      stop: async () => {
        props.usage?.stop();
        await scheduler.stop();
      },
    };
  }
  const made = newRelay(props, props.relay, store, () => {
    scheduler.checkNow();
  });
  box.relay = made.relay;
  startUsage(made.usage, props.logger);
  void startRelay(made, props.logger);
  scheduler.start();
  return {
    stop: async () => {
      made.usage.stop();
      made.channels.stop();
      made.uploader.stop();
      await Promise.all([scheduler.stop(), made.relay.stop()]);
    },
  };
}

/** R2: the sampler runs from the daemon's start to its stop, unbound or bound, live on or off (FM-E02-S01-T02 A1). */
function startUsage(usage: UsageLifecycle, logger: Logger): void {
  void usage.start().catch((error: unknown) => {
    logger.error('cloud.usage_sampler_failed', { error });
  });
}

/** The machine's own facts reader: its commands with no shell, Node's `os`, and the file system that holds ASHA_HOME. */
function machineFacts(props: StartCloudProps): HostFactsReader {
  return new HostFactsReader({
    runner: new ExecCommandRunner(),
    platform: platform(),
    cpus: () => cpus().length,
    totalmem,
    diskBytes: async () => {
      const stats = await statfs(props.paths.home);
      return stats.blocks * stats.bsize;
    },
    logger: props.logger,
    clock: CLOCK,
  });
}

/**
 * The relay's start, the channel relay's first (its mode is read before any session opens), its failure logged: it
 * never stops the check-in.
 */
async function startRelay(
  made: { readonly relay: Relay; readonly channels: ChannelRelay; readonly uploader: Uploader },
  logger: Logger,
): Promise<void> {
  try {
    await made.channels.start();
    await made.uploader.start();
    await made.relay.start();
  } catch (error) {
    logger.error('cloud.relay_failed', { error });
  }
}

/** The wall clock for signed times, the monotonic one for durations (CC5's R45; the security review's M2). */
const CLOCK: RelayClock = { now: () => Date.now(), elapsed: () => performance.now(), schedule: timerSchedule };

/** The relay of this daemon, from its own paths and hooks; the network is the bound cloud and the mint's AppSync. */
function newRelay(
  props: StartCloudProps,
  hooks: RelayHooks,
  store: ReturnType<typeof bindingStore>,
  checkinNow: () => void,
): { readonly relay: Relay; readonly channels: ChannelRelay; readonly uploader: Uploader; readonly usage: HostUsage } {
  const mac = platform() === 'darwin';
  const runner = new ExecCommandRunner();
  const memory = machineMemory({
    platform: platform(),
    runner,
    os: { totalmem, freemem },
    now: () => performance.now(),
    logger: props.logger,
  });
  // R28 as amended 2026-12-07: the model servers on this machine that this daemon does not own.
  const others = new OtherModels({
    runner,
    platform: platform(),
    ownPid: props.pid,
    entry: hooks.catalogueEntry,
    packs: () => [...hooks.apps.modules()].map((each) => each.id),
    clock: CLOCK,
    logger: props.logger,
  });
  const sources: MetricSources = {
    memorySource: memory.source,
    memory: memory.read,
    cpuLoad: () => {
      const [oneMinute] = loadavg();
      if (oneMinute === undefined) throw new Error('os.loadavg() returned no one-minute figure');
      return oneMinute;
    },
    diskFree: async () => {
      const stats = await statfs(props.paths.home);
      return stats.bavail * stats.bsize;
    },
    agents: hooks.agents,
    models: hooks.models,
    others: () => others.read(),
  };
  const metrics = new HostMetrics(sources, CLOCK, props.logger);
  const folder = new TranscriptFolder({ dir: transcriptsDir(props.paths.logsDir), files: nodeTranscriptFiles });
  const channelFiles = new ChannelFiles(props.paths.cloudDir);
  const installedApps = new InstalledApps(hooks.apps.modules, props.logger);
  const holder: { relay?: Relay; channels?: ChannelRelay } = {};
  // host-facts R13 to R18: the sample's core count, CPU share and GPU figure, where telemetry is on and the binding
  // agreed to the text naming them.
  const agreement = new UsageAgreement(new HostFactsFile(props.paths.cloudDir), channelFiles, props.logger, CLOCK);
  const usage = new HostUsage({
    cpus: () => cpus().map((each) => each.times),
    poller: new GpuPoller({ runner, platform: platform(), clock: CLOCK, logger: props.logger }),
    clock: CLOCK,
    logger: props.logger,
    memory: memory.read,
    grant: usageGrant({
      telemetryOn: () => holder.relay?.telemetryOn === true,
      hostId: async () => (await store.read())?.binding.hostId,
      text: (hostId) => agreement.text(hostId),
    }),
    pressure: new MemoryPressure({ runner, mac, clock: CLOCK, logger: props.logger }),
    parts: hooks.memory.parts,
    loginName: hooks.memory.loginName,
  });
  const { site } = hooks.channels.direct;
  // Each read of the binding, the channels' tick among them (every 2 s), sets the website origin it has: none once the
  // server is unbound, so the direct path's origin follows the binding within a tick (R183).
  const readSettings = async (): Promise<ChannelSettings | undefined> => {
    const host = await store.read();
    site.current = host === undefined ? undefined : webOrigin(host.binding.cloud);
    return host === undefined ? undefined : channelFiles.settings(host.binding.hostId, hooks.channels.loginUser);
  };
  const uploader = newUploader({
    clock: CLOCK,
    logger: props.logger,
    cloudDir: props.paths.cloudDir,
    store,
    relay: () => holder.relay,
    channels: readSettings,
    port: hooks.channels.port,
    credential: hooks.channels.credential,
    thumbnails: hooks.thumbnails,
    uploadAgent: hooks.uploadAgent,
    announce: (user, body) => {
      holder.channels?.announce(user, body);
    },
  });
  const control = new LoopbackControl({
    port: hooks.channels.port,
    credential: hooks.channels.credential,
    fetch: globalThis.fetch,
    schedule: CLOCK.schedule,
  });
  const artifactFiles = new ArtifactFiles(props.paths.cloudDir);
  const hostId = async (): Promise<string | undefined> => (await store.read())?.binding.hostId;
  const appsFiles = new AppsFiles(props.paths.cloudDir);
  const inference = newInference(props, hooks);
  // Emptied at each start: a file there is only ever one an upload or a read of this run holds.
  const spool = new DiskSpool(join(props.paths.cloudDir, 'spool'));
  spool.sweep();
  const late: { calls?: ApiRelay } = {};
  const channels = new ChannelRelay({
    clock: CLOCK,
    logger: props.logger,
    api: control,
    // docs/plans/archive/applications.md R62, R63, R78: an application's requests and channel.
    applications: {
      control,
      launchOn: appsSwitch(appsFiles, hostId, props.logger),
      filesOn: async () => {
        const id = await hostId();
        const state = storageState({
          stageArtifacts: holder.relay?.artifactsGranted === true,
          stageChannels: holder.relay?.channelsGranted === true,
          channels: await readSettings(),
          artifacts: id === undefined ? undefined : await artifactFiles.stored(id),
        });
        return state.on;
      },
      // Applications R124: the uploader's thumbnail maker, for a host record's thumbnail read over the session.
      thumbnail: thumbnailMaker(hooks.thumbnails, props.logger),
      // Applications R81, R94 (2026-12-07): an upload's parts and a read's file, on the host's disk, of any size.
      spool,
      // The web plan direct-uploads.md: the two signed host routes, the GET through the environment's proxy, and the
      // bucket the mint named while it offers `uploads`.
      direct: {
        cloud: new HttpsUploadsCloud({
          fetch: globalThis.fetch,
          schedule: CLOCK.schedule,
          host: async () => {
            const host = await store.read();
            if (host === undefined) throw new Error('the host is no longer bound');
            return {
              cloud: host.binding.cloud,
              signer: new HostSigner(host.key.privateKey, () => CLOCK.now()),
              token: host.token,
            };
          },
        }),
        get: new HttpsObjectGet({ agentFor: hooks.uploadAgent, schedule: CLOCK.schedule }),
        bucket: () => (holder.relay?.uploadsGranted === true ? holder.relay.bucket : undefined),
      },
    },
    readSettings,
    stageAllows: () => holder.relay?.channelsGranted === true,
    grants: () => holder.relay?.grants ?? [],
    history: (channel) => channelHistory(folder, channel),
    secrets: hooks.channels.secrets,
    consequential: hooks.channels.consequential,
    lastAt: hooks.channels.lastAt,
    telemetry: () => holder.relay?.telemetryOn === true,
    apps: { list: () => installedApps.list(), jobs: hooks.apps.jobs },
    files: uploader,
    started: new StartedFile(props.paths.cloudDir),
    // T9: who may use an application with an API from the website, read with the mode, and the end of that right.
    access: {
      ...hooks.channels.access,
      loginUser: hooks.channels.loginUser,
      minted: () => holder.relay?.mintedGrants ?? [],
      sharing: () => holder.relay?.sharingOn === true,
      // The relay's calls are made below, after the channels they write to: bound here once they are.
      writes: (failure) => {
        late.calls?.cutWrites(failure);
      },
    },
    reported: channelReporter({
      files: channelFiles,
      hostId: async () => (await store.read())?.binding.hostId,
      logger: props.logger,
      now: () => Date.now(),
    }),
  });
  holder.channels = channels;
  // The relay's calls in (docs/plans/chat.md, the Part 2 list S1): a page's API calls, made on loopback under its own
  // session's relay key, their frames in the channel relay's lane.
  const calls = new ApiRelay({
    keys: hooks.channels.sessionKeys,
    control,
    lane: channels,
    clock: CLOCK,
    logger: props.logger,
    secrets: hooks.channels.secrets,
    // The hand-over of the direct path (T11), answered by the relay itself and never by the daemon's HTTP server.
    own: new Map<string, OwnRoute>([
      [HAND_OVER_ROUTE, handOverRoute({ ...hooks.channels.direct, port: hooks.channels.port, logger: props.logger })],
    ]),
  });
  late.calls = calls;
  const api = accessGated(channels, calls);
  const relay = new Relay({
    clock: CLOCK,
    logger: props.logger,
    readHost: () => store.read(),
    files: new RelayFiles(props.paths.cloudDir),
    requestToken: relayTokenRequest({ fetch: globalThis.fetch, schedule: timerSchedule }),
    open: props.openSocket ?? openRelaySocket,
    random: Math.random,
    checkinNow,
    begin: hooks.begin,
    caps: () => ({ memory: sources.memorySource, unified: mac && arch() === 'arm64' }),
    sample: () => metrics.take(),
    usage,
    api,
    // docs/plans/archive/cloud-connect-all.md R12: the channels' hook, with the `switches` frame for each owner's session.
    channels: new SwitchesHook({
      inner: channels,
      read: switchesReader(
        {
          telemetry: () => holder.relay?.telemetryOn === true,
          sharing: () => holder.relay?.sharingOn === true,
          channels: async () => {
            const settings = await readSettings();
            return settings === undefined ? 'off' : effectiveMode(settings).mode;
          },
          files: async () => {
            const id = await hostId();
            const stored = id === undefined ? undefined : await artifactFiles.stored(id);
            return stored?.on === true && stored.agreement?.number === FILES_AGREEMENT_NUMBER;
          },
          apps: async () => {
            const id = await hostId();
            return id !== undefined && (await appsFiles.on(id));
          },
          inference: () => inference.on(),
          // files-tab-redesign R29: on while the thumbnail maker's image has its tag.
          thumbs: thumbnailsReady(hooks.thumbnails),
          // files-delete-rename R8: the relay above is given the uploader as its files hook.
          manage: manageReady(uploader),
          // direct-uploads, `amend-sdk` step 10: the mint's `uploads` and `bucket`, and the channels' mode on.
          s3put: directReady(
            () => ({ uploads: holder.relay?.uploadsGranted === true, bucket: holder.relay?.bucket }),
            async () => {
              const settings = await readSettings();
              return settings === undefined ? 'off' : effectiveMode(settings).mode;
            },
          ),
          // fleet-readings R14: the hardware notice agreed for this host id, and the usage text in force.
          ...settingsSources({
            telemetryOn: () => holder.relay?.telemetryOn === true,
            hostId,
            facts: new HostFactsFile(props.paths.cloudDir),
            texts: agreement,
          }),
        },
        props.logger,
      ),
      schedule: CLOCK.schedule,
      logger: props.logger,
    }),
    inference,
  });
  holder.relay = relay;
  return { relay, channels, uploader, usage };
}

/**
 * The sessions' API sink with the website's access decided first (T9, R220): a call the access can only refuse (any
 * while it is `off`, any but `GET` while `watch`) is ended through its session's ApiOut, within the lane's bounds, and
 * never made, so no key is made for it. The direct path's hand-over is decided as a read (T11): given under `watch`,
 * since the key it leads to reads only there, and refused `switch_off` while the access is off. Cancels and closes go
 * to the calls as they come.
 */
export function accessGated(channels: Pick<ChannelRelay, 'apiRefusal'>, calls: ApiRelay): ApiSink {
  return {
    request: (session, request) => {
      const decided = isHandOver(request.method, request.target) ? { ...request, method: 'GET' as const } : request;
      const refusal = channels.apiRefusal(session.sid, decided);
      if (refusal === undefined) calls.request(session, request);
      else calls.refuse(session, request, refusal);
    },
    cancel: (sid, id) => {
      calls.cancel(sid, id);
    },
    closed: (sid, reason) => {
      calls.closed(sid, reason);
    },
  };
}

/** CC6's inference relay and the switch it reads, for the relay (R38, R40, R41). */
function newInference(props: StartCloudProps, hooks: RelayHooks): RelayInference {
  const inferenceSwitch = new InferenceSwitch(new InferenceFiles(props.paths.cloudDir), props.logger);
  const relay = new InferenceRelay({
    clock: CLOCK,
    every: intervalEvery,
    state: () => inferenceSwitch.state,
    call: hooks.inference.call,
    bounds: hooks.inference.bounds,
    logger: props.logger,
  });
  return {
    hook: relay,
    refresh: (hostId) => inferenceSwitch.refresh(hostId),
    on: () => inferenceSwitch.state.on,
    relayed: () => relay.relayed,
  };
}
