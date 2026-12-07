// The binding of this host to a SimplyAutonomous.AI account (Cloud Connect 1, docs/plans/archive/cloud-connect-binding.md; the
// web plan's R19, R20, R22–R24). Three kinds of state, each in one place:
//
// - the host's private key and its host token: secrets of the module id `cloud`, kept by the secret store (one 0600
//   file, `ASHA_HOME/secrets/cloud.json`), never in a log, `daemon.json` or command output;
// - the binding itself — cloud address, host id, the server's name, the account's user name, the token's expiry —
//   `ASHA_HOME/cloud/binding.json`, 0600 in a 0700 folder: present exactly when the host is bound;
// - what the daemon last did: `cloud/status.json` (the last check-in's time and result, the next one's time) and
//   `cloud/last-use` (the daemon's last-activity time, kept across restarts).
//
// The binding file is written last, so a half-made binding is never read as bound; on removal the secrets go first,
// so nothing that could be replayed outlives an unbind, and a binding file left without them reads as corrupt, never
// as bound. The daemon and the CLI both write here: every save, renewal and removal holds `cloud/cloud.lock`, waiting a
// few seconds for another holder, and each file write is whole, by rename (writePrivateFile).

import { chmod, lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import type { KeyObject } from 'node:crypto';
import type { Logger } from '../log.js';
import { LockHeld, acquirePidLock } from '../process/index.js';
import { writePrivateFile } from '../private-file/index.js';
import type { SecretStore } from '../secrets/index.js';
import { byCodeUnit } from '../../shared/order.js';
import { cloudAddress } from './client.js';
import { accountName, hostToken, isoTime, objectOf, shown } from './fields.js';
import { exportHostKey, importHostKey, type HostKey } from './signature.js';

/** The secret store's module id for the binding: reserved for Cloud Connect. */
const CLOUD_MODULE = 'cloud';
const KEY_SECRET = 'HOST_KEY';
const TOKEN_SECRET = 'HOST_TOKEN';

/** The binding, as `binding.json` holds it: nothing in it is a secret. */
export interface Binding {
  /** The cloud's origin: `https://api.simplyautonomous.ai`. */
  readonly cloud: string;
  readonly hostId: string;
  /** The server's name as `--login` sent it. */
  readonly name: string;
  /** The account the server is bound to. */
  readonly userName: string;
  /** When the host token expires, ISO 8601. */
  readonly tokenExpiresAt: string;
  readonly boundAt: string;
}

/** A bound host: its binding, key and token. */
export interface BoundHost {
  readonly binding: Binding;
  readonly key: HostKey;
  readonly token: string;
}

/** What the last check-in came to, as `status.json` holds it for `--cloud status` (R23, R24). */
export interface CheckinStatus {
  /** The binding it was for: a status of an earlier binding is not this one's. */
  readonly hostId: string;
  readonly at: string;
  readonly result: 'ok' | 'clock_skew' | 'unbound' | 'expired' | 'failed';
  /** For `failed`: what failed, never a token or key. */
  readonly detail?: string;
  /** For `clock_skew`: how many minutes this machine's clock is off. */
  readonly skewMinutes?: number;
  /** When the daemon checks in next, while it runs; absent once it has stopped checking in. */
  readonly nextAt?: string;
}

/** A binding file that is not the store's own shape, or a binding without its key or token: never read as unbound. */
export class BindingCorrupt extends Error {
  constructor(
    readonly file: string,
    detail: string,
  ) {
    super(`${file}: ${detail}; run asha --logout to remove the binding, then asha --login to bind again`);
    this.name = 'BindingCorrupt';
  }
}

export interface BindingStoreProps {
  /** `ASHA_HOME/cloud`. */
  readonly dir: string;
  /** `ASHA_HOME/cloud/binding.json`. */
  readonly file: string;
  readonly secrets: SecretStore;
  /** `cloud.lock`'s owner and its liveness check (acquirePidLock). */
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly logger: Logger;
  /** The wait between two tries of a held lock: a timer in production, the test's own in a test. */
  readonly wait?: (ms: number) => Promise<void>;
}

/** A held lock is tried this many times, this far apart, before its LockHeld is thrown: about five seconds. */
const LOCK_TRIES = 20;
const LOCK_RETRY_MS = 250;
/** The server's name's longest (R17, R36). */
const NAME_MAX = 40;

/** The folder's mode: this user only. */
const DIR_MODE = 0o700;
/** The permission bits of a mode. */
const PERMISSION_BITS = 0o777;
/** The files' JSON indent. */
const JSON_INDENT = 2;

const BINDING_KEYS = ['boundAt', 'cloud', 'hostId', 'name', 'tokenExpiresAt', 'userName'] as const;
const RESULTS: readonly CheckinStatus['result'][] = ['ok', 'clock_skew', 'unbound', 'expired', 'failed'];

/** A binding.json's fields, each of its form: the cloud an address `cloudAddress` admits (R17), the times strict. */
function isBinding(fields: Readonly<Record<string, unknown>>): fields is Readonly<Record<string, unknown>> & Binding {
  const cloud = fields['cloud'];
  return (
    typeof cloud === 'string' &&
    'origin' in cloudAddress(cloud) &&
    shown(fields['hostId']) !== undefined &&
    shown(fields['name'], NAME_MAX) !== undefined &&
    accountName(fields['userName']) !== undefined &&
    isoTime(fields['tokenExpiresAt']) !== undefined &&
    isoTime(fields['boundAt']) !== undefined
  );
}

function isResult(value: unknown): value is CheckinStatus['result'] {
  return typeof value === 'string' && (RESULTS as readonly string[]).includes(value);
}

/** A status.json's fields: the binding's host id, a strict time and one of the five results; the rest as written. */
function isStatus(
  fields: Readonly<Record<string, unknown>>,
): fields is Readonly<Record<string, unknown>> & CheckinStatus {
  const { detail, skewMinutes, nextAt } = fields;
  return (
    shown(fields['hostId']) !== undefined &&
    isoTime(fields['at']) !== undefined &&
    isResult(fields['result']) &&
    (detail === undefined || typeof detail === 'string') &&
    (skewMinutes === undefined || (typeof skewMinutes === 'number' && Number.isInteger(skewMinutes))) &&
    (nextAt === undefined || isoTime(nextAt) !== undefined)
  );
}

/** A file's text, or undefined when it does not exist. */
async function readIfThere(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function parseBinding(file: string, text: string): Binding {
  const fields = objectOf(text);
  if (fields === undefined) throw new BindingCorrupt(file, 'it is not a JSON object');
  const keys = Object.keys(fields).sort(byCodeUnit);
  if (keys.join() !== [...BINDING_KEYS].join() || !BINDING_KEYS.every((k) => typeof fields[k] === 'string'))
    throw new BindingCorrupt(file, `it does not hold exactly ${BINDING_KEYS.join(', ')}, each a string`);
  if (!isBinding(fields))
    throw new BindingCorrupt(
      file,
      'a field is not of its form (an https cloud address, ISO 8601 times, names without control characters)',
    );
  return fields;
}

function parseStatus(file: string, text: string): CheckinStatus {
  const fields = objectOf(text);
  if (fields === undefined || !isStatus(fields)) throw new BindingCorrupt(file, 'it is not a check-in status');
  return fields;
}

/** The binding, its secrets and the daemon's notes, under `ASHA_HOME`. */
export class BindingStore {
  constructor(private readonly props: BindingStoreProps) {}

  private get statusFile(): string {
    return join(this.props.dir, 'status.json');
  }

  private get lastUseFile(): string {
    return join(this.props.dir, 'last-use');
  }

  /** The bound host, or undefined when there is no binding. A binding without its key or token throws BindingCorrupt. */
  async read(): Promise<BoundHost | undefined> {
    const text = await readIfThere(this.props.file);
    if (text === undefined) return undefined;
    const binding = parseBinding(this.props.file, text);
    const secrets = await this.props.secrets.get(CLOUD_MODULE);
    const stored = secrets[KEY_SECRET];
    const token = secrets[TOKEN_SECRET];
    if (stored === undefined || token === undefined)
      throw new BindingCorrupt(this.props.file, "the secret store holds no key or no token for it (module 'cloud')");
    // A token no request could carry (a newline, a NUL): never sent, and never quoted.
    if (hostToken(token) === undefined)
      throw new BindingCorrupt(this.props.file, "the stored token is not of the contract's form (module 'cloud')");
    let key: HostKey;
    try {
      key = importHostKey(stored);
    } catch {
      // Never the parser's message: the key's bytes stay unsaid.
      throw new BindingCorrupt(this.props.file, 'the stored key is not an Ed25519 private key');
    }
    return { binding, key, token };
  }

  /** The binding file alone, or undefined: for `--cloud status`, which needs no secret. */
  async readBinding(): Promise<Binding | undefined> {
    const text = await readIfThere(this.props.file);
    return text === undefined ? undefined : parseBinding(this.props.file, text);
  }

  /** Stores a new binding: the key and token first, the binding file last. The secret store's refusals propagate. */
  async save(binding: Binding, privateKey: KeyObject, token: string): Promise<void> {
    if (hostToken(token) === undefined) throw new Error("the host token is not of the contract's form: not stored");
    await this.locked(async () => {
      await this.props.secrets.set(CLOUD_MODULE, KEY_SECRET, exportHostKey(privateKey));
      await this.props.secrets.set(CLOUD_MODULE, TOKEN_SECRET, token);
      await this.writeFile(this.props.file, binding);
    });
  }

  /**
   * Keeps a renewed token (R11): only while the binding is still `hostId`'s — a `--logout` or `--login` since the
   * check-in began is never undone. True when it was kept.
   */
  async renew(hostId: string, token: string, expiresAt: string): Promise<boolean> {
    if (hostToken(token) === undefined) throw new Error("the renewed token is not of the contract's form: not stored");
    return this.locked(async () => {
      const binding = await this.readBinding();
      if (binding?.hostId !== hostId) return false;
      await this.props.secrets.set(CLOUD_MODULE, TOKEN_SECRET, token);
      await this.writeFile(this.props.file, { ...binding, tokenExpiresAt: expiresAt });
      return true;
    });
  }

  /**
   * Removes the secrets, then the binding and the daemon's status: `--logout`. Nothing there is not a failure; a lock
   * still held after the wait throws LockHeld, and the caller says the unbind is not finished.
   */
  async remove(): Promise<void> {
    await this.locked(async () => {
      await this.props.secrets.deleteModule(CLOUD_MODULE);
      await rm(this.props.file, { force: true });
      await rm(this.statusFile, { force: true });
    });
  }

  /**
   * Removes the binding and its secrets when the cloud has refused its token (R24): only while it is still `hostId`'s.
   * Nothing that could be replayed is kept. True when it was removed.
   */
  async removeIf(hostId: string): Promise<boolean> {
    return this.locked(async () => {
      const binding = await this.readBinding();
      if (binding?.hostId !== hostId) return false;
      await this.props.secrets.deleteModule(CLOUD_MODULE);
      await rm(this.props.file, { force: true });
      return true;
    });
  }

  async readStatus(): Promise<CheckinStatus | undefined> {
    const text = await readIfThere(this.statusFile);
    return text === undefined ? undefined : parseStatus(this.statusFile, text);
  }

  async writeStatus(status: CheckinStatus): Promise<void> {
    await this.writeFile(this.statusFile, status);
  }

  /**
   * The saved last-activity time in ms, or undefined when none was saved. A file that holds no time (a crash in the
   * middle of a write) is read as none, and logged as `cloud.last_use_unreadable` (D326 F4): it only feeds the
   * check-in's `usedInLast24h`, nothing in it is a secret or grants anything, and the scheduler's next save rewrites
   * it whole, so it is logged once and never stops the check-ins. A file that cannot be read at all still throws.
   */
  async readLastUse(): Promise<number | undefined> {
    const text = await readIfThere(this.lastUseFile);
    if (text === undefined) return undefined;
    const ms = Date.parse(text.trim());
    if (Number.isFinite(ms)) return ms;
    this.props.logger.warn('cloud.last_use_unreadable', {
      file: this.lastUseFile,
      detail: 'it does not hold a time; read as no saved time',
    });
    return undefined;
  }

  async writeLastUse(ms: number): Promise<void> {
    await this.ensureDir();
    await writePrivateFile(this.lastUseFile, `${new Date(ms).toISOString()}\n`);
  }

  /**
   * `change` holding `cloud.lock`: a lock (this one or the secret store's) held by another live process is tried again
   * every 250 ms for about five seconds, then its LockHeld thrown. Each change is whole when repeated.
   */
  private async locked<T>(change: () => Promise<T>): Promise<T> {
    await this.ensureDir();
    const wait = this.props.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    for (let attempt = 1; ; attempt += 1) {
      try {
        const release = await acquirePidLock({
          file: join(this.props.dir, 'cloud.lock'),
          pid: this.props.pid,
          isAlive: this.props.isAlive,
          logger: this.props.logger,
        });
        try {
          return await change();
        } finally {
          await release();
        }
      } catch (error) {
        if (!(error instanceof LockHeld) || attempt >= LOCK_TRIES) throw error;
      }
      await wait(LOCK_RETRY_MS);
    }
  }

  private async writeFile(file: string, value: unknown): Promise<void> {
    await this.ensureDir();
    await writePrivateFile(file, `${JSON.stringify(value, null, JSON_INDENT)}\n`);
  }

  /** `cloud/`, 0700: made so, and an existing one made so too. */
  private async ensureDir(): Promise<void> {
    await mkdir(this.props.dir, { recursive: true, mode: DIR_MODE });
    const info = await lstat(this.props.dir);
    if (!info.isDirectory()) throw new Error(`${this.props.dir} is not a directory`);
    if ((info.mode & PERMISSION_BITS) !== DIR_MODE) await chmod(this.props.dir, DIR_MODE);
  }
}
