// The record of user IDs issued per channel. A user ID is never reused — not
// after the user goes offline, not across daemon restarts — because agents
// will keep memory keyed on it. The ledger holds the highest `user-<n>` each
// channel has issued or seen; the file implementation keeps it in the harness
// home and replaces it atomically (write a temp file, rename), so a crash
// mid-write leaves the previous ledger intact.

import { readFileSync } from 'node:fs';

import { writePrivateFileSync } from '../private-file/index.js';

import { NAME_PATTERN } from '../../shared/protocol.js';

/**
 * The record of user numbers issued per channel, so none is ever reused: a reload of the daemon, or a crash it
 * survives, must not hand out a number an earlier run gave. It holds whole numbers from 1 to Number.MAX_SAFE_INTEGER
 * only (the s1 review's R1-DESIGN-026): past it `n + 1 === n`, so one ID would be issued forever, and the file
 * implementation's load refuses it, so the daemon would not start (R1-DESIGN-005). A number outside that range is
 * refused with a RangeError and nothing is recorded.
 */
export interface UserLedger {
  /** The next never-used user number for the channel; it is recorded as used. Throws once Number.MAX_SAFE_INTEGER is used. */
  issue(channel: string): number;
  /** A user named themselves `user-<n>`: numbers up to n are never issued. Throws for an n the ledger cannot hold. */
  observe(channel: string, n: number): void;
}

/** The ledger file is not a JSON object of channel → highest number. */
export class UserLedgerCorrupt extends Error {
  constructor(
    /** The file the malformed ledger was read from, named in notices so the operator can remove or repair it. */
    readonly file: string,
    detail: string,
  ) {
    super(`${file} is not a valid user ledger: ${detail}`);
    this.name = 'UserLedgerCorrupt';
  }
}

/**
 * The ledger file (`users.json` in the daemon home), the file implementation of UserLedger. The record is held as a
 * `Map`, never a plain object (the s1 review's R1-DESIGN-005) — a plain object inherits `Object.prototype`, and a
 * channel named `constructor` (which NAME_PATTERN admits) would read the inherited function back and issue
 * `"function Object() …1"` as a user id, which the reload refuses and the daemon would not start without a hand
 * edit. The map is built in `load` from validated entries.
 *
 * The constructor loads the file at once, throwing UserLedgerCorrupt for a malformed ledger and rethrowing any read
 * error other than a missing file (no ledger yet: nothing has been issued). Each issue or observe rewrites the file
 * whole through writePrivateFileSync — wx, 0600, fsynced, atomic rename, the directory synced — so a crash mid-write
 * leaves the previous ledger intact and a machine crash does not lose the last numbers issued.
 */
export class FileUserLedger implements UserLedger {
  private readonly highest: Map<string, number>;

  constructor(private readonly file: string) {
    this.highest = load(file);
  }

  /**
   * The next never-used user number for the channel, recorded as used and persisted before it is returned. Once the
   * channel has used Number.MAX_SAFE_INTEGER, a RangeError, nothing written: every number it can hold is used.
   */
  issue(channel: string): number {
    const highest = this.highest.get(channel) ?? 0;
    const n = highest + 1;
    if (!Number.isSafeInteger(n))
      throw new RangeError(
        `channel "${channel}" has used user number ${String(highest)}, the highest the ledger holds: no new user-<n> can be issued on it`,
      );
    this.highest.set(channel, n);
    this.save();
    return n;
  }

  /**
   * A user named themselves `user-<n>`: their number and every lower one are recorded as used, never issued. An n
   * that is not a whole number from 1 to Number.MAX_SAFE_INTEGER is a RangeError, nothing recorded or written —
   * whatever the channel has used, so no value load would refuse ever reaches the file.
   */
  observe(channel: string, n: number): void {
    if (!Number.isSafeInteger(n) || n < 1)
      throw new RangeError(
        `user number ${String(n)} cannot be recorded on channel "${channel}": the ledger holds whole numbers from 1 to ${String(Number.MAX_SAFE_INTEGER)}`,
      );
    if (n <= (this.highest.get(channel) ?? 0)) return;
    this.highest.set(channel, n);
    this.save();
  }

  /** Writes the ledger whole, through writePrivateFileSync: wx, 0600, the file fsynced, atomic rename, no temp left. */
  private save(): void {
    writePrivateFileSync(this.file, `${JSON.stringify(Object.fromEntries(this.highest), null, 2)}\n`);
  }
}

function load(file: string): Map<string, number> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    // No ledger yet: nothing has been issued. Any other read failure is real.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new UserLedgerCorrupt(file, (error as Error).message);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new UserLedgerCorrupt(file, 'not an object');
  const highest = new Map<string, number>();
  for (const [channel, n] of Object.entries(parsed)) {
    // Every key was a channel's name, and the only names a channel can carry are the ones NAME_PATTERN admits:
    // anything else — an inherited-name file planted by hand — is corrupt (fail loudly, never dropped, §11).
    if (!NAME_PATTERN.test(channel))
      throw new UserLedgerCorrupt(file, `channel "${channel}" is not a name a channel can carry`);
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || !Number.isSafeInteger(n)) {
      throw new UserLedgerCorrupt(file, `channel "${channel}" has ${JSON.stringify(n)}, not a whole safe integer`);
    }
    highest.set(channel, n);
  }
  return highest;
}
