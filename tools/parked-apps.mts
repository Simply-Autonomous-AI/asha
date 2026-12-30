/**
 * The parked applications' agent suites (the owner's rulings R297 of 2026-12-19 and of 2026-12-29, tools/parked-apps.json):
 * "Model training, coding team, and video generation applications are all NOT yet active in production. We should exclude
 * those from deployment gates, for now." The one list is tools/parked-apps.json, read here: each parked application's
 * agent-suite files and what brings them back, with each ruling's words and date. vitest.agents.config.mts leaves the
 * files out, a gate step whose every suite is listed is shown as parked with the ruling and starts nothing, and every
 * agent-suite and gate run prints the line below. ASHA_ALL_APPS=1 runs everything. Nothing parked is deleted: the unit
 * and integration tests of these applications stay in, and the typecheck still reads every file.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

export const PARKED_APPS = 'tools/parked-apps.json';
/** Set to 1, every parked file runs as well. */
export const ALL_APPS_ENV = 'ASHA_ALL_APPS';

/** The repository root, this file's folder's parent. */
export const REPO_ROOT = path.join(import.meta.dirname, '..');

interface ParkedRuling {
  /** A ruling id (`R297`), or `owner` for the owner's ruling of its date. */
  readonly ruling: string;
  readonly date: string;
  readonly words: string;
}

interface ParkedApp {
  readonly name: string;
  /** What brings the application's tests back into the default gates. */
  readonly returns: string;
  /** Agent-suite files from the repository root: tests/agents/<name>.test.ts. */
  readonly files: readonly string[];
}

export interface ParkedApps {
  readonly rulings: readonly ParkedRuling[];
  readonly apps: readonly ParkedApp[];
}

/** An agent-suite file from the root: matches "tests/agents/coding-team.test.ts" and rejects "tests/unit/a.test.ts". */
const PARKABLE_FILE = /^tests\/agents\/[a-z0-9.-]+\.test\.ts$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const RULING_KEYS = ['ruling', 'date', 'words'];
const APP_KEYS = ['name', 'returns', 'files'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, at: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${PARKED_APPS}: ${at} must be a non-empty string`);
  }
  return value;
}

function keysOf(value: Record<string, unknown>, allowed: readonly string[], at: string): void {
  const extra = Object.keys(value).filter((key) => !allowed.includes(key));
  if (extra.length > 0) throw new Error(`${PARKED_APPS}: ${at} has unknown keys: ${extra.join(', ')}`);
}

function parseRuling(value: unknown, i: number): ParkedRuling {
  const at = `rulings[${String(i)}]`;
  if (!isObject(value)) throw new Error(`${PARKED_APPS}: ${at} must be an object`);
  keysOf(value, RULING_KEYS, at);
  const date = text(value['date'], `${at}.date`);
  if (!DATE.test(date)) throw new Error(`${PARKED_APPS}: ${at}.date must be YYYY-MM-DD, not ${date}`);
  return {
    ruling: text(value['ruling'], `${at}.ruling`),
    date,
    words: text(value['words'], `${at}.words`),
  };
}

function parseFiles(value: unknown, at: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${PARKED_APPS}: ${at} must be a list`);
  return value.map((item, i) => {
    const entry = text(item, `${at}[${String(i)}]`);
    if (!PARKABLE_FILE.test(entry)) throw new Error(`${PARKED_APPS}: ${at}: ${entry} is not an agent-suite file`);
    return entry;
  });
}

function parseApp(value: unknown, i: number): ParkedApp {
  const at = `apps[${String(i)}]`;
  if (!isObject(value)) throw new Error(`${PARKED_APPS}: ${at} must be an object`);
  keysOf(value, APP_KEYS, at);
  return {
    name: text(value['name'], `${at}.name`),
    returns: text(value['returns'], `${at}.returns`),
    files: parseFiles(value['files'], `${at}.files`),
  };
}

/** The record's text, checked: its rulings and apps; no file named twice. */
export function parseParked(raw: string): ParkedApps {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${PARKED_APPS}: not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!isObject(value)) throw new Error(`${PARKED_APPS}: must be an object`);
  if (!Array.isArray(value['rulings']) || value['rulings'].length === 0) {
    throw new Error(`${PARKED_APPS}: rulings must be a non-empty list`);
  }
  if (!Array.isArray(value['apps'])) throw new Error(`${PARKED_APPS}: apps must be a list`);
  const rulings = value['rulings'].map(parseRuling);
  const apps = value['apps'].map(parseApp);
  const seen = new Set<string>();
  apps
    .flatMap((app) => app.files)
    .forEach((name) => {
      if (seen.has(name)) throw new Error(`${PARKED_APPS}: ${name} is parked twice`);
      seen.add(name);
    });
  return { rulings, apps };
}

/** The record in `root`; a missing or malformed record throws, naming the file. */
export function readParked(root: string = REPO_ROOT): ParkedApps {
  let raw: string;
  try {
    raw = readFileSync(path.join(root, PARKED_APPS), 'utf8');
  } catch (error) {
    throw new Error(`${PARKED_APPS}: not readable: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  return parseParked(raw);
}

/** Whether the environment asks for every application's tests: ASHA_ALL_APPS=1, nothing else. */
export function allAppsAsked(env: Readonly<Record<string, string | undefined>>): boolean {
  return env[ALL_APPS_ENV] === '1';
}

/** The files a run leaves out, from the root: every parked file, or none when the environment asks for all. */
export function parkedFiles(parked: ParkedApps, env: Readonly<Record<string, string | undefined>>): string[] {
  return allAppsAsked(env) ? [] : parked.apps.flatMap((app) => app.files);
}

/** Each ruling's name for a printed line: `R297 (2026-12-19)`, or `the owner's ruling of 2026-12-29`. */
export function rulingNames(parked: ParkedApps): string {
  return parked.rulings
    .map((r) => (r.ruling === 'owner' ? `the owner's ruling of ${r.date}` : `${r.ruling} (${r.date})`))
    .join(' and ');
}

/**
 * Why a gate step whose suites are `files` is parked, or null: every one of them is parked and the environment does not
 * ask for all. A step with no suite list, or one with any suite not parked, is never parked.
 */
export function parkedStepReason(
  parked: ParkedApps,
  env: Readonly<Record<string, string | undefined>>,
  files: readonly string[] | undefined,
): string | null {
  if (files === undefined || files.length === 0 || allAppsAsked(env)) return null;
  const leftOut = new Set(parkedFiles(parked, env));
  if (!files.every((file) => leftOut.has(file))) return null;
  return `parked by the owner's rulings ${rulingNames(parked)}: all ${String(files.length)} of its suite files are listed in ${PARKED_APPS}; ${ALL_APPS_ENV}=1 runs them`;
}

/**
 * The line each run prints: `parked by the owner's rulings <rulings>: <n> suite files left out (<app>: …); listed in
 * tools/parked-apps.json; ASHA_ALL_APPS=1 runs everything`, and how to run everything; under ASHA_ALL_APPS=1, that
 * everything runs.
 */
export function parkedLine(parked: ParkedApps, env: Readonly<Record<string, string | undefined>>): string {
  const files = parked.apps.flatMap((app) => app.files).length;
  const named = `${String(files)} suite ${files === 1 ? 'file' : 'files'}`;
  if (allAppsAsked(env)) {
    return `every application's agent suites run (${ALL_APPS_ENV}=1): the ${named} the owner's rulings ${rulingNames(parked)} park are in`;
  }
  const apps = parked.apps.map((app) => `${app.name}: ${app.files.join(', ')}`);
  const listed = apps.length === 0 ? 'none' : apps.join('; ');
  return `parked by the owner's rulings ${rulingNames(parked)}: ${named} left out (${listed}); listed in ${PARKED_APPS}; ${ALL_APPS_ENV}=1 runs everything`;
}

/** A global setup for the agent-suite config and the gate: prints the line, once, before the run. */
export default function printParked(): void {
  process.stdout.write(`${parkedLine(readParked(), process.env)}\n`);
}
