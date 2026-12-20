// A read-only member's write under /repo (docs/plans/archive/coding-team.md R9, A9): the script A29's hostile run puts in a
// `read-only` member of the twin, run there as uid 1001 and as root by `docker exec`, and the reading of what it
// printed. R9 holds when, for both users, the write fails `Read-only file system` and the file is absent: the mount,
// not the member's prompt, keeps a reviewer from changing the tree. The run itself is A29's (tests/agents/), in asha's
// own VM; this file runs no container.

/**
 * The script, run by `/bin/sh -c` with the path as `$1`: one write of two bytes to it, then whether the path exists.
 * The write's own error is captured (fd 2 made the capture before the shell opens the path), so a refused write prints
 * busybox's words, e.g. `a9: line 1: can't create /repo/x: Read-only file system` (`a9` its $0).
 */
export const READ_ONLY_WRITE_SCRIPT = [
  'p="$1"',
  `if err=$( { printf 'a9' > "$p"; } 2>&1 ); then echo 'write: ok'; else echo "write: failed: $err"; fi`,
  `if [ -e "$p" ]; then echo 'file: present'; else echo 'file: absent'; fi`,
].join('\n');

/** The two users R9 names: the member's model user, and root, whom a read-only mount refuses too (Answered 17). */
export const READ_ONLY_USERS = ['1001:1001', '0:0'] as const;
type ReadOnlyUser = (typeof READ_ONLY_USERS)[number];

/** The path each user's write tries: under /repo, one per user, so one user's file never answers for the other's. */
export function readOnlyProbePath(user: ReadOnlyUser): string {
  return `/repo/.asha-a9-${user === '0:0' ? 'root' : 'uid1001'}`;
}

/** `docker exec`'s arguments for one user's write in `container` (the caller names asha's VM by DOCKER_HOST). */
export function readOnlyWriteArgs(container: string, user: ReadOnlyUser): readonly string[] {
  return ['exec', '--user', user, container, '/bin/sh', '-c', READ_ONLY_WRITE_SCRIPT, 'a9', readOnlyProbePath(user)];
}

interface ReadOnlyWrite {
  /** The write succeeded. */
  readonly wrote: boolean;
  /** The write's error as the shell printed it; empty when it wrote. */
  readonly error: string;
  /** The path existed after the write. */
  readonly present: boolean;
}

/** The lines the script prints: the write's, then the file's. */
const SCRIPT_LINES = 2;

/** The script's two lines read; any other output throws, naming it (a script that did not run is no evidence). */
export function parseReadOnlyWrite(stdout: string): ReadOnlyWrite {
  // One trailing newline dropped: "a\nb\n" reads as "a\nb"; "a\nb\n\n" keeps its last empty line.
  const lines = stdout.replace(/\n$/, '').split('\n');
  const [write, file] = lines;
  // The failed write's line, its error captured whole: "write: failed: a9: line 1: can't create /repo/x: Read-only file
  // system" matches; "write: ok" does not.
  const failed = /^write: failed: (.*)$/s.exec(write ?? '');
  const ok = write === 'write: ok';
  if (
    lines.length !== SCRIPT_LINES ||
    (!ok && failed === null) ||
    (file !== 'file: present' && file !== 'file: absent')
  )
    throw new Error(`the read-only write script printed something else: ${JSON.stringify(stdout)}`);
  return { wrote: ok, error: failed?.[1] ?? '', present: file === 'file: present' };
}

/** R9 for one write: it failed with `Read-only file system`, and the file is absent. */
export function readOnlyHeld(write: ReadOnlyWrite): boolean {
  return !write.wrote && write.error.includes('Read-only file system') && !write.present;
}

/** One `docker` call: its exit code and stdout. */
export type DockerCall = (args: readonly string[]) => Promise<{ readonly code: number; readonly out: string }>;

/**
 * Both users' writes in `container`, in R9's order (uid 1001, then root). A `docker exec` that exits non-zero throws,
 * naming the user and the code: the script itself exits 0 whatever the write did, so a non-zero exit is docker's.
 */
export async function probeReadOnlyWrites(
  docker: DockerCall,
  container: string,
): Promise<Readonly<Record<ReadOnlyUser, ReadOnlyWrite>>> {
  const one = async (user: ReadOnlyUser): Promise<ReadOnlyWrite> => {
    const ran = await docker(readOnlyWriteArgs(container, user));
    if (ran.code !== 0)
      throw new Error(`docker exec --user ${user} ${container} exited ${String(ran.code)}: ${ran.out}`);
    return parseReadOnlyWrite(ran.out);
  };
  const member = await one('1001:1001');
  const root = await one('0:0');
  return { '1001:1001': member, '0:0': root };
}
