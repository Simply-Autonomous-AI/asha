// Declared tenants (docs/plans/archive/resource-scheduler.md R4; A4): the file the CLI writes and the daemon reads, its bounds,
// and which foreign process is a tenant — its base name and then its executable's path by lsof, never its name alone.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runCli } from '../../src/cli/commands.js';
import { LockHeld } from '../../src/daemon/process/index.js';
import { ReadFailed, type MemoryReading, type ProcessSample } from '../../src/daemon/resources/reader.js';
import { Scheduler } from '../../src/daemon/resources/scheduler.js';
import {
  TenantMatcher,
  TenantRefused,
  TenantsUnreadable,
  parseTenants,
  readTenants,
  setTenant,
  unsetTenant,
  type Tenant,
} from '../../src/daemon/resources/tenants.js';
import { FakeRunner, RecordingLogger, fail, ok } from '../helpers/fakes.js';

const KIB = 1_048_576;
const START = 'Wed Nov 25 17:06:02 2026';
const DEEPSEEK: Tenant = { name: 'owner-deepseek', path: '/opt/ds/bin/llama-server', claimGiB: 305 };

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'asha-tenants-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function store(logger = new RecordingLogger()) {
  return { home, pid: process.pid, isAlive: () => true, logger };
}

function proc(pid: number, kib: number, ucomm: string): ProcessSample {
  return { pid, ppid: 1, rssGiB: kib / KIB, startedAt: START, ucomm };
}

function reading(processes: readonly ProcessSample[]): MemoryReading {
  return { at: 0, totalGiB: 512, pageBytes: 16_384, wiredGiB: 0, anonymousGiB: 0, compressorGiB: 0, processes };
}

function scheduler(
  runner: FakeRunner,
  processes: readonly ProcessSample[],
  tenants: readonly Tenant[],
  logger = new RecordingLogger(),
): Scheduler {
  return new Scheduler({
    reader: { read: () => Promise.resolve(reading(processes)), readManaged: () => Promise.resolve(reading(processes)) },
    vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
    vmAllocations: () => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 }),
    tenants: () => Promise.resolve(tenants),
    tenantMatcher: new TenantMatcher(runner, logger),
    evictors: { model: { evict: () => Promise.resolve(true) }, environment: { evict: () => Promise.resolve(true) } },
    daemonPid: 3,
    now: () => 0,
    logger,
  });
}

describe('which process is a declared tenant (R4, A4)', () => {
  it('claims a tenant declared at 305 whose process reads 40 GiB at 305, its path read once by lsof', async () => {
    const runner = new FakeRunner().on('lsof -a -p 4242 -d txt -Fn', ok('p4242\nftxt\nn/opt/ds/bin/llama-server\n'));
    const s = scheduler(runner, [proc(4_242, 40 * KIB, 'llama-server')], [DEEPSEEK]);
    expect((await s.free()).terms.foreign).toEqual([{ name: 'owner-deepseek', GiB: 305 }]);
    expect((await s.free()).terms.foreign).toEqual([{ name: 'owner-deepseek', GiB: 305 }]);
    expect(runner.calls.map((c) => [c.command, ...c.args].join(' '))).toEqual(['lsof -a -p 4242 -d txt -Fn']);
    expect(runner.calls[0]?.options).toEqual({ timeoutMs: 5_000 });
  });

  it('claims a tenant at its RSS when that is above its claim', async () => {
    const runner = new FakeRunner().on('lsof -a -p 4242', ok('p4242\nftxt\nn/opt/ds/bin/llama-server\n'));
    const s = scheduler(runner, [proc(4_242, 377 * KIB, 'llama-server')], [DEEPSEEK]);
    expect((await s.free()).terms.foreign).toEqual([{ name: 'owner-deepseek', GiB: 377 }]);
  });

  it('does not take a process with the base name and another executable for the tenant, and runs no lsof -p on another base name', async () => {
    const runner = new FakeRunner().on('lsof -a -p 4242', ok('p4242\nftxt\nn/usr/local/bin/llama-server\n'));
    const s = scheduler(runner, [proc(4_242, 40 * KIB, 'llama-server'), proc(77, 2 * KIB, 'python3.14')], [DEEPSEEK]);
    expect((await s.free()).terms.foreign).toEqual([
      { name: 'llama-server', GiB: 40 },
      { name: 'python3.14', GiB: 2 },
    ]);
    expect(runner.calls.map((c) => c.args.join(' '))).toEqual(['-a -p 4242 -d txt -Fn']);
  });

  it('matches a base name longer than 16 characters on its first 16, as ps shows it', async () => {
    const tenant: Tenant = { name: 'vm', path: '/Applications/X.app/com.apple.Virtualization', claimGiB: 8 };
    const runner = new FakeRunner().on('lsof -a -p 9', ok(`p9\nftxt\nn${tenant.path}\n`));
    const s = scheduler(runner, [proc(9, KIB / 2, 'com.apple.Virtua')], [tenant]);
    expect((await s.free()).terms.foreign).toEqual([{ name: 'vm', GiB: 8 }]);
  });

  it('reads a quiet exit 1 as a process gone since the reading, no tenant, and does not ask again for that pid', async () => {
    const runner = new FakeRunner().on('lsof -a -p 4242', fail(1, ''));
    const s = scheduler(runner, [proc(4_242, 40 * KIB, 'llama-server')], [DEEPSEEK]);
    expect((await s.free()).terms.foreign).toEqual([{ name: 'llama-server', GiB: 40 }]);
    expect((await s.free()).terms.foreign).toEqual([{ name: 'llama-server', GiB: 40 }]);
    expect(runner.lines()).toEqual(['lsof -a -p 4242 -d txt -Fn']);
  });

  const LSOF = 'lsof -a -p 4242 -d txt -Fn';
  const spawnFailure = new Error('spawn lsof EAGAIN');
  it.each([
    [
      'an exit 1 that says why',
      fail(1, "lsof: WARNING: can't stat() apfs file system\n"),
      new ReadFailed(LSOF, "exited 1: lsof: WARNING: can't stat() apfs file system"),
    ],
    ['an exit 2', fail(2, ''), new ReadFailed(LSOF, 'exited 2: ')],
    ['an exit 0 that names no file', ok('p4242\nftxt\n'), new ReadFailed(LSOF, 'printed no name')],
    ['a runner that throws', spawnFailure, new ReadFailed(LSOF, 'spawn lsof EAGAIN', { cause: spawnFailure })],
  ])(
    'refuses a decision on %s, logged resources.read_failed, never caching it as no tenant',
    async (_case, result, failure) => {
      const runner = new FakeRunner().on('lsof -a -p 4242', result, ok('p4242\nftxt\nn/opt/ds/bin/llama-server\n'));
      const logger = new RecordingLogger();
      const s = scheduler(runner, [proc(4_242, 40 * KIB, 'llama-server')], [DEEPSEEK], logger);
      const detail = `insufficient resources: the machine's memory could not be read (${failure.message})`;
      expect(await s.admit({ kind: 'model', name: 'm', needGiB: 1 })).toEqual({
        ok: false,
        reason: 'insufficient_resources',
        detail,
      });
      expect(logger.entries).toEqual([
        { level: 'error', event: 'resources.read_failed', fields: { command: LSOF, error: failure } },
        { level: 'warn', event: 'resources.refused', fields: { what: 'm', needGiB: 1, freeGiB: null, detail } },
      ]);
      // Asked again at the next decision, which then finds the tenant.
      expect((await s.free()).terms.foreign).toEqual([{ name: 'owner-deepseek', GiB: 305 }]);
      expect(runner.lines()).toEqual([LSOF, LSOF]);
    },
  );

  it('adds nothing to a refusal for a declared tenant that is not running', async () => {
    const s = scheduler(new FakeRunner(), [], [DEEPSEEK]);
    const refused = await s.admit({ kind: 'model', name: 'm', needGiB: 500 });
    expect(refused).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail:
        "insufficient resources: m needs 500 GiB and 444.0 GiB is free (512 GiB less the system's 4, colima's 64; 512.0 GiB measured available)",
    });
  });
});

describe('the tenants file (R4, A4)', () => {
  it('is written by set, 0600, read back, and replaced by name', async () => {
    await setTenant(store(), DEEPSEEK);
    await setTenant(store(), { ...DEEPSEEK, claimGiB: 310 });
    await setTenant(store(), { name: 'another', path: '/usr/bin/other', claimGiB: 1 });
    const file = join(home, 'tenants.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readTenants(file)).toEqual([
      { name: 'another', path: '/usr/bin/other', claimGiB: 1 },
      { ...DEEPSEEK, claimGiB: 310 },
    ]);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      schema: 1,
      tenants: [
        { name: 'another', path: '/usr/bin/other', claimGiB: 1 },
        { ...DEEPSEEK, claimGiB: 310 },
      ],
    });
  });

  it('loses a tenant by unset, which says whether there was one', async () => {
    await setTenant(store(), DEEPSEEK);
    expect(await unsetTenant(store(), 'owner-deepseek')).toBe(true);
    expect(await unsetTenant(store(), 'owner-deepseek')).toBe(false);
    expect(await readTenants(join(home, 'tenants.json'))).toEqual([]);
  });

  it('does not read a file it cannot open as none: TenantsUnreadable, naming the file', async () => {
    const file = join(home, 'tenants.json');
    mkdirSync(file);
    await expect(readTenants(file)).rejects.toEqual(
      new TenantsUnreadable(file, 'EISDIR: illegal operation on a directory, read'),
    );
  });

  it('refuses a tenants file that does not parse when it is changed, writing nothing over it', async () => {
    const file = join(home, 'tenants.json');
    writeFileSync(file, '{"schema": 2, "tenants": []}');
    await expect(setTenant(store(), DEEPSEEK)).rejects.toEqual(new TenantsUnreadable(file, 'its schema is not 1'));
    expect(readFileSync(file, 'utf8')).toBe('{"schema": 2, "tenants": []}');
  });

  it('reads as none when the file does not exist', async () => {
    expect(await readTenants(join(home, 'tenants.json'))).toEqual([]);
  });

  it.each([
    ['a relative path', { ...DEEPSEEK, path: 'bin/llama-server' }, 'path must be absolute, with no .. component'],
    ['a .. component', { ...DEEPSEEK, path: '/opt/../bin/x' }, 'path must be absolute, with no .. component'],
    ['a claimGiB of 0', { ...DEEPSEEK, claimGiB: 0 }, 'claimGiB must be a whole number from 1 to 1024'],
    ['a claimGiB of 1025', { ...DEEPSEEK, claimGiB: 1_025 }, 'claimGiB must be a whole number from 1 to 1024'],
    ['a claimGiB of 1.5', { ...DEEPSEEK, claimGiB: 1.5 }, 'claimGiB must be a whole number from 1 to 1024'],
    ['a name with a capital', { ...DEEPSEEK, name: 'Owner' }, 'name must match ^[a-z][a-z0-9-]{0,31}$'],
  ])('refuses %s, naming the field, and writes nothing', async (_case, tenant, message) => {
    const failure = await setTenant(store(), tenant).catch((error: unknown) => error);
    expect(failure).toEqual(new TenantRefused(message));
    expect(await readTenants(join(home, 'tenants.json'))).toEqual([]);
  });

  it('refuses a seventeenth tenant, keeping the sixteen', async () => {
    for (let i = 0; i < 16; i += 1) await setTenant(store(), { name: `t${String(i)}`, path: '/bin/x', claimGiB: 1 });
    await expect(setTenant(store(), { name: 't16', path: '/bin/x', claimGiB: 1 })).rejects.toEqual(
      new TenantRefused('at most 16 tenants may be declared'),
    );
    expect(await readTenants(join(home, 'tenants.json'))).toHaveLength(16);
  });

  it('is refused while another live process holds its lock, and nothing is written', async () => {
    writeFileSync(join(home, 'tenants.lock'), '99999');
    await expect(setTenant({ ...store(), isAlive: (pid) => pid === 99_999 }, DEEPSEEK)).rejects.toBeInstanceOf(
      LockHeld,
    );
    expect(await readTenants(join(home, 'tenants.json'))).toEqual([]);
  });

  it.each([
    ['not JSON', '{', /^\/h\/tenants\.json: it is not JSON \(/],
    ['another schema', '{"schema":2,"tenants":[]}', /^\/h\/tenants\.json: its schema is not 1$/],
    ['another key', '{"schema":1,"tenants":[],"x":1}', /^\/h\/tenants\.json: its keys are not schema and tenants$/],
    [
      'a tenant with another key',
      '{"schema":1,"tenants":[{"name":"a","path":"/x","claimGiB":1,"pid":3}]}',
      /a tenant is not an object of name, path and claimGiB$/,
    ],
    [
      'a tenant out of bounds',
      '{"schema":1,"tenants":[{"name":"a","path":"x","claimGiB":1}]}',
      /tenant "a": path must be absolute, with no \.\. component$/,
    ],
    [
      'a name twice',
      '{"schema":1,"tenants":[{"name":"a","path":"/x","claimGiB":1},{"name":"a","path":"/y","claimGiB":2}]}',
      /tenant a is declared twice$/,
    ],
  ])('does not parse when it is %s, and names the file', (_case, text, message) => {
    expect(() => parseTenants('/h/tenants.json', text)).toThrow(TenantsUnreadable);
    expect(() => parseTenants('/h/tenants.json', text)).toThrow(message);
  });

  it('refuses a decision when the file on disk does not parse', async () => {
    writeFileSync(join(home, 'tenants.json'), 'not json');
    const logger = new RecordingLogger();
    const s = new Scheduler({
      reader: { read: () => Promise.resolve(reading([])), readManaged: () => Promise.resolve(reading([])) },
      vmProcesses: { pids: () => Promise.resolve(new Set()), ownPids: () => Promise.resolve(new Set()) },
      vmAllocations: () => Promise.resolve({ allocatedGiB: 64, otherVmsGiB: 0 }),
      tenants: () => readTenants(join(home, 'tenants.json')),
      tenantMatcher: new TenantMatcher(new FakeRunner(), logger),
      evictors: { model: { evict: () => Promise.resolve(true) }, environment: { evict: () => Promise.resolve(true) } },
      daemonPid: 3,
      now: () => 0,
      logger,
    });
    const refused = await s.admit({ kind: 'model', name: 'm', needGiB: 1 });
    const file = join(home, 'tenants.json');
    let parseError = '';
    try {
      JSON.parse('not json');
    } catch (error) {
      parseError = (error as Error).message;
    }
    expect(refused).toEqual({
      ok: false,
      reason: 'insufficient_resources',
      detail: `insufficient resources: the tenants file could not be read (${file}: it is not JSON (${parseError}))`,
    });
    expect(logger.events()).toEqual(['resources.tenants_unreadable', 'resources.refused']);
  });
});

describe('asha --set-tenant and --unset-tenant (R4)', () => {
  async function cli(args: readonly string[], over: { readonly isAlive?: (pid: number) => boolean } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const ctx = {
      env: { ASHA_HOME: home },
      pid: process.pid,
      isAlive: over.isAlive ?? (() => true),
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
      terminal: { stdout: false, stderr: false },
      createLogger: () => new RecordingLogger(),
    } as unknown as Parameters<typeof runCli>[1];
    const code = await runCli(args, ctx);
    return { code, out: out.join(''), err: err.join('') };
  }

  it('declares a tenant, 0600, and removes it', async () => {
    expect(await cli(['--set-tenant', 'name=owner-deepseek', 'path=/opt/ds/bin/llama-server', 'claimGiB=305'])).toEqual(
      {
        code: 0,
        out: 'tenant owner-deepseek declared: /opt/ds/bin/llama-server, 305 GiB while it runs\n',
        err: '',
      },
    );
    expect(await readTenants(join(home, 'tenants.json'))).toEqual([DEEPSEEK]);
    expect(statSync(join(home, 'tenants.json')).mode & 0o777).toBe(0o600);
    expect(await cli(['--unset-tenant', 'name=owner-deepseek'])).toEqual({
      code: 0,
      out: 'tenant owner-deepseek removed\n',
      err: '',
    });
    expect(await cli(['--unset-tenant', 'name=owner-deepseek'])).toEqual({
      code: 1,
      out: '',
      err: '✗ no tenant owner-deepseek is declared\n',
    });
  });

  it.each([
    [['name=a', 'path=/x'], 'claimGiB= required'],
    [['name=a', 'path=/x', 'claimGiB=1', 'pid=3'], 'unrecognized argument: pid=3'],
    [['name=a', 'name=b', 'path=/x', 'claimGiB=1'], 'name= given twice'],
  ])('refuses the words %j with usage, writing nothing', async (args, problem) => {
    expect(await cli(['--set-tenant', ...args])).toEqual({
      code: 2,
      out: '',
      err: `${problem}\nusage: asha --set-tenant name=<name> path=<absolute executable path> claimGiB=<n>\n`,
    });
    expect(await readTenants(join(home, 'tenants.json'))).toEqual([]);
  });

  it.each([
    [['pid=3'], 'unrecognized argument: pid=3'],
    [[], 'name= required'],
  ])('refuses --unset-tenant with the words %j, with its usage', async (args, problem) => {
    expect(await cli(['--unset-tenant', ...args])).toEqual({
      code: 2,
      out: '',
      err: `${problem}\nusage: asha --unset-tenant name=<name>\n`,
    });
  });

  it('answers a lock another live process holds with one line, exit 1, writing nothing', async () => {
    writeFileSync(join(home, 'tenants.lock'), '99999');
    const ctx = { isAlive: (pid: number) => pid === 99_999 };
    const answer = await cli(['--set-tenant', 'name=a', 'path=/x', 'claimGiB=1'], ctx);
    expect(answer.code).toBe(1);
    expect(answer.out).toBe('');
    expect(answer.err).toMatch(/^✗ .*tenants\.lock.*\n$/);
    expect(await readTenants(join(home, 'tenants.json'))).toEqual([]);
  });

  it('throws what is neither a refusal nor a held lock: a tenants file that does not parse', async () => {
    writeFileSync(join(home, 'tenants.json'), '{');
    await expect(cli(['--unset-tenant', 'name=a'])).rejects.toBeInstanceOf(TenantsUnreadable);
  });

  it.each([
    ['claimGiB=30.5', 'claimGiB must be a whole number from 1 to 1024'],
    ['claimGiB=1025', 'claimGiB must be a whole number from 1 to 1024'],
  ])('refuses %s naming the field, exit 1', async (claim, message) => {
    expect(await cli(['--set-tenant', 'name=a', 'path=/x', claim])).toEqual({
      code: 1,
      out: '',
      err: `✗ ${message}\n`,
    });
  });
});
