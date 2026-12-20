// `asha --install-service`, `--uninstall-service` and `--restart`, and `--start`, `--stop`, `--status` and a command's own
// start with the service installed (docs/plans/archive/persistent-macos.md R3, R4, R7, R11, R15, R19; A4, A7, A11, A15, A18),
// against a Mac of fakes: launchd holds at most one job, its plist a file in the test's own folder, sudo and launchctl
// recorded with their whole arguments, and the server a health answer on port 6000 while `server` is set. The clock moves
// only when the CLI sleeps.

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { EXIT, runCli, type CliContext } from '../../src/cli/commands.js';
import { servicePlist, type HostCommandResult } from '../../src/cli/service-job.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { FakeFetch, NOT_INTERACTIVE, NO_PORTAL, RecordingLogger, json } from '../helpers/fakes.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** What launchd says of the job; null: it does not hold it. */
type Job = string | null;

interface Server {
  pid: number;
  supervisor?: string;
  version?: string;
  build?: string;
}

const OK: HostCommandResult = { code: 0, stdout: '', stderr: '' };
const START_MS = 200;
/** The wait for a service's server: the start's bound and launchd's 10 s between two starts. */
const ANSWER_MS = START_MS + 10_000;

interface Options {
  readonly domain?: string;
  readonly uid?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly brew?: HostCommandResult | Error;
  /** A step's exit code or failure, by its program after sudo, `launchctl bootstrap` and the like as two words. */
  readonly steps?: Readonly<Record<string, number | Error>>;
  readonly launchctl?: HostCommandResult;
  /** Every step passes its bound before it ends. */
  readonly slow?: boolean;
}

async function mac(options: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'asha-cli-service-'));
  dirs.push(dir);
  const home = join(dir, 'home');
  const plistDir = join(dir, 'LaunchDaemons');
  const root = join(dir, 'versions', '9.9.9');
  // The link an upgrade re-points, as the installed wrapper names it: never a path under the version.
  const program = join(dir, 'bin', 'asha');
  await Promise.all([home, plistDir, root].map((each) => mkdir(each, { recursive: true })));
  const paths = harnessPaths({ ASHA_HOME: home });
  const domain = options.domain ?? 'system';
  const label = `ai.simplyautonomous.asha.${domain === 'system' ? '' : 'test-'}${paths.homeId}`;
  const plist = join(plistDir, `${label}.plist`);
  const out: string[] = [];
  const err: string[] = [];
  const calls: unknown[][] = [];
  const killed: [number, string][] = [];
  const logger = new RecordingLogger();
  const state: {
    job: Job;
    server: Server | undefined;
    now: number;
    /** What happens as the clock passes each time, once. */
    readonly at: { ms: number; then: () => unknown }[];
    /** What a kill does. */
    onKill: (signal: string) => void;
    /** What launchd does with the job it was given, or told to run. */
    onStart: () => void;
  } = {
    job: null,
    server: undefined,
    now: 0,
    at: [],
    onKill: () => {
      state.server = undefined;
      if (state.job !== null) state.job = 'not running';
    },
    onStart: () => {
      state.job = 'running';
      state.server = { pid: 500, supervisor: `launchd:${label}` };
    },
  };
  const serve = async (server: Server | undefined) => {
    state.server = server;
    if (server === undefined) await rm(paths.daemonFile, { force: true });
    else await writeFile(paths.daemonFile, JSON.stringify({ pid: server.pid, port: 6000, credential: 'c'.repeat(64) }));
  };
  const fetches = new FakeFetch((url) => {
    if (state.server === undefined || url !== 'http://127.0.0.1:6000/v1/health')
      throw new TypeError('connect ECONNREFUSED');
    const { pid, supervisor, version = '9.9.9', build = 'cli-build-01' } = state.server;
    return json(200, {
      ok: true,
      pid,
      version,
      build,
      startedAt: '2026-12-11T09:00:00.000Z',
      agents: [],
      ...(supervisor === undefined ? {} : { supervisor }),
    });
  });
  /** One step, as root or not: recorded, failed as the test says, else done to the fake Mac. */
  const act = async (command: readonly string[], input: string | undefined): Promise<number> => {
    const name = command[0] === '/bin/launchctl' ? `launchctl ${String(command[1])}` : String(command[0]);
    const fault = options.steps?.[name];
    if (fault instanceof Error) throw fault;
    if (fault !== undefined) return fault;
    if (name === '/bin/sh') await writeFile(String(command[3]), String(input));
    else if (name === '/bin/rm') await rm(String(command[2]));
    else if (name === 'launchctl bootout') state.job = null;
    else {
      state.onStart();
      await serve(state.server);
    }
    return 0;
  };
  const ctx: CliContext = {
    env: { ASHA_HOME: home, ASHA_PROGRAM: program, PATH: '/brew/bin:/usr/bin', ...options.env },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    fetch: fetches.fetch,
    root,
    version: '9.9.9',
    build: 'cli-build-01',
    pid: 111,
    startDaemon: () => Promise.reject(new Error('startDaemon not expected')),
    createLogger: () => logger,
    dependencies: () => {
      throw new Error('dependencies not expected');
    },
    shutdownSignals: () => () => undefined,
    exitWhenHeld: () => undefined,
    spawnServer: () => {
      calls.push(['spawnServer']);
      return Promise.resolve(222);
    },
    kill: (pid, signal) => {
      killed.push([pid, signal]);
      state.onKill(signal);
    },
    isAlive: (pid) => state.server?.pid === pid,
    processRunning: () => false,
    processCommand: () => Promise.resolve(null),
    now: () => state.now,
    sleep: async (ms) => {
      state.now += ms;
      for (const each of state.at.splice(0)) {
        if (state.now >= each.ms) await each.then();
        else state.at.push(each);
      }
    },
    timing: {
      serverStartMs: START_MS,
      serverStopMs: 400,
      streamIdleMs: 200,
      pollMs: 50,
      uploadAnswerMs: 260_000,
      downloadIdleMs: 30_000,
    },
    ...NOT_INTERACTIVE,
    ...NO_PORTAL,
    loginName: () => 'o',
    cwd: () => dir,
    homeDir: () => dir,
    pathExists: async (path) =>
      readFile(path).then(
        () => true,
        () => false,
      ),
    service: {
      domain,
      plistDir,
      user: () => ({ uid: options.uid ?? 501, username: 'o', homedir: homedir() }),
      run: (command, args, timeoutMs) => {
        if (command === 'brew') {
          // Whether Homebrew is on the PATH the job is given: asserted whole here, and not recorded.
          expect([args, timeoutMs]).toEqual([['--version'], 30_000]);
          const answer = options.brew ?? OK;
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        }
        // launchctl print, which changes nothing: asserted whole here, and not recorded.
        expect([command, args, timeoutMs]).toEqual(['/bin/launchctl', ['print', `${domain}/${label}`], 30_000]);
        if (options.launchctl !== undefined) return Promise.resolve(options.launchctl);
        return Promise.resolve(
          state.job === null
            ? { ...OK, code: 113 }
            : { ...OK, stdout: `x = {\n\tstate = ${state.job}\n\tlast exit code = 1\n}\n` },
        );
      },
      runOnTerminal: (command, args, timeoutMs, { input, late } = {}) => {
        calls.push([command, ...args, timeoutMs, ...(input === undefined ? [] : [input])]);
        // Only a step that waits for a password may outlast its bound, and says so.
        expect(late !== undefined).toBe(command === '/usr/bin/sudo');
        if (options.slow === true) late?.();
        return act(command === '/usr/bin/sudo' ? args : [command, ...args], input);
      },
      restartSignal: () => () => undefined,
    },
  };
  const expected = servicePlist({
    label,
    domain,
    program,
    path: '/brew/bin:/usr/bin',
    home,
    username: 'o',
    homedir: homedir(),
  });
  const run = async (...argv: string[]) => {
    const code = await runCli(argv, ctx);
    return { code, out: out.splice(0).join(''), err: err.splice(0).join(''), calls: calls.splice(0) };
  };
  const installed = async (job: Job = 'running') => {
    await writeFile(plist, expected);
    state.job = job;
  };
  const sudo = (...command: readonly string[]) => ['/usr/bin/sudo', ...command];
  const steps = {
    write: [
      ...sudo('/bin/sh', '-c', 'umask 022 && /bin/cat >"$0.new" && /bin/mv -f "$0.new" "$0"', plist),
      300_000,
      expected,
    ],
    bootout: [...sudo('/bin/launchctl', 'bootout', `system/${label}`), 300_000],
    bootstrap: [...sudo('/bin/launchctl', 'bootstrap', 'system', plist), 300_000],
    kickstart: [...sudo('/bin/launchctl', 'kickstart', `system/${label}`), 300_000],
    remove: [...sudo('/bin/rm', '-f', plist, `${plist}.new`), 300_000],
  };
  return {
    ...{
      dir,
      home,
      root,
      paths,
      plistDir,
      plist,
      label,
      expected,
      state,
      serve,
      run,
      installed,
      steps,
      killed,
      logger,
      ctx,
    },
    plists: async () => (await readdir(plistDir)).sort(byCodeUnit),
  };
}

const ASK_ON = 'macOS asks for an administrator password, to start asha when this Mac starts\n';
const ASK_OFF = 'macOS asks for an administrator password, to stop starting asha when this Mac starts\n';
const turnedOn = (label: string) =>
  `asha is running (pid 500, version 9.9.9), and starts when this Mac starts (${label})\n` +
  'with FileVault on, that is once the disk is unlocked; asha --uninstall-service turns it off\n';

describe('asha --install-service', () => {
  it('writes the plist and gives it to launchd, as root by full paths, then names its server', async () => {
    const m = await mac();
    expect(await m.run('--install-service')).toEqual({
      code: EXIT.ok,
      out: ASK_ON + turnedOn(m.label),
      err: '',
      calls: [m.steps.write, m.steps.bootstrap],
    });
    expect(await m.plists()).toEqual([`${m.label}.plist`]);
    expect(await readFile(m.plist, 'utf8')).toBe(m.expected);
    expect(m.logger.entries).toEqual([]);
  });

  it('a test’s job goes to its own domain, under a name of its own, with no sudo', async () => {
    const m = await mac({ domain: 'gui/501' });
    const on = await m.run('--install-service');
    expect(on).toEqual({
      code: EXIT.ok,
      out: turnedOn(m.label),
      err: '',
      calls: [
        ['/bin/sh', '-c', 'umask 022 && /bin/cat >"$0.new" && /bin/mv -f "$0.new" "$0"', m.plist, 30_000, m.expected],
        ['/bin/launchctl', 'bootstrap', 'gui/501', m.plist, 30_000],
      ],
    });
    expect(m.label).toBe(`ai.simplyautonomous.asha.test-${m.paths.homeId}`);
  });

  it('says so, with no password, when it is there and running', async () => {
    const m = await mac();
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    expect(await m.run('--install-service')).toEqual({
      code: EXIT.ok,
      out: `asha already starts when this Mac starts (${m.label}); it is running (pid 500)\n`,
      err: '',
      calls: [],
    });
  });

  it('there, running, and installed with other settings than this terminal’s: says how to use these', async () => {
    const m = await mac();
    await m.installed();
    await writeFile(m.plist, m.expected.replace('/brew/bin:/usr/bin', '/gone/node/bin'));
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    expect(await m.run('--install-service')).toEqual({
      code: EXIT.ok,
      out: `asha already starts when this Mac starts (${m.label}); it is running (pid 500)\n`,
      err: '⚠ it was installed with another PATH, folder or asha than this terminal has; to use these: asha --stop, then asha --install-service\n',
      calls: [],
    });
  });

  it('a password not typed in 5 minutes is still waited for, and said', async () => {
    const m = await mac({ slow: true });
    const on = await m.run('--install-service');
    const waiting = '⚠ still waiting for sudo after 300 s; type the password, or press Ctrl-C to give up\n';
    expect([on.code, on.err]).toEqual([EXIT.ok, waiting.repeat(2)]);
  });

  it('a job launchd does not give up at a reinstall: the service stays installed, said', async () => {
    const m = await mac({ steps: { 'launchctl bootout': 1 } });
    await m.installed('not running');
    const on = await m.run('--install-service');
    expect([on.code, on.err, on.calls]).toEqual([
      EXIT.failed,
      '✗ could not remove the service from launchd: /usr/bin/sudo /bin/launchctl exited 1\n',
      [m.steps.write, m.steps.bootout],
    ]);
    expect(await m.plists()).toEqual([`${m.label}.plist`]);
  });

  it('there and stopped: the job is taken out, launchd waited for, and put in again', async () => {
    const m = await mac();
    await m.installed('not running');
    const on = await m.run('--install-service');
    expect([on.code, on.calls]).toEqual([EXIT.ok, [m.steps.write, m.steps.bootout, m.steps.bootstrap]]);
  });

  it('names what this terminal sets and the service will not have, and keeps ASHA_MODELS_DIR', async () => {
    const models = await mkdtemp(join(tmpdir(), 'asha-models-'));
    dirs.push(models);
    const m = await mac({ env: { HTTPS_PROXY: 'proxy:8080', ASHA_MODEL_IDLE_MS: '5', ASHA_MODELS_DIR: models } });
    const on = await m.run('--install-service');
    expect([on.code, on.err]).toEqual([
      EXIT.ok,
      '⚠ set in this terminal, and not for the service: ASHA_MODEL_IDLE_MS, HTTPS_PROXY\n',
    ]);
    expect(await readFile(m.plist, 'utf8')).toBe(
      m.expected.replace(
        `${m.home}</string>\n`,
        `${m.home}</string>\n    <key>ASHA_MODELS_DIR</key><string>${models}</string>\n`,
      ),
    );
  });

  it.each<[string, Options, (m: Awaited<ReturnType<typeof mac>>) => string]>([
    [
      'root',
      { uid: 0 },
      () => 'run asha --install-service as yourself, not with sudo; it asks for the password itself',
    ],
    [
      'no Homebrew on the PATH the service would have',
      { brew: new Error('brew --version failed: spawn brew ENOENT') },
      () => "asha needs Homebrew on this terminal's PATH: brew --version failed: spawn brew ENOENT",
    ],
    [
      'a Homebrew that fails',
      { brew: { code: 1, stdout: '', stderr: '' } },
      () => 'asha needs Homebrew, and brew --version exited 1',
    ],
    [
      'an asha not started by its command',
      { env: { ASHA_PROGRAM: undefined } },
      () => 'run it as asha --install-service: this Node was not started by the asha command',
    ],
    [
      'an asha macOS keeps background programs out of',
      { env: { ASHA_PROGRAM: join(homedir(), 'Desktop', 'no-such-asha') } },
      () =>
        `asha is ${join(homedir(), 'Desktop', 'no-such-asha')}, and macOS keeps background programs out of ${join(homedir(), 'Desktop')}; move it elsewhere first`,
    ],
    [
      'a data folder macOS keeps background programs out of',
      { env: { ASHA_HOME: join(homedir(), 'Documents', 'no-such-asha-home') } },
      () =>
        `asha's data folder is ${join(homedir(), 'Documents', 'no-such-asha-home')}, and macOS keeps background programs out of ${join(homedir(), 'Documents')}; move it elsewhere first`,
    ],
    [
      'a models folder on another volume',
      { env: { ASHA_MODELS_DIR: '/Volumes/no-such-disk/m' } },
      () =>
        "asha's models folder is /Volumes/no-such-disk/m, and it is on a volume that may not be there when the Mac starts; move it elsewhere first",
    ],
    [
      'launchd not answering',
      { launchctl: { code: 5, stdout: '', stderr: 'I/O' } },
      (m) => `launchd could not be asked about ${m.label}: launchctl print exited 5: I/O`,
    ],
  ])('refuses %s: nothing changed', async (_, options, why) => {
    const m = await mac(options);
    const on = await m.run('--install-service');
    expect([on.code, on.out, on.err]).toEqual([EXIT.failed, '', `✗ ${why(m)}\n`]);
    expect(on.calls).toEqual([]);
    expect(await m.plists()).toEqual([]);
  });

  it('refuses a data folder not made yet, under a link that leads out of reach', async () => {
    const m = await mac();
    const link = join(m.dir, 'link');
    await symlink('/Volumes', link);
    (m.ctx.env as Record<string, string>)['ASHA_HOME'] = join(link, 'no-such', 'home');
    expect((await m.run('--install-service')).err).toBe(
      `✗ asha's data folder is ${join(link, 'no-such', 'home')}, and it is on a volume that may not be there when the Mac starts; move it elsewhere first\n`,
    );
  });

  it('refuses a data folder that a link leads out of reach', async () => {
    const m = await mac();
    const link = join(m.dir, 'link');
    await symlink('/Volumes', link);
    (m.ctx.env as Record<string, string>)['ASHA_HOME'] = link;
    const on = await m.run('--install-service');
    expect([on.code, on.err, on.calls]).toEqual([
      EXIT.failed,
      `✗ asha's data folder is ${link}, and it is on a volume that may not be there when the Mac starts; move it elsewhere first\n`,
      [],
    ]);
  });

  it('refuses while a server that a command started runs, naming --stop', async () => {
    const m = await mac();
    await m.serve({ pid: 7 });
    expect(await m.run('--install-service')).toEqual({
      code: EXIT.failed,
      out: '',
      err: '✗ asha is running (pid 7); run asha --stop, then asha --install-service\n',
      calls: [],
    });
  });

  it('a refused password changes nothing, is logged, and says so', async () => {
    const m = await mac({ steps: { '/bin/sh': 1 } });
    const on = await m.run('--install-service');
    expect(on).toEqual({
      code: EXIT.failed,
      out: ASK_ON,
      err: `✗ could not write ${m.plist}: /usr/bin/sudo /bin/sh exited 1\n`,
      calls: [m.steps.write],
    });
    expect(m.logger.entries).toEqual([
      {
        level: 'error',
        event: 'service.step_failed',
        fields: {
          step: `write ${m.plist}`,
          command: ['/bin/sh', '-c', 'umask 022 && /bin/cat >"$0.new" && /bin/mv -f "$0.new" "$0"', m.plist],
          error: new Error('/usr/bin/sudo /bin/sh exited 1'),
        },
      },
    ]);
    expect(await m.plists()).toEqual([]);
  });

  it('a refused password at a reinstall leaves the service as it was', async () => {
    const m = await mac({ steps: { '/bin/sh': 1 } });
    await m.installed('not running');
    const on = await m.run('--install-service');
    expect([on.code, on.calls, m.state.job]).toEqual([EXIT.failed, [m.steps.write], 'not running']);
    expect(await readFile(m.plist, 'utf8')).toBe(m.expected);
  });

  it('launchd refusing the job: the plist is removed, so that no boot loads it', async () => {
    const m = await mac({ steps: { 'launchctl bootstrap': new Error('/usr/bin/sudo timed out after 300000 ms') } });
    const on = await m.run('--install-service');
    expect([on.code, on.err, on.calls]).toEqual([
      EXIT.failed,
      '✗ could not start the service: /usr/bin/sudo timed out after 300000 ms\n✗ the asha service is not installed\n',
      [m.steps.write, m.steps.bootstrap, m.steps.remove],
    ]);
    expect(await m.plists()).toEqual([]);
    expect(m.logger.events('error')).toEqual(['service.step_failed']);
  });

  it('a plist it cannot remove again is named', async () => {
    const m = await mac({ steps: { 'launchctl bootstrap': 5, '/bin/rm': 1 } });
    const on = await m.run('--install-service');
    expect(on.err).toBe(
      '✗ could not start the service: /usr/bin/sudo /bin/launchctl exited 5\n' +
        `✗ could not remove ${m.plist}: /usr/bin/sudo /bin/rm exited 1\n` +
        `✗ ${m.plist} is still there and starts asha at the next boot; run asha --uninstall-service\n`,
    );
    expect(m.logger.events('error')).toEqual(['service.step_failed', 'service.step_failed']);
  });

  it('installed, but its server never answers: says so, and where to look', async () => {
    const m = await mac();
    m.state.onStart = () => {
      m.state.job = 'spawn scheduled';
    };
    const on = await m.run('--install-service');
    expect([on.code, on.err, m.state.now]).toEqual([
      EXIT.failed,
      `✗ the asha service (${m.label}) did not answer within ${String(ANSWER_MS)} ms; see asha --status\n`,
      ANSWER_MS,
    ]);
  });

  it.each(['--install-service', '--uninstall-service', '--restart'])('%s takes nothing', async (flag) => {
    const m = await mac();
    expect(await m.run(flag, 'x')).toEqual({
      code: EXIT.usage,
      out: '',
      err: `${flag} takes nothing; see asha --help\n`,
      calls: [],
    });
  });
});

describe('asha --uninstall-service', () => {
  it('stops its server first, then takes the job and the plist away, and the count of starts', async () => {
    const m = await mac();
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    await writeFile(m.paths.serviceStarts, '1\n');
    await writeFile(m.paths.serviceGaveUp, '');
    await writeFile(join(m.home, 'kept'), '');
    expect(await m.run('--uninstall-service')).toEqual({
      code: EXIT.ok,
      out: `stopped (pid 500)\n${ASK_OFF}asha no longer starts when this Mac starts (${m.label} removed); asha --start starts it by hand\n`,
      err: '',
      calls: [m.steps.bootout, m.steps.remove],
    });
    expect(m.killed).toEqual([[500, 'SIGTERM']]);
    expect(await m.plists()).toEqual([]);
    expect((await readdir(m.home)).sort(byCodeUnit)).toEqual(['daemon.json', 'kept']);
  });

  it('leaves a server the service did not start running', async () => {
    const m = await mac();
    await m.installed('not running');
    await m.serve({ pid: 7 });
    expect((await m.run('--uninstall-service')).code).toBe(EXIT.ok);
    expect(m.killed).toEqual([]);
  });

  it.each<[string, Job, boolean, ('bootout' | 'remove')[]]>([
    ['the plist alone', null, true, ['remove']],
    ['the job alone', 'not running', false, ['bootout']],
  ])('takes away %s when the other is gone', async (_, job, plist, steps) => {
    const m = await mac();
    await m.installed(job);
    if (!plist) await rm(m.plist);
    const off = await m.run('--uninstall-service');
    expect([off.code, off.calls]).toEqual([EXIT.ok, steps.map((each) => m.steps[each])]);
  });

  it('with none installed says so, and asks for nothing', async () => {
    const m = await mac();
    expect(await m.run('--uninstall-service')).toEqual({
      code: EXIT.ok,
      out: 'the asha service is not installed\n',
      err: '',
      calls: [],
    });
  });

  it('a server that does not stop keeps the service', async () => {
    const m = await mac();
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    m.state.onKill = () => undefined;
    const off = await m.run('--uninstall-service');
    expect([off.code, off.err, off.calls]).toEqual([
      EXIT.failed,
      '✗ daemon pid 500 is still running 400 ms after SIGTERM\n',
      [],
    ]);
  });

  it('a password refused once its server has stopped says so, and how to start it', async () => {
    const m = await mac({ steps: { 'launchctl bootout': 1 } });
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    const off = await m.run('--uninstall-service');
    expect([off.code, off.out, off.err]).toEqual([
      EXIT.failed,
      `stopped (pid 500)\n${ASK_OFF}`,
      '✗ could not remove the service from launchd: /usr/bin/sudo /bin/launchctl exited 1\n' +
        '✗ the asha service is still installed, and stopped; run asha --uninstall-service again, or asha --start\n',
    ]);
  });

  it('a step that fails says the service is still installed', async () => {
    const m = await mac({ steps: { 'launchctl bootout': 1 } });
    await m.installed('not running');
    const off = await m.run('--uninstall-service');
    expect([off.code, off.err, off.calls]).toEqual([
      EXIT.failed,
      '✗ could not remove the service from launchd: /usr/bin/sudo /bin/launchctl exited 1\n' +
        '✗ the asha service is still installed, and stopped; run asha --uninstall-service again, or asha --start\n',
      [m.steps.bootout],
    ]);
    expect(await m.plists()).toEqual([`${m.label}.plist`]);
  });

  it('a job launchd does not let go of within 10 s is a failure, logged', async () => {
    const m = await mac({ launchctl: { code: 0, stdout: '\tstate = running\n', stderr: '' } });
    await m.installed();
    const off = await m.run('--uninstall-service');
    expect([off.code, off.err, m.state.now]).toEqual([
      EXIT.failed,
      `✗ could not remove the service from launchd: launchd still holds ${m.label} after 10000 ms\n` +
        '✗ the asha service is still installed, and stopped; run asha --uninstall-service again, or asha --start\n',
      10_000,
    ]);
    expect(m.logger.entries).toEqual([
      {
        level: 'error',
        event: 'service.step_failed',
        fields: {
          step: 'remove the service from launchd',
          error: new Error(`launchd still holds ${m.label} after 10000 ms`),
        },
      },
    ]);
  });

  it('launchd not answering: nothing is done', async () => {
    const m = await mac({ launchctl: { code: 5, stdout: '', stderr: 'I/O' } });
    const off = await m.run('--uninstall-service');
    expect([off.code, off.err, off.calls]).toEqual([
      EXIT.failed,
      `✗ launchd could not be asked about ${m.label}: launchctl print exited 5: I/O\n`,
      [],
    ]);
  });
});

describe('asha --restart', () => {
  it('asks its server with SIGUSR2, and waits for another, with no password', async () => {
    const m = await mac();
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    m.state.onKill = () => {
      m.state.server = undefined;
      m.state.at.push({
        ms: 10_000,
        then: () => {
          m.state.server = { pid: 501, supervisor: `launchd:${m.label}`, version: '10.0.0' };
        },
      });
    };
    expect(await m.run('--restart')).toEqual({
      code: EXIT.ok,
      out: 'restarted: pid 500 → pid 501, version 10.0.0\n',
      // The daemon file still names the old server's port while none answers: said once, as every start says it.
      err: '(daemon file names port 6000, which did not answer: connect ECONNREFUSED)\n',
      calls: [],
    });
    expect(m.killed).toEqual([[500, 'SIGUSR2']]);
  });

  it.each<[string, boolean, Server | undefined, string]>([
    [
      'no service',
      false,
      { pid: 7 },
      '--restart is for the asha service (asha --install-service); without it: asha --stop, then asha --start',
    ],
    ['no server', true, undefined, 'asha is not running; start it with asha --start'],
    [
      'a server the service did not start',
      true,
      { pid: 7 },
      'the service did not start the asha that is running (pid 7); run asha --stop, then asha --start',
    ],
    [
      'another home’s service’s server',
      true,
      { pid: 7, supervisor: 'launchd:ai.simplyautonomous.asha.00000000' },
      'the service did not start the asha that is running (pid 7); run asha --stop, then asha --start',
    ],
  ])('refuses with %s, signalling nothing', async (_, service, server, why) => {
    const m = await mac();
    if (service) await m.installed('not running');
    await m.serve(server);
    expect(await m.run('--restart')).toEqual({ code: EXIT.failed, out: '', err: `✗ ${why}\n`, calls: [] });
    expect(m.killed).toEqual([]);
  });

  it('refuses a server already stopping', async () => {
    const m = await mac();
    await m.installed();
    m.state.server = { pid: 500 };
    await writeFile(m.paths.daemonFile, JSON.stringify({ pid: 500, port: 6000, credential: 'c', stopping: true }));
    const ctx: CliContext = {
      ...m.ctx,
      processCommand: () => Promise.resolve('node /x/dist/src/cli/main.js --server'),
    };
    const err: string[] = [];
    expect(await runCli(['--restart'], { ...ctx, stderr: (t) => err.push(t) })).toBe(EXIT.failed);
    expect([err, m.killed]).toEqual([['✗ asha is stopping (pid 500); once it has, start it with asha --start\n'], []]);
  });

  it('a server that does not stop, and one that does not come back, each said at its bound', async () => {
    const m = await mac();
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    m.state.onKill = () => undefined;
    expect((await m.run('--restart')).err).toBe('✗ daemon pid 500 is still running 400 ms after SIGUSR2\n');
    expect(m.state.now).toBe(400);

    m.state.onKill = () => {
      m.state.server = undefined;
    };
    const back = await m.run('--restart');
    expect([back.code, back.err, m.state.now]).toEqual([
      EXIT.failed,
      `(daemon file names port 6000, which did not answer: connect ECONNREFUSED)\n✗ the asha service (${m.label}) did not answer within ${String(ANSWER_MS)} ms; see asha --status\n`,
      400 + ANSWER_MS,
    ]);
  });
});

describe('a command that finds no server, with the service installed (R4)', () => {
  it.each(['spawn scheduled', 'running'])('launchd says %s: waits for it, and starts none', async (job) => {
    const m = await mac();
    await m.installed(job);
    m.state.at.push({ ms: 9_000, then: () => m.serve({ pid: 500, supervisor: `launchd:${m.label}` }) });
    const done = await m.run('--start');
    expect(done).toEqual({ code: EXIT.ok, out: 'asha is running (pid 500, version 9.9.9)\n', err: '', calls: [] });
  });

  it('stopped: a launch says how to start it, and starts none', async () => {
    const m = await mac();
    await m.installed('not running');
    expect(await m.run('--launch', 'recipe=hello-world')).toEqual({
      code: EXIT.failed,
      out: '',
      err: '✗ the asha service is stopped; start it with asha --start\n',
      calls: [],
    });
  });

  it('stopped: --start has launchd start it, with the password, the count of starts forgotten', async () => {
    const m = await mac();
    await m.installed('not running');
    await writeFile(m.paths.serviceStarts, '1\n');
    expect(await m.run('--start')).toEqual({
      code: EXIT.ok,
      out: 'macOS asks for an administrator password, to start the asha service\nasha is running (pid 500, version 9.9.9)\n',
      err: '',
      calls: [m.steps.kickstart],
    });
    expect(await readdir(m.home)).not.toContain('service-starts');
  });

  it('stopped: --start with the password refused starts none, and --status still says that it gave up', async () => {
    const m = await mac({ steps: { 'launchctl kickstart': 1 } });
    await m.installed('not running');
    await writeFile(m.paths.serviceGaveUp, '');
    const done = await m.run('--start');
    expect([done.code, done.err, done.calls]).toEqual([
      EXIT.failed,
      '✗ could not start the service: /usr/bin/sudo /bin/launchctl exited 1\n',
      [m.steps.kickstart],
    ]);
    expect((await m.run('--status')).out).toContain('it stopped trying after 6 starts in 5 minutes');
  });

  it('not held by launchd: names the install', async () => {
    const m = await mac();
    await m.installed(null);
    const done = await m.run('--start');
    expect([done.code, done.err, done.calls]).toEqual([
      EXIT.failed,
      '✗ the asha service is installed, but launchd does not have it; put it back: asha --install-service\n',
      [],
    ]);
  });

  it('launchd not answering: waits, then fails; never a second server', async () => {
    const m = await mac({ launchctl: { code: 5, stdout: '', stderr: 'I/O' } });
    await m.installed();
    const done = await m.run('--start');
    expect([done.code, done.err, done.calls, m.state.now]).toEqual([
      EXIT.failed,
      `✗ the asha service (${m.label}) did not answer within ${String(ANSWER_MS)} ms; see asha --status\n`,
      [],
      ANSWER_MS,
    ]);
  });

  it('with no service, starts one as ever', async () => {
    const m = await mac();
    const done = await m.run('--start');
    expect([done.code, done.calls]).toEqual([EXIT.failed, [['spawnServer']]]);
  });
});

describe('asha --stop, with the service installed (R3)', () => {
  const STAYS = 'it stays stopped until asha --start, or until this Mac restarts\n';
  it('says how long it stays stopped', async () => {
    const m = await mac();
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    expect(await m.run('--stop')).toEqual({ code: EXIT.ok, out: `stopped (pid 500)\n${STAYS}`, err: '', calls: [] });
    expect(m.killed).toEqual([[500, 'SIGTERM']]);
  });

  it('a server launchd is about to start is waited for, and stopped', async () => {
    const m = await mac();
    await m.installed('spawn scheduled');
    m.state.at.push({ ms: 9_000, then: () => m.serve({ pid: 500, supervisor: `launchd:${m.label}` }) });
    expect(await m.run('--stop')).toEqual({
      code: EXIT.ok,
      out: `stopped (pid 500)\n${STAYS}`,
      err: '⚠ launchd is starting asha; waiting for it, to stop it\n',
      calls: [],
    });
  });

  it('a loop that gives up meanwhile is stopped', async () => {
    const m = await mac();
    await m.installed('spawn scheduled');
    m.state.at.push({ ms: 50_000, then: () => (m.state.job = 'not running') });
    const done = await m.run('--stop');
    expect([done.code, done.out, m.state.now]).toEqual([EXIT.ok, `not running\n${STAYS}`, 50_000]);
  });

  it('one that does neither within 90 s is a failure, said', async () => {
    const m = await mac();
    await m.installed('spawn scheduled');
    const done = await m.run('--stop');
    expect([done.code, done.out, done.err, m.state.now]).toEqual([
      EXIT.failed,
      '',
      '⚠ launchd is starting asha; waiting for it, to stop it\n' +
        '✗ the asha service may still start: no server answered in 90000 ms (launchd says: spawn scheduled, last exit code 1); asha --uninstall-service removes it\n',
      90_000,
    ]);
  });

  it('launchd not answering says why', async () => {
    const m = await mac({ launchctl: { code: 5, stdout: '', stderr: 'I/O' } });
    await m.installed();
    expect((await m.run('--stop')).err).toContain(
      'no server answered in 90000 ms (launchd could not be asked about it: launchctl print exited 5: I/O);',
    );
  });
});

describe('asha --status, with the service installed (R11, R12)', () => {
  const RUNNING = 'running: pid 500, port 6000, version 9.9.9, build cli-build-01, started 2026-12-11T09:00:00.000Z';
  it('its server: kept running by launchd', async () => {
    const m = await mac();
    await m.installed();
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}` });
    expect(await m.run('--status')).toEqual({
      code: EXIT.ok,
      out: `${RUNNING}, kept running by launchd (${m.label})\n`,
      err: '',
      calls: [],
    });
  });

  it('another server: says the service did not start it', async () => {
    const m = await mac();
    await m.installed('not running');
    await m.serve({ pid: 500 });
    expect((await m.run('--status')).out).toBe(
      `${RUNNING}\nthe asha service (${m.label}) is installed, but did not start this server; asha --stop, then asha --start, hands it over\n`,
    );
  });

  it.each<[string, Job, boolean, HostCommandResult | undefined, (label: string, log: string) => string]>([
    [
      'stopped',
      'not running',
      false,
      undefined,
      (label) =>
        `the asha service (${label}) is installed; launchd says: not running, last exit code 1\nstart it: asha --start\n`,
    ],
    [
      'given up',
      'not running',
      true,
      undefined,
      (label, log) =>
        `the asha service (${label}) is installed; launchd says: not running, last exit code 1\nit stopped trying after 6 starts in 5 minutes; see ${log}\nstart it: asha --start\n`,
    ],
    [
      'not held by launchd',
      null,
      false,
      undefined,
      (label) =>
        `the asha service (${label}) is installed, but launchd does not have it until this Mac restarts; put it back now: asha --install-service\n`,
    ],
    [
      'launchd not answering',
      'running',
      false,
      { code: 5, stdout: '', stderr: 'I/O' },
      (label) =>
        `the asha service (${label}) is installed; launchd could not be asked about it: launchctl print exited 5: I/O\nstart it: asha --start\n`,
    ],
    [
      'never run',
      'running',
      false,
      { code: 0, stdout: '\tstate = running\n', stderr: '' },
      (label) => `the asha service (${label}) is installed; launchd says: running\nstart it: asha --start\n`,
    ],
  ])('none running, the service %s', async (_, job, gaveUp, launchctl, lines) => {
    const m = await mac(launchctl === undefined ? {} : { launchctl });
    await m.installed(job);
    if (gaveUp) await writeFile(m.paths.serviceGaveUp, '');
    expect(await m.run('--status')).toEqual({
      code: EXIT.failed,
      out: `not running\n${lines(m.label, m.paths.serverLog)}`,
      err: '',
      calls: [],
    });
  });

  it('an older build of the service’s names --restart, and of any other --stop (R15)', async () => {
    const m = await mac();
    await m.installed();
    const warning = (fix: string) =>
      `⚠ the running daemon (pid 500, started 2026-12-11T09:00:00.000Z) runs a different build (old) than this asha (cli-build-01), and so do its agents. Run asha ${fix} to use this build.\n`;
    await m.serve({ pid: 500, supervisor: `launchd:${m.label}`, build: 'old' });
    expect((await m.run('--status')).err).toBe(warning('--restart'));
    await m.serve({ pid: 500, build: 'old' });
    expect((await m.run('--status')).err).toBe(warning('--stop'));
  });
});
