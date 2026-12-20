// The user's licence agreement (docs/plans/archive/licence-agreement.md R1–R4): one file per home, `licence-agreement.json`,
// holding one entry per yes, each with exactly what that yes was shown; the known items — every model of the tree's
// catalogue/, of every pack under the tree's modules/ and of the home's installed packs, under its licence, and every
// such pack's notice — each with its fingerprint, and the entries that do not load, which refuse only a launch that
// would use them; the lists a launch must ask (everything known in a home with no agreement, else only the outstanding
// items the launch would use); and the one writer, which appends a yes, keeping every earlier entry byte for byte.

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  AGREEMENT_HOWS,
  type AgreementEntry,
  type AgreementHow,
  type AgreementLicence,
  type AgreementLists,
  type AgreementModel,
  type AgreementNotice,
  type AgreementOffer,
  type LicenceAgreementFile,
  type LicencesConflict,
  type LicencesRequest,
} from '../../shared/protocol.js';
import { present } from '../../shared/assert-present.js';
import { canonicalJson } from '../../shared/jcs.js';
import { byCodeUnit } from '../../shared/order.js';
import type { TeamPackManifest } from '../../shared/modules.js';
import { visible } from '../../shared/visible.js';
import { DECIDER_ID } from '../decider/layout.js';
import {
  DefinitionError,
  MODEL_CARD,
  parseCatalogueEntry,
  type CatalogueEntry,
  type HostedModelEntry,
  type Recipe,
} from '../definitions/index.js';
import { loadPackRoots } from '../definitions/packs.js';
import type { Logger } from '../log.js';
import type { InstalledModule } from '../modules/images.js';
import { LockHeld, acquirePidLock, isAlive } from '../process/index.js';
import { writePrivateFile } from '../private-file/index.js';
import { THUMBNAILER_PACK, noticeOwner } from '../../shared/lines.js';
import { THUMBNAILER_NOTICE } from './thumbnailer.js';

/** A file's or a text's sha256, lowercase hex. */
function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * A model's fingerprint (R1): the sha256 its entry pins for the licence file its `license.source` names after
 * `/blob/<revision>/` (`LICENSE` or `LICENSE.md`); for an entry whose source names its card (`README.md`), its
 * revision. parseCatalogueEntry has refused every source that names neither, or a licence file the entry does not pin
 * (R1; the step-2 code review's R1-DESIGN-001, R1-DESIGN-002), so every parsed entry has one.
 */
export function modelFingerprint(entry: CatalogueEntry): string {
  const named = entry.license.source.slice(entry.license.source.lastIndexOf('/') + 1);
  if (named === MODEL_CARD) return entry.revision;
  return present(
    entry.files.find((f) => f.path === named),
    `${entry.id}'s pinned ${named}`,
  ).sha256;
}

/** A known model (R2): its licence id, and — a decider adapter — the base it is loaded onto. */
interface KnownModel extends AgreementModel {
  readonly licence: string;
  readonly base?: string;
}

/**
 * A known TeamPack (R2): its manifest, its hosted models by the `host` environment that serves them, and the ids of its
 * catalogue entries that do not load — whose environment, named only in the entry, cannot be read, so a grant of any of
 * its host commands uses them (the unit-test review's R2-SEM-004).
 */
interface KnownPack {
  readonly manifest: TeamPackManifest;
  readonly hosted: ReadonlyMap<string, readonly string[]>;
  readonly unloaded: readonly string[];
}

/**
 * Every item a home knows now (R2): models by id, notices by pack, and the packs themselves by id; and the catalogue
 * entries that do not load, by the id a recipe names them by (their file's name), each with its DefinitionError.
 */
export interface KnownItems {
  readonly models: ReadonlyMap<string, KnownModel>;
  readonly notices: ReadonlyMap<string, AgreementNotice>;
  readonly packs: ReadonlyMap<string, KnownPack>;
  readonly broken: ReadonlyMap<string, DefinitionError>;
}

/** One catalogue file as read: its entry, or why it does not load. `id` is its file's name, what a recipe names. */
type CatalogueRead = { readonly file: string; readonly id: string } & (
  { readonly entry: CatalogueEntry } | { readonly error: DefinitionError }
);

/** One catalogue file, parsed and its id checked against its file name; a DefinitionError is the read's, not thrown. */
async function readCatalogueFile(folder: string, name: string): Promise<CatalogueRead> {
  const file = join(folder, name);
  const id = name.slice(0, -'.json'.length);
  const text = await readFile(file, 'utf8');
  try {
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new DefinitionError(file, `not valid JSON: ${(error as Error).message}`);
    }
    const entry = parseCatalogueEntry(raw, file);
    if (entry.id !== id) throw new DefinitionError(file, `id "${entry.id}" does not match its file name "${id}"`);
    return { file, id, entry };
  } catch (error) {
    if (error instanceof DefinitionError) return { file, id, error };
    throw error;
  }
}

/** The catalogue files of `<dir>/catalogue/`, each read; none when absent. */
async function catalogueOf(dir: string): Promise<CatalogueRead[]> {
  const folder = join(dir, 'catalogue');
  let names: string[];
  try {
    names = (await readdir(folder)).filter((n) => n.endsWith('.json')).sort(byCodeUnit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return Promise.all(names.map((name) => readCatalogueFile(folder, name)));
}

/** A known model from its parsed entry (R1, R2). */
function knownModel(entry: CatalogueEntry): KnownModel {
  return {
    id: entry.id,
    licence: entry.license.id,
    source: entry.license.source,
    fingerprint: modelFingerprint(entry),
    ...(entry.kind === 'decider' ? { base: entry.base } : {}),
  };
}

/**
 * Every root's catalogue files, by id: the known models, and the ids that do not load — a file that does not parse, or
 * one id in two roots (naming both files, as the definitions' lookup does).
 */
function modelsOf(reads: readonly CatalogueRead[]): {
  readonly models: ReadonlyMap<string, KnownModel>;
  readonly broken: ReadonlyMap<string, DefinitionError>;
} {
  const ids = [...new Set(reads.map((r) => r.id))];
  const outcomes = ids.map((id): readonly [string, KnownModel | DefinitionError] => {
    const [first, second] = reads.filter((r) => r.id === id);
    const only = present(first, `catalogue entry ${id}'s file`);
    if (second !== undefined)
      return [
        id,
        new DefinitionError(second.file, `catalogue entry "${id}" is defined twice: ${only.file} and ${second.file}`),
      ];
    return [id, 'error' in only ? only.error : knownModel(only.entry)];
  });
  return {
    models: new Map(outcomes.flatMap(([id, o]) => (o instanceof DefinitionError ? [] : [[id, o] as const]))),
    broken: new Map(outcomes.flatMap(([id, o]) => (o instanceof DefinitionError ? [[id, o] as const] : []))),
  };
}

/** A pack's hosted models by the environment that serves them (`serve.env`). */
function hostedByEnv(reads: readonly CatalogueRead[]): Map<string, string[]> {
  const hosted = reads
    .flatMap((r) => ('entry' in r ? [r.entry] : []))
    .filter((e): e is HostedModelEntry => e.kind === 'hosted');
  const envs = [...new Set(hosted.map((e) => e.serve.env))];
  return new Map(envs.map((env) => [env, hosted.filter((e) => e.serve.env === env).map((e) => e.id)]));
}

/**
 * Every item the home knows now (R2): the models of the tree's catalogue/, of every TeamPack under the tree's modules/
 * and of every installed TeamPack — an installed copy shadowing the tree's, as the definitions do — and every such
 * pack's notice. An entry that does not load — it does not parse, or its id is in two roots — is no known item: it is
 * kept in `broken`, and refuses only a launch that would use it (the step-2 code review's R1-DESIGN-002), as the
 * definitions' lookup of that one id would.
 */
export async function knownItems(root: string, installed: ReadonlyMap<string, InstalledModule>): Promise<KnownItems> {
  const tree = await catalogueOf(root);
  const roots = await loadPackRoots(root, installed);
  const catalogues = await Promise.all(roots.map((pack) => catalogueOf(pack.dir)));
  const { models, broken } = modelsOf([...tree, ...catalogues.flat()]);
  // loadPackRoots gives TeamPacks only.
  const manifests = roots.map((pack) => pack.manifest as TeamPackManifest);
  const packs = new Map<string, KnownPack>(
    manifests.map((manifest, i) => {
      const reads = present(catalogues[i], `${manifest.id}'s catalogue`);
      const unloaded = reads.flatMap((r) => ('error' in r ? [r.id] : []));
      return [manifest.id, { manifest, hosted: hostedByEnv(reads), unloaded }];
    }),
  );
  const clash = manifests.find((m) => m.id === THUMBNAILER_PACK);
  if (clash !== undefined)
    throw new Error(
      `the pack ${clash.id} cannot be named as the harness names the thumbnail container's notice: rename the pack`,
    );
  const notices = new Map<string, AgreementNotice>([
    ...manifests.flatMap((m) =>
      m.notice === undefined ? [] : [[m.id, { pack: m.id, text: m.notice, fingerprint: sha256(m.notice) }] as const],
    ),
    // The harness's own notice (R11): known in every home, asked of the one act that makes thumbnails run.
    [THUMBNAILER_PACK, THUMBNAILER_NOTICE],
  ]);
  return { models, notices, packs, broken };
}

/** The lists of these models and notices (R2): by licence id, each licence's models by id, then the notices by pack. */
function listsOf(models: readonly KnownModel[], notices: readonly AgreementNotice[]): AgreementLists {
  const ids = [...new Set(models.map((m) => m.licence))].sort(byCodeUnit);
  const licences: AgreementLicence[] = ids.map((id) => ({
    id,
    models: models
      .filter((m) => m.licence === id)
      .map((m) => ({ id: m.id, source: m.source, fingerprint: m.fingerprint }))
      .sort((a, b) => byCodeUnit(a.id, b.id)),
  }));
  return { licences, notices: [...notices].sort((a, b) => byCodeUnit(a.pack, b.pack)) };
}

/** The sha256 of the lists' RFC 8785 canonical JSON (R3): what a yes is checked against (R4). */
function agreementDigest(lists: AgreementLists): string {
  return sha256(canonicalJson({ licences: lists.licences, notices: lists.notices }));
}

/** The lists with their digest: the agreement a refusal carries (R3). */
function offerOf(lists: AgreementLists): AgreementOffer {
  return { licences: lists.licences, notices: lists.notices, digest: agreementDigest(lists) };
}

/** Every known item, as one agreement's lists (R2: what a home with no agreement is asked). */
export function everyKnownItem(known: KnownItems): AgreementLists {
  return listsOf([...known.models.values()], [...known.notices.values()]);
}

/** A model's key in an agreement: agreed when some entry holds it with the same fingerprint (R1). */
function modelKey(id: string, fingerprint: string): string {
  return `${id}\u0000${fingerprint}`;
}

/** What the agreement holds, as keys: each model and each notice some entry holds, with its fingerprint. */
interface Agreed {
  readonly models: ReadonlySet<string>;
  readonly notices: ReadonlySet<string>;
}

function agreedIn(file: LicenceAgreementFile): Agreed {
  const entries = file.agreements;
  return {
    models: new Set(
      entries.flatMap((e) => e.licences.flatMap((l) => l.models.map((m) => modelKey(m.id, m.fingerprint)))),
    ),
    notices: new Set(entries.flatMap((e) => e.notices.map((n) => modelKey(n.pack, n.fingerprint)))),
  };
}

/** A home's licence agreement file that does not parse as R1's shape: every launch fails, and nothing rewrites it. */
export class LicenceAgreementInvalid extends Error {
  constructor(
    /** The file. */
    readonly path: string,
    /** What is wrong with it. */
    readonly reason: string,
  ) {
    super(`${path} is not a valid licence agreement: ${reason}: remove it, and the next launch asks again`);
    this.name = 'LicenceAgreementInvalid';
  }
}

/**
 * A request or file value refused: the field and why, for LicenceAgreementInvalid, a 400, or the writer's refusal of
 * an entry not of R1's shape. What it quotes of the value — JSON.parse's snippet, the key names — is shown with every
 * control, invisible or direction-changing character escaped, since the line reaches a terminal (the step-2 code
 * review's R1-SECURITY-001).
 */
export class ShapeRefused extends Error {
  constructor(field: string, problem: string) {
    super(visible(`${field} ${problem}`));
    this.name = 'ShapeRefused';
  }
}

type Obj = Readonly<Record<string, unknown>>;

/** An object with exactly these keys, at `field`. */
function closed(raw: unknown, field: string, keys: readonly string[]): Obj {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new ShapeRefused(field, 'must be an object');
  const actual = Object.keys(raw).sort(byCodeUnit);
  const wanted = [...keys].sort(byCodeUnit);
  if (actual.join(',') !== wanted.join(','))
    throw new ShapeRefused(
      field,
      `must have exactly the keys ${wanted.join(', ')}, not ${actual.join(', ') || 'none'}`,
    );
  return raw as Obj;
}

/** A non-empty string at `field`. */
function text(o: Obj, key: string, field: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.length === 0) throw new ShapeRefused(`${field}.${key}`, 'must be a non-empty string');
  return v;
}

/** An array at `field`. */
function list(o: Obj, key: string, field: string): readonly unknown[] {
  const v = o[key];
  if (!Array.isArray(v)) throw new ShapeRefused(`${field}.${key}`, 'must be an array');
  return v;
}

/** One agreement's `licences` and `notices`, as R1's shape. */
function parseLists(o: Obj, field: string): AgreementLists {
  const licences = list(o, 'licences', field).map((raw, i) => {
    const at = `${field}.licences[${String(i)}]`;
    const l = closed(raw, at, ['id', 'models']);
    const models = list(l, 'models', at).map((m, j) => {
      const mat = `${at}.models[${String(j)}]`;
      const mo = closed(m, mat, ['id', 'source', 'fingerprint']);
      return { id: text(mo, 'id', mat), source: text(mo, 'source', mat), fingerprint: text(mo, 'fingerprint', mat) };
    });
    return { id: text(l, 'id', at), models };
  });
  const notices = list(o, 'notices', field).map((raw, i) => {
    const at = `${field}.notices[${String(i)}]`;
    const n = closed(raw, at, ['pack', 'text', 'fingerprint']);
    return { pack: text(n, 'pack', at), text: text(n, 'text', at), fingerprint: text(n, 'fingerprint', at) };
  });
  return { licences, notices };
}

/** ISO 8601 as Date.prototype.toISOString writes it: matches "2026-11-04T20:30:00.000Z", not "2026-11-04 20:30Z". */
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** One entry of the file (R1). */
function parseEntry(raw: unknown, field: string): AgreementEntry {
  const o = closed(raw, field, ['agreedAt', 'how', 'harnessVersion', 'licences', 'notices']);
  const agreedAt = text(o, 'agreedAt', field);
  if (!ISO_8601.test(agreedAt) || Number.isNaN(Date.parse(agreedAt)))
    throw new ShapeRefused(`${field}.agreedAt`, 'must be an ISO 8601 time');
  return {
    agreedAt,
    how: parseHow(o, field),
    harnessVersion: text(o, 'harnessVersion', field),
    ...parseLists(o, field),
  };
}

/** `how`: one of AGREEMENT_HOWS. */
function parseHow(o: Obj, field: string): AgreementHow {
  const how = o['how'];
  if (!(AGREEMENT_HOWS as readonly unknown[]).includes(how))
    throw new ShapeRefused(`${field}.how`, `must be one of ${AGREEMENT_HOWS.join(', ')}`);
  return how as AgreementHow;
}

/** The file's text as R1's shape: `{agreements: [entry, …]}`, at least one entry. */
function parseAgreementFile(textOf: string): LicenceAgreementFile {
  let raw: unknown;
  try {
    raw = JSON.parse(textOf);
  } catch (error) {
    throw new ShapeRefused('the file', `is not JSON: ${(error as Error).message}`);
  }
  const o = closed(raw, 'the file', ['agreements']);
  const agreements = list(o, 'agreements', 'the file').map((e, i) => parseEntry(e, `agreements[${String(i)}]`));
  if (agreements.length === 0) throw new ShapeRefused('agreements', 'holds no agreement');
  return { agreements };
}

/** The home's agreement, its text and its parse; undefined when there is no file; LicenceAgreementInvalid when it does not parse. */
async function readAgreement(
  file: string,
): Promise<{ readonly text: string; readonly agreement: LicenceAgreementFile } | undefined> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    return { text: raw, agreement: parseAgreementFile(raw) };
  } catch (error) {
    if (error instanceof ShapeRefused) throw new LicenceAgreementInvalid(file, error.message);
    throw error;
  }
}

/** The home's agreement (R1); undefined when there is none; LicenceAgreementInvalid when it does not parse. */
export async function readLicenceAgreement(file: string): Promise<LicenceAgreementFile | undefined> {
  return (await readAgreement(file))?.agreement;
}

/**
 * Whether the home's agreement holds the thumbnailer's notice at its fingerprint (R11): the one question Cloud Connect 4's
 * thumbnail wiring asks before it stages, inspects or starts anything. False when there is no agreement; an agreement
 * file that does not parse throws LicenceAgreementInvalid, so a broken file is loud and never taken for a yes.
 */
export async function thumbnailerAgreed(file: string): Promise<boolean> {
  const agreement = await readLicenceAgreement(file);
  return (
    agreement !== undefined &&
    agreedIn(agreement).notices.has(modelKey(THUMBNAILER_NOTICE.pack, THUMBNAILER_NOTICE.fingerprint))
  );
}

/**
 * The one writer of the agreement (R1): `entry` appended after every earlier entry, which are kept byte for byte, the
 * file written whole with writePrivateFile (0600). A file that does not parse is refused (LicenceAgreementInvalid) and
 * left as it is. Returns the file as it now stands. It does not lock: its callers hold the file's lock (`LicenceAgreements.agree`,
 * which the daemon's route and every CLI command that agrees go through), so that two processes' writes are one after the other
 * and neither's entry is lost.
 */
export async function writeLicenceAgreement(file: string, entry: AgreementEntry): Promise<LicenceAgreementFile> {
  const line = JSON.stringify(parseEntry(entry, 'the entry'));
  const existing = await readAgreement(file);
  let next: string;
  if (existing === undefined) next = `{"agreements":[\n${line}\n]}\n`;
  else {
    // The file is `{"agreements": […]}` and nothing else: its last `]` closes the agreements, which hold at least one.
    const close = existing.text.lastIndexOf(']');
    next = `${existing.text.slice(0, close).trimEnd()},\n${line}\n${existing.text.slice(close)}`;
  }
  await writePrivateFile(file, next);
  return { agreements: [...(existing?.agreement.agreements ?? []), entry] };
}

/**
 * What a launch would use (R3): every recipe it would start, and the team it launches, if any; and, for switching Cloud
 * Connect 4's file storage on (R11), the thumbnail container, whose notice that act uses and no launch does.
 */
export interface LaunchUse {
  readonly recipes: readonly Recipe[];
  readonly team: string | null;
  readonly thumbnailer?: boolean;
  /** Catalogue models used by no recipe: a remote caller's chat model (the web plan cloud-connect-inference, R40). */
  readonly models?: readonly string[];
}

/** The known models and packs a launch would use (R3): its recipes' models, its granted packs' host models, its team's pack. */
function usedBy(
  known: KnownItems,
  use: LaunchUse,
): { readonly models: ReadonlySet<string>; readonly packs: ReadonlySet<string> } {
  // A recipe naming decisions uses the decision model, and the base it is loaded onto (decider-tool R10).
  const decider = [DECIDER_ID, known.models.get(DECIDER_ID)?.base].filter((id): id is string => id !== undefined);
  // A recipe that names no model (a scripted member's, stage-e2e G3) uses none.
  const recipeModels = use.recipes.flatMap((r) => [
    ...(r.model === null ? [] : [r.model]),
    ...(r.embeddingModel === null ? [] : [r.embeddingModel]),
    ...(r.decisions === undefined ? [] : decider),
  ]);
  const granted = use.recipes
    .flatMap((r) => r.modules)
    .map((grant) => grant.split('/'))
    .map(([module, command]) => ({ pack: known.packs.get(module ?? ''), command }))
    .filter((g): g is { pack: KnownPack; command: string | undefined } => g.pack !== undefined);
  // A grant of a command whose environment is `host` uses the models that environment serves, the catalogue models it
  // declares for its jobs (model-training-team Answered 93), and every entry of the pack's that does not load, since
  // which environment serves it cannot be read (R2-SEM-004).
  const hostModels = granted.flatMap(({ pack, command }) => {
    const env = pack.manifest.commands.find((c) => c.name === command)?.env;
    const declared = pack.manifest.python.find((e) => e.id === env);
    return declared?.mode === 'host'
      ? [...(pack.hosted.get(declared.id) ?? []), ...(declared.models ?? []), ...pack.unloaded]
      : [];
  });
  const team = use.team !== null && known.packs.has(use.team) ? [use.team] : [];
  return {
    models: new Set([...recipeModels, ...hostModels, ...(use.models ?? [])]),
    packs: new Set([
      ...team,
      ...granted.map((g) => g.pack.manifest.id),
      ...(use.thumbnailer === true ? [THUMBNAILER_PACK] : []),
    ]),
  };
}

/** The lists' items in words, for a refusal's detail: each licence with its models, then each pack's notice. */
function itemsInWords(lists: AgreementLists): string {
  return [
    ...lists.licences.map((l) => `${l.id} (${l.models.map((m) => m.id).join(', ')})`),
    ...lists.notices.map((n) => noticeOwner(n.pack)),
  ].join('; ');
}

/** A launch refused (R3): it would use a licence or notice the user has not agreed to. Its message is the refusal's detail. */
export class LicencesNotAgreed extends Error {
  constructor(
    /** The recipe or team the launch named. */
    readonly target: string,
    /** The lists to ask (R2) and their digest. */
    readonly agreement: AgreementOffer,
    /** The outstanding items the launch would use, which the detail names. */
    used: AgreementLists,
  ) {
    super(
      `licences not agreed: ${itemsInWords(used)}: launch from the portal or a terminal to agree, or add --accept-all-licenses`,
    );
    this.name = 'LicencesNotAgreed';
  }
}

/** `POST /v1/licences`'s outcome (R4): the file as it now stands, or the 409's body. */
export type AgreeOutcome =
  | { readonly ok: true; readonly file: LicenceAgreementFile }
  | { readonly ok: false; readonly conflict: LicencesConflict };

/** A `POST /v1/licences` body that is not `{how, agreement: {licences, notices, digest}}` (R4): a 400. */
export class LicencesRequestInvalid extends Error {
  constructor(detail: string) {
    super(`a licences request is {how, agreement: {licences, notices, digest}}: ${detail}`);
    this.name = 'LicencesRequestInvalid';
  }
}

/** `POST /v1/licences`'s body (R4), checked: closed objects, `how` one of AGREEMENT_HOWS, the lists as R1's shape. */
export function parseLicencesRequest(raw: unknown): LicencesRequest {
  try {
    const o = closed(raw, 'the body', ['how', 'agreement']);
    const a = closed(o['agreement'], 'agreement', ['licences', 'notices', 'digest']);
    return {
      how: parseHow(o, 'the body'),
      agreement: { ...parseLists(a, 'agreement'), digest: text(a, 'digest', 'agreement') },
    };
  } catch (error) {
    if (error instanceof ShapeRefused) throw new LicencesRequestInvalid(error.message);
    throw error;
  }
}

/** The models and notices a request's lists name, by id and pack, as the daemon knows them now. */
function requestedNow(
  known: KnownItems,
  lists: AgreementLists,
): { readonly models: KnownModel[]; readonly notices: AgreementNotice[] } {
  const models = lists.licences
    .flatMap((l) => l.models)
    .map((m) => known.models.get(m.id))
    .filter((m): m is KnownModel => m !== undefined);
  const notices = lists.notices
    .map((n) => known.notices.get(n.pack))
    .filter((n): n is AgreementNotice => n !== undefined);
  return { models, notices };
}

/** Whether every item the lists name is known now exactly as listed (R4: its licence, source and fingerprint). */
function allStillKnown(known: KnownItems, lists: AgreementLists): boolean {
  const models = lists.licences.every((l) =>
    l.models.every((m) => {
      const now = known.models.get(m.id);
      return now?.licence === l.id && now.source === m.source && now.fingerprint === m.fingerprint;
    }),
  );
  const notices = lists.notices.every((n) => {
    const now = known.notices.get(n.pack);
    return now?.text === n.text && now.fingerprint === n.fingerprint;
  });
  return models && notices;
}

/** Whether any item the lists name is already agreed (R4). */
function anyAgreed(agreed: Agreed, lists: AgreementLists): boolean {
  return (
    lists.licences.some((l) => l.models.some((m) => agreed.models.has(modelKey(m.id, m.fingerprint)))) ||
    lists.notices.some((n) => agreed.notices.has(modelKey(n.pack, n.fingerprint)))
  );
}

/** Whether the lists name nothing: a yes to them would agree to nothing (R4). */
function isEmpty(lists: AgreementLists): boolean {
  return lists.licences.length === 0 && lists.notices.length === 0;
}

/**
 * What a writer of the agreement takes its lock with: its pid, the liveness probe, the clock the wait is measured by, the
 * pause between tries, and how long it waits for another writer to let go (as `FoldersLock` does for folders.json). The
 * lock is `<file>.lock`, an `acquirePidLock` file: one process at a time reads the agreement, checks the yes against it, and
 * replaces it, so a daemon's yes and the CLI's (`asha --accept-all-licenses`, `--cloud artifacts on`) cannot lose each other's.
 */
export interface AgreementLock {
  readonly pid: number;
  readonly isAlive: (pid: number) => boolean;
  readonly waitMs: number;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

/** How long a writer waits for another's lock: a yes is one read and one rename, so this is long past any live holder. */
const AGREEMENT_LOCK_WAIT_MS = 10_000;
const AGREEMENT_LOCK_POLL_MS = 20;

/** This process's lock: its pid, the real clock and the real wait. */
function ownLock(): AgreementLock {
  return {
    pid: process.pid,
    isAlive,
    waitMs: AGREEMENT_LOCK_WAIT_MS,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

/** Another live process held the agreement's lock for the whole wait: the lock, its holder and the wait, named. */
export class LicenceAgreementLocked extends Error {
  constructor(
    readonly file: string,
    readonly holderPid: number,
    readonly waitedMs: number,
  ) {
    super(
      `${file} is held by live process ${String(holderPid)}, which is writing the licence agreement; waited ${String(waitedMs)} ms for it: nothing was written, run it again`,
    );
    this.name = 'LicenceAgreementLocked';
  }
}

/** The daemon's licence agreement (R1–R4) over one home: the launch's check, and the route's yes, writes serialized. */
export class LicenceAgreements {
  /** The last write's end (R4): each waits for the one before it. */
  private lastWrite: Promise<void> = Promise.resolve();

  constructor(
    private readonly props: {
      /** ASHA_HOME/licence-agreement.json. */
      readonly file: string;
      /** The tree: its catalogue/ and modules/. */
      readonly root: string;
      /** The home's installed modules, read at each check: the boot's ensure may add to them. */
      readonly installed: ReadonlyMap<string, InstalledModule>;
      /** agreedAt's clock. */
      readonly clock: () => Date;
      readonly logger: Logger;
      /** What the file's lock is taken with: this process's own unless a test says otherwise. */
      readonly lock?: AgreementLock;
    },
  ) {}

  /**
   * R3's check, for a launch of `target` that would use `use`: undefined when it may go ahead — the home has agreed
   * and the launch uses no outstanding item — else the refusal, logged `agent.licences_not_agreed` at info. With no
   * agreement in the home, the refusal asks for every known item (R2). An invalid file throws LicenceAgreementInvalid;
   * a catalogue entry the launch would use that does not load throws its DefinitionError, and one it would not use is
   * no item of its (the step-2 code review's R1-DESIGN-002).
   */
  async check(target: string, use: LaunchUse): Promise<LicencesNotAgreed | undefined> {
    const agreement = await readLicenceAgreement(this.props.file);
    const known = await knownItems(this.props.root, this.props.installed);
    const used = usedBy(known, use);
    const broken = [...used.models].map((id) => known.broken.get(id)).find((e) => e !== undefined);
    if (broken !== undefined) throw broken;
    const agreed = agreement === undefined ? undefined : agreedIn(agreement);
    const models = [...known.models.values()].filter(
      (m) => used.models.has(m.id) && agreed?.models.has(modelKey(m.id, m.fingerprint)) !== true,
    );
    const notices = [...known.notices.values()].filter(
      (n) => used.packs.has(n.pack) && agreed?.notices.has(modelKey(n.pack, n.fingerprint)) !== true,
    );
    const outstanding = listsOf(models, notices);
    if (agreement !== undefined && models.length === 0 && notices.length === 0) return undefined;
    const lists = agreement === undefined ? everyKnownItem(known) : outstanding;
    this.props.logger.info('agent.licences_not_agreed', { target });
    return new LicencesNotAgreed(target, offerOf(lists), outstanding);
  }

  /**
   * Every known item the home has not agreed to, as the one yes `asha --accept-all-licenses` gives alone, launching
   * nothing: a home with no agreement is offered every known item (R2), the lists R4 requires of its first yes; a home
   * that has agreed, each known item it has not — one added, or changed, since. Undefined when none is outstanding. An
   * invalid file throws LicenceAgreementInvalid. A catalogue entry that does not load is no known item (as in `check`).
   */
  async everythingOutstanding(): Promise<AgreementOffer | undefined> {
    const agreement = await readLicenceAgreement(this.props.file);
    const known = await knownItems(this.props.root, this.props.installed);
    if (agreement === undefined) {
      const every = everyKnownItem(known);
      return isEmpty(every) ? undefined : offerOf(every);
    }
    const agreed = agreedIn(agreement);
    const lists = listsOf(
      [...known.models.values()].filter((m) => !agreed.models.has(modelKey(m.id, m.fingerprint))),
      [...known.notices.values()].filter((n) => !agreed.notices.has(modelKey(n.pack, n.fingerprint))),
    );
    return isEmpty(lists) ? undefined : offerOf(lists);
  }

  /**
   * R4's yes: `request.agreement`'s items, recomputed from the known items now, appended as one entry through
   * writeLicenceAgreement — or, when one is no longer known as listed or is already agreed, the digest is not the
   * lists', (a home with no agreement) the lists are not every known item, or (a home that has agreed) they are empty,
   * a yes to nothing (the step-2 code review's R1-DESIGN-005), nothing written and the lists to ask again. Calls are
   * serialized: the second of two at once sees the first's write.
   */
  async agree(request: LicencesRequest, harnessVersion: string): Promise<AgreeOutcome> {
    const before = this.lastWrite;
    let done!: () => void;
    this.lastWrite = new Promise<void>((resolve) => (done = resolve));
    try {
      await before;
      const release = await this.takeLock();
      try {
        return await this.agreeNow(request, harnessVersion);
      } finally {
        await release();
      }
    } finally {
      done();
    }
  }

  /**
   * `<file>.lock` held, waiting up to the lock's `waitMs` for a live holder (LicenceAgreementLocked after it): the read, the
   * check and the replacing rename of one yes are then this process's alone. The folder is made as the home is (0700) when it
   * is not there yet, since the lock is the first file a first yes puts in it.
   */
  private async takeLock(): Promise<() => Promise<void>> {
    const lock = this.props.lock ?? ownLock();
    const file = `${this.props.file}.lock`;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const started = lock.now();
    for (;;) {
      try {
        return await acquirePidLock({ file, pid: lock.pid, isAlive: lock.isAlive, logger: this.props.logger });
      } catch (error) {
        if (!(error instanceof LockHeld)) throw error;
        const waited = lock.now() - started;
        if (waited >= lock.waitMs) throw new LicenceAgreementLocked(file, error.holderPid, waited);
        await lock.sleep(AGREEMENT_LOCK_POLL_MS);
      }
    }
  }

  private async agreeNow(request: LicencesRequest, harnessVersion: string): Promise<AgreeOutcome> {
    let agreement: LicenceAgreementFile | undefined;
    try {
      agreement = await readLicenceAgreement(this.props.file);
    } catch (error) {
      if (!(error instanceof LicenceAgreementInvalid)) throw error;
      return { ok: false, conflict: { error: error.message, reason: 'agreement_invalid' } };
    }
    const known = await knownItems(this.props.root, this.props.installed);
    const lists: AgreementLists = { licences: request.agreement.licences, notices: request.agreement.notices };
    const agreed = agreement === undefined ? undefined : agreedIn(agreement);
    const every = everyKnownItem(known);
    const stale =
      agreementDigest(lists) !== request.agreement.digest ||
      !allStillKnown(known, lists) ||
      (agreed !== undefined && (anyAgreed(agreed, lists) || isEmpty(lists))) ||
      (agreed === undefined && canonicalJson(lists) !== canonicalJson(every));
    if (stale) {
      const again =
        agreed === undefined
          ? every
          : (() => {
              const now = requestedNow(known, lists);
              return listsOf(
                now.models.filter((m) => !agreed.models.has(modelKey(m.id, m.fingerprint))),
                now.notices.filter((n) => !agreed.notices.has(modelKey(n.pack, n.fingerprint))),
              );
            })();
      return {
        ok: false,
        conflict: {
          error: 'the licences or notices changed since they were shown, or are already agreed: ask again',
          reason: 'agreement_changed',
          agreement: offerOf(again),
        },
      };
    }
    const file = await writeLicenceAgreement(this.props.file, {
      agreedAt: this.props.clock().toISOString(),
      how: request.how,
      harnessVersion,
      licences: lists.licences,
      notices: lists.notices,
    });
    this.props.logger.info('licences.agreed', {
      how: request.how,
      models: lists.licences.flatMap((l) => l.models.map((m) => m.id)),
      notices: lists.notices.map((n) => n.pack),
    });
    return { ok: true, file };
  }
}
