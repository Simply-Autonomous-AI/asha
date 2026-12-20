// `asha --install-service`, `--uninstall-service` and `--restart` (docs/plans/archive/persistent-macos.md R7, R19), and what
// `--status`, `--start`, `--stop` and a command's own start do once the service is installed (R3, R4, R11): macOS's
// launchd starts the server when the Mac starts and again when it fails, and no command starts one beside it. The owner's
// answers of 2026-09-27 set the shape: optional, at boot before any login, these three commands. The job itself is
// service-job.ts's.

import { mkdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { EXIT, stillRunningLine } from '../shared/lines.js';
import { ensureHome, harnessPaths, type HarnessPaths } from '../shared/paths.js';
import { findDaemon, stoppedWithin, stopServer, type Ctx, type FoundDaemon } from './commands.js';
import {
  LAUNCHCTL,
  LAUNCHCTL_MS,
  PROGRAM_ENV,
  SYSTEM_DOMAIN,
  installedPlist,
  jobState,
  serviceJob,
  servicePlist,
  unreachableAtBoot,
  type JobState,
  type ServiceJob,
} from './service-job.js';

/**
 * When a step that may be waiting for a person to type a password says so; it is never killed, since sudo waits for the
 * password without end (`man sudoers`, passwd_timeout, macOS 27.2.1) and the person can press Ctrl-C.
 */
const SUDO_MS = 300_000;
const STILL_WAITING = `⚠ still waiting for sudo after ${String(SUDO_MS / 1_000)} s; type the password, or press Ctrl-C to give up\n`;
const BREW_MS = 30_000;
/** launchd starts a job at most once in this long, so a restart may wait it out before the server's own start. */
const LAUNCHD_THROTTLE_MS = 10_000;
/** How long `--stop` waits for a server launchd is starting: longer than a crash loop lasts before it gives up (R12). */
const STARTING_MS = 90_000;
const STARTING_POLL_MS = 1_000;
/** How long launchd may take to let go of a job it was told to remove. */
const REMOVED_MS = 10_000;
/** What a server started from a terminal reads of its environment and the job does not carry (R5). */
const NOT_CARRIED = [
  'ASHA_MODEL_IDLE_MS',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'XDG_CONFIG_HOME',
] as const;

const jobOf = (ctx: Ctx, paths: HarnessPaths): ServiceJob => serviceJob(ctx.service, paths.homeId);

/** Whether the service is installed for this home. */
export async function serviceInstalled(ctx: Ctx): Promise<boolean> {
  return (await installedPlist(jobOf(ctx, harnessPaths(ctx.env)))) !== undefined;
}

const says = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A server launchd started for the job. */
const isServices = (found: FoundDaemon, job: ServiceJob): boolean => found.health.supervisor === `launchd:${job.label}`;

/**
 * One step that changes the machine: through sudo, its password asked on this terminal, for the system domain, whose
 * jobs only an administrator changes; plainly for a test's. Every program is named by its full path, so nothing on PATH
 * is ever run as root. A failure is said, logged `service.step_failed`, and false.
 */
async function step(
  ctx: Ctx,
  paths: HarnessPaths,
  what: string,
  command: readonly [string, ...string[]],
  input?: string,
): Promise<boolean> {
  const system = ctx.service.domain === SYSTEM_DOMAIN;
  const [program, ...args] = system ? (['/usr/bin/sudo', ...command] as const) : command;
  let failure: unknown;
  try {
    const code = await ctx.service.runOnTerminal(program, args, system ? SUDO_MS : LAUNCHCTL_MS, {
      ...(input === undefined ? {} : { input }),
      ...(system
        ? {
            late: () => {
              ctx.stderr(STILL_WAITING);
            },
          }
        : {}),
    });
    if (code === 0) return true;
    failure = new Error(`${[program, ...args].slice(0, 2).join(' ')} exited ${String(code)}`);
  } catch (error) {
    failure = error;
  }
  ctx.createLogger(paths).error('service.step_failed', { step: what, command, error: failure });
  ctx.stderr(`✗ could not ${what}: ${says(failure)}\n`);
  return false;
}

/**
 * The plist written as root from what this command holds in memory — no file another program could change in between —
 * beside the one there, then put in its place whole.
 */
const writePlist = (plist: string): [string, ...string[]] => [
  '/bin/sh',
  '-c',
  'umask 022 && /bin/cat >"$0.new" && /bin/mv -f "$0.new" "$0"',
  plist,
];
const removePlist = (plist: string): [string, ...string[]] => ['/bin/rm', '-f', plist, `${plist}.new`];

/** The job taken out of launchd, and launchd seen to have let go of it, so that it can be put in again. */
async function bootOut(ctx: Ctx, paths: HarnessPaths, job: ServiceJob): Promise<boolean> {
  const what = 'remove the service from launchd';
  if (!(await step(ctx, paths, what, [LAUNCHCTL, 'bootout', `${job.domain}/${job.label}`]))) return false;
  const deadline = ctx.now() + REMOVED_MS;
  while ((await jobState(ctx.service, job)).kind !== 'absent') {
    if (ctx.now() >= deadline) {
      const error = new Error(`launchd still holds ${job.label} after ${String(REMOVED_MS)} ms`);
      ctx.createLogger(paths).error('service.step_failed', { step: what, error });
      ctx.stderr(`✗ could not ${what}: ${error.message}\n`);
      return false;
    }
    await ctx.sleep(ctx.timing.pollMs);
  }
  return true;
}

/** Where `path` leads, its links followed as far as it is there. */
async function real(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return join(await real(dirname(resolve(path))), basename(path));
  }
}

/** The plist an install would write, or why it must not (R7). */
async function planned(ctx: Ctx, paths: HarnessPaths, job: ServiceJob): Promise<{ readonly plist: string } | string> {
  const user = ctx.service.user();
  if (user.uid === 0) return 'run asha --install-service as yourself, not with sudo; it asks for the password itself';
  const program = ctx.env[PROGRAM_ENV];
  if (program === undefined) return 'run it as asha --install-service: this Node was not started by the asha command';
  // The service's PATH is this command's, and the server installs what it lacks with brew (host-tools): without brew on
  // it every such install would fail, at some later boot.
  try {
    const brew = await ctx.service.run('brew', ['--version'], BREW_MS);
    if (brew.code !== 0) return `asha needs Homebrew, and brew --version exited ${String(brew.code)}`;
  } catch (error) {
    return `asha needs Homebrew on this terminal's PATH: ${says(error)}`;
  }
  // As given, made absolute: the home's id, which names this job and its containers' network, is of that path.
  const home = resolve(paths.home);
  const modelsDir = ctx.env['ASHA_MODELS_DIR'] ? resolve(paths.modelsDir) : undefined;
  for (const [what, where] of [
    ['asha', program],
    ['asha', ctx.root],
    ["asha's data folder", home],
    ["asha's models folder", modelsDir ?? home],
  ] as const) {
    const reason = unreachableAtBoot(await real(where), user.homedir);
    if (reason !== undefined) return `${what} is ${where}, and ${reason}; move it elsewhere first`;
  }
  return {
    plist: servicePlist({
      label: job.label,
      domain: job.domain,
      program,
      path: ctx.env['PATH'] ?? '',
      home,
      ...(modelsDir === undefined ? {} : { modelsDir }),
      username: user.username,
      homedir: user.homedir,
    }),
  };
}

/**
 * Waits for a server launchd started for the job to answer: within the bound a command's own start has, and launchd's
 * wait between two starts. Past it says so; undefined once a failure has been reported.
 */
async function serviceServer(ctx: Ctx, job: ServiceJob): Promise<FoundDaemon | undefined> {
  const bound = ctx.timing.serverStartMs + LAUNCHD_THROTTLE_MS;
  const deadline = ctx.now() + bound;
  while (ctx.now() < deadline) {
    const found = await findDaemon(ctx, { warnStale: false, stopping: true });
    if (found.kind === 'failed' || ctx.signal.aborted) return undefined;
    if (found.kind === 'running' && isServices(found, job)) return found;
    await ctx.sleep(ctx.timing.pollMs);
  }
  ctx.stderr(`✗ the asha service (${job.label}) did not answer within ${String(bound)} ms; see asha --status\n`);
  return undefined;
}

function refused(ctx: Ctx, why: string): number {
  ctx.stderr(`✗ ${why}\n`);
  return EXIT.failed;
}

function tooMany(ctx: Ctx, args: readonly string[], flag: string): boolean {
  if (args.length > 0) ctx.stderr(`${flag} takes nothing; see asha --help\n`);
  return args.length > 0;
}

/** `asha --install-service` (R7): checked, installed, and its server waited for. */
export async function installServiceCommand(ctx: Ctx, args: readonly string[]): Promise<number> {
  if (tooMany(ctx, args, '--install-service')) return EXIT.usage;
  const paths = harnessPaths(ctx.env);
  const job = jobOf(ctx, paths);
  const plan = await planned(ctx, paths, job);
  if (typeof plan === 'string') return refused(ctx, plan);
  const found = await findDaemon(ctx, { warnStale: false, stopping: true });
  if (found.kind === 'failed') return EXIT.failed;
  const before = await installedPlist(job);
  if (found.kind === 'running' && isServices(found, job) && before !== undefined) {
    if (before !== plan.plist)
      ctx.stderr(
        '⚠ it was installed with another PATH, folder or asha than this terminal has; to use these: asha --stop, then asha --install-service\n',
      );
    ctx.stdout(
      `asha already starts when this Mac starts (${job.label}); it is running (pid ${String(found.health.pid)})\n`,
    );
    return EXIT.ok;
  }
  if (found.kind !== 'absent') {
    const pid = found.kind === 'stopping' ? found.pid : found.health.pid;
    return refused(ctx, `asha is running (pid ${String(pid)}); run asha --stop, then asha --install-service`);
  }
  const state = await jobState(ctx.service, job);
  if (state.kind === 'unknown') return refused(ctx, `launchd could not be asked about ${job.label}: ${state.reason}`);
  const left = NOT_CARRIED.filter((name) => ctx.env[name] !== undefined);
  if (left.length > 0) ctx.stderr(`⚠ set in this terminal, and not for the service: ${left.join(', ')}\n`);
  if (job.domain === SYSTEM_DOMAIN)
    ctx.stdout('macOS asks for an administrator password, to start asha when this Mac starts\n');
  if (!(await install(ctx, paths, job, plan.plist, state.kind === 'loaded'))) return EXIT.failed;
  const server = await serviceServer(ctx, job);
  if (server === undefined) return EXIT.failed;
  ctx.stdout(
    `asha is running (pid ${String(server.health.pid)}, version ${server.health.version}), and starts when this Mac starts (${job.label})\n` +
      'with FileVault on, that is once the disk is unlocked; asha --uninstall-service turns it off\n',
  );
  return EXIT.ok;
}

/**
 * The install's steps (R7): the plist, the job put there before taken out, the job put in. A failure of the last leaves
 * no plist, which launchd would load at the next boot; one before it leaves the service as it was.
 */
async function install(
  ctx: Ctx,
  paths: HarnessPaths,
  job: ServiceJob,
  plist: string,
  loaded: boolean,
): Promise<boolean> {
  await ensureHome(paths);
  await mkdir(paths.logsDir, { recursive: true });
  await forgetStarts(paths);
  if (!(await step(ctx, paths, `write ${job.plist}`, writePlist(job.plist), plist))) return false;
  if (loaded && !(await bootOut(ctx, paths, job))) return false;
  if (await step(ctx, paths, 'start the service', [LAUNCHCTL, 'bootstrap', job.domain, job.plist])) return true;
  if (await step(ctx, paths, `remove ${job.plist}`, removePlist(job.plist))) {
    ctx.stderr('✗ the asha service is not installed\n');
  } else {
    ctx.stderr(`✗ ${job.plist} is still there and starts asha at the next boot; run asha --uninstall-service\n`);
  }
  return false;
}

/**
 * The count of starts forgotten: what starts next was asked for (R12). The mark of a loop that gave up stays until a
 * server runs, which removes it, so a start that is then refused leaves `--status` saying it.
 */
async function forgetStarts(paths: HarnessPaths): Promise<void> {
  await rm(paths.serviceStarts, { force: true });
}

/** `asha --uninstall-service` (R7): its server stopped as `--stop` stops it, then the job and its plist removed. */
export async function uninstallServiceCommand(ctx: Ctx, args: readonly string[]): Promise<number> {
  if (tooMany(ctx, args, '--uninstall-service')) return EXIT.usage;
  const paths = harnessPaths(ctx.env);
  const job = jobOf(ctx, paths);
  const state = await jobState(ctx.service, job);
  if (state.kind === 'unknown') return refused(ctx, `launchd could not be asked about ${job.label}: ${state.reason}`);
  const there = (await installedPlist(job)) !== undefined;
  if (state.kind === 'absent' && !there) {
    ctx.stdout('the asha service is not installed\n');
    return EXIT.ok;
  }
  // Stopped first, in its own time: launchd would kill it after 60 s.
  const found = await findDaemon(ctx, { warnStale: false, stopping: true });
  if (found.kind === 'failed') return EXIT.failed;
  if (found.kind === 'stopping' || (found.kind === 'running' && isServices(found, job))) {
    const stopped = await stopServer(ctx);
    if (stopped !== EXIT.ok) return stopped;
  }
  if (job.domain === SYSTEM_DOMAIN)
    ctx.stdout('macOS asks for an administrator password, to stop starting asha when this Mac starts\n');
  const done =
    (state.kind === 'absent' || (await bootOut(ctx, paths, job))) &&
    (!there || (await step(ctx, paths, `remove ${job.plist}`, removePlist(job.plist))));
  if (!done)
    return refused(
      ctx,
      'the asha service is still installed, and stopped; run asha --uninstall-service again, or asha --start',
    );
  await forgetStarts(paths);
  await rm(paths.serviceGaveUp, { force: true });
  ctx.stdout(`asha no longer starts when this Mac starts (${job.label} removed); asha --start starts it by hand\n`);
  return EXIT.ok;
}

/** `asha --restart` (R19): the service's server asked to stop and be started again, on the version installed now. */
export async function restartCommand(ctx: Ctx, args: readonly string[]): Promise<number> {
  if (tooMany(ctx, args, '--restart')) return EXIT.usage;
  const job = jobOf(ctx, harnessPaths(ctx.env));
  if ((await installedPlist(job)) === undefined)
    return refused(
      ctx,
      '--restart is for the asha service (asha --install-service); without it: asha --stop, then asha --start',
    );
  const found = await findDaemon(ctx, { warnStale: false, stopping: true });
  if (found.kind === 'failed') return EXIT.failed;
  if (found.kind === 'absent') return refused(ctx, 'asha is not running; start it with asha --start');
  if (found.kind === 'stopping')
    return refused(ctx, `asha is stopping (pid ${String(found.pid)}); once it has, start it with asha --start`);
  const { pid } = found.health;
  if (found.kind === 'legacy' || !isServices(found, job))
    return refused(
      ctx,
      `the service did not start the asha that is running (pid ${String(pid)}); run asha --stop, then asha --start`,
    );
  ctx.kill(pid, 'SIGUSR2');
  if (!(await stoppedWithin(ctx, pid))) {
    ctx.stderr(stillRunningLine(pid, ctx.timing.serverStopMs, 'SIGUSR2'));
    return EXIT.failed;
  }
  const server = await serviceServer(ctx, job);
  if (server === undefined) return EXIT.failed;
  ctx.stdout(`restarted: pid ${String(pid)} → pid ${String(server.health.pid)}, version ${server.health.version}\n`);
  return EXIT.ok;
}

/** launchd's word on a job it holds, or why it gave none. */
function saidOf(state: Exclude<JobState, { readonly kind: 'absent' }>): string {
  if (state.kind === 'unknown') return `launchd could not be asked about it: ${state.reason}`;
  const lastExit = state.lastExit === undefined ? '' : `, last exit code ${state.lastExit}`;
  return `launchd says: ${state.state}${lastExit}`;
}

/** `--status`'s lines about an installed service, beside what it prints of the server (R11, R12); none without one. */
export async function serviceStatusLines(ctx: Ctx, running: FoundDaemon | undefined): Promise<readonly string[]> {
  const paths = harnessPaths(ctx.env);
  const job = jobOf(ctx, paths);
  if ((await installedPlist(job)) === undefined) return [];
  const service = `the asha service (${job.label}) is installed`;
  if (running !== undefined)
    return isServices(running, job)
      ? []
      : [`${service}, but did not start this server; asha --stop, then asha --start, hands it over`];
  const state = await jobState(ctx.service, job);
  if (state.kind === 'absent')
    return [
      `${service}, but launchd does not have it until this Mac restarts; put it back now: asha --install-service`,
    ];
  return [
    `${service}; ${saidOf(state)}`,
    ...((await ctx.pathExists(paths.serviceGaveUp))
      ? [`it stopped trying after 6 starts in 5 minutes; see ${paths.serverLog}`]
      : []),
    'start it: asha --start',
  ];
}

/**
 * The service's server for a command that found none (R4): waited for when launchd is starting it; started, with the
 * administrator password, when `asha --start` asked and it is stopped; else refused by name. Never a second server.
 */
export async function startService(ctx: Ctx, asked: boolean): Promise<FoundDaemon | undefined> {
  const paths = harnessPaths(ctx.env);
  const job = jobOf(ctx, paths);
  const state = await jobState(ctx.service, job);
  if (state.kind === 'absent') {
    ctx.stderr('✗ the asha service is installed, but launchd does not have it; put it back: asha --install-service\n');
    return undefined;
  }
  if (isStopped(state)) {
    if (!asked) {
      ctx.stderr('✗ the asha service is stopped; start it with asha --start\n');
      return undefined;
    }
    await forgetStarts(paths);
    if (job.domain === SYSTEM_DOMAIN)
      ctx.stdout('macOS asks for an administrator password, to start the asha service\n');
    if (!(await step(ctx, paths, 'start the service', [LAUNCHCTL, 'kickstart', `${job.domain}/${job.label}`])))
      return undefined;
  }
  return serviceServer(ctx, job);
}

/** launchd holds the job and will not start it by itself before the next boot. */
const isStopped = (state: JobState): boolean => state.kind === 'loaded' && state.state === 'not running';

/**
 * `--stop` found no server: whether launchd is about to run the service's, which would otherwise come up seconds after
 * `--stop` said that none is running — between a crash and the next start, or early in a boot. Waited for until it
 * answers (`answers`, to be stopped) or launchd has given up (`none`); `failed` once that is said.
 */
export async function serviceStarting(ctx: Ctx): Promise<'none' | 'answers' | 'failed'> {
  const job = jobOf(ctx, harnessPaths(ctx.env));
  if ((await installedPlist(job)) === undefined) return 'none';
  const deadline = ctx.now() + STARTING_MS;
  for (let said = false; ; said = true) {
    const state = await jobState(ctx.service, job);
    if (state.kind === 'absent' || isStopped(state)) return 'none';
    const found = await findDaemon(ctx, { warnStale: false, stopping: true });
    if (found.kind !== 'absent') return found.kind === 'failed' ? 'failed' : 'answers';
    if (ctx.now() >= deadline) {
      ctx.stderr(
        `✗ the asha service may still start: no server answered in ${String(STARTING_MS)} ms (${saidOf(state)}); asha --uninstall-service removes it\n`,
      );
      return 'failed';
    }
    if (!said) ctx.stderr('⚠ launchd is starting asha; waiting for it, to stop it\n');
    await ctx.sleep(STARTING_POLL_MS);
  }
}
