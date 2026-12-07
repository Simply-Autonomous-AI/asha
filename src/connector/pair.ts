// `asha --connector pair` (the web plan cloud-connect-inference.md, R26, R29, R44): binding's device flow with
// `kind: "connector"`. A new Ed25519 key pair, `bind/start` with the computer's own name, the address and code shown
// (in the browser when there is one, else printed with a QR code), then `bind/poll` at the cloud's interval, held to
// 5–60 s and lengthened by `slow_down`, until the person has confirmed the code, chosen the server and approved the
// email. On approval it writes `connector.json` and returns the new local key, which the caller prints once. It never
// starts the daemon or the VM. Every effect is injected: the tests drive a fake cloud and a fake clock.

import type {
  BindStartRequest,
  BindStarted,
  CloudAnswer,
  ConnectorPollAnswer,
  RequestSigner,
} from '../daemon/cloud/client.js';
import { HostSigner } from '../daemon/cloud/client.js';
import { MS_PER_SECOND } from '../daemon/cloud/fields.js';
import { describe } from '../daemon/cloud/scheduler.js';
import { exportHostKey, type HostKey } from '../daemon/cloud/signature.js';
import { visible } from '../shared/visible.js';
import { localKeyHash, type ConnectorRecord } from './store.js';

/** The poll interval's bounds, in seconds, as `--login`'s. */
const POLL_MIN_S = 5;
const POLL_MAX_S = 60;
/** The longest a pairing may take, as `--login`'s: past it the cloud has failed to say `expired` (PRINCIPLES §11). */
const PAIR_BOUND_MS = 3_600_000;

export interface PairIo {
  readonly client: {
    bindStart(cloud: string, request: BindStartRequest): Promise<CloudAnswer<BindStarted>>;
    bindPollConnector(
      cloud: string,
      signer: RequestSigner,
      deviceCode: string,
    ): Promise<CloudAnswer<ConnectorPollAnswer>>;
  };
  readonly newHostKey: () => HostKey;
  /** A new local key (R44). */
  readonly newKey: () => string;
  readonly write: (record: ConnectorRecord) => Promise<void>;
  /** Shows the address: opens it in the browser, or prints it with a QR code. */
  readonly show: (address: string) => Promise<void>;
  readonly say: (line: string) => void;
  readonly sayError: (line: string) => void;
  /** Resolves false after `ms`, or true at the first Ctrl-C. */
  readonly sleep: (ms: number) => Promise<boolean>;
  readonly now: () => number;
}

export interface PairWords {
  readonly cloud: string;
  /** The computer's name, as a server's name is made (D-0011). */
  readonly name: string;
  readonly platform: string;
  readonly version: string;
}

/** What a pairing came to: the local key, or how it ended. */
export type Paired =
  | { readonly kind: 'paired'; readonly key: string; readonly record: ConnectorRecord }
  | { readonly kind: 'failed' }
  | { readonly kind: 'interrupted' };

function interval(seconds: number): number {
  return Math.min(Math.max(seconds, POLL_MIN_S), POLL_MAX_S);
}

/** R26: one pairing, from `bind/start` to `connector.json` written. */
export async function pair(io: PairIo, words: PairWords): Promise<Paired> {
  const key = io.newHostKey();
  const started = await io.client.bindStart(words.cloud, {
    publicKey: key.publicKey,
    name: words.name,
    platform: words.platform,
    version: words.version,
    kind: 'connector',
  });
  if (started.kind !== 'ok') {
    io.sayError(`✗ the cloud did not start the pairing: ${visible(describe(started))}`);
    return { kind: 'failed' };
  }
  const { value } = started;
  io.say(`To pair this computer, open ${visible(value.verificationUri)} and enter the code ${value.userCode}`);
  await io.show(value.verificationUri);
  io.say(
    'Choose the server it may reach, then approve the pairing from the email SimplyAutonomous.AI sends you. Waiting…',
  );
  const signer = new HostSigner(key.privateKey, io.now);
  const bound = io.now() + PAIR_BOUND_MS;
  const state = { every: interval(value.interval), unreachableSaid: false };
  while (io.now() < bound) {
    if (await io.sleep(state.every * MS_PER_SECOND)) return { kind: 'interrupted' };
    const answer = await io.client.bindPollConnector(words.cloud, signer, value.deviceCode);
    const outcome = polled(io, signer, state, answer);
    if (outcome === 'again') continue;
    if (outcome === 'failed') return { kind: 'failed' };
    if (answer.kind === 'ok' && answer.value.status === 'bound') return paired(io, words.cloud, key, answer.value);
  }
  io.sayError('✗ the cloud did not finish the pairing within an hour: run asha --connector pair again');
  return { kind: 'failed' };
}

/** What one poll's answer means: poll again, the pairing is bound, or it has failed (said). */
function polled(
  io: PairIo,
  signer: HostSigner,
  state: { every: number; unreachableSaid: boolean },
  answer: CloudAnswer<ConnectorPollAnswer>,
): 'again' | 'bound' | 'failed' {
  if (answer.kind === 'clock_skew') {
    signer.correct(answer.serverTime);
    return 'again';
  }
  if (answer.kind === 'unreachable' || answer.kind === 'unavailable') {
    if (!state.unreachableSaid) io.say('Cannot reach the SimplyAutonomous.AI cloud; trying again…');
    state.unreachableSaid = true;
    return 'again';
  }
  if (answer.kind !== 'ok') {
    io.sayError(`✗ ${visible(describe(answer))}`);
    return 'failed';
  }
  const poll = answer.value;
  if (poll.status === 'pending') return 'again';
  if (poll.status === 'slow_down') {
    state.every = interval(Math.max(state.every, poll.interval));
    return 'again';
  }
  if (poll.status === 'bound') return 'bound';
  if (poll.status === 'refused') io.sayError(`✗ the cloud refused the pairing (${poll.reason})`);
  else
    io.sayError(`✗ the ${poll.reason === 'code' ? 'code' : 'approval email'} expired: run asha --connector pair again`);
  return 'failed';
}

async function paired(
  io: PairIo,
  cloud: string,
  key: HostKey,
  poll: Extract<ConnectorPollAnswer, { readonly status: 'bound' }>,
): Promise<Paired> {
  const local = io.newKey();
  const record: ConnectorRecord = {
    cloud,
    connectorId: poll.connectorId,
    hostId: poll.hostId,
    hostName: poll.hostName,
    hostPublicKey: poll.hostPublicKey,
    privateKey: exportHostKey(key.privateKey),
    token: poll.connectorToken,
    expiresAt: poll.expiresAt,
    keyHash: localKeyHash(local),
  };
  await io.write(record);
  return { kind: 'paired', key: local, record };
}
