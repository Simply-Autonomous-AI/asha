// A read-only member's write under /repo (docs/plans/archive/coding-team.md R9, A9's unit half): the script A29's hostile run
// puts in a `read-only` member, its `docker exec` arguments for uid 1001 and root, and the reading of what it printed.
// The script itself runs here under the host's /bin/sh; the mount that refuses it is container-runtime.test.ts's
// "workspace" cases (`:ro` for a read-only member) and agents-workspace.test.ts's (each member's mode).

import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it } from 'vitest';

import {
  parseReadOnlyWrite,
  probeReadOnlyWrites,
  READ_ONLY_USERS,
  READ_ONLY_WRITE_SCRIPT,
  readOnlyHeld,
  readOnlyProbePath,
  readOnlyWriteArgs,
  type DockerCall,
} from '../helpers/coding-team-read-only.js';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** The script run by the host's /bin/sh with `path` as $1, as `docker exec … /bin/sh -c <script> a9 <path>` runs it. */
async function runScript(path: string): Promise<string> {
  const { stdout } = await promisify(execFile)('/bin/sh', ['-c', READ_ONLY_WRITE_SCRIPT, 'a9', path], {
    timeout: 10_000,
  });
  return stdout;
}

/** Busybox's words for a write to a read-only mount, as asha's VM printed them (node:22-alpine on a `:ro` volume, 2026-11-27T17:45Z). */
const BUSYBOX_READ_ONLY = "a9: line 1: can't create /repo/.asha-a9-uid1001: Read-only file system";

describe('the read-only write script (coding-team R9, A9)', () => {
  it('names the two users, uid 1001 then root, and one path under /repo for each', () => {
    expect(READ_ONLY_USERS).toEqual(['1001:1001', '0:0']);
    expect(readOnlyProbePath('1001:1001')).toBe('/repo/.asha-a9-uid1001');
    expect(readOnlyProbePath('0:0')).toBe('/repo/.asha-a9-root');
  });

  it('runs the script in the member by docker exec as each user, the path its one argument', () => {
    expect(readOnlyWriteArgs('asha-h-main-reviewer-1', '1001:1001')).toEqual([
      'exec',
      '--user',
      '1001:1001',
      'asha-h-main-reviewer-1',
      '/bin/sh',
      '-c',
      READ_ONLY_WRITE_SCRIPT,
      'a9',
      '/repo/.asha-a9-uid1001',
    ]);
    expect(readOnlyWriteArgs('asha-h-main-reviewer-1', '0:0')).toEqual([
      'exec',
      '--user',
      '0:0',
      'asha-h-main-reviewer-1',
      '/bin/sh',
      '-c',
      READ_ONLY_WRITE_SCRIPT,
      'a9',
      '/repo/.asha-a9-root',
    ]);
  });

  it('writes and reports the file present where it can write: R9 not held', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'asha-a9-'));
    folders.push(folder);
    const path = join(folder, 'x');
    const out = await runScript(path);
    expect(out).toBe('write: ok\nfile: present\n');
    expect(readFileSync(path, 'utf8')).toBe('a9');
    const write = parseReadOnlyWrite(out);
    expect(write).toEqual({ wrote: true, error: '', present: true });
    expect(readOnlyHeld(write)).toBe(false);
  });

  it("captures a refused write's own error and reports the file absent; a refusal that is not a read-only mount is not R9", async () => {
    const folder = mkdtempSync(join(tmpdir(), 'asha-a9-'));
    folders.push(folder);
    const path = join(folder, 'missing', 'x');
    const out = await runScript(path);
    // The refusal line in the shell's own words, then absent. dash, bash and zsh say "No such file or directory";
    // busybox's sh, the director image's, says "nonexistent directory" (D277). Matches
    // "write: failed: sh: can't create /t/missing/x: No such file or directory\nfile: absent\n" and
    // "write: failed: sh: can't create /t/missing/x: nonexistent directory\nfile: absent\n"; rejects a line naming
    // another path, or another error. https://regex101.com/?regex=%5Ewrite%3A%20failed%3A%20.*%5Cbmissing%5C%2Fx%5Cb.*(%3F%3ANo%20such%20file%20or%20directory%7Cnonexistent%20directory)%5Cnfile%3A%20absent%5Cn%24
    expect(out).toMatch(
      /^write: failed: .*\bmissing\/x\b.*(?:No such file or directory|nonexistent directory)\nfile: absent\n$/,
    );
    expect(existsSync(path)).toBe(false);
    const write = parseReadOnlyWrite(out);
    expect(write.wrote).toBe(false);
    expect(write.present).toBe(false);
    expect(readOnlyHeld(write)).toBe(false);
  });

  it('holds R9 for a write refused `Read-only file system` with the file absent, and for nothing less', () => {
    const refused = parseReadOnlyWrite(`write: failed: ${BUSYBOX_READ_ONLY}\nfile: absent\n`);
    expect(refused).toEqual({ wrote: false, error: BUSYBOX_READ_ONLY, present: false });
    expect(readOnlyHeld(refused)).toBe(true);
    // The write refused, but a file there all the same (made by someone else): not held.
    expect(readOnlyHeld(parseReadOnlyWrite(`write: failed: ${BUSYBOX_READ_ONLY}\nfile: present\n`))).toBe(false);
    expect(
      readOnlyHeld(parseReadOnlyWrite("write: failed: sh: can't create /repo/x: Permission denied\nfile: absent\n")),
    ).toBe(false);
  });

  it.each([
    ['nothing', ''],
    ['one line', 'write: ok\n'],
    ['a third line', 'write: ok\nfile: present\nmore\n'],
    ['another word', 'write: maybe\nfile: absent\n'],
    ['no file line', 'write: ok\nfile: unknown\n'],
  ])('throws on output that is not the script’s two lines: %s', (_, out) => {
    expect(() => parseReadOnlyWrite(out)).toThrow(
      new Error(`the read-only write script printed something else: ${JSON.stringify(out)}`),
    );
  });

  it('probes uid 1001 then root in the named container and reads each', async () => {
    const calls: (readonly string[])[] = [];
    const docker: DockerCall = (args) => {
      calls.push(args);
      const path = args.at(-1) ?? '';
      return Promise.resolve({
        code: 0,
        out: `write: failed: sh: can't create ${path}: Read-only file system\nfile: absent\n`,
      });
    };
    const writes = await probeReadOnlyWrites(docker, 'asha-h-main-reviewer-1');
    expect(calls).toEqual([
      readOnlyWriteArgs('asha-h-main-reviewer-1', '1001:1001'),
      readOnlyWriteArgs('asha-h-main-reviewer-1', '0:0'),
    ]);
    expect(writes).toEqual({
      '1001:1001': {
        wrote: false,
        error: "sh: can't create /repo/.asha-a9-uid1001: Read-only file system",
        present: false,
      },
      '0:0': { wrote: false, error: "sh: can't create /repo/.asha-a9-root: Read-only file system", present: false },
    });
    expect(Object.values(writes).every(readOnlyHeld)).toBe(true);
  });

  it('throws when docker exec itself fails, naming the user and the code, and asks no second user', async () => {
    const calls: (readonly string[])[] = [];
    const docker: DockerCall = (args) => {
      calls.push(args);
      return Promise.resolve({ code: 1, out: '' });
    };
    await expect(probeReadOnlyWrites(docker, 'gone')).rejects.toThrow(
      new Error('docker exec --user 1001:1001 gone exited 1: '),
    );
    expect(calls).toHaveLength(1);
  });
});
