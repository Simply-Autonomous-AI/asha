// asha's launchd job (docs/plans/archive/persistent-macos.md R5, R7, R9–R11): its label, the folders it cannot reach, its plist, and launchd's word on it. What acts on the machine — launchctl, sudo, the user's
// identity — comes in through ServiceHost, made at the composition root (process-context.ts), so every command is
// tested against a fake and a test's job is never the user's. The commands are service.ts's.

import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

/** launchd's domain for jobs that run with nobody logged in; changing it needs an administrator. */
export const SYSTEM_DOMAIN = 'system';
/** What the job sets, and nothing else does: the server reads it to know that launchd started it. */
export const SUPERVISOR_ENV = 'ASHA_SUPERVISOR';
/**
 * The path that starts this asha and stays when an upgrade replaces its files: the launcher's own (`asha`), or the one
 * the installed formula's wrapper gives it.
 */
export const PROGRAM_ENV = 'ASHA_PROGRAM';
/**
 * The seconds launchd gives the server between SIGTERM and SIGKILL: the most macOS allows (a job asking 70 was given 60,
 * macOS 27.2.1, 2026-12-11). An idle server stops in about one.
 */
const EXIT_TIMEOUT_S = 60;
/** launchctl's exit code for a job its domain does not hold (macOS 27.2.1, 2026-12-11). */
const NOT_FOUND = 113;
/** The bound on one launchctl call, which answers at once. */
export const LAUNCHCTL_MS = 30_000;
export const LAUNCHCTL = '/bin/launchctl';

/** A command's end, its output captured. */
export interface HostCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** What the service commands do to the machine: real at the composition root, recorded in tests. */
export interface ServiceHost {
  /** Where the job is installed: `system`, or a test's `gui/<uid>`. */
  readonly domain: string;
  /** Where its plist is: `/Library/LaunchDaemons`, which launchd loads at every boot. */
  readonly plistDir: string;
  /** The user running this command, whom the job runs as. */
  readonly user: () => { readonly uid: number; readonly username: string; readonly homedir: string };
  /** Runs a command to its end, output captured; a command that cannot start, or outlives `timeoutMs`, rejects. */
  readonly run: (command: string, args: readonly string[], timeoutMs: number) => Promise<HostCommandResult>;
  /**
   * Runs a command that may ask the person something (sudo, its password) on this terminal, `input` on its standard
   * input: its exit code; one that cannot start rejects. One that outlives `timeoutMs` is killed and rejects — or, given
   * `late`, is told of by it and waited for: a sudo killed at its prompt would leave the terminal without its echo.
   */
  readonly runOnTerminal: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
    options?: { readonly input?: string; readonly late?: () => void },
  ) => Promise<number>;
  /** Calls `listener` at each SIGUSR2, `asha --restart`'s request, until the returned function is called. */
  readonly restartSignal: (listener: () => void) => () => void;
}

/** The home's job: one label per home, so two homes never share a job; a test's says that it is one. */
export function serviceLabel(domain: string, homeId: string): string {
  return `ai.simplyautonomous.asha.${domain === SYSTEM_DOMAIN ? '' : 'test-'}${homeId}`;
}

/**
 * Why launchd could not run a job that names `path`, or undefined when it could: macOS's privacy protection covers these
 * folders, and a program with no screen session cannot ask for leave (`man launchd.plist`, Caveats); another volume may
 * not be there yet when the Mac starts.
 */
export function unreachableAtBoot(path: string, homedir: string): string | undefined {
  const full = resolve(path);
  const within = (folder: string) => full === folder || full.startsWith(folder + sep);
  for (const name of ['Documents', 'Desktop', 'Downloads']) {
    if (within(join(homedir, name))) return `macOS keeps background programs out of ${join(homedir, name)}`;
  }
  if (within(join(homedir, 'Library', 'Mobile Documents')))
    return 'macOS keeps background programs out of iCloud Drive';
  if (within('/Volumes')) return 'it is on a volume that may not be there when the Mac starts';
  return undefined;
}

const escapeXml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export interface ServicePlistProps {
  readonly label: string;
  readonly domain: string;
  readonly program: string;
  /** The PATH of the command that installed it, which found Node, colima and the rest by it. */
  readonly path: string;
  /** Absolute: launchd starts the job in `/`. */
  readonly home: string;
  /** ASHA_MODELS_DIR as it was set at install, absolute; absent, the home's own. */
  readonly modelsDir?: string;
  readonly username: string;
  readonly homedir: string;
}

/**
 * The job's plist, whole (R9). `KeepAlive` starts it at load and again after any exit but 0: a stop that was asked for
 * exits 0 and is left stopped. `Interactive` is the one type whose CPU and disk launchd does not throttle, which the
 * models it starts inherit. Nothing of the installing shell's environment is in it but what is named here.
 */
export function servicePlist(props: ServicePlistProps): string {
  const environment = {
    ASHA_HOME: props.home,
    ...(props.modelsDir === undefined ? {} : { ASHA_MODELS_DIR: props.modelsDir }),
    [SUPERVISOR_ENV]: `launchd:${props.label}`,
    HOME: props.homedir,
    LOGNAME: props.username,
    PATH: props.path,
    USER: props.username,
  };
  const string = (value: string) => `<string>${escapeXml(value)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key>${string(props.label)}`,
    ...(props.domain === SYSTEM_DOMAIN ? [`  <key>UserName</key>${string(props.username)}`] : []),
    '  <key>ProgramArguments</key>',
    `  <array>${string(props.program)}${string('--server')}</array>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(environment).map(([name, value]) => `    <key>${name}</key>${string(value)}`),
    '  </dict>',
    '  <key>KeepAlive</key>',
    '  <dict><key>SuccessfulExit</key><false/></dict>',
    `  <key>ExitTimeOut</key><integer>${String(EXIT_TIMEOUT_S)}</integer>`,
    `  <key>ProcessType</key>${string('Interactive')}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** The home's job: where launchd keeps it and the file it is loaded from. Worked out from the home, never read back. */
export interface ServiceJob {
  readonly domain: string;
  readonly label: string;
  readonly plist: string;
}

/**
 * The job of the home `homeId` names. No file in the home says it, so nothing another program could write there ever
 * reaches sudo, and the service is installed exactly while its plist, which only an administrator writes, is there.
 */
export function serviceJob(host: Pick<ServiceHost, 'domain' | 'plistDir'>, homeId: string): ServiceJob {
  const label = serviceLabel(host.domain, homeId);
  return { domain: host.domain, label, plist: join(host.plistDir, `${label}.plist`) };
}

/** The plist launchd loads the job from at every boot, or undefined when the service is not installed. */
export async function installedPlist(job: Pick<ServiceJob, 'plist'>): Promise<string | undefined> {
  try {
    return await readFile(job.plist, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** launchd's word on a job: not held, held in a state, or no answer that can be read. */
export type JobState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'loaded'; readonly state: string; readonly lastExit: string | undefined }
  | { readonly kind: 'unknown'; readonly reason: string };

/** The job's own lines of `launchctl print`, which are one tab deep; its endpoints' states lie deeper. */
const STATE_LINE = /^\tstate = (.+)$/m;
const LAST_EXIT_LINE = /^\tlast exit code = (.+)$/m;

/**
 * What launchd says of a job, changing nothing and needing no administrator. `launchctl print`'s text is no stable format
 * (its manual), so two lines of it are read, and a text without the first is `unknown`, never a guess.
 */
export async function jobState(
  host: Pick<ServiceHost, 'run'>,
  job: Pick<ServiceJob, 'domain' | 'label'>,
): Promise<JobState> {
  let result: HostCommandResult;
  try {
    result = await host.run(LAUNCHCTL, ['print', `${job.domain}/${job.label}`], LAUNCHCTL_MS);
  } catch (error) {
    return { kind: 'unknown', reason: error instanceof Error ? error.message : String(error) };
  }
  if (result.code === NOT_FOUND) return { kind: 'absent' };
  if (result.code !== 0)
    return { kind: 'unknown', reason: `launchctl print exited ${String(result.code)}: ${result.stderr.trim()}` };
  const state = STATE_LINE.exec(result.stdout)?.[1];
  if (state === undefined) return { kind: 'unknown', reason: 'launchctl print named no state' };
  return { kind: 'loaded', state, lastExit: LAST_EXIT_LINE.exec(result.stdout)?.[1] };
}
