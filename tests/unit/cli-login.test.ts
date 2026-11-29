// `asha --login`, `--logout` and `--cloud status` (docs/plans/cloud-connect-binding.md; the web plan's R17–R19, R23,
// R44, R46, R52–R54; A8, A11, A22) through runCli's command table, against a fake cloud, a fake clock, typed lines and a
// Ctrl-C the test sends: the device flow with and without a browser, every row of the recovery table that reaches the
// terminal, the secrets written only through the store under `cloud` with their modes, and no line holding the token.

import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import {
  LINES,
  LOGIN_AGAIN_EXIT,
  canOpenBrowser,
  cloud,
  login,
  logout,
  serverName,
  type LoginIo,
} from '../../src/cli/login.js';
import { encodeQr, renderQr } from '../../src/cli/qr.js';
import { HostSigner } from '../../src/daemon/cloud/client.js';
import { bindingStore } from '../../src/daemon/cloud/index.js';
import { NO_LONGER_BOUND } from '../../src/daemon/cloud/scheduler.js';
import { LockHeld } from '../../src/daemon/process/index.js';
import { SecretsInsideGitTree } from '../../src/daemon/secrets/index.js';
import { newHostKey } from '../../src/daemon/cloud/signature.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { BOUND, FakeCloud, STARTED } from '../helpers/fake-cloud.js';
import { NO_PORTAL, RecordingLogger } from '../helpers/fakes.js';

// A lock path built at test time, not a home folder (oss-release R11).
const LOCK_FILE = join('asha-home', 'cloud', 'cloud.lock');

const BETA = 'https://api-beta.simplyautonomous.ai';
const START = Date.parse('2026-11-26T12:00:00.000Z');
const QR = renderQr(encodeQr(STARTED.verificationUri));

interface Options {
  readonly terminal?: boolean;
  /** Lines typed, one per Enter; a `null` is a Ctrl-C at that read. */
  readonly typed?: readonly (string | null)[];
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: string;
  /** How `open` exits: 0 opened, 1 failed; 'hang' never exits; 'throw' cannot start. */
  readonly openExit?: number | 'hang' | 'throw';
  readonly hostName?: string;
}

async function world(options: Options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'asha-cli-login-'));
  const paths = harnessPaths({ ASHA_HOME: home });
  const out: string[] = [];
  const err: string[] = [];
  const clock = { now: START, slept: [] as number[], hang: false };
  const progress: string[] = [];
  const killed: string[] = [];
  const opened: string[] = [];
  const typed = [...(options.typed ?? [])];
  let interrupt: () => void = () => undefined;
  const interrupted = new Promise<void>((resolve) => {
    interrupt = resolve;
  });
  const reads = { count: 0 };
  const cloudFake = new FakeCloud();
  const store = bindingStore(
    paths,
    new RecordingLogger(),
    111,
    () => false,
    () => Promise.resolve(false),
  );
  const io: LoginIo = {
    client: cloudFake,
    store,
    newKey: newHostKey,
    hostName: () => options.hostName ?? 'Lab Mac’s mini.local',
    platform: options.platform ?? 'darwin arm64',
    insideGitTree: () => Promise.resolve(false),
  };
  const ctx: CliContext = {
    env: { ASHA_HOME: home, ...options.env },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: () => Promise.reject(new Error('the network reached past the fake cloud')),
    root: home,
    version: '0.2.7',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
    createLogger: () => new RecordingLogger(),
    dependencies: () => {
      throw new Error('dependencies not expected');
    },
    shutdownSignals: () => () => undefined,
    spawnServer: () => Promise.reject(new Error('spawnServer not expected')),
    kill: () => undefined,
    isAlive: () => false,
    processRunning: () => false,
    now: () => clock.now,
    sleep: (ms) => {
      // A Ctrl-C while waiting between polls: the wait never ends by itself.
      if (clock.hang) return new Promise<void>(() => undefined);
      clock.slept.push(ms);
      clock.now += ms;
      return Promise.resolve();
    },
    processCommand: () => Promise.resolve(null),
    timing: {
      serverStartMs: 200,
      serverStopMs: 200,
      streamIdleMs: 200,
      pollMs: 1,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    terminal: { stdout: false, stderr: false },
    input: {
      lines: {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            reads.count += 1;
            const line = typed.shift();
            if (line === null) {
              interrupt();
              return new Promise<IteratorResult<string>>(() => undefined);
            }
            return Promise.resolve(
              line === undefined ? { done: true, value: undefined } : { done: false, value: line },
            );
          },
          return: () => Promise.resolve({ done: true, value: undefined }),
        }),
      },
      isTerminal: options.terminal ?? true,
    },
    interrupt: () => interrupted,
    loginName: () => 'olga',
    cwd: () => home,
    homeDir: () => home,
    pathExists: (path) =>
      stat(path).then(
        () => true,
        () => false,
      ),
    portal: {
      ...NO_PORTAL.portal,
      open: (url: string) => {
        opened.push(url);
        const exit = options.openExit ?? 0;
        if (exit === 'throw') throw new Error('spawn open ENOENT');
        return {
          exited: exit === 'hang' ? new Promise<number>(() => undefined) : Promise.resolve(exit),
          kill: () => {
            killed.push(url);
          },
        };
      },
    },
  };
  const full = () => ({
    ...ctx,
    progress: (t: string) => {
      progress.push(t);
    },
    warnedBuilds: new Set<string>(),
    notedStalePorts: new Set<number>(),
    signal: new AbortController().signal,
    acceptAllLicenses: false,
  });
  const commands = { login, logout, cloud };
  const run = (verb: keyof typeof commands, args: readonly string[] = []) => commands[verb](full(), args, io);
  const text = () => out.join('');
  return {
    home,
    paths,
    out,
    err,
    clock,
    opened,
    killed,
    progress,
    cloud: cloudFake,
    store,
    io,
    ctx,
    full,
    run,
    text,
    interrupt,
    reads,
  };
}

const bound = { kind: 'ok', value: BOUND } as const;
const pending = { kind: 'ok', value: { status: 'pending' } } as const;

afterEach(() => {
  vi.useRealTimers();
});

/** A binding file that is not the store's shape. */
async function corruptBinding(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  await mkdir(w.paths.cloudDir, { recursive: true });
  await writeFile(w.paths.cloudBindingFile, 'not JSON');
}

describe('the server’s name (D-0011, R17)', () => {
  it('is the computer’s name, each character outside R36’s set a hyphen, cut to 40', () => {
    expect(serverName('Lab Mac’s mini.local')).toBe('Lab Mac-s mini.local');
    expect(serverName('a/b\\c:d<e>')).toBe('a-b-c-d-e-');
    expect(serverName('x'.repeat(50))).toBe('x'.repeat(40));
  });
});

describe('whether a browser is opened (R18)', () => {
  it('on a Mac outside SSH only', () => {
    expect(canOpenBrowser({}, 'darwin arm64')).toBe(true);
    expect(canOpenBrowser({ SSH_CONNECTION: '1 2 3 4' }, 'darwin arm64')).toBe(false);
    expect(canOpenBrowser({ SSH_TTY: '/dev/ttys001' }, 'darwin arm64')).toBe(false);
    expect(canOpenBrowser({ DISPLAY: ':0' }, 'linux x64')).toBe(false);
  });
});

describe('asha --login (R17–R19, A8)', () => {
  it('with a display: opens the address, prints the code, polls every 5 s, stores the binding and names the account', async () => {
    const w = await world();
    w.cloud.polls.push(pending, pending, bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.opened).toEqual([STARTED.verificationUri]);
    expect(w.text()).toBe(
      [
        'This server is named Lab Mac-s mini.local, after this computer; you can rename it on the website.',
        `To bind this server, open ${STARTED.verificationUri} and enter the code BCDF-GHJK`,
        'It is open in your browser.',
        'Then approve the binding from the email SimplyAutonomous.AI sends you. Waiting…',
        'Bound to testuser2.',
        '',
      ].join('\n'),
    );
    expect(w.err).toEqual([]);
    expect(w.clock.slept).toEqual([5_000, 5_000, 5_000]);
    expect(w.cloud.calls[0]).toEqual({
      route: 'start',
      cloud: BETA,
      body: {
        publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) as unknown,
        name: 'Lab Mac-s mini.local',
        platform: 'darwin arm64',
        version: '0.2.7',
      },
    });
    expect(w.cloud.calls.slice(1).map((c) => [c.route, c.signed])).toEqual([
      ['poll', true],
      ['poll', true],
      ['poll', true],
    ]);
    const host = await w.store.read();
    expect(host?.binding).toEqual({
      cloud: BETA,
      hostId: BOUND.hostId,
      name: 'Lab Mac-s mini.local',
      userName: 'testuser2',
      tokenExpiresAt: BOUND.expiresAt,
      boundAt: '2026-11-26T12:00:15.000Z',
    });
    expect(host?.token).toBe(BOUND.token);
    expect(host?.key.publicKey).toBe((w.cloud.calls[0]?.body as { publicKey: string }).publicKey);
  });

  it('writes the key and token only through the secret store under cloud, 0600 in 0700 folders; no line holds them', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    const secrets = JSON.parse(await readFile(join(w.home, 'secrets', 'cloud.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(secrets).sort(byCodeUnit)).toEqual(['HOST_KEY', 'HOST_TOKEN']);
    expect(secrets['HOST_TOKEN']).toBe(BOUND.token);
    const binding = await readFile(join(w.home, 'cloud', 'binding.json'), 'utf8');
    expect(binding).not.toContain(BOUND.token);
    expect(binding).not.toContain(secrets['HOST_KEY']);
    const mode = async (p: string) => (await stat(p)).mode & 0o777;
    expect([
      await mode(join(w.home, 'secrets')),
      await mode(join(w.home, 'secrets', 'cloud.json')),
      await mode(join(w.home, 'cloud')),
      await mode(join(w.home, 'cloud', 'binding.json')),
    ]).toEqual([0o700, 0o600, 0o700, 0o600]);
    const said = [...w.out, ...w.err].join('');
    expect(said).not.toContain(BOUND.token);
    expect(said).not.toContain(secrets['HOST_KEY']);
  });

  it.each([
    ['in an SSH session', { env: { SSH_CONNECTION: '203.0.113.2 50000 203.0.113.1 22' } }, []],
    ['with no-browser', {}, ['no-browser']],
  ] as const)('%s: prints the address, the code and a QR code, and opens nothing', async (_name, options, words) => {
    const w = await world(options);
    w.cloud.polls.push(bound);
    expect(await w.run('login', [...words, `cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.opened).toEqual([]);
    expect(w.text()).toContain(
      `To bind this server, open ${STARTED.verificationUri} and enter the code BCDF-GHJK\nOr scan this with your phone:\n${QR}\n`,
    );
  });

  it('prints the QR code when opening the browser fails', async () => {
    const w = await world({ openExit: 1 });
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.opened).toEqual([STARTED.verificationUri]);
    expect(w.text()).toContain(`Or scan this with your phone:\n${QR}`);
  });

  it('binds against the default cloud, the Prod API, when no cloud= is given', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    expect(await w.run('login')).toBe(EXIT.ok);
    expect(w.cloud.calls[0]?.cloud).toBe('https://api.simplyautonomous.ai');
  });

  it.each([
    [
      ['cloud=http://example.com'],
      '✗ cloud=: "http://example.com" is not https: the cloud is reached over HTTPS only\n',
    ],
    [['now'], '--login takes only no-browser, agree, user=<id> and cloud=<address>, each once: "now"\n'],
    [
      ['no-browser', 'no-browser'],
      '--login takes only no-browser, agree, user=<id> and cloud=<address>, each once: "no-browser"\n',
    ],
  ])('refuses %j before any request', async (args, message) => {
    const w = await world();
    expect(await w.run('login', args)).toBe(EXIT.usage);
    expect([w.err, w.cloud.calls]).toEqual([[message], []]);
  });

  it('honours slow_down: the next polls wait its interval', async () => {
    const w = await world();
    w.cloud.polls.push({ kind: 'ok', value: { status: 'slow_down', interval: 10 } }, pending, bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.clock.slept).toEqual([5_000, 10_000, 10_000]);
  });

  it('holds the interval to 5–60 s, and a slow_down never shortens it (finding 8, (d))', async () => {
    const w = await world();
    w.cloud.starts.push({ kind: 'ok', value: { ...STARTED, interval: 1 } });
    w.cloud.polls.push(
      { kind: 'ok', value: { status: 'slow_down', interval: 20 } },
      { kind: 'ok', value: { status: 'slow_down', interval: 2 } },
      { kind: 'ok', value: { status: 'slow_down', interval: 3_600 } },
      pending,
      bound,
    );
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.clock.slept).toEqual([5_000, 20_000, 20_000, 60_000, 60_000]);
  });

  it('stops polling once the code’s time and its approval’s windows pass, as a code expired (finding 8)', async () => {
    const w = await world({ terminal: false });
    // The fake answers pending to every poll: 600 s and the four 10-minute windows, 3,000 s, at 5 s a poll.
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(LOGIN_AGAIN_EXIT);
    expect(w.cloud.routes().filter((r) => r === 'poll')).toHaveLength(600);
    expect(w.text().endsWith(`${LINES.codeExpired}\n${LINES.again}\n`)).toBe(true);
  });

  it('stops after an hour whatever expiresIn says, saying so (PRINCIPLES §11)', async () => {
    const w = await world();
    w.cloud.starts.push({ kind: 'ok', value: { ...STARTED, expiresIn: 86_400 } });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.cloud.routes().filter((r) => r === 'poll')).toHaveLength(720);
    expect(w.err).toEqual([`✗ the cloud did not finish the binding within an hour. ${LINES.again}\n`]);
  });

  it('Ctrl-C while waiting between polls exits 130, storing nothing', async () => {
    const w = await world();
    w.cloud.polls.push(() => {
      w.clock.hang = true;
      w.interrupt();
      return pending;
    });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.interrupted);
    expect(await w.store.readBinding()).toBeUndefined();
  });

  it('the cloud refusing the name (invalid_name): names it, exit 1', async () => {
    const w = await world();
    w.cloud.starts.push({ kind: 'refused', status: 400, code: 'invalid_name' });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.err).toEqual(['✗ the cloud refused the server\'s name "Lab Mac-s mini.local"\n']);
  });

  // The cloud has bound the host by the time the store is asked to save: the person is told the server may be listed.
  it.each([
    ['a lock held', new LockHeld(LOCK_FILE, 4242), `${LOCK_FILE} is held by live process 4242`],
    [
      'the secrets inside a git tree',
      new SecretsInsideGitTree('/repo/home'),
      new SecretsInsideGitTree('/repo/home').message,
    ],
  ])(
    'a binding the store refuses to save (%s): says so, and that the server may now be listed on the website and removed at /account/hosts, exit 1',
    async (_what, refusal, said) => {
      const w = await world();
      w.cloud.polls.push(bound);
      const io: LoginIo = {
        ...w.io,
        store: {
          read: () => w.store.read(),
          readBinding: () => w.store.readBinding(),
          readStatus: () => w.store.readStatus(),
          remove: () => w.store.remove(),
          save: () => Promise.reject(refusal),
        },
      };
      expect(await login(w.full(), [`cloud=${BETA}`], io)).toBe(EXIT.failed);
      expect(w.err).toEqual([
        `✗ ${said}\n`,
        'The cloud has already bound this server, so it may now be listed on the SimplyAutonomous.AI website; it can be removed at /account/hosts. Run asha --login again to bind it.\n',
      ]);
      expect(await w.store.readBinding()).toBeUndefined();
    },
  );

  it('a save that fails any other way (EACCES): says the server may now be listed on the website, then fails loudly with the error itself', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    const eacces = Object.assign(new Error("EACCES: permission denied, open 'cloud/binding.json'"), {
      code: 'EACCES',
    });
    const io: LoginIo = {
      ...w.io,
      store: {
        read: () => w.store.read(),
        readBinding: () => w.store.readBinding(),
        readStatus: () => w.store.readStatus(),
        remove: () => w.store.remove(),
        save: () => Promise.reject(eacces),
      },
    };
    await expect(login(w.full(), [`cloud=${BETA}`], io)).rejects.toBe(eacces);
    expect(w.err).toEqual([`${LINES.notSaved}\n`]);
    expect(w.cloud.routes()).toEqual(['start', 'poll']);
    expect(await w.store.readBinding()).toBeUndefined();
  });

  it('a browser opener that never exits is killed at 10 s, and the QR code printed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const w = await world({ openExit: 'hang' });
    w.cloud.polls.push(bound);
    const run = w.run('login', [`cloud=${BETA}`]);
    // The opener starts after the home's file work, which no fake timer moves: wait for it on the real event loop.
    while (w.opened.length === 0)
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(w.killed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await run).toBe(EXIT.ok);
    expect(w.killed).toEqual([STARTED.verificationUri]);
    expect(w.text()).toContain(`Or scan this with your phone:\n${QR}`);
  });

  it('a browser opener that cannot start: said on the progress line, and the QR code printed', async () => {
    const w = await world({ openExit: 'throw' });
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.progress).toEqual(['› the browser could not be opened: spawn open ENOENT\n']);
    expect(w.text()).toContain(`Or scan this with your phone:\n${QR}`);
  });

  it('a cloud string with an escape reaches the terminal only as its visible escape (finding (c))', async () => {
    const w = await world();
    w.cloud.polls.push({ kind: 'ok', value: { ...BOUND, userName: 'testuser2\u001b[2J' } });
    await w.run('login', [`cloud=${BETA}`]);
    expect(w.text()).toContain('Bound to testuser2\\u001b[2J.\n');
    expect(w.text()).not.toContain('\u001b');
  });

  it('an unreadable binding: says how to recover, exit 1, nothing sent', async () => {
    const w = await world();
    await corruptBinding(w);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.err).toEqual([
      `✗ ${w.paths.cloudBindingFile}: it is not a JSON object; run asha --logout to remove the binding, then asha --login to bind again\n`,
    ]);
    expect(w.cloud.calls).toEqual([]);
  });

  it('refuses an ASHA_HOME inside a git tree before it starts, as the store would', async () => {
    const w = await world();
    const io = { ...w.io, insideGitTree: () => Promise.resolve(true) };
    expect(await login(w.full(), [`cloud=${BETA}`], io)).toBe(EXIT.failed);
    expect(w.err[0]).toMatch(/^✗ ASHA_HOME .* is inside a git working tree/);
    expect(w.cloud.calls).toEqual([]);
  });

  it('says when a running daemon will check in', async () => {
    const w = await world();
    await writeFile(join(w.home, 'daemon.json'), '{}');
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.text()).toContain(
      'The daemon running now checks in from its next start (asha --stop; any command starts it again).\nBound to testuser2.\n',
    );
  });
});

describe('every timeout and refusal ends with its next step (the recovery table; R44, A22)', () => {
  it.each([
    ['code', LINES.codeExpired],
    ['approval', LINES.approvalExpired],
  ] as const)('the %s expires: its words; Enter gives a new code, which binds', async (reason, words) => {
    const w = await world({ typed: [''] });
    w.cloud.polls.push({ kind: 'ok', value: { status: 'expired', reason } }, bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.text()).toContain(`${words}\n${LINES.newCode}\n`);
    expect(w.cloud.routes()).toEqual(['start', 'poll', 'start', 'poll']);
  });

  it('the third expiry exits non-zero', async () => {
    const w = await world({ typed: ['', ''] });
    const expired = { kind: 'ok', value: { status: 'expired', reason: 'code' } } as const;
    w.cloud.polls.push(expired, expired, expired);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.err).toEqual([`✗ 3 codes expired. ${LINES.again}\n`]);
    expect(w.cloud.routes().filter((r) => r === 'start')).toHaveLength(3);
  });

  it('Ctrl-C at the new-code prompt exits 130', async () => {
    const w = await world({ typed: [null] });
    w.cloud.polls.push({ kind: 'ok', value: { status: 'expired', reason: 'code' } });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.interrupted);
  });

  it('without a terminal: prints the command to run again and exits with its own status', async () => {
    const w = await world({ terminal: false });
    w.cloud.polls.push({ kind: 'ok', value: { status: 'expired', reason: 'approval' } });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(LOGIN_AGAIN_EXIT);
    expect(w.text().endsWith(`${LINES.approvalExpired}\n${LINES.again}\n`)).toBe(true);
    expect(LOGIN_AGAIN_EXIT).not.toBe(EXIT.failed);
  });

  it('the account’s limit of 20: its words; after removing one, Enter gives a new code', async () => {
    const w = await world({ typed: [''] });
    w.cloud.polls.push({ kind: 'ok', value: { status: 'refused', reason: 'limit' } }, bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.text()).toContain(`${LINES.limit}\n${LINES.newCode}\n`);
  });

  it('not available for the account: a ✗ line, exit 1', async () => {
    const w = await world();
    w.cloud.polls.push({ kind: 'ok', value: { status: 'refused', reason: 'not_available' } });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.err).toEqual(['✗ Cloud Connect is not available for this account yet\n']);
  });

  it('a cloud with no host routes (404): names it and how to choose another', async () => {
    const w = await world();
    w.cloud.starts.push({ kind: 'unexpected', status: 404, detail: 'no error code' });
    expect(await w.run('login')).toBe(EXIT.failed);
    expect(w.err).toEqual([
      '✗ https://api.simplyautonomous.ai does not offer Cloud Connect yet (it answered 404 to /hosts/bind/start); name another with cloud=<address>\n',
    ]);
  });

  it('the clock is wrong: says by how many minutes, corrects, and goes on (R52)', async () => {
    const w = await world();
    w.cloud.polls.push({ kind: 'clock_skew', serverTime: START + 5_000 + 600_000 }, bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.text()).toContain("This machine's clock is 10 minutes off. Set the clock and it will connect.\n");
    expect(w.cloud.calls.map((c) => c.timestamp)).toEqual([
      undefined,
      String((START + 5_000) / 1000),
      String((START + 10_000 + 600_000) / 1000),
    ]);
  });

  it('the clock is more than a day off: says by how many minutes (R52), never "outside its contract", and stops', async () => {
    const w = await world();
    w.cloud.polls.push({ kind: 'unexpected', status: 409, detail: 'a detail', clockMinutes: 4_320 });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.err).toEqual(["✗ This machine's clock is 4320 minutes off. Set the clock and it will connect\n"]);
    expect(w.text()).not.toContain('outside its contract');
    expect(await w.store.readBinding()).toBeUndefined();
  });

  it('the cloud unreachable: says so, retries at 2, 4 … 30 s, and offers Enter at 2 minutes (R53)', async () => {
    const w = await world({ typed: [''] });
    const down = { kind: 'unreachable', detail: 'fetch failed' } as const;
    for (let i = 0; i < 9; i += 1) w.cloud.starts.push(down);
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    // 2+4+8+16+30+30+30 = 120 s: the eighth failure is at 2 minutes, and Enter is offered; the ninth is retried at 2 s.
    expect(w.clock.slept).toEqual([2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 2_000, 5_000]);
    expect(w.text()).toContain(
      `${LINES.unreachable}\nStill no answer. Press Enter to keep trying, or Ctrl-C to stop.\n${LINES.unreachable}\n`,
    );
    expect(w.reads.count).toBe(1);
  });

  it('the cloud unreachable without a terminal: gives up at 2 minutes, saying so', async () => {
    const w = await world({ terminal: false });
    for (let i = 0; i < 9; i += 1) w.cloud.starts.push({ kind: 'unreachable', detail: 'fetch failed' });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.err).toEqual([
      `✗ cannot reach the SimplyAutonomous.AI cloud: fetch failed, for 2 minutes. ${LINES.again}\n`,
    ]);
  });

  it('a host already bound: names the account; Ctrl-C keeps the binding (R54)', async () => {
    const w = await world({ typed: [null] });
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    w.out.length = 0;
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.interrupted);
    expect(w.text()).toBe(
      'This server is bound to testuser2. Press Enter to unbind it and bind again, or Ctrl-C to keep it.\nThe binding to testuser2 is kept.\n',
    );
    expect((await w.store.read())?.token).toBe(BOUND.token);
    expect(w.cloud.routes()).toEqual(['start', 'poll']);
  });

  it('a host already bound: Enter unbinds it at the cloud, then binds again (R54)', async () => {
    const w = await world({ typed: [''] });
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.cloud.polls.push({
      kind: 'ok',
      value: { ...BOUND, token: 'host.token.second', hostId: 'BBBBBBBBBBBBBBBBBBBBBB' },
    });
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    expect(w.cloud.routes()).toEqual(['start', 'poll', 'unbind', 'start', 'poll']);
    expect((await w.store.read())?.binding.hostId).toBe('BBBBBBBBBBBBBBBBBBBBBB');
  });

  // docs/cli/index.md's recovery table: "off a terminal the binding is kept, exit 1: run asha --logout first".
  it('a host already bound, off a terminal: keeps the binding, says to run asha --logout first, exit 1, nothing sent (R54)', async () => {
    const w = await world({ terminal: false });
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    const before = await w.store.read();
    w.out.length = 0;
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.text()).toBe(
      'This server is bound to testuser2. Press Enter to unbind it and bind again, or Ctrl-C to keep it.\n',
    );
    expect(w.err).toEqual([
      '✗ not at a terminal, so the binding is kept: run asha --logout first, then asha --login\n',
    ]);
    expect(w.reads.count).toBe(0);
    expect(w.cloud.routes()).toEqual(['start', 'poll']);
    expect(await w.store.read()).toEqual(before);
  });

  // docs/cli/index.md: the binding is kept unless Enter is pressed; an input that ends is no Enter, exit 1.
  it('a host already bound, the input ending at the question: keeps the binding and says so, exit 1, nothing sent (R54)', async () => {
    const w = await world({ typed: [] });
    w.cloud.polls.push(bound);
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.ok);
    const before = await w.store.read();
    w.out.length = 0;
    expect(await w.run('login', [`cloud=${BETA}`])).toBe(EXIT.failed);
    expect(w.text()).toBe(
      'This server is bound to testuser2. Press Enter to unbind it and bind again, or Ctrl-C to keep it.\nThe binding to testuser2 is kept.\n',
    );
    expect(w.err).toEqual([]);
    expect(w.reads.count).toBe(1);
    expect(w.cloud.routes()).toEqual(['start', 'poll']);
    expect(await w.store.read()).toEqual(before);
  });
});

describe('asha --logout (R23, A11)', () => {
  it('calls POST /hosts/unbind, signed, removes the local binding, and the fake cloud then refuses that token', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.out.length = 0;
    expect(await w.run('logout')).toBe(EXIT.ok);
    expect(w.text()).toBe(
      "Unbound: the SimplyAutonomous.AI cloud has removed this server.\nRemoved this server's key, token and binding from this machine.\n",
    );
    expect(w.cloud.calls.at(-1)).toEqual(
      expect.objectContaining({ route: 'unbind', cloud: BETA, token: BOUND.token, signed: true }),
    );
    expect(await w.store.read()).toBeUndefined();
    await expect(stat(join(w.home, 'secrets', 'cloud.json'))).rejects.toThrow('ENOENT');
    const signer = new HostSigner(newHostKey().privateKey, () => START);
    const replay = await w.cloud.checkin(BETA, signer, BOUND.token, {} as never);
    expect(replay).toEqual({ kind: 'refused', status: 401, code: 'unbound' });
  });

  it('with the cloud unreachable: removes the local binding anyway and says the server stays listed', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.out.length = 0;
    w.cloud.unbinds.push({ kind: 'unreachable', detail: 'no answer within 30 s' });
    expect(await w.run('logout')).toBe(EXIT.ok);
    expect(w.text()).toBe(
      "cannot reach the SimplyAutonomous.AI cloud: no answer within 30 s. The server stays listed on the website until you remove it there, or until the cloud removes it after 30 days without a check-in.\nRemoved this server's key, token and binding from this machine.\n",
    );
    expect(await w.store.read()).toBeUndefined();
  });

  it('with the clock more than a day off: says by how many minutes, removes the local binding and says the server stays listed', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.out.length = 0;
    w.cloud.unbinds.push({ kind: 'unexpected', status: 409, detail: 'a detail', clockMinutes: 4_320 });
    expect(await w.run('logout')).toBe(EXIT.ok);
    expect(w.text()).toBe(
      "This machine's clock is 4320 minutes off. Set the clock and it will connect. The server stays listed on the website until you remove it there, or until the cloud removes it after 30 days without a check-in.\nRemoved this server's key, token and binding from this machine.\n",
    );
    expect(await w.store.read()).toBeUndefined();
  });

  it('a clock the cloud refuses (clock_skew): corrects it and sends the unbind once more, signed at the cloud’s time (R23, R52)', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.out.length = 0;
    const at = w.clock.now;
    const ahead = 600_000; // the cloud's clock, 10 minutes ahead of this machine's
    w.cloud.unbinds.push({ kind: 'clock_skew', serverTime: at + ahead });
    expect(await w.run('logout')).toBe(EXIT.ok);
    expect(w.cloud.calls.slice(2)).toEqual([
      { route: 'unbind', cloud: BETA, body: null, token: BOUND.token, timestamp: String(at / 1000), signed: true },
      {
        route: 'unbind',
        cloud: BETA,
        body: null,
        token: BOUND.token,
        timestamp: String((at + ahead) / 1000),
        signed: true,
      },
    ]);
    expect(w.text()).toBe(
      "Unbound: the SimplyAutonomous.AI cloud has removed this server.\nRemoved this server's key, token and binding from this machine.\n",
    );
    expect(w.err).toEqual([]);
    expect(await w.store.read()).toBeUndefined();
  });

  it('a server the cloud had already removed: says so', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.out.length = 0;
    w.cloud.unbinds.push({ kind: 'refused', status: 401, code: 'unbound' });
    expect(await w.run('logout')).toBe(EXIT.ok);
    expect(w.out[0]).toBe('The SimplyAutonomous.AI cloud had already removed this server.\n');
  });

  it('an unreadable binding: warns, removes it and its secrets, and says to remove the server on the website', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    await corruptBinding(w);
    w.out.length = 0;
    expect(await w.run('logout')).toBe(EXIT.ok);
    expect(w.err[0]).toMatch(/^⚠ .*binding\.json: it is not a JSON object;/);
    expect(w.text()).toBe('Removed the unreadable binding from this machine; remove the server on the website.\n');
    await expect(stat(join(w.home, 'secrets', 'cloud.json'))).rejects.toThrow('ENOENT');
    await expect(stat(w.paths.cloudBindingFile)).rejects.toThrow('ENOENT');
  });

  it('a lock still held after the wait: says the unbind is not finished, exit 1 (finding 6)', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.out.length = 0;
    const io: LoginIo = {
      ...w.io,
      store: {
        read: () => w.store.read(),
        readBinding: () => w.store.readBinding(),
        readStatus: () => w.store.readStatus(),
        save: (b, k, t) => w.store.save(b, k, t),
        remove: () => Promise.reject(new LockHeld(LOCK_FILE, 4242)),
      },
    };
    expect(await logout(w.full(), [], io)).toBe(EXIT.failed);
    expect(w.err).toEqual([
      `✗ the unbind is not finished: ${LOCK_FILE} is held by live process 4242, so the key and token may still be on this machine. Run asha --logout again.\n`,
    ]);
  });

  it('an unbind that throws still removes the local key, token and binding (finding (b), R23)', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.cloud.unbinds.push(() => {
      throw new Error('cannot sign the timestamp "99999999999999"');
    });
    await expect(w.run('logout')).rejects.toThrow('cannot sign the timestamp');
    expect(await w.store.readBinding()).toBeUndefined();
    await expect(stat(join(w.home, 'secrets', 'cloud.json'))).rejects.toThrow('ENOENT');
  });

  it('not bound: says so and calls nothing', async () => {
    const w = await world();
    expect(await w.run('logout')).toBe(EXIT.ok);
    expect([w.text(), w.cloud.calls]).toEqual(['This server is not bound to a SimplyAutonomous.AI account.\n', []]);
  });
});

describe('asha --cloud status (R23, R24, R46)', () => {
  it('bound: the account, the name, the cloud, the token’s expiry, the last and next check-in', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    await w.store.writeStatus({
      hostId: BOUND.hostId,
      at: '2026-11-26T12:01:00.000Z',
      result: 'ok',
      nextAt: '2026-11-26T13:01:00.000Z',
    });
    w.out.length = 0;
    expect(await w.run('cloud', ['status'])).toBe(EXIT.ok);
    expect(w.text()).toBe(
      [
        'bound to:       testuser2',
        'server name:    Lab Mac-s mini.local',
        `cloud:          ${BETA}`,
        `token expires:  ${BOUND.expiresAt}`,
        'last check-in:  2026-11-26T12:01:00.000Z, accepted',
        'next check-in:  2026-11-26T13:01:00.000Z',
        '',
      ].join('\n'),
    );
  });

  it('bound, never checked in: none yet, at the next daemon start', async () => {
    const w = await world();
    w.cloud.polls.push(bound);
    await w.run('login', [`cloud=${BETA}`]);
    w.out.length = 0;
    await w.run('cloud', ['status']);
    expect(w.text()).toContain('last check-in:  none yet\nnext check-in:  when the daemon next starts\n');
  });

  it('a 401 at check-in left the status: says the host is no longer bound and to run asha --login (A22)', async () => {
    const w = await world();
    await w.store.writeStatus({ hostId: BOUND.hostId, at: '2026-11-26T12:01:00.000Z', result: 'unbound' });
    expect(await w.run('cloud', ['status'])).toBe(EXIT.ok);
    expect(w.text()).toBe(`${NO_LONGER_BOUND}\n`);
  });

  it('never bound: says how to bind', async () => {
    const w = await world();
    await w.run('cloud', ['status']);
    expect(w.text()).toBe('This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n');
  });

  it('an unreadable binding: says how to recover, exit 1', async () => {
    const w = await world();
    await corruptBinding(w);
    expect(await w.run('cloud', ['status'])).toBe(EXIT.failed);
    expect(w.err[0]).toMatch(/^✗ .*binding\.json: it is not a JSON object; run asha --logout/);
  });

  it('refuses any verb but status', async () => {
    const w = await world();
    expect(await w.run('cloud', ['wake'])).toBe(EXIT.usage);
    expect(w.err).toEqual(['--cloud takes one verb: status\n']);
  });
});

describe('the command table (R26)', () => {
  it('runs --cloud status through runCli, the production wiring, touching no network', async () => {
    const w = await world();
    await mkdir(w.home, { recursive: true });
    expect(await runCli(['--cloud', 'status'], w.ctx)).toBe(EXIT.ok);
    expect(w.text()).toBe('This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n');
  });
});
