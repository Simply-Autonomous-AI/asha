// `FileUserLedger`: numbers per channel never reused across restarts, a channel named `constructor`, each malformed
// file refused `UserLedgerCorrupt`, and only whole numbers from 1 to `Number.MAX_SAFE_INTEGER` recorded or issued, a
// `RangeError` writing nothing otherwise (the s1 review's R1-DESIGN-005, R1-DESIGN-026); a string, a fraction, `null`
// or a boolean in the file refused

import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FileUserLedger, UserLedgerCorrupt } from '../../src/daemon/channel/index.js';

async function file(): Promise<string> {
  return join(await mkdtemp(join(tmpdir(), 'asha-ledger-')), 'users.json');
}

/** The message the running Node's JSON.parse gives for `text`: the engines range (package.json) spans several V8
 * lines whose parse messages differ, so the not-JSON refusal is asserted against this one, not a written-down one. */
function jsonParseErrorDetail(text: string): string {
  try {
    JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`the fixture ${JSON.stringify(text)} is valid JSON; the test needs one that is not`);
}

/**
 * Loads `f`, which must be refused as corrupt with `detail`: the error compared whole against one the class builds
 * (its own fields, the file and the detail), and its name and message against text written here, so the template the
 * operator reads when the daemon will not start (the file named, to remove or repair it) is pinned too (R2-ASR-080).
 */
function expectCorrupt(f: string, detail: string): void {
  let thrown: unknown;
  try {
    new FileUserLedger(f);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toStrictEqual(new UserLedgerCorrupt(f, detail));
  const error = thrown as UserLedgerCorrupt;
  expect({ name: error.name, message: error.message, file: error.file }).toEqual({
    name: 'UserLedgerCorrupt',
    message: `${f} is not a valid user ledger: ${detail}`,
    file: f,
  });
}

describe('FileUserLedger', () => {
  it('issues increasing numbers per channel and writes them down', async () => {
    const f = await file();
    const ledger = new FileUserLedger(f);
    expect([ledger.issue('main'), ledger.issue('main'), ledger.issue('lab')]).toEqual([1, 2, 1]);
    expect(JSON.parse(await readFile(f, 'utf8'))).toEqual({ main: 2, lab: 1 });
  });

  it('carries on from the file after a restart, so no number is issued twice', async () => {
    const f = await file();
    new FileUserLedger(f).issue('main');
    new FileUserLedger(f).issue('main');
    expect(new FileUserLedger(f).issue('main')).toBe(3);
  });

  it('observe moves the counter past a number a user named, and never back', async () => {
    const f = await file();
    const ledger = new FileUserLedger(f);
    ledger.observe('main', 7);
    ledger.observe('main', 3);
    expect(ledger.issue('main')).toBe(8);
  });

  // s1 review R1-DESIGN-026: the ledger records only numbers load() takes back — whole, from 1 to
  // Number.MAX_SAFE_INTEGER — so neither observe nor issue can write a users.json the next start refuses.
  it.each([
    ['2^53', 2 ** 53, '9007199254740992'],
    ['27 nines, as Number() reads them', Number('9'.repeat(27)), '1e+27'],
    ['a fraction', 1.5, '1.5'],
    ['NaN', Number.NaN, 'NaN'],
    ['Infinity', Number.POSITIVE_INFINITY, 'Infinity'],
    ['0', 0, '0'],
    ['a negative number', -1, '-1'],
  ])('observe refuses %s, writing nothing', async (_, n, shown) => {
    const f = await file();
    await writeFile(f, '{"main":3}');
    const ledger = new FileUserLedger(f);
    expect(() => {
      ledger.observe('main', n);
    }).toThrow(
      new RangeError(
        `user number ${shown} cannot be recorded on channel "main": the ledger holds whole numbers from 1 to 9007199254740991`,
      ),
    );
    expect(await readFile(f, 'utf8')).toBe('{"main":3}');
    expect(ledger.issue('main')).toBe(4);
  });

  it('observe takes the largest safe number, 9007199254740991, and a restart loads it', async () => {
    const f = await file();
    new FileUserLedger(f).observe('main', Number.MAX_SAFE_INTEGER);
    expect(await readFile(f, 'utf8')).toBe('{\n  "main": 9007199254740991\n}\n');
    expect(new FileUserLedger(f).issue('lab')).toBe(1);
  });

  it('issue refuses to go past 9007199254740991, writing nothing; another channel still issues', async () => {
    const f = await file();
    await writeFile(f, '{"main":9007199254740991}');
    const ledger = new FileUserLedger(f);
    const refusal = new RangeError(
      'channel "main" has used user number 9007199254740991, the highest the ledger holds: no new user-<n> can be issued on it',
    );
    expect(() => ledger.issue('main')).toThrow(refusal);
    expect(await readFile(f, 'utf8')).toBe('{"main":9007199254740991}');
    expect(() => ledger.issue('main')).toThrow(refusal);
    expect(ledger.issue('lab')).toBe(1);
    expect(JSON.parse(await readFile(f, 'utf8'))).toEqual({ main: 9007199254740991, lab: 1 });
  });

  it('replaces users.json atomically — a temporary file, mode 0600, renamed over it — and leaves no temporary file behind', async () => {
    const f = await file();
    const ledger = new FileUserLedger(f);
    ledger.issue('main');
    const first = await stat(f);
    ledger.issue('main');
    const second = await stat(f);
    // A rename gives users.json the temporary file's inode; a write in place would keep the first one.
    expect(second.ino).not.toBe(first.ino);
    expect([first.mode & 0o777, second.mode & 0o777]).toEqual([0o600, 0o600]);
    expect(await readFile(f, 'utf8')).toBe('{\n  "main": 2\n}\n');
    expect(await readdir(join(f, '..'))).toEqual(['users.json']);
  });

  it('issues whole numbers for a channel named "constructor", never a borrowed inherited value (R1-DESIGN-005)', async () => {
    const f = await file();
    const ledger = new FileUserLedger(f);
    expect([ledger.issue('constructor'), ledger.issue('constructor')]).toEqual([1, 2]);
    expect(ledger.issue('constructor')).toBe(3);
    expect(JSON.parse(await readFile(f, 'utf8'))).toEqual({ constructor: 3 });
    // A fresh ledger beside it: no prototype key leaks across channels.
    expect(new FileUserLedger(f).issue('main')).toBe(1);
  });

  it('carries a ledger holding "constructor" — the one Object.prototype key NAME_PATTERN admits', async () => {
    const f = await file();
    await writeFile(f, '{"constructor":1}');
    const ledger = new FileUserLedger(f);
    expect(ledger.issue('constructor')).toBe(2);
    expect(JSON.parse(await readFile(f, 'utf8'))).toEqual({ constructor: 2 });
  });

  // The full detail is asserted, as a UserLedgerCorrupt compared whole (name, message with the file path, file
  // property), so a wrong path, channel or value in the refusal cannot pass (R1-ASR-025).
  it.each([
    ['a key no channel can carry', '{"TOP":1}', 'channel "TOP" is not a name a channel can carry'],
    ['an inherited key NAME_PATTERN refuses', '{"toString":1}', 'channel "toString" is not a name a channel can carry'],
    [
      'an unsafe integer past 2^53',
      '{"main":9007199254740992}',
      'channel "main" has 9007199254740992, not a whole safe integer',
    ],
    ['a bad number', '{"main":-1}', 'channel "main" has -1, not a whole safe integer'],
    // R2-SEM-139: a value that is not a number at all, or a fraction, is refused too: loaded, a string or a fraction
    // would make every later issue throw, and null or a boolean would reissue user-1 or user-2.
    ['a string', '{"main":"3"}', 'channel "main" has "3", not a whole safe integer'],
    ['a fraction', '{"main":1.5}', 'channel "main" has 1.5, not a whole safe integer'],
    ['null', '{"main":null}', 'channel "main" has null, not a whole safe integer'],
    ['a boolean', '{"main":true}', 'channel "main" has true, not a whole safe integer'],
  ])('refuses a ledger holding %s', async (_, content, detail) => {
    const f = await file();
    await writeFile(f, content);
    expectCorrupt(f, detail);
  });

  // R1-SEM-048: every parsed value that is not a plain object is refused — not only an array — so a ledger of
  // '3' or 'true' cannot load silently as an empty one and reissue numbers, nor 'null' surface as a TypeError.
  it.each([
    ['an array', '[1]'],
    ['null', 'null'],
    ['a number', '3'],
    ['a boolean', 'true'],
    ['a string', '"x"'],
  ])('refuses a ledger that is %s, not an object', async (_, content) => {
    const f = await file();
    await writeFile(f, content);
    expectCorrupt(f, 'not an object');
  });

  it('refuses a ledger that is not JSON', async () => {
    const f = await file();
    await writeFile(f, '{');
    expectCorrupt(f, jsonParseErrorDetail('{'));
  });

  // R1-SEM-047: a read failure that is not a missing file is real (user-ledger.ts rethrows it) — swallowing it
  // into an empty ledger would start the daemon issuing user-1 again, against IDs agents keep memory keyed on.
  it('rethrows a read error other than a missing file, never starting from an empty ledger', async () => {
    const f = await file();
    await mkdir(f);
    const read = (): FileUserLedger => new FileUserLedger(f);
    try {
      read();
      expect.unreachable('the constructor read a directory and threw nothing');
    } catch (error) {
      expect(error).not.toBeInstanceOf(UserLedgerCorrupt);
      expect((error as NodeJS.ErrnoException).code).toBe('EISDIR');
      expect((error as NodeJS.ErrnoException).syscall).toBe('read');
      expect((error as Error).message).toBe('EISDIR: illegal operation on a directory, read');
    }
  });
});
