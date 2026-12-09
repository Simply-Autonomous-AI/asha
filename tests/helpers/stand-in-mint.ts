// A stand-in of the cloud's two host routes a bound daemon calls (`/hosts/checkin` and `/hosts/relay-token`, answered
// as infra's routes answer), and a home bound to it with its relay live: enough for a daemon to hold its doorbell on a
// LoopbackAppSync (tests/helpers/loopback-appsync.ts). For tests/integration/daemon-exit.test.ts; the relay's own paths
// are tests/integration/cloud-relay-paths.test.ts's, with a stand-in of their own that also signs a tab's tokens.

import { createSign, generateKeyPairSync } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { bindingStore } from '../../src/daemon/cloud/index.js';
import { hstOfHostId } from '../../src/daemon/cloud/relay-api.js';
import { RelayFiles } from '../../src/daemon/cloud/relay-settings.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { isAlive } from '../../src/daemon/process/index.js';
import { harnessPaths, insideGitTree } from '../../src/shared/paths.js';
import { RecordingLogger } from './fakes.js';

/** Any host id of the binding's 16 bytes, and any account and caller id of 40 hex digits: these are fixed. */
const HOST_ID_BYTES = 16;
const HOST_ID_FILL = 0x0e;
const ID_PAIRS = 20;
const HOST_ID = Buffer.alloc(HOST_ID_BYTES, HOST_ID_FILL).toString('base64url');
const HST = hstOfHostId(HOST_ID);
const ACCT = 'b2'.repeat(ID_PAIRS);
const CAL = 'cb'.repeat(ID_PAIRS);
/** The stage's two Event API names, as the mint gives them: the daemon's socket is pointed at the stand-in instead. */
export const MINT_HOSTS = {
  http: 'exit.appsync-api.us-west-2.amazonaws.com',
  realtime: 'exit.appsync-realtime-api.us-west-2.amazonaws.com',
};
/** The doorbell channel a daemon bound by `bindHome` subscribes to. */
export const MINT_BELL = `/bell/${ACCT}/${HST}`;
const RSA_BITS = 2_048;
const RSA = generateKeyPairSync('rsa', { modulusLength: RSA_BITS });
const PEM = RSA.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const SECOND_MS = 1_000;
const TOKEN_SECONDS = 3_600;
const DAY_MS = 86_400_000;
/** The check-in interval the cloud answers, in seconds: longer than any test. */
const CHECKIN_SECONDS = 3_600;
const OK = 200;
const NOT_FOUND = 404;
/** A home is private to its user. */
const HOME_MODE = 0o700;

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A relay token, a compact JWS signed with the stand-in's key, as the mint signs one. */
function relayToken(): string {
  const iat = Math.floor(Date.now() / SECOND_MS);
  const claims = { aud: 'sa-relay', rol: 'host', acct: ACCT, hst: HST, stg: 'beta', iat, exp: iat + TOKEN_SECONDS };
  const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'sa-relay+jwt' })}.${b64(claims)}`;
  return `${input}.${createSign('RSA-SHA256').update(input).sign(RSA.privateKey).toString('base64url')}`;
}

/** The stand-in on a loopback port: its base URL, and every call by method and path. */
export async function standInMint(): Promise<{
  readonly server: Server;
  readonly base: string;
  readonly calls: string[];
}> {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? '';
    calls.push(`${request.method ?? ''} ${path}`);
    request.resume();
    request.on('end', () => {
      const answer = (status: number, body: unknown): void => {
        response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      };
      if (path === '/hosts/checkin') answer(OK, { interval: CHECKIN_SECONDS });
      else if (path === '/hosts/relay-token')
        answer(OK, {
          token: relayToken(),
          acct: ACCT,
          hst: HST,
          ocal: CAL,
          keys: [{ kid: 'k1', publicKey: PEM }],
          hosts: MINT_HOSTS,
          channels: false,
          artifacts: false,
          grants: [],
        });
      else answer(NOT_FOUND, { error: 'not_found' });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, calls };
}

/** `home` bound to the stand-in at `cloud`, its relay live with telemetry on. */
export async function bindHome(home: string, cloud: string): Promise<void> {
  await mkdir(home, { recursive: true, mode: HOME_MODE });
  const paths = harnessPaths({ ASHA_HOME: home });
  await bindingStore(paths, new RecordingLogger(), process.pid, isAlive, insideGitTree).save(
    {
      cloud,
      hostId: HOST_ID,
      name: 'exit-test',
      userName: 'exit-account',
      tokenExpiresAt: new Date(Date.now() + DAY_MS).toISOString(),
      boundAt: new Date().toISOString(),
    },
    newHostKey().privateKey,
    'host.token.exit-test',
  );
  await new RelayFiles(paths.cloudDir).writeSettings({ hostId: HOST_ID, live: true, telemetry: true, sharing: false });
}
