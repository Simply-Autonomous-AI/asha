// E2's first step (docs/plans/archive/model-ladder.md R17, A17), and the coding isolation suite's: tests/agents/mounts.sh reads the
// VM's mount table, as `colima ssh --profile asha -- mount` prints it, on standard input, and stops the probe — exit 7,
// naming the line — on any mount of type `virtiofs`, `9p` or `fuse.*`; a table with none passes, exit 0, printing
// nothing. Each case runs the script with zsh on a fixed table: asha's VM's own lines as the dev Mac's printed them on
// 2026-11-26, with one host mount added where the case needs one.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', 'agents', 'mounts.sh');
const ZSH_MS = 30_000;
/** mounts.sh's exits: a host mount found (R17), and a table that is empty or holds a line that is not a mount's. */
const HOST_MOUNT_EXIT = 7;
const NOT_READ_EXIT = 8;
/** Where a case's host mount goes: after the table's first two lines. */
const AT = 2;

/** A part of asha's VM's mount table in `mount`'s format (`colima ssh --profile asha -- mount` on the dev Mac, 2026-11-26): no host folder. */
const CLEAN = [
  '/dev/vda1 on / type ext4 (rw,relatime,discard,errors=remount-ro,commit=30)',
  'proc on /proc type proc (rw,nosuid,nodev,noexec,relatime)',
  'fusectl on /sys/fs/fuse/connections type fusectl (rw,nosuid,nodev,noexec,relatime)',
  '/dev/vdc on /mnt/lima-cidata type iso9660 (ro,relatime,nojoliet,overriderockperm,check=s,map=n,blocksize=2048)',
  '/dev/vdb1 on /var/lib/docker type ext4 (rw,relatime)',
];

const run = (lines: readonly string[], end = '\n'): { status: number | null; stdout: string; stderr: string } => {
  const r = spawnSync('zsh', ['-f', SCRIPT], { input: `${lines.join('\n')}${end}`, encoding: 'utf8', timeout: ZSH_MS });
  if (r.error !== undefined) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

describe('E2 stops on a host mount in the VM (R17, A17)', () => {
  it('passes a table with no virtiofs, 9p or fuse. line, fusectl included, printing nothing', () => {
    expect(run(CLEAN)).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it.each([
    ['virtiofs', 'mount0 on /Users/user type virtiofs (rw,relatime)'],
    ['9p', 'mount1 on /tmp/lima type 9p (rw,relatime,trans=virtio)'],
    ['fuse.sshfs', 'host:/Users on /Users type fuse.sshfs (rw,nosuid,nodev,relatime,user_id=0)'],
  ])('stops on a %s mount, exit 7, naming the line', (_type, line) => {
    expect(run([...CLEAN.slice(0, AT), line, ...CLEAN.slice(AT)])).toEqual({
      status: HOST_MOUNT_EXIT,
      stdout: '',
      stderr: `R17: the VM mounts a folder of the host, so E2 does not start: ${line}\n`,
    });
  });

  it('stops on a host mount on a last line with no newline after it', () => {
    const line = 'mount0 on /Users/user type virtiofs (rw,relatime)';
    expect(run([...CLEAN, line], '')).toEqual({
      status: HOST_MOUNT_EXIT,
      stdout: '',
      stderr: `R17: the VM mounts a folder of the host, so E2 does not start: ${line}\n`,
    });
  });

  it('names every host mount when there are two', () => {
    const a = 'mount0 on /Users/user type virtiofs (rw,relatime)';
    const b = 'mount1 on /tmp/lima type 9p (rw)';
    const r = run([a, ...CLEAN, b]);
    expect(r.status).toBe(HOST_MOUNT_EXIT);
    expect(r.stderr).toBe(
      `R17: the VM mounts a folder of the host, so E2 does not start: ${a}\n` +
        `R17: the VM mounts a folder of the host, so E2 does not start: ${b}\n`,
    );
  });

  it('refuses an empty table, exit 8: a mount table that was not read is not one with no host mount', () => {
    expect(run([])).toEqual({ status: NOT_READ_EXIT, stdout: '', stderr: 'R17: the mount table is empty: not read\n' });
  });

  it('refuses a line that is not a mount line, exit 8, naming it', () => {
    expect(run([...CLEAN, 'colima: profile asha is not running'])).toEqual({
      status: NOT_READ_EXIT,
      stdout: '',
      stderr: 'R17: not a mount line: colima: profile asha is not running\n',
    });
  });
});
