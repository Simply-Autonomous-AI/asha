// Cloud Connect 1's daemon side (docs/plans/cloud-connect-binding.md): the one call the daemon's composition makes at
// start, and the stop it makes at its stop. Everything here is built from the daemon's own paths, logger and identity;
// the network is `fetch` to the bound cloud's address only, and only while a binding exists (the web plan's R21).

import { statfs } from 'node:fs/promises';
import { arch, freemem, loadavg, platform, totalmem } from 'node:os';

import type { HarnessPaths } from '../../shared/paths.js';
import type { Logger } from '../log.js';
import { timerSchedule } from '../refusal-log/index.js';
import { FileSecretStore } from '../secrets/index.js';
import { BindingStore } from './binding.js';
import { HttpsCloudClient } from './client.js';
import { ExecCommandRunner } from '../process/index.js';
import { SystemMemoryReader } from '../resources/reader.js';
import { HostMetrics, osMemory, readerMemory, type MetricSources } from './host-metrics.js';
import { relayTokenRequest } from './relay-api.js';
import { RelayFiles } from './relay-settings.js';
import type { RelayClock, SocketLike } from './relay-socket.js';
import { Relay } from './relay.js';
import { TranscriptFolder, nodeTranscriptFiles, transcriptsDir } from '../transcripts/index.js';
import { ChannelRelay } from './channel-relay.js';
import { LoopbackControl } from './channel-control.js';
import { ChannelFiles, channelHistory, type ChannelSettings } from './channel-settings.js';
import type { Uploader } from './artifacts.js';
import { newUploader } from './artifacts-wiring.js';
import { CheckinScheduler } from './scheduler.js';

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
  /** The loaded models' catalogue ids. */
  readonly models: () => readonly string[];
  /** Cloud Connect 3's live channels (the web plan cloud-connect-live-channels): what its relay needs of the daemon. */
  readonly channels: {
    /** The control API's loopback port. */
    readonly port: () => number;
    readonly credential: string;
    /** What no relayed text may hold: the transcripts' secrets (R29). */
    readonly secrets: () => readonly string[];
    readonly consequential: (handle: string, tool: string) => boolean;
    /** The user a binding with no stored fields is read with; never posted as, since its mode is off (R1). */
    readonly loginUser: string;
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
  const scheduler = new CheckinScheduler({
    store,
    client: new HttpsCloudClient({ fetch: globalThis.fetch, schedule: timerSchedule, now: () => Date.now() }),
    schedule: timerSchedule,
    now: () => Date.now(),
    logger: props.logger,
    report: { version: props.version, build: props.build, platform: hostPlatform() },
    startedAt: Date.now(),
    lastActivity: props.lastActivity,
    ...(props.relay === undefined
      ? {}
      : { state: () => box.relay?.checkinState() ?? 'off', afterCheckin: () => box.relay?.atCheckin() }),
  });
  if (props.relay === undefined) {
    scheduler.start();
    return scheduler;
  }
  const made = newRelay(props, props.relay, store, () => {
    scheduler.checkNow();
  });
  box.relay = made.relay;
  void startRelay(made, props.logger);
  scheduler.start();
  return {
    stop: async () => {
      made.channels.stop();
      made.uploader.stop();
      await Promise.all([scheduler.stop(), made.relay.stop()]);
    },
  };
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

const CLOCK: RelayClock = { now: () => Date.now(), schedule: timerSchedule };

/** The relay of this daemon, from its own paths and hooks; the network is the bound cloud and the mint's AppSync. */
function newRelay(
  props: StartCloudProps,
  hooks: RelayHooks,
  store: ReturnType<typeof bindingStore>,
  checkinNow: () => void,
): { readonly relay: Relay; readonly channels: ChannelRelay; readonly uploader: Uploader } {
  const mac = platform() === 'darwin';
  const sources: MetricSources = {
    memorySource: mac ? 'vm_stat' : 'os',
    memory: mac
      ? readerMemory(
          new SystemMemoryReader({
            runner: new ExecCommandRunner(),
            hwMemsizeBytes: totalmem,
            now: () => performance.now(),
            logger: props.logger,
          }),
        )
      : osMemory({ totalmem, freemem }),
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
  };
  const metrics = new HostMetrics(sources, CLOCK, props.logger);
  const folder = new TranscriptFolder({ dir: transcriptsDir(props.paths.logsDir), files: nodeTranscriptFiles });
  const channelFiles = new ChannelFiles(props.paths.cloudDir);
  const holder: { relay?: Relay; channels?: ChannelRelay } = {};
  const readSettings = async (): Promise<ChannelSettings | undefined> => {
    const host = await store.read();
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
    announce: (user, body) => {
      holder.channels?.announce(user, body);
    },
  });
  const channels = new ChannelRelay({
    clock: CLOCK,
    logger: props.logger,
    api: new LoopbackControl({
      port: hooks.channels.port,
      credential: hooks.channels.credential,
      fetch: globalThis.fetch,
    }),
    readSettings,
    stageAllows: () => holder.relay?.channelsGranted === true,
    grants: () => holder.relay?.grants ?? [],
    history: (channel) => channelHistory(folder, channel),
    secrets: hooks.channels.secrets,
    consequential: hooks.channels.consequential,
    files: uploader,
  });
  holder.channels = channels;
  const relay = new Relay({
    clock: CLOCK,
    logger: props.logger,
    readHost: () => store.read(),
    files: new RelayFiles(props.paths.cloudDir),
    requestToken: relayTokenRequest({ fetch: globalThis.fetch, schedule: timerSchedule }),
    open: (url, protocols): SocketLike => new WebSocket(url, protocols),
    random: Math.random,
    checkinNow,
    begin: hooks.begin,
    caps: () => ({ memory: sources.memorySource, unified: mac && arch() === 'arm64' }),
    sample: () => metrics.take(),
    channels,
  });
  holder.relay = relay;
  return { relay, channels, uploader };
}
