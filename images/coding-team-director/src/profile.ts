// The analyst's profile, as the director checks it (docs/plans/archive/coding-team.md R15, R36; the build notes' "The
// profile"): the languages, the source and test folders, the repository's rule files, the frozen files, and the
// commands — `test` required, `lint`, `typecheck` and `coverage` each null or an argument list with its bound and its
// evidence, and `install` null or a manager with the files it reads and no argument list (the harness holds those,
// R36). A profile that fails this, names no test command, or whose evidence line does not hold the command's first
// argument or script name is refused with a reason and re-asked once; a second failure ends the run
// `not accepted: no test procedure found`. Wired into nothing yet: the director's protocol is step 7's.

import { posix } from 'node:path';

import type { RunResult } from '../../../src/shared/coding-team-result.js';
import { readInstallInputs } from '../../../src/shared/workspace.js';
import { withoutTrailingSlashes } from './rounds.js';

/** Where a command is defined in the repository: a file and a 1-based line (R15). */
interface Evidence {
  readonly path: string;
  readonly line: number;
}

/** A command of record (R13, R15): its argument list, run with no shell, its bound and its evidence. */
interface ProfileCommand {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly evidence: Evidence;
}

/** The coverage command (R20): a command, its output's format, and the repository's own bars or null. */
interface CoverageCommand extends ProfileCommand {
  readonly format: string;
  readonly lineBar: number | null;
  readonly branchBar: number | null;
}

/** The install (R36): a manager and the manifest and lock files it reads; no argument list. */
export interface InstallStep {
  readonly manager: 'npm' | 'pip';
  readonly inputs: readonly string[];
  readonly timeoutMs: number;
  readonly evidence: Evidence;
}

export interface Profile {
  readonly languages: readonly string[];
  readonly sourceDirs: readonly string[];
  readonly testDirs: readonly string[];
  readonly rules: readonly string[];
  readonly frozen: readonly string[];
  readonly commands: {
    readonly test: ProfileCommand;
    readonly install: InstallStep | null;
    readonly lint: ProfileCommand | null;
    readonly typecheck: ProfileCommand | null;
    readonly coverage: CoverageCommand | null;
  };
}

/** Line `line` (1-based) of the repository's file `path`, or undefined when the file or the line is not there. */
export type EvidenceReader = (path: string, line: number) => string | undefined;

export type ProfileCheck =
  { readonly ok: true; readonly profile: Profile } | { readonly ok: false; readonly reason: string };

/** A command's bound, when the profile gives one (R13, the build notes): 1,000 to 1,800,000 ms. */
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 1_800_000;
/** A command's bound when the profile gives none (R13). */
const DEFAULT_TIMEOUT_MS = 600_000;
/** A coverage bar is a percentage (R20). */
const MAX_BAR = 100;
/** An evidence object's keys, `path` and `line`. */
const EVIDENCE_KEYS = 2;

const TOP_KEYS = ['languages', 'sourceDirs', 'testDirs', 'rules', 'frozen', 'commands'];
const COMMAND_KEYS = ['test', 'install', 'lint', 'typecheck', 'coverage'];

/** A profile is refused: the reason the analyst is re-asked with. */
class Refused extends Error {}

const refuse = (reason: string): never => {
  throw new Refused(reason);
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A path relative to /repo, normalized, with no `..`, no leading or trailing `/`, and not `.` (R36's rule, kept for every path). */
function relativePath(raw: unknown, field: string): string {
  if (
    typeof raw !== 'string' ||
    raw === '' ||
    raw.startsWith('/') ||
    raw.endsWith('/') ||
    posix.normalize(raw) !== raw ||
    raw === '.' ||
    raw.split('/').includes('..')
  )
    refuse(`${field} must be a normalized relative path`);
  return raw as string;
}

/** A list of relative paths; a folder's trailing slashes are allowed and kept. */
function pathList(raw: unknown, field: string, folders: boolean): string[] {
  if (!Array.isArray(raw)) return refuse(`${field} must be a list of paths`);
  return raw.map((p: unknown, i) => {
    const at = `${field}[${String(i)}]`;
    // A folder's trailing slashes ("src/" as "src"; "/" stays "/" and is refused).
    // A folder may be '.', the whole tree (rounds.ts reads it so); './' is it too, kept as '.'.
    if (folders && typeof p === 'string' && withoutTrailingSlashes(p) === '.') return '.';
    if (folders && typeof p === 'string' && p.length > 1) relativePath(withoutTrailingSlashes(p), at);
    else relativePath(p, at);
    return p as string;
  });
}

function closed(o: Record<string, unknown>, keys: readonly string[], where: string): void {
  const unknown = Object.keys(o).find((k) => !keys.includes(k));
  if (unknown !== undefined) refuse(`${where} has an unknown field ${unknown}`);
}

function timeoutOf(raw: unknown, field: string): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < MIN_TIMEOUT_MS || raw > MAX_TIMEOUT_MS)
    refuse(`${field}.timeoutMs must be a whole number from 1,000 to 1,800,000`);
  return raw as number;
}

function evidenceOf(raw: unknown, field: string): Evidence {
  const shape = `${field}.evidence must be {"path", "line"}, the line a whole number from 1`;
  if (!isObject(raw) || Object.keys(raw).length !== EVIDENCE_KEYS) return refuse(shape);
  const { line } = raw;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) refuse(shape);
  return { path: relativePath(raw['path'], `${field}.evidence.path`), line: line as number };
}

/**
 * The script name of an argument list: its first argument after the program that is no option and not `run` or
 * `run-script` (`npm run lint` → `lint`, `npm test` → `test`); undefined when there is none.
 */
function scriptName(argv: readonly string[]): string | undefined {
  return argv.slice(1).find((a) => !a.startsWith('-') && a !== 'run' && a !== 'run-script');
}

/** R15: the evidence line holds the command's first argument or its script name. */
function checkEvidence(command: ProfileCommand, field: string, read: EvidenceReader): void {
  const { path, line } = command.evidence;
  const text = read(path, line);
  if (text === undefined) refuse(`${field}.evidence: the repository has no line ${String(line)} in ${path}`);
  const first = command.argv[0] ?? '';
  const script = scriptName(command.argv);
  if (!(text as string).includes(first) && (script === undefined || !(text as string).includes(script)))
    refuse(
      `${field}.evidence: line ${String(line)} of ${path} does not hold "${first}"` +
        (script === undefined ? '' : ` or the script name "${script}"`),
    );
}

function commandOf(raw: unknown, field: string, extra: readonly string[]): ProfileCommand {
  if (!isObject(raw)) return refuse(`${field} must be null or an object {"argv", "timeoutMs", "evidence"}`);
  closed(raw, ['argv', 'timeoutMs', 'evidence', ...extra], field);
  const { argv } = raw;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string' && a !== ''))
    refuse(`${field}.argv must be a non-empty list of strings`);
  return {
    argv: argv as string[],
    timeoutMs: timeoutOf(raw['timeoutMs'], field),
    evidence: evidenceOf(raw['evidence'], field),
  };
}

function barOf(raw: unknown, field: string): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > MAX_BAR)
    refuse(`${field} must be null or a number from 0 to 100`);
  return raw as number;
}

function coverageOf(raw: unknown): CoverageCommand {
  const field = 'commands.coverage';
  const command = commandOf(raw, field, ['format', 'lineBar', 'branchBar']);
  const o = raw as Record<string, unknown>;
  const { format } = o;
  if (typeof format !== 'string' || format === '') refuse(`${field}.format must be a non-empty string`);
  return {
    ...command,
    format: format as string,
    lineBar: barOf(o['lineBar'], `${field}.lineBar`),
    branchBar: barOf(o['branchBar'], `${field}.branchBar`),
  };
}

function installOf(raw: unknown): InstallStep {
  const field = 'commands.install';
  if (!isObject(raw))
    return refuse(`${field} must be null or an object {"manager", "inputs", "timeoutMs", "evidence"}`);
  if (Object.hasOwn(raw, 'argv'))
    refuse(`${field} has an argv, and an install carries none: the harness holds its argument lists (R36)`);
  closed(raw, ['manager', 'inputs', 'timeoutMs', 'evidence'], field);
  const { manager, inputs } = raw;
  if (manager !== 'npm' && manager !== 'pip') return refuse(`${field}.manager must be "npm" or "pip"`);
  const read = readInstallInputs(manager, inputs, `${field}.inputs`);
  if ('problem' in read) return refuse(read.problem);
  const paths = read.paths;
  return {
    manager,
    inputs: paths,
    timeoutMs: timeoutOf(raw['timeoutMs'], field),
    evidence: evidenceOf(raw['evidence'], field),
  };
}

function optional<T>(raw: unknown, parse: (raw: unknown) => T): T | null {
  return raw === null || raw === undefined ? null : parse(raw);
}

function namesOf(raw: unknown): string[] {
  if (!Array.isArray(raw) || !raw.every((n) => typeof n === 'string' && n !== ''))
    return refuse('languages must be a list of names');
  return raw as string[];
}

function parseProfile(text: string, read: EvidenceReader): Profile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return refuse('the profile is not JSON');
  }
  if (!isObject(raw)) return refuse('the profile must be a JSON object');
  closed(raw, TOP_KEYS, 'the profile');
  const commandsRaw = raw['commands'];
  if (!isObject(commandsRaw)) return refuse('commands must be an object');
  closed(commandsRaw, COMMAND_KEYS, 'commands');
  const testRaw = commandsRaw['test'];
  if (testRaw === null || testRaw === undefined) refuse('the profile names no test command (commands.test)');
  const profile: Profile = {
    languages: namesOf(raw['languages']),
    sourceDirs: pathList(raw['sourceDirs'], 'sourceDirs', true),
    testDirs: pathList(raw['testDirs'], 'testDirs', true),
    rules: pathList(raw['rules'], 'rules', false),
    frozen: pathList(raw['frozen'], 'frozen', false),
    commands: {
      test: commandOf(testRaw, 'commands.test', []),
      install: optional(commandsRaw['install'], installOf),
      lint: optional(commandsRaw['lint'], (r) => commandOf(r, 'commands.lint', [])),
      typecheck: optional(commandsRaw['typecheck'], (r) => commandOf(r, 'commands.typecheck', [])),
      coverage: optional(commandsRaw['coverage'], coverageOf),
    },
  };
  // The install's evidence is schema-checked alone: it has no argument list for its line to hold.
  const { test, lint, typecheck, coverage } = profile.commands;
  Object.entries({ test, lint, typecheck, coverage }).forEach(([key, command]) => {
    if (command !== null) checkEvidence(command, `commands.${key}`, read);
  });
  return profile;
}

/** Checks the analyst's answer file's text (R15): the profile, or the reason it is refused. */
export function checkProfile(text: string, read: EvidenceReader): ProfileCheck {
  try {
    return { ok: true, profile: parseProfile(text, read) };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    return { ok: false, reason: error.message };
  }
}

export type ProfileStep =
  { readonly kind: 'accepted'; readonly profile: Profile } | { readonly kind: 'ended'; readonly result: RunResult };

/**
 * R15's step: ask the analyst (null the first time, the refusal's reason on the re-ask), check its answer, re-ask once,
 * and end the run `not accepted: no test procedure found` after a second refusal.
 */
export async function acceptProfile(
  ask: (reason: string | null) => Promise<string>,
  read: EvidenceReader,
): Promise<ProfileStep> {
  const first = checkProfile(await ask(null), read);
  if (first.ok) return { kind: 'accepted', profile: first.profile };
  const second = checkProfile(await ask(first.reason), read);
  if (second.ok) return { kind: 'accepted', profile: second.profile };
  return { kind: 'ended', result: { kind: 'reason', reason: 'no test procedure found' } };
}
