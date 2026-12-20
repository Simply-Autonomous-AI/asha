// The licence agreement's fixtures (docs/plans/archive/licence-agreement.md R1–R4): catalogue entries pinning a licence file
// or naming only their card, the agreement over a tree in a fresh home, an entry of R1's shape, a recipe launched
// alone, and the scratch folders, removed after each test. Shared by tests/unit/licence-agreement.test.ts and its
// internal twin, whose cases take the repository's image_generation pack as one fixture among others
// (docs/plans/archive/oss-release.md R12).

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  fixedRecipe,
  parseCatalogueEntry,
  parseRecipe,
  type ChatModelEntry,
  type Recipe,
} from '../../src/daemon/definitions/index.js';
import { LicenceAgreements, LicencesNotAgreed } from '../../src/daemon/licences/index.js';
import type { InstalledModule } from '../../src/daemon/modules/index.js';
import type { AgreementEntry, AgreementLists } from '../../src/shared/protocol.js';
import { FIXTURE_CHAT_DEFAULTS, FIXTURE_RECIPE, FIXTURE_TOOL_CALL_START } from './daemon-fakes.js';
import { RecordingLogger } from './fakes.js';

/** A git revision's hex digits, and a sha256's. */
const REVISION_DIGITS = 40;
const SHA256_DIGITS = 64;
/** A revision of one repeated hex digit. */
export const rev = (digit: string): string => digit.repeat(REVISION_DIGITS);
/** A sha256 of one repeated hex digit. */
const hash = (digit: string): string => digit.repeat(SHA256_DIGITS);
/** A fixture model's context, and its resident peak. */
const CONTEXT_SIZE = 512;

const dirs: string[] = [];

/** Removes every folder `temp` made: each test file runs it after each test. */
export async function removeTemps(): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
}

/** A scratch folder, removed by `removeTemps`. */
export async function temp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** A chat catalogue entry whose licence source names `named` at its revision, pinning `licence` as that file when given. */
export function chatEntry(
  id: string,
  options: { readonly licence?: string; readonly named: string; readonly sha?: string; readonly revision?: string },
): Record<string, unknown> {
  const revision = options.revision ?? rev('a');
  const files = [
    { path: `${id}.gguf`, size: 1, sha256: hash('f') },
    ...(options.sha === undefined ? [] : [{ path: options.named, size: 1, sha256: options.sha }]),
  ];
  return {
    kind: 'chat',
    id,
    repo: `Org/${id}`,
    revision,
    weights: `${id}.gguf`,
    files,
    license: {
      id: options.licence ?? 'apache-2.0',
      source: `https://huggingface.co/Org/${id}/blob/${revision}/${options.named}`,
      verified: '2026-11-04',
    },
    serve: { contextSize: CONTEXT_SIZE, residentPeakGiB: 1 },
    chat: FIXTURE_CHAT_DEFAULTS,
    toolCallStart: FIXTURE_TOOL_CALL_START,
  };
}

/**
 * A chat entry, parsed, of a real model's repository: `repo` its Hugging Face address, its licence read from it, its
 * resident peak `peakGiB` (the telemetry sample's loaded models, web plan cloud-connect-wake-telemetry R28).
 */
export function servedEntry(id: string, repo: string, peakGiB: number): ChatModelEntry {
  const raw = chatEntry(id, { named: 'LICENSE', sha: ALPHA_LICENSE });
  const entry = parseEntry({
    ...raw,
    repo,
    license: {
      id: 'apache-2.0',
      source: `https://huggingface.co/${repo}/blob/${rev('a')}/LICENSE`,
      verified: '2026-11-04',
    },
    serve: { contextSize: CONTEXT_SIZE, residentPeakGiB: peakGiB },
  });
  if (entry.kind !== 'chat') throw new Error(`${id} parsed as ${entry.kind}`);
  return entry;
}

/** The alpha model's pinned LICENSE, and the beta model's LICENSE.md. */
export const ALPHA_LICENSE = hash('1');
export const BETA_LICENSE = hash('2');
export async function writeCatalogue(dir: string, id: string, entry: unknown): Promise<void> {
  await writeFile(join(dir, 'catalogue', `${id}.json`), JSON.stringify(entry));
}

/** A recipe launched alone, on `model`, with `extra` fields. */
export function recipe(id: string, model: string, extra: Record<string, unknown> = {}): Recipe {
  return fixedRecipe(parseRecipe({ ...FIXTURE_RECIPE, id, model, ...extra }, `${id}.json`));
}

const AT = '2026-11-04T12:00:00.000Z';

export function entryOf(lists: AgreementLists, how: AgreementEntry['how'] = 'flag'): AgreementEntry {
  return { agreedAt: AT, how, harnessVersion: '0.2.7', ...lists };
}

/** The daemon's agreement over `root` in a fresh home. */
export async function agreements(
  root: string,
  installed: ReadonlyMap<string, InstalledModule> = new Map(),
): Promise<{ readonly gate: LicenceAgreements; readonly file: string; readonly logger: RecordingLogger }> {
  const home = await temp('asha-home-');
  const file = join(home, 'licence-agreement.json');
  const logger = new RecordingLogger();
  const gate = new LicenceAgreements({ file, root, installed, clock: () => new Date(AT), logger });
  return { gate, file, logger };
}

/** The refusal `check` gave, or a failure naming what it gave instead. */
export async function refused(
  gate: LicenceAgreements,
  target: string,
  recipes: readonly Recipe[],
  team: string | null = null,
) {
  const refusal = await gate.check(target, { recipes, team });
  if (!(refusal instanceof LicencesNotAgreed)) throw new Error(`no refusal for ${target}`);
  return refusal;
}

export const DETAIL_TAIL = ': launch from the portal or a terminal to agree, or add --accept-all-licenses';

/** A catalogue entry, parsed as the daemon parses one. */
export function parseEntry(raw: Record<string, unknown>) {
  return parseCatalogueEntry(raw, 'entry.json');
}

/** fs's own error for reading `file` where nothing is (the unit-test review's R2-ASR-012: compared whole). */
export function absent(file: string): Error {
  return Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), {
    errno: -2,
    code: 'ENOENT',
    syscall: 'open',
    path: file,
  });
}
