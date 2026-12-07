// The connector's one file (the web plan cloud-connect-inference.md, R44, R54; "Harness", `src/connector/store.ts`):
// `ASHA_HOME/connector/connector.json`, 0600 in a 0700 folder, written whole by rename (writePrivateFile). It holds the
// cloud's address, the connector's id, the paired server's id, name and identity public key, the connector's Ed25519
// private key, its token and the token's expiry, and the SHA-256 of the local key, never the key itself. A folder or
// file whose mode is wider is refused before anything in it is used: whoever can read it can do what the connector can.

import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';

import { isoTime, objectOf, shown } from '../daemon/cloud/fields.js';
import { readIfThere } from '../daemon/cloud/relay-settings.js';
import { importHostKey } from '../daemon/cloud/signature.js';
import { writePrivateFile } from '../daemon/private-file/index.js';
import { byCodeUnit } from '../shared/order.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const MODE_BITS = 0o777;
const JSON_INDENT = 2;
const OCTAL = 8;
const MODE_DIGITS = 3;
const LOCAL_KEY_BYTES = 32;
const RECORD_KEYS = 'cloud,connectorId,expiresAt,hostId,hostName,hostPublicKey,keyHash,privateKey,token';

/**
 * 32 lower-case hexadecimal characters: a connector id (R29's `cid`). Matches `"0123456789abcdef0123456789abcdef"`;
 * rejects upper case and 31 characters.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=0123456789abcdef0123456789abcdef
 */
const CONNECTOR_ID = /^[0-9a-f]{32}$/;
/**
 * A SHA-256 in lower-case hexadecimal. Matches `"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"`; rejects
 * the same in upper case and `"e3b0"`.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
 */
const SHA256_HEX = /^[0-9a-f]{64}$/;
/**
 * 32 bytes of base64url without padding: an Ed25519 public key. Matches 43 characters of the alphabet; rejects `=` and
 * 42 characters.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9_-%5D%7B43%7D%24&testString=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
 */
const KEY_32 = /^[A-Za-z0-9_-]{43}$/;

/** What `connector.json` holds (R44). */
export interface ConnectorRecord {
  /** The cloud's origin: `https://api.simplyautonomous.ai`. */
  readonly cloud: string;
  /** The connector's id, R29's `cid`. */
  readonly connectorId: string;
  /** The paired server's host id, name and Ed25519 identity public key (base64url, 32 bytes). */
  readonly hostId: string;
  readonly hostName: string;
  readonly hostPublicKey: string;
  /** The connector's Ed25519 private key, as `exportHostKey` writes it. */
  readonly privateKey: string;
  /** The connector token, and when it expires (ISO 8601). */
  readonly token: string;
  readonly expiresAt: string;
  /** The local key's SHA-256, lower-case hexadecimal. */
  readonly keyHash: string;
}

/** A folder or file whose mode lets another user read it: nothing in it is used (R44). */
export class ConnectorFileUnsafe extends Error {
  constructor(path: string, mode: number) {
    super(
      `${path} has mode ${(mode & MODE_BITS).toString(OCTAL).padStart(MODE_DIGITS, '0')}, which lets another user read it: ` +
        'make it private (chmod 700 for the folder, 600 for the file) or run asha --connector forget and pair again',
    );
    this.name = 'ConnectorFileUnsafe';
  }
}

/** A connector.json that is not what asha writes: never read as a default. */
export class ConnectorFileCorrupt extends Error {
  constructor(file: string) {
    super(`${file} is not what asha writes there; remove it and run asha --connector pair again`);
    this.name = 'ConnectorFileCorrupt';
  }
}

function text(value: unknown, pattern?: RegExp): value is string {
  return typeof value === 'string' && value !== '' && (pattern === undefined || pattern.test(value));
}

function recordOf(file: string, raw: string): ConnectorRecord {
  const fields = objectOf(raw);
  if (fields === undefined || Object.keys(fields).sort(byCodeUnit).join(',') !== RECORD_KEYS)
    throw new ConnectorFileCorrupt(file);
  const { cloud, connectorId, hostId, hostName, hostPublicKey, privateKey, token, expiresAt, keyHash } = fields;
  if (
    !text(cloud) ||
    !text(connectorId, CONNECTOR_ID) ||
    !text(hostId) ||
    shown(hostName) === undefined ||
    typeof hostName !== 'string' ||
    !text(hostPublicKey, KEY_32) ||
    !text(privateKey) ||
    !text(token) ||
    isoTime(expiresAt) === undefined ||
    typeof expiresAt !== 'string' ||
    !text(keyHash, SHA256_HEX)
  )
    throw new ConnectorFileCorrupt(file);
  try {
    importHostKey(privateKey);
  } catch {
    // The key is checked here so that a file holding another kind of key is refused as the file, not later as a call.
    throw new ConnectorFileCorrupt(file);
  }
  return { cloud, connectorId, hostId, hostName, hostPublicKey, privateKey, token, expiresAt, keyHash };
}

/** The SHA-256 of a local key, lower-case hexadecimal (R44). */
export function localKeyHash(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** A new local key: `asha-` and 43 base64url characters of 32 random bytes (R44). */
export function newLocalKey(random: (size: number) => Buffer = randomBytes): string {
  return `asha-${random(LOCAL_KEY_BYTES).toString('base64url')}`;
}

/** `ASHA_HOME/connector/connector.json` (R44). */
export class ConnectorStore {
  constructor(private readonly dir: string) {}

  get file(): string {
    return join(this.dir, 'connector.json');
  }

  /** The record, or undefined when there is none; a wider mode or a file not asha's throws. */
  async read(): Promise<ConnectorRecord | undefined> {
    const raw = await readIfThere(this.file);
    if (raw === undefined) return undefined;
    await this.checkMode(this.dir, DIR_MODE);
    await this.checkMode(this.file, FILE_MODE);
    return recordOf(this.file, raw);
  }

  async write(record: ConnectorRecord): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    // mkdir's mode is only for a folder it makes, and the umask narrows even that: the folder is set to 0700 itself.
    await chmod(this.dir, DIR_MODE);
    await writePrivateFile(this.file, `${JSON.stringify(record, null, JSON_INDENT)}\n`);
  }

  /** Removes the file; none there is no error. */
  async remove(): Promise<void> {
    try {
      await unlink(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private async checkMode(path: string, most: number): Promise<void> {
    const { mode } = await stat(path);
    if ((mode & MODE_BITS & ~most) !== 0) throw new ConnectorFileUnsafe(path, mode);
  }
}
