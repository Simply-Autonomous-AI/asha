// A system error matched by its number, never by its `code`. Node names an error's `code` from libuv's own table, and
// an errno outside that table reaches JavaScript as `code: "Unknown system error -<n>"`: macOS's EOPNOTSUPP (102),
// what opening a socket gives there, is one (seen with Node 22.13.1 on macOS on 2026-10-22), so a code compared with
// the name EOPNOTSUPP never matched, and a socket failed the install and the CLI's attach with that unnamed error (the
// cleanup unit-test review's R1-SEM-035, and the modules-install fix's leftovers). On Linux EOPNOTSUPP is ENOTSUP's
// number, which libuv names ENOTSUP. The number the platform gives the name (os.constants.errno) matches on both; a
// guard in tests/unit/shared-errno.test.ts refuses a source that compares a code with a name Node never gives.

import { constants } from 'node:os';

/** An errno's name, as os.constants.errno knows it on this platform. */
type ErrnoName = keyof typeof constants.errno;

/**
 * Whether `error` is the system error one of `names` names, compared by its number: Node's `errno` is the negated
 * errno on macOS and Linux (libuv's UV_E* values).
 */
export function hasErrno(error: unknown, ...names: readonly ErrnoName[]): boolean {
  const errno = (error as NodeJS.ErrnoException).errno;
  return names.some((name) => errno === -constants.errno[name]);
}
