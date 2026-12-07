// Declared tenants (docs/plans/archive/resource-scheduler.md R4): a server a machine's owner names that is not asha's, and the
// memory it holds while it runs. `ASHA_HOME/tenants.json`, mode 0600, written by the CLI alone — read, changed and
// renamed over while it holds `tenants.lock` — and read and validated by the daemon at every decision. A process is a
// declared tenant only when its base name is the path's and its executable is that path, read by `lsof` once for that
// pid and start time; nothing is recognised by its name alone.

import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import { acquirePidLock } from '../process/index.js';
import type { CommandRunner } from '../process/index.js';
import { writePrivateFile } from '../private-file/index.js';
import { READ_TIMEOUT_MS, ReadFailed, STDERR_QUOTED, boundedRun, type ProcessSample } from './reader.js';

/** The file and its lock, in ASHA_HOME. */
const TENANTS_FILE = 'tenants.json';
const TENANTS_LOCK = 'tenants.lock';

/** At most this many tenants (R4). */
const MAX_TENANTS = 16;
/** A claim's bounds in GiB, whole numbers (R4). */
const CLAIM_GIB = { lo: 1, hi: 1_024 } as const;
/** How long the CLI holds the lock at most (R4). */
const TENANTS_LOCK_MS = 5_000;
/** The characters of an executable's base name `ps` shows as `ucomm` (the probe record, section 1). */
const UCOMM_CHARACTERS = 16;
/** The file's schema number. */
const SCHEMA = 1;

/** A tenant's name (R4): matches "owner-deepseek", rejects "Owner" and "9lives". */
const TENANT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export interface Tenant {
  readonly name: string;
  /** The executable's absolute path, with no `..` component. */
  readonly path: string;
  readonly claimGiB: number;
}

/** A tenants file that does not parse (R4): never read as "none". */
export class TenantsUnreadable extends Error {
  constructor(
    readonly file: string,
    detail: string,
    options?: { readonly cause: unknown },
  ) {
    super(`${file}: ${detail}`, options);
    this.name = 'TenantsUnreadable';
  }
}

/** A tenant or a set of tenants that R4 refuses, naming the field. */
export class TenantRefused extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'TenantRefused';
  }
}

/** What is wrong with one tenant's fields, naming the field, or undefined when nothing is. */
function tenantProblem(tenant: {
  readonly name: unknown;
  readonly path: unknown;
  readonly claimGiB: unknown;
}): string | undefined {
  const { name, path, claimGiB } = tenant;
  if (typeof name !== 'string' || !TENANT_NAME_PATTERN.test(name))
    return `name must match ${TENANT_NAME_PATTERN.source}`;
  if (typeof path !== 'string' || !path.startsWith('/') || path.split('/').includes('..'))
    return 'path must be absolute, with no .. component';
  if (typeof claimGiB !== 'number' || !Number.isInteger(claimGiB) || claimGiB < CLAIM_GIB.lo || claimGiB > CLAIM_GIB.hi)
    return `claimGiB must be a whole number from ${String(CLAIM_GIB.lo)} to ${String(CLAIM_GIB.hi)}`;
  return undefined;
}

/** What is wrong with a list of tenants, or undefined: each tenant's fields, at most 16, and no name twice. */
function tenantsProblem(tenants: readonly Tenant[]): string | undefined {
  if (tenants.length > MAX_TENANTS) return `at most ${String(MAX_TENANTS)} tenants may be declared`;
  const names = new Set<string>();
  for (const tenant of tenants) {
    const problem = tenantProblem(tenant);
    if (problem !== undefined) return `tenant ${JSON.stringify(tenant.name)}: ${problem}`;
    if (names.has(tenant.name)) return `tenant ${tenant.name} is declared twice`;
    names.add(tenant.name);
  }
  return undefined;
}

/** The file's text, `{"schema": 1, "tenants": [{name, path, claimGiB}, …]}`, every key required and no other. */
export function parseTenants(file: string, text: string): readonly Tenant[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new TenantsUnreadable(file, `it is not JSON (${(error as Error).message})`, { cause: error });
  }
  const record = parsed as { schema?: unknown; tenants?: unknown } | null;
  if (typeof record !== 'object' || record === null || Array.isArray(record))
    throw new TenantsUnreadable(file, 'it is not a JSON object');
  const keys = Object.keys(record).sort(byCodeUnit);
  if (keys.join(',') !== 'schema,tenants') throw new TenantsUnreadable(file, 'its keys are not schema and tenants');
  if (record.schema !== SCHEMA) throw new TenantsUnreadable(file, `its schema is not ${String(SCHEMA)}`);
  if (!Array.isArray(record.tenants)) throw new TenantsUnreadable(file, 'its tenants are not a list');
  const tenants = record.tenants.map((entry: unknown): Tenant => {
    const row = entry as Record<string, unknown> | null;
    if (typeof row !== 'object' || row === null || Object.keys(row).sort(byCodeUnit).join(',') !== 'claimGiB,name,path')
      throw new TenantsUnreadable(file, 'a tenant is not an object of name, path and claimGiB');
    return { name: row.name as string, path: row.path as string, claimGiB: row.claimGiB as number };
  });
  const problem = tenantsProblem(tenants);
  if (problem !== undefined) throw new TenantsUnreadable(file, problem);
  return tenants;
}

/** `ASHA_HOME/tenants.json` (R4). */
export function tenantsFile(home: string): string {
  return join(home, TENANTS_FILE);
}

/** The tenants `file` declares: none when it does not exist; TenantsUnreadable when it cannot be read or parsed. */
export async function readTenants(file: string): Promise<readonly Tenant[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new TenantsUnreadable(file, (error as Error).message, { cause: error });
  }
  return parseTenants(file, text);
}

/** The file's text for `tenants`, sorted by name. */
function tenantsText(tenants: readonly Tenant[]): string {
  const sorted = [...tenants].sort((a, b) => byCodeUnit(a.name, b.name));
  return `${JSON.stringify({ schema: SCHEMA, tenants: sorted }, null, 2)}\n`;
}

export interface TenantsStoreProps {
  readonly home: string;
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly logger: Logger;
}

/**
 * Runs `change` on the declared tenants under `tenants.lock` and writes what it returns over the file (0600, a
 * temporary renamed over it), all within 5,000 ms; a lock a live process holds is LockHeld, and nothing is written.
 */
async function changeTenants(
  props: TenantsStoreProps,
  change: (tenants: readonly Tenant[]) => readonly Tenant[],
): Promise<void> {
  const file = tenantsFile(props.home);
  const release = await acquirePidLock({
    file: join(props.home, TENANTS_LOCK),
    pid: props.pid,
    isAlive: props.isAlive,
    logger: props.logger,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = (async () => {
    const next = change(await readTenants(file));
    const problem = tenantsProblem(next);
    if (problem !== undefined) throw new TenantRefused(problem);
    await writePrivateFile(file, tenantsText(next));
  })();
  try {
    await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${file} was not changed within ${String(TENANTS_LOCK_MS)} ms`));
        }, TENANTS_LOCK_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    // The lock is given back once the change has settled, never while its write may still land.
    await work.catch(() => undefined);
    await release();
  }
}

/** `asha --set-tenant` (R4): declares `tenant`, replacing one of its name; refused, naming the field, when invalid. */
export async function setTenant(props: TenantsStoreProps, tenant: Tenant): Promise<void> {
  const problem = tenantProblem(tenant);
  if (problem !== undefined) throw new TenantRefused(problem);
  await changeTenants(props, (tenants) => [...tenants.filter((t) => t.name !== tenant.name), tenant]);
}

/** `asha --unset-tenant` (R4): removes the tenant `name`; false when none of that name was declared. */
export async function unsetTenant(props: TenantsStoreProps, name: string): Promise<boolean> {
  let found = false;
  await changeTenants(props, (tenants) => {
    found = tenants.some((t) => t.name === name);
    return tenants.filter((t) => t.name !== name);
  });
  return found;
}

/**
 * Which declared tenant a foreign process is (R4): one whose `ucomm` equals the first 16 characters of the tenant
 * path's base name and whose executable is that path — the first name `lsof -a -p <pid> -d txt -Fn` prints, bounded at
 * 5,000 ms, read once for that pid and start time. `lsof -p` is run on no process whose `ucomm` matches no tenant.
 */
export class TenantMatcher {
  private readonly executables = new Map<string, string | undefined>();

  constructor(
    private readonly runner: CommandRunner,
    private readonly logger: Logger,
  ) {}

  async tenantOf(process: ProcessSample, tenants: readonly Tenant[]): Promise<Tenant | undefined> {
    const candidates = tenants.filter((t) => basename(t.path).slice(0, UCOMM_CHARACTERS) === process.ucomm);
    if (candidates.length === 0) return undefined;
    const path = await this.executableOf(process);
    return candidates.find((t) => t.path === path);
  }

  /** Forgets the executables of the processes not in `live` (pid and start time). */
  forget(live: ReadonlySet<string>): void {
    for (const key of [...this.executables.keys()]) if (!live.has(key)) this.executables.delete(key);
  }

  /**
   * The executable `lsof` names for `process`, or undefined when it ended since the reading (a quiet exit 1); cached
   * by pid and start time. Any other answer is ReadFailed, logged `resources.read_failed` and never cached (R1, R4):
   * a tenant read as no tenant would be counted at its RSS alone.
   */
  private async executableOf(process: ProcessSample): Promise<string | undefined> {
    const key = processKey(process);
    if (this.executables.has(key)) return this.executables.get(key);
    const args = ['-a', '-p', String(process.pid), '-d', 'txt', '-Fn'];
    const line = ['lsof', ...args].join(' ');
    try {
      const result = await boundedRun(this.runner, 'lsof', args, READ_TIMEOUT_MS);
      const quiet = result.stdout.trim() === '' && result.stderr.trim() === '';
      let path: string | undefined;
      if (result.code === 1 && quiet) path = undefined;
      else if (result.code !== 0)
        throw new ReadFailed(line, `exited ${String(result.code)}: ${result.stderr.trim().slice(0, STDERR_QUOTED)}`);
      else {
        const name = result.stdout.split('\n').find((l) => l.startsWith('n'));
        if (name === undefined) throw new ReadFailed(line, 'printed no name');
        path = name.slice(1);
      }
      this.executables.set(key, path);
      return path;
    } catch (error) {
      const failure = error as ReadFailed;
      this.logger.error('resources.read_failed', { command: failure.command, error: failure });
      throw failure;
    }
  }
}

/** A process's identity across readings (R3): its pid and its start time together. */
export function processKey(process: { readonly pid: number; readonly startedAt: string }): string {
  return `${String(process.pid)}@${process.startedAt}`;
}
