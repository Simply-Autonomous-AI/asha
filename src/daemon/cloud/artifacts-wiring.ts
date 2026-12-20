// Cloud Connect 4's uploader built from the daemon's own parts (the web plan cloud-connect-artifacts.md, Harness): the
// bound cloud's two host routes, the HTTPS `PUT`, the record beside the binding, the five conditions read from the
// relay token, channels.json and artifacts.json, and a returned file's bytes read through the daemon's own
// file-serving route on loopback (`GET /v1/channel/files/<id>`, agent-files R12a), with the relay's own credential
// (docs/plans/chat.md R4; the composition root gives it as the channels' credential); the
// owner's delete of one through its delete there (docs/plans/archive/files-delete-rename.md R11, R14), bounded at 90 s.
//
// The thumbnail maker is given the daemon's own image and runner (thumbnail-wiring.ts): where it has no image — the
// notice not agreed, the VM not readied, the image not yet built — a file is uploaded without a thumbnail and the
// reason is logged (R30).

import { randomBytes } from 'node:crypto';
import type { Agent } from 'node:https';

import { Routes } from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import { timerSchedule, type Schedule } from '../refusal-log/index.js';
import type { BindingStore } from './binding.js';
import { HostSigner } from './client.js';
import type { ChannelSettings } from './channel-settings.js';
import { HttpsArtifactCloud, HttpsObjectPut } from './artifacts-cloud.js';
import { ArtifactRecordFile } from './artifacts-record.js';
import { ArtifactFiles } from './artifacts-settings.js';
import { FileGone, Uploader } from './artifacts.js';
import { LoopbackControl } from './channel-control.js';
import type { Relay } from './relay.js';
import type { RelayClock } from './relay-socket.js';
import { thumbnailMaker, type ThumbnailHooks } from './thumbnail-wiring.js';

/** How long the daemon's file route may take to answer its head (its body streams until done or aborted). */
const HEAD_MS = 10_000;
/** files-delete-rename R13: the daemon's delete of a returned file is bounded by 90 s. */
const REMOVE_MS = 90_000;
const OK = 200;
const NOT_FOUND = 404;

/** A returned file's bytes from the daemon's own file route on loopback; FileGone for an id it holds no file for. */
function loopbackFile(port: () => number, credential: string, schedule: Schedule) {
  return async function* read(fileId: string, signal: AbortSignal): AsyncIterable<Uint8Array> {
    const head = new AbortController();
    const cancel = schedule(() => {
      head.abort(new Error(`the daemon's file route did not answer within ${String(HEAD_MS)} ms`));
    }, HEAD_MS);
    let response: Response;
    try {
      response = await fetch(`http://127.0.0.1:${String(port())}${Routes.channelFiles}/${encodeURIComponent(fileId)}`, {
        headers: { authorization: `Bearer ${credential}` },
        signal: AbortSignal.any([signal, head.signal]),
      });
    } finally {
      cancel();
    }
    if (response.status === NOT_FOUND) throw new FileGone();
    if (response.status !== OK || response.body === null)
      throw new Error(`the daemon's file route answered ${String(response.status)}`);
    yield* response.body as AsyncIterable<Uint8Array>;
  };
}

/**
 * Whether the daemon's own file route holds a returned file, by a `HEAD` on loopback that reads no byte
 * (files-tab-redesign R4, Q8): 200 true, 404 false, any other answer or no answer within {@link HEAD_MS} a failure.
 */
export function loopbackHeld(port: () => number, credential: string, schedule: Schedule) {
  return async function held(fileId: string): Promise<boolean> {
    const head = new AbortController();
    const cancel = schedule(() => {
      head.abort(new Error(`the daemon's file route did not answer a HEAD within ${String(HEAD_MS)} ms`));
    }, HEAD_MS);
    try {
      const response = await fetch(
        `http://127.0.0.1:${String(port())}${Routes.channelFiles}/${encodeURIComponent(fileId)}`,
        {
          method: 'HEAD',
          headers: { authorization: `Bearer ${credential}` },
          signal: head.signal,
        },
      );
      if (response.status === OK) return true;
      if (response.status === NOT_FOUND) return false;
      throw new Error(`the daemon's file route answered a HEAD ${String(response.status)}`);
    } finally {
      cancel();
    }
  };
}

export interface UploaderParts {
  readonly clock: RelayClock;
  readonly logger: Logger;
  readonly cloudDir: string;
  readonly store: Pick<BindingStore, 'read'>;
  readonly relay: () => Relay | undefined;
  readonly channels: () => Promise<ChannelSettings | undefined>;
  readonly port: () => number;
  readonly credential: string;
  /** The thumbnail maker's image and runner. */
  readonly thumbnails: ThumbnailHooks;
  /** The agent an upload address is sent with: a proxy's tunnel where the environment names one (upload-proxy.ts). */
  readonly uploadAgent: (target: URL) => Agent | undefined;
  readonly announce: (user: string, body: Readonly<Record<string, unknown>>) => void;
}

/** The daemon's uploader. */
export function newUploader(parts: UploaderParts): Uploader {
  const files = new ArtifactFiles(parts.cloudDir);
  const hostId = async (): Promise<string | undefined> => (await parts.store.read())?.binding.hostId;
  return new Uploader({
    clock: parts.clock,
    logger: parts.logger,
    random: randomBytes,
    cloud: new HttpsArtifactCloud({
      fetch: globalThis.fetch,
      schedule: timerSchedule,
      host: async () => {
        const host = await parts.store.read();
        if (host === undefined) throw new Error('the host is no longer bound');
        return {
          cloud: host.binding.cloud,
          signer: new HostSigner(host.key.privateKey, () => parts.clock.now()),
          token: host.token,
        };
      },
    }),
    put: new HttpsObjectPut({ agentFor: parts.uploadAgent }),
    bucket: () => parts.relay()?.bucket,
    inputs: async () => {
      const relay = parts.relay();
      const id = await hostId();
      return {
        stageArtifacts: relay?.artifactsGranted === true,
        stageChannels: relay?.channelsGranted === true,
        channels: await parts.channels(),
        artifacts: id === undefined ? undefined : await files.stored(id),
      };
    },
    grants: () => parts.relay()?.grants ?? [],
    read: loopbackFile(parts.port, parts.credential, (run, ms) => parts.clock.schedule(run, ms)),
    held: loopbackHeld(parts.port, parts.credential, (run, ms) => parts.clock.schedule(run, ms)),
    thumbnail: thumbnailMaker(parts.thumbnails, parts.logger),
    records: new ArtifactRecordFile(parts.cloudDir),
    hostId,
    announce: parts.announce,
    // files-delete-rename R11, R14: the daemon's own delete route on loopback, with the relay's own credential.
    remove: (fileId) =>
      new LoopbackControl({ port: parts.port, credential: parts.credential, fetch: globalThis.fetch }).removeFile(
        fileId,
        REMOVE_MS,
      ),
  });
}
