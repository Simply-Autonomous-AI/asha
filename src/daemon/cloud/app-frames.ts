// The console's applications (docs/plans/archive/console-live-fields.md R1, R2, R4, R5, R6, R12): the host's `apps` frame,
// `{k, apps: [{id, name, page}]}`, which tells the owner's browser which installed modules have an application and
// which console page opens each, and `app_job`, `{k, app, job, step, total, end}`, a job's progress and, in its last
// frame, how it ended (`end` null while it runs; R4, the lead's decision of 2026-12-04 on the plan review's M6). Both are
// checked before they are sealed, so a frame built wrongly is a defect that throws, never a frame sent; the registry
// entries are in relay-frames.ts, and the relay that sends them is channel-relay.ts.
//
// The entries come from each installed module's manifest, `app: {page, name}` (a TeamPack's, kept as written by the
// manifest's parse, shared/modules.ts). They are checked here, as every string a session carries is (R2, R12): a module
// whose `app` fails is left out of the list and logged with the field and why, and still loads; so is each entry past
// the 32nd or past what fits the frame's 3,000 bytes.

import { byCodeUnit } from '../../shared/order.js';
import {
  APP_PAGE_PATTERN,
  appNameOk,
  MODULE_ID_PATTERN,
  type ModuleManifest,
  type PackApp,
} from '../../shared/modules.js';
import type { JobState } from '../jobs/record.js';
import type { Logger } from '../log.js';

/** The most entries one `apps` frame holds (R1). */
export const MAX_APPS = 32;
/** An `apps` frame's largest plaintext, in bytes of its UTF-8 JSON: 3 KB once padded (R5). */
export const APPS_BYTES = 3_000;
/** An `app_job` frame's largest plaintext (R5). */
export const APP_JOB_BYTES = 256;
/** The largest `total` a job's progress may name: 2^31 − 1. */
const TOTAL_MAX = 2_147_483_647;
/**
 * A job's id as the frame carries it (R4): 1 to 64 letters, digits, `_` and `-`, so never a path or a prompt. The
 * daemon's job ids are 32 lower-case hex characters. Matches `"0123456789abcdef0123456789abcdef"`; rejects `""`,
 * `"../etc"` and `"a b"`.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9_-%5D%7B1%2C64%7D%24&testString=0123456789abcdef0123456789abcdef
 */
const JOB_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** How a job ended, as its last `app_job` frame says it (R4): the job's own terminal state. */
export type JobEnd = Exclude<JobState, 'starting' | 'running'>;
/** Every value `end` may hold but null: `succeeded`, and the five a job fails or is stopped by. */
export const JOB_ENDS: readonly JobEnd[] = [
  'succeeded',
  'failed',
  'timed_out',
  'stopped_low_memory',
  'cancelled',
  'interrupted',
];

/** One application as the frame lists it (R1). */
export interface AppEntry {
  /** The installed module's id, as the catalogue spells it. */
  readonly id: string;
  readonly name: string;
  /** The console page id the website opens for it, and no other address (R2). */
  readonly page: string;
}

type Fields = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

function moduleId(value: unknown): value is string {
  return typeof value === 'string' && MODULE_ID_PATTERN.test(value);
}

/** Whether a value is one entry of R1's exact form. */
function entryOk(value: unknown): value is AppEntry {
  return (
    isRecord(value) &&
    keysAre(value, ['id', 'name', 'page']) &&
    moduleId(value['id']) &&
    appNameOk(value['name']) &&
    typeof value['page'] === 'string' &&
    APP_PAGE_PATTERN.test(value['page'])
  );
}

/** Whether an `apps` body, `k` included, is of its exact form: 0 to 32 entries, no id twice (R1). */
export function appsOk(body: Fields): boolean {
  const apps = body['apps'];
  return (
    body['k'] === 'apps' &&
    keysAre(body, ['k', 'apps']) &&
    Array.isArray(apps) &&
    apps.length <= MAX_APPS &&
    apps.every(entryOk) &&
    new Set((apps as readonly AppEntry[]).map((each) => each.id)).size === apps.length
  );
}

/**
 * Whether an `app_job` body, `k` included, is of its exact form (R4): `0 <= step <= total`, `total >= 1`, and `end`
 * null while the job runs or one of {@link JOB_ENDS} in its last frame.
 */
export function appJobOk(body: Fields): boolean {
  const { step, total, end } = body;
  return (
    body['k'] === 'app_job' &&
    keysAre(body, ['k', 'app', 'job', 'step', 'total', 'end']) &&
    (end === null || JOB_ENDS.some((each) => each === end)) &&
    moduleId(body['app']) &&
    typeof body['job'] === 'string' &&
    JOB_ID.test(body['job']) &&
    typeof total === 'number' &&
    Number.isInteger(total) &&
    total >= 1 &&
    total <= TOTAL_MAX &&
    typeof step === 'number' &&
    Number.isInteger(step) &&
    step >= 0 &&
    step <= total
  );
}

function bytesOf(apps: readonly AppEntry[]): number {
  return Buffer.byteLength(JSON.stringify({ k: 'apps', apps }), 'utf8');
}

/** Why a manifest's `app` is not one R2 allows: the field at fault and what it must be. */
interface AppFault {
  readonly field: string;
  readonly why: string;
}

/**
 * A manifest's `app` checked (R2, R12): exactly `{page, name}`, `page` a console page id and `name` 1 to 64 code units
 * with no control character; otherwise the first field at fault.
 */
export function checkPackApp(value: unknown): PackApp | AppFault {
  if (!isRecord(value)) return { field: 'app', why: 'must be an object {page, name}' };
  const more = Object.keys(value).find((key) => key !== 'page' && key !== 'name');
  if (more !== undefined) return { field: `app.${more}`, why: 'is not a field of app' };
  const { page, name } = value;
  if (typeof page !== 'string' || !APP_PAGE_PATTERN.test(page))
    return { field: 'app.page', why: 'must be 1 to 64 lower-case letters, digits and dashes' };
  if (!appNameOk(name)) return { field: 'app.name', why: 'must be 1 to 64 characters with no control character' };
  return { page, name };
}

/** A manifest's application as written, unchecked: a TeamPack's `app`, or none. */
interface Declared {
  readonly id: string;
  readonly app: unknown;
}

/**
 * The installed modules' applications (R2), read from their manifests each time the relay asks: the set the daemon
 * holds changes when its start's module install settles. Worked out again only when a module or its `app` changed,
 * so an entry left out is logged once, not at every read.
 */
export class InstalledApps {
  private key: string | undefined;
  private listed: readonly AppEntry[] = [];

  constructor(
    private readonly modules: () => Iterable<ModuleManifest>,
    private readonly logger: Logger,
  ) {}

  list(): readonly AppEntry[] {
    const declared: readonly Declared[] = [...this.modules()]
      .flatMap((manifest) =>
        manifest.kind === 'TeamPack' && manifest.app !== undefined ? [{ id: manifest.id, app: manifest.app }] : [],
      )
      .sort((a, b) => byCodeUnit(a.id, b.id));
    const key = JSON.stringify(declared);
    if (key === this.key) return this.listed;
    this.key = key;
    this.listed = this.checked(declared);
    return this.listed;
  }

  private checked(declared: readonly Declared[]): readonly AppEntry[] {
    const valid = declared.flatMap(({ id, app }) => {
      const checked = checkPackApp(app);
      if ('field' in checked) {
        // R2: only this module is left out of the list; it loads, and its other parts work, as they did.
        this.dropped(id, 'invalid_app', `module ${id}'s ${checked.field} ${checked.why}`, checked.field);
        return [];
      }
      const entry = { id, name: checked.name, page: checked.page };
      // The frame's own check of the one entry (R12), so that the list and the frame never differ.
      if (appsOk({ k: 'apps', apps: [entry] })) return [entry];
      this.dropped(id, 'invalid');
      return [];
    });
    valid.slice(MAX_APPS).forEach((entry) => {
      this.dropped(entry.id, 'over_32');
    });
    const most = valid.slice(0, MAX_APPS);
    // The longest head of the list that fits the frame (an empty list always does): the rest are left out.
    const fits = most.findLastIndex((_entry, index) => bytesOf(most.slice(0, index + 1)) <= APPS_BYTES) + 1;
    most.slice(fits).forEach((entry) => {
      this.dropped(entry.id, 'too_large');
    });
    return most.slice(0, fits);
  }

  private dropped(
    module: string,
    reason: 'invalid_app' | 'invalid' | 'over_32' | 'too_large',
    detail = `module ${module}'s application was left out of the console's list (${reason})`,
    field?: string,
  ): void {
    const error = new Error(detail);
    // Two literal records, not a conditional spread, so the log-privacy guard (A15) reads every key of each: `module` a
    // module id, `reason` one of four words, `field` `app` or `app.<key>`, a key of the module's own manifest.
    if (field === undefined) this.logger.error('cloud.app_dropped', { module, reason, error });
    else this.logger.error('cloud.app_dropped', { module, reason, field, error });
  }
}
