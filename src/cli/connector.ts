// `asha --connector …` (the web plan cloud-connect-inference.md, R44, R54; "Harness", `src/cli/connector.ts`): the
// connector on a person's own computer, which carries a coding tool's OpenAI requests to their own ASHA server. It
// never starts the daemon or the VM: everything here is the connector's own file and its own calls to the cloud.
//
// `pair` runs binding's device flow with `kind: "connector"` (pair.ts) and refuses while `connector.json` exists (R54);
// `serve` starts the local endpoint (server.ts) on the session client (session.ts); `key`, `status` and `forget` work
// on the file alone.

import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

import { harnessPaths } from '../shared/paths.js';
import { EXIT } from '../shared/lines.js';
import { visible } from '../shared/visible.js';
import { httpsConnectorApi, type ConnectorApi } from '../connector/api.js';
import { pair, type PairIo } from '../connector/pair.js';
import { startConnectorServer, type ConnectorServer, type ConnectorServerProps } from '../connector/server.js';
import { ConnectorSession } from '../connector/session.js';
import { DEFAULT_CLOUD, HttpsCloudClient, cloudAddress } from '../daemon/cloud/client.js';
import { hostPlatform, openRelaySocket } from '../daemon/cloud/index.js';
import { newHostSessionKey } from '../daemon/cloud/relay-crypto.js';
import { RelayConnection } from '../daemon/cloud/relay-socket.js';
import { newHostKey } from '../daemon/cloud/signature.js';
import { JsonLinesLogger } from '../daemon/log.js';
import { timerSchedule } from '../daemon/refusal-log/index.js';
import { encodeQr, qrFits, renderQr } from './qr.js';
import { canOpenBrowser, serverName } from './login.js';
import {
  ConnectorFileCorrupt,
  ConnectorFileUnsafe,
  ConnectorStore,
  localKeyHash,
  newLocalKey,
  type ConnectorRecord,
} from '../connector/store.js';
import type { Ctx } from './commands.js';
import { join } from 'node:path';

/** The address a tool is pointed at (R26, R42). */
export const CONNECTOR_BASE_URL = 'http://127.0.0.1:11473/v1';

const USAGE =
  '--connector takes one verb: pair [cloud=<address>] [no-browser], serve [port=<n>], key, status or forget\n';
const DEFAULT_PORT = 11_473;
const MAX_PORT = 65_535;
/** How long the browser's opener may take to exit (as --login's). */
const BROWSER_OPEN_MS = 10_000;
const NONE = 'No connector is paired on this computer.\n';

/** What `--connector` reaches beyond the CLI's context: injected, so each is testable. */
export interface ConnectorIo {
  readonly store: Pick<ConnectorStore, 'read' | 'write' | 'remove' | 'file'>;
  readonly api: Pick<ConnectorApi, 'forget'>;
  /** A new local key (R44). */
  readonly newKey: () => string;
  /** `pair`'s cloud and effects (pair.ts): absent in the tests of the other verbs. */
  readonly pair?: Pick<PairIo, 'client' | 'newHostKey' | 'show' | 'sleep'> & {
    readonly hostName: () => string;
    readonly platform: string;
  };
  /** `serve`'s session and endpoint (session.ts, server.ts). */
  readonly serve?: {
    readonly link: (
      store: ConnectorIo['store'],
      record: ConnectorRecord,
    ) => Pick<ConnectorSession, 'request' | 'close'>;
    readonly start: (props: ConnectorServerProps) => Promise<ConnectorServer>;
  };
}

/** `open`s the address within 10 s; else prints it with a QR code (R26, as `--login`'s R18). */
async function showAddress(ctx: Ctx, platform: string, noBrowser: boolean, address: string): Promise<void> {
  let opened = false;
  if (!noBrowser && canOpenBrowser(ctx.env, platform)) {
    try {
      const opener = ctx.portal.open(address);
      let cancel: () => void = () => undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        cancel = timerSchedule(() => {
          resolve('timeout');
        }, BROWSER_OPEN_MS);
      });
      const exited = await Promise.race([opener.exited, timedOut]);
      cancel();
      if (exited === 'timeout') opener.kill();
      opened = exited === 0;
    } catch (error) {
      ctx.progress(
        `› the browser could not be opened: ${visible(error instanceof Error ? error.message : String(error))}\n`,
      );
    }
  }
  if (opened) ctx.stdout('It is open in your browser.\n');
  else if (qrFits(address)) ctx.stdout(`Or scan this with your phone:\n${renderQr(encodeQr(address))}\n`);
}

function productionIo(ctx: Ctx, noBrowser: boolean): ConnectorIo {
  const home = harnessPaths(ctx.env).home;
  const api = httpsConnectorApi({ fetch: ctx.fetch, now: ctx.now });
  const platform = hostPlatform();
  const interrupted = ctx.interrupt().then(() => true);
  return {
    store: new ConnectorStore(join(home, 'connector')),
    api,
    newKey: () => newLocalKey(),
    pair: {
      client: new HttpsCloudClient({ fetch: ctx.fetch, schedule: timerSchedule, now: ctx.now }),
      newHostKey,
      show: (address) => showAddress(ctx, platform, noBrowser, address),
      sleep: (ms) => Promise.race([ctx.sleep(ms).then(() => false), interrupted]),
      hostName: () => hostname(),
      platform,
    },
    serve: {
      link: (store, record) => {
        const clock = { now: ctx.now, elapsed: () => performance.now(), schedule: timerSchedule };
        let current = record;
        const log = new JsonLinesLogger({
          file: join(home, 'connector', 'connector.log'),
          echo: (line) => {
            ctx.stderr(`${line}\n`);
          },
          clock: () => new Date(ctx.now()),
        });
        return new ConnectorSession({
          record: () => current,
          saveRecord: async (record) => {
            await store.write(record);
            current = record;
          },
          api,
          connect: (hosts, token) =>
            RelayConnection.connect(
              { open: openRelaySocket, clock, random: randomBytes, logger: log, role: 'connector' },
              hosts,
              token,
            ),
          clock,
          random: randomBytes,
          newKey: () => newHostSessionKey(),
          log,
        });
      },
      start: startConnectorServer,
    },
  };
}

export function connectorCommand(ctx: Ctx, args: readonly string[]): Promise<number> {
  return connector(ctx, args, productionIo(ctx, args.includes('no-browser')));
}

/** The lines that give a tool the connector's address and key (R26, R44): the key is printed here and nowhere else. */
function keyLines(key: string): string {
  return [
    `Local key:  ${key}`,
    `Base URL:   ${CONNECTOR_BASE_URL}`,
    'Put both in your tool (an OpenAI-compatible provider, the key as its API key). The key is shown only now:',
    'asha --connector key makes a new one and the old one stops working.',
    '',
  ].join('\n');
}

/** `asha --connector key`: a new local key, its hash stored in place of the old one's (R44). */
async function key(ctx: Ctx, io: ConnectorIo, record: ConnectorRecord): Promise<number> {
  const made = io.newKey();
  await io.store.write({ ...record, keyHash: localKeyHash(made) });
  ctx.stdout(keyLines(made));
  return EXIT.ok;
}

function status(ctx: Ctx, record: ConnectorRecord): number {
  const expired = Date.parse(record.expiresAt) <= ctx.now();
  ctx.stdout(
    [
      `paired with:    ${visible(record.hostName)} (${visible(record.hostId)})`,
      `cloud:          ${visible(record.cloud)}`,
      `connector id:   ${record.connectorId}`,
      `token expires:  ${visible(record.expiresAt)}${expired ? ' (expired: run asha --connector forget, then pair again)' : ''}`,
      `base URL:       ${CONNECTOR_BASE_URL}`,
      '',
    ].join('\n'),
  );
  return EXIT.ok;
}

/** R54: the cloud's record deleted first; the file kept, and said so, when that fails. */
async function forget(ctx: Ctx, io: ConnectorIo, record: ConnectorRecord): Promise<number> {
  const answer = await io.api.forget(record);
  if (answer.kind === 'ok' || answer.kind === 'revoked') {
    await io.store.remove();
    ctx.stdout(
      answer.kind === 'ok'
        ? `Forgot the connector paired with ${visible(record.hostName)}: the cloud and this computer hold nothing of it.\n`
        : `The cloud had already revoked the connector paired with ${visible(record.hostName)}; ${io.store.file} is removed.\n`,
    );
    return EXIT.ok;
  }
  const why =
    answer.kind === 'off' || answer.kind === 'relay_off' || answer.kind === 'capped'
      ? "this stage's cloud offers no connectors now"
      : visible(answer.detail);
  ctx.stderr(
    `✗ the cloud could not forget this connector (${why}); ${io.store.file} is kept: run asha --connector forget again\n`,
  );
  return EXIT.failed;
}

/** `pair`'s and `serve`'s words, or undefined when one is not theirs. */
function wordsOf(
  verb: string,
  rest: readonly string[],
): { cloud: string; noBrowser: boolean; port: number } | undefined {
  let cloud = DEFAULT_CLOUD;
  let noBrowser = false;
  let port = DEFAULT_PORT;
  for (const word of rest) {
    if (verb === 'pair' && word === 'no-browser') noBrowser = true;
    else if (verb === 'pair' && word.startsWith('cloud=')) {
      const address = cloudAddress(word.slice('cloud='.length));
      if (!('origin' in address)) return undefined;
      cloud = address.origin;
    } else if (verb === 'serve' && word.startsWith('port=')) {
      port = Number(word.slice('port='.length));
      if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) return undefined;
    } else return undefined;
  }
  return { cloud, noBrowser, port };
}

/** R26, R54: refused while `connector.json` exists; else the device flow, and the local key printed once. */
async function pairVerb(ctx: Ctx, io: ConnectorIo, cloud: string): Promise<number> {
  const effects = io.pair;
  if (effects === undefined) throw new Error('asha --connector pair was run without its effects');
  const paired = await pair(
    {
      ...effects,
      newKey: io.newKey,
      write: (record) => io.store.write(record),
      say: (line) => {
        ctx.stdout(`${line}\n`);
      },
      sayError: (line) => {
        ctx.stderr(`${line}\n`);
      },
      now: ctx.now,
    },
    { cloud, name: serverName(effects.hostName()), platform: effects.platform, version: ctx.version },
  );
  if (paired.kind === 'interrupted') return EXIT.interrupted;
  if (paired.kind === 'failed') return EXIT.failed;
  ctx.stdout(`Paired with ${visible(paired.record.hostName)}.\n${keyLines(paired.key)}`);
  return EXIT.ok;
}

/** R42: the local endpoint on 127.0.0.1 until Ctrl-C; a port in use exits 1 naming `port=`. */
async function serveVerb(ctx: Ctx, io: ConnectorIo, record: ConnectorRecord, port: number): Promise<number> {
  const effects = io.serve;
  if (effects === undefined) throw new Error('asha --connector serve was run without its effects');
  const link = effects.link(io.store, record);
  let server: ConnectorServer;
  try {
    server = await effects.start({ keyHash: Buffer.from(record.keyHash, 'hex'), port, link });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    ctx.stderr(`✗ port ${String(port)} is in use on 127.0.0.1: name another with port=<n>\n`);
    return EXIT.failed;
  }
  ctx.stdout(
    `Serving ${visible(record.hostName)}'s models at http://127.0.0.1:${String(server.port)}/v1 for the tools on this computer. Ctrl-C stops it.\n`,
  );
  await ctx.interrupt();
  link.close();
  await server.close();
  return EXIT.ok;
}

/** `serve`, `key`, `status` or `forget` with nothing paired: the first two fail, the others say so. */
function unpaired(ctx: Ctx, verb: string): number {
  if (verb === 'key' || verb === 'serve') {
    ctx.stderr(
      `${NONE}${verb === 'key' ? 'A local key is made when one is paired' : 'Pair one first'}: asha --connector pair.\n`,
    );
    return EXIT.failed;
  }
  ctx.stdout(verb === 'forget' ? `${NONE}There is nothing to forget.\n` : NONE);
  return EXIT.ok;
}

/** `asha --connector pair|serve|key|status|forget`. */
export async function connector(ctx: Ctx, args: readonly string[], io: ConnectorIo): Promise<number> {
  const [verb = '', ...rest] = args;
  const words = wordsOf(verb, rest);
  const verbs = ['pair', 'serve', 'key', 'status', 'forget'];
  if (!verbs.includes(verb) || words === undefined) {
    ctx.stderr(USAGE);
    return EXIT.usage;
  }
  let record: ConnectorRecord | undefined;
  try {
    record = await io.store.read();
  } catch (error) {
    if (!(error instanceof ConnectorFileUnsafe) && !(error instanceof ConnectorFileCorrupt)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  if (verb === 'pair') {
    if (record === undefined) return pairVerb(ctx, io, words.cloud);
    ctx.stderr(
      `✗ this computer is already paired with ${visible(record.hostName)}: run asha --connector forget first, then pair again\n`,
    );
    return EXIT.usage;
  }
  if (record === undefined) return unpaired(ctx, verb);
  if (verb === 'serve') return serveVerb(ctx, io, record, words.port);
  if (verb === 'key') return key(ctx, io, record);
  if (verb === 'status') return status(ctx, record);
  return forget(ctx, io, record);
}
