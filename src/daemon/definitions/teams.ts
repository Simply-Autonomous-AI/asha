// A team (docs/plans/archive/collaborating-agents.md R5, R11): a folder teams/<team>/
// holding team.json, every member's recipe and every document those recipes
// name. team.json is a closed object {"id", "description", "members", "entry"}
// (docs/plans/archive/team-default-recipient.md R1: `entry` names the member a message
// goes to when its sender names none, or "everyone"), with the optional "persist",
// "roots", "allowance" (docs/plans/archive/film-crew.md R32), "resume" (R29a) and "dataFolder" (model-training-team R21); each
// member {"name", "recipe"} is launched on one channel under its own name as
// its channel base name, so the first launch of a team on a fresh channel gives
// the handles <name>-1. A file that breaks a rule fails before any container
// starts, naming the file, the member and the rule.

import { readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { allowanceProblem, sizesSpace, type Allowance } from '../../shared/allowance.js';
import { NOTE_KIND_PATTERN, NOTE_KINDS_MAX, NOTE_WRITERS_MAX, TEAM_NOTE_SCOPES } from '../../shared/notes.js';
import { EVERYONE } from '../../shared/recipient.js';
import {
  CHANNEL_ASSETS,
  HARNESS_HANDLE,
  LAUNCHED_STARTUP_MAX_MS,
  NAME_PATTERN,
  USER_BASE,
  agentBaseNameProblem,
  type ChannelAsset,
  type NoteScope,
} from '../../shared/protocol.js';
import { DefinitionError, parseRecipe, parseRoots, type ParsedRecipe, type RootSpec } from './index.js';

/** A team's members are at most this many (collaborating-agents R11; twenty since docs/plans/archive/film-crew.md R1a). */
const TEAM_MAX_MEMBERS = 20;

interface TeamMember {
  /** Its channel base name: the member joins as `<name>-<n>` whatever name its image asks for. */
  readonly name: string;
  /**
   * The topics it subscribes to on its channel (docs/plans/archive/patterns-phase-3.md R20): a message to one of them reaches it;
   * [] — the default, when absent — none.
   */
  readonly topics: readonly string[];
  /** The recipe file, absolute; its documents are relative to its folder. */
  readonly recipeFile: string;
  readonly recipe: ParsedRecipe;
  /**
   * The recipes its launch grant names (docs/plans/archive/patterns-phase-3.md R29), each read from `<id>.json` in the team's
   * folder and checked; [] when its recipe has none.
   */
  readonly launchable: readonly LaunchableRecipe[];
  /**
   * Its mode in the team's workspace (docs/plans/archive/coding-team.md R8): present on every member of a team that declares
   * one, and on no member of any other team.
   */
  readonly workspace?: WorkspaceMode;
}

/** A member's mount of the team's workspace (coding-team R8, R9): a read-only member cannot change any file there. */
type WorkspaceMode = 'read-write' | 'read-only';

/**
 * A team's workspace (coding-team R8): one docker volume per launch, inside asha's VM and never a host path, mounted at
 * `path` in each member's container in that member's mode.
 */
interface TeamWorkspace {
  readonly path: '/repo';
}

/** A recipe a member's launch grant names, read and checked at the team's load (R29). */
interface LaunchableRecipe {
  readonly recipe: ParsedRecipe;
  /** `<id>.json` in the team's folder, absolute: the launched agent's documents are relative to its folder. */
  readonly recipeFile: string;
}

export interface Team {
  readonly id: string;
  readonly description: string;
  /** teams/<id>/, absolute. */
  readonly dir: string;
  /** teams/<id>/team.json, absolute. */
  readonly file: string;
  readonly members: readonly TeamMember[];
  /**
   * Where a message to the team goes when its sender names no addressee (docs/plans/archive/team-default-recipient.md R1): one
   * member's name, or EVERYONE — the whole channel.
   */
  readonly entry: string;
  /**
   * What the team keeps of its channel across sessions (docs/plans/archive/agent-persistence.md R1, R14): "board", or []
   * — the default, when absent. "files" is refused until the channel file space exists (docs/plans/archive/agent-files.md).
   */
  readonly persist: readonly ChannelAsset[];
  /** Host folders every member's command plugin calls may name (docs/plans/archive/extension-modules.md R30): [] when absent. */
  readonly roots: readonly RootSpec[];
  /**
   * What a production of the team may post, write and return, by unit (docs/plans/archive/film-crew.md R32): its members size
   * their channel from it with `size`. Undefined when absent: the channel keeps the fixed bounds every channel has.
   */
  readonly allowance?: Allowance;
  /**
   * The team evicts its oldest files to make room (docs/plans/archive/image-generation.md R40): `"oldest"`, the only value. An
   * upload or a write-back that would pass the space's bytes or entries first removes the root's oldest groups of
   * files, with their returned files (FileSpaces.evictOldest). Undefined when absent: a full space refuses, as before.
   */
  readonly evict?: 'oldest';
  /**
   * The member a relaunch resumes, and the message it is sent (docs/plans/archive/film-crew.md R29a): when the team is launched
   * onto a channel whose saved files are restored and that member last asked to be resumed, the daemon posts `text` to
   * it from the user of the conversation it was working in. Undefined when absent: nothing is resumed.
   */
  readonly resume?: TeamResume;
  /**
   * The team's spaces, each private to the members it names (docs/plans/archive/model-training-team.md R29): [] when absent.
   */
  readonly spaces: readonly TeamSpace[];
  /** The team's workspace (docs/plans/archive/coding-team.md R8); undefined when absent: each member mounts the channel alone. */
  readonly workspace?: TeamWorkspace;
  /**
   * The team takes a data folder (docs/plans/archive/model-training-team.md R21, Answered 34): `asha --set-data-folder` accepts
   * it, and its launch needs one. Only `true`; undefined when absent.
   */
  readonly dataFolder?: true;
  /**
   * The kinds of notes its members keep (docs/plans/archive/team-notes.md R3): each kind's name, scope and writers. Undefined
   * when absent: its members are refused every notes route (`no_notes`).
   */
  readonly notes?: TeamNotes;
}

/** A team's `notes` (team-notes R3): 1 to 16 kinds, each `{kind, scope, writers}`. */
export interface TeamNotes {
  readonly kinds: readonly TeamNoteKind[];
}

/** One declared kind (R3): its name, its scope, and the 1 to 20 members that write it. */
interface TeamNoteKind {
  readonly kind: string;
  readonly scope: NoteScope;
  readonly writers: readonly string[];
}

/**
 * A team's space (model-training-team R29): a folder `/spaces/<name>` mounted in the containers of `members` alone,
 * holding at most `bytes` bytes and `entries` entries.
 */
export interface TeamSpace {
  readonly name: string;
  readonly members: readonly string[];
  readonly bytes: number;
  readonly entries: number;
}

/** A team declares at most this many spaces, each naming at most SPACE_MAX_MEMBERS members (R29). */
const TEAM_MAX_SPACES = 4;
const SPACE_MAX_MEMBERS = 8;
/** A space's `bytes` and `entries` are each at most this (R29). */
const SPACE_MAX_BOUND = 1_000_000_000_000;
export const SPACE_NAME = /^[a-z][a-z0-9-]{0,15}$/;

/** A team's `resume` (R29a): its entry member, and the 1 to 200 characters it is sent. */
export interface TeamResume {
  readonly member: string;
  readonly text: string;
}

/** The most characters a team's `resume.text` holds (R29a). */
const RESUME_TEXT_MAX = 200;

/** No teams/<name>/team.json. */
export class UnknownTeam extends Error {
  constructor(readonly team: string) {
    super(`no team named "${team}" (no teams/${team}/team.json)`);
    this.name = 'UnknownTeam';
  }
}

/** `TeamDefinitionError`'s message, kept out of its `super()` call to avoid a nested template literal. */
function teamErrorMessage(file: string, member: string | null, rule: string): string {
  const reported = member === null ? rule : `member "${member}": ${rule}`;
  return `${file}: ${reported}`;
}

/**
 * team.json breaks a rule of R11: names the file, the member (null for the team as a whole) and the rule.
 * (It extends Error, not DefinitionError: this module is re-exported by the definitions index, and a class
 * cannot extend one that module has not yet defined.)
 */
export class TeamDefinitionError extends Error {
  constructor(
    readonly file: string,
    readonly member: string | null,
    readonly rule: string,
    options?: ErrorOptions,
  ) {
    super(teamErrorMessage(file, member, rule), options);
    this.name = 'TeamDefinitionError';
  }
}

const TEAM_ID = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * One member's recipe (part of R5, R11, within `loadTeam`): resolved inside the team's folder, read, parsed and
 * checked, with its own launchable recipes loaded in its order.
 */
async function loadMember(props: {
  readonly file: string;
  readonly dir: string;
  readonly realDir: string;
  readonly member: { name: string; recipe: string; topics: string[]; workspace?: WorkspaceMode };
}): Promise<TeamMember> {
  const { file, dir, realDir, member } = props;
  const recipeFile = resolve(dir, member.recipe);
  let real: string;
  try {
    real = await realpath(recipeFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new TeamDefinitionError(file, member.name, `recipe "${member.recipe}" does not exist in the team's folder`);
    throw error;
  }
  const inside = relative(realDir, real);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new TeamDefinitionError(
      file,
      member.name,
      `recipe "${member.recipe}" resolves to ${real}, outside the team's folder`,
    );
  }
  // Reading and parsing fail differently, and each keeps its cause (PRINCIPLES §11): a file the daemon may not
  // read, or a directory, is the user's to fix and is named; any other read error is not expected and rethrows.
  let text: string;
  try {
    text = await readFile(real, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EISDIR' || code === 'EACCES')
      throw new TeamDefinitionError(file, member.name, `recipe "${member.recipe}" cannot be read (${code})`, {
        cause: error,
      });
    throw error;
  }
  let recipeRaw: unknown;
  try {
    recipeRaw = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new TeamDefinitionError(
        file,
        member.name,
        `recipe "${member.recipe}" is not valid JSON: ${error.message}`,
        { cause: error },
      );
    throw error;
  }
  let recipe: ParsedRecipe;
  try {
    recipe = parseRecipe(recipeRaw, recipeFile);
  } catch (error) {
    // The recipe's own problem, named with the member it belongs to (R5: the failure names the member and why).
    if (error instanceof DefinitionError)
      throw new TeamDefinitionError(file, member.name, `recipe "${member.recipe}": ${error.problem}`, {
        cause: error,
      });
    throw error;
  }
  const expected = basename(recipeFile, '.json');
  if (recipe.id !== expected)
    throw new TeamDefinitionError(
      file,
      member.name,
      `recipe "${member.recipe}": id "${recipe.id}" does not match its file name "${expected}"`,
    );
  const launchable: LaunchableRecipe[] = [];
  for (const id of recipe.launch?.recipes ?? [])
    launchable.push(await loadLaunchable({ file, dir, realDir, member: member.name, granting: recipe, id }));
  // The member's name, topics and workspace mode as team.json gave them (its mode only when the team has a workspace).
  return { ...member, recipeFile, recipe, launchable };
}

/**
 * Reads, checks and returns the team in `<teamsDir>/<name>/`, with every member's recipe parsed. Starts nothing.
 * `scopes` are the note scopes offered (docs/plans/archive/team-notes.md R2).
 */
export async function loadTeam(
  teamsDir: string,
  name: string,
  scopes: readonly NoteScope[] = TEAM_NOTE_SCOPES,
): Promise<Team> {
  if (!TEAM_ID.test(name)) throw new UnknownTeam(name);
  const dir = join(teamsDir, name);
  const file = join(dir, 'team.json');
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new UnknownTeam(name);
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new TeamDefinitionError(file, null, `not valid JSON: ${(error as Error).message}`);
  }
  const team = parseTeam(raw, file, name, scopes);
  const realDir = await realpath(dir);
  const members: TeamMember[] = [];
  for (const member of team.members) members.push(await loadMember({ file, dir, realDir, member }));
  return {
    id: team.id,
    description: team.description,
    dir,
    file,
    members,
    entry: team.entry,
    persist: team.persist,
    roots: team.roots,
    ...(team.allowance === undefined ? {} : { allowance: team.allowance }),
    ...(team.evict === undefined ? {} : { evict: team.evict }),
    ...(team.resume === undefined ? {} : { resume: team.resume }),
    spaces: team.spaces,
    ...(team.workspace === undefined ? {} : { workspace: team.workspace }),
    ...(team.dataFolder === undefined ? {} : { dataFolder: team.dataFolder }),
    ...(team.notes === undefined ? {} : { notes: team.notes }),
  };
}

/** The launched recipe named `<id>.json`, read from the team's folder and parsed, inside `loadLaunchable`. */
async function readLaunchableRecipe(
  props: { readonly dir: string; readonly realDir: string },
  id: string,
  bad: (rule: string, options?: ErrorOptions) => TeamDefinitionError,
): Promise<{ recipe: ParsedRecipe; recipeFile: string }> {
  const recipeFile = resolve(props.dir, `${id}.json`);
  let real: string;
  try {
    real = await realpath(recipeFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw bad(`no ${id}.json in the team's folder`);
    throw error;
  }
  const inside = relative(props.realDir, real);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    throw bad(`${id}.json resolves to ${real}, outside the team's folder`);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(real, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw bad(`${id}.json is not valid JSON: ${error.message}`, { cause: error });
    throw error;
  }
  try {
    return { recipe: parseRecipe(raw, recipeFile), recipeFile };
  } catch (error) {
    if (error instanceof DefinitionError) throw bad(error.problem, { cause: error });
    throw error;
  }
}

/** A recipe's model as a launched recipe's refusal names it (model-ladder R11): `model "<id>"` or `ladder "<id>"`. */
function modelNamed(recipe: ParsedRecipe): string {
  return recipe.modelLadder === null ? `model "${String(recipe.model)}"` : `ladder "${recipe.modelLadder}"`;
}

/**
 * `loadLaunchable`'s rules on the recipe once read: its id is its file name, it names none of persist, restart,
 * launch, modules, roots or embedding model, it runs on the granting recipe's image and model or model ladder, and its
 * startupTimeoutMs is at most LAUNCHED_STARTUP_MAX_MS.
 */
function checkLaunchable(
  recipe: ParsedRecipe,
  id: string,
  granting: ParsedRecipe,
  bad: (rule: string, options?: ErrorOptions) => TeamDefinitionError,
): void {
  if (recipe.id !== id) throw bad(`its id is "${recipe.id}", not its file name`);
  const named = [
    recipe.persist.length > 0 ? 'persist' : undefined,
    recipe.restart !== undefined ? 'restart' : undefined,
    recipe.launch !== undefined ? 'launch' : undefined,
    recipe.modules.length > 0 ? 'modules' : undefined,
    recipe.roots.length > 0 ? 'roots' : undefined,
    recipe.embeddingModel !== null ? 'embeddingModel' : undefined,
  ].filter((k) => k !== undefined);
  if (named.length > 0)
    throw bad(
      `a launched recipe names none of persist, restart, launch, modules, roots and embeddingModel; it names ${named.join(', ')}`,
    );
  const launchedModel = recipe.modelLadder === null ? `"${String(recipe.model)}"` : modelNamed(recipe);
  if (recipe.image !== granting.image || recipe.model !== granting.model || recipe.modelLadder !== granting.modelLadder)
    throw bad(
      `a launched recipe runs on the granting recipe's image "${granting.image}" and ${modelNamed(granting)}, not "${recipe.image}" and ${launchedModel}`,
    );
  if (recipe.startupTimeoutMs > LAUNCHED_STARTUP_MAX_MS)
    throw bad(
      `a launched recipe's startupTimeoutMs is at most ${String(LAUNCHED_STARTUP_MAX_MS)}, not ${String(recipe.startupTimeoutMs)}`,
    );
}

/**
 * A recipe a member's launch grant names (patterns-phase-3 R29): a channel base name (the launched agent's), the file
 * `<id>.json` in the team's folder, a recipe whose id is its file name, naming no persist, restart, launch, modules,
 * roots or embedding model, on the granting recipe's image and model, with a startupTimeoutMs of at most
 * LAUNCHED_STARTUP_MAX_MS. Anything else fails the team's load, naming the member, the id and the rule.
 */
async function loadLaunchable(props: {
  readonly file: string;
  readonly dir: string;
  readonly realDir: string;
  readonly member: string;
  readonly granting: ParsedRecipe;
  readonly id: string;
}): Promise<LaunchableRecipe> {
  const { file, member, granting, id } = props;
  const bad = (rule: string, options?: ErrorOptions): TeamDefinitionError =>
    new TeamDefinitionError(file, member, `launch names "${id}": ${rule}`, options);
  const notBase = agentBaseNameProblem(id);
  if (notBase !== undefined) throw bad(`it becomes the launched agent's base name, and ${notBase}`);
  const { recipe, recipeFile } = await readLaunchableRecipe(props, id, bad);
  checkLaunchable(recipe, id, granting, bad);
  return { recipe, recipeFile };
}

/** team.json's closed schema (R11), checked without touching the disk. `folder` is the name of the folder it is in. */
/** A member's topics at most (R20). */
const TEAM_MAX_TOPICS = 8;

/** team.json's keys, closed (R11): the four required and the optional ones each plan added. */
const TEAM_KEYS: readonly string[] = [
  'id',
  'description',
  'members',
  'entry',
  'persist',
  'roots',
  'allowance',
  'evict',
  'resume',
  'spaces',
  'workspace',
  'dataFolder',
  'notes',
];

/**
 * team.json parsed and checked. `scopes` are the note scopes the owner's answer offers (docs/plans/archive/team-notes.md R2):
 * a kind declaring another is refused.
 */
export function parseTeam(
  raw: unknown,
  file: string,
  folder: string,
  scopes: readonly NoteScope[] = TEAM_NOTE_SCOPES,
): {
  id: string;
  description: string;
  members: { name: string; recipe: string; topics: string[]; workspace?: WorkspaceMode }[];
  entry: string;
  persist: ChannelAsset[];
  roots: RootSpec[];
  allowance?: Allowance;
  evict?: 'oldest';
  resume?: TeamResume;
  spaces: TeamSpace[];
  workspace?: TeamWorkspace;
  dataFolder?: true;
  notes?: TeamNotes;
} {
  const bad = (rule: string, member: string | null = null): TeamDefinitionError =>
    new TeamDefinitionError(file, member, rule);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw bad('must be a JSON object {"id", "description", "members", "entry"}');
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).find((key) => !TEAM_KEYS.includes(key));
  if (unknown !== undefined) throw bad(`unknown field ${unknown}`);
  for (const key of ['id', 'description', 'members', 'entry']) if (!(key in o)) throw bad(`missing field ${key}`);
  if (o['id'] !== folder) throw bad(`id ${JSON.stringify(o['id'])} must equal its folder's name "${folder}"`);
  if (typeof o['description'] !== 'string' || o['description'].trim() === '')
    throw bad('description must be a non-empty string');
  const workspace = o['workspace'] === undefined ? undefined : teamWorkspace(o['workspace'], bad);
  const list = o['members'];
  if (!Array.isArray(list) || list.length < 1 || list.length > TEAM_MAX_MEMBERS)
    throw bad(`members must be a list of 1 to ${String(TEAM_MAX_MEMBERS)} members`);
  const seen = new Set<string>();
  const members = list.map((m: unknown, i) =>
    parseMember({ raw: m, at: i, seen, workspace: workspace !== undefined, bad }),
  );
  const entry = teamEntry(
    o['entry'],
    members.map((m) => m.name),
    bad,
  );
  const persist = o['persist'] === undefined ? [] : teamPersist(o['persist'], bad);
  const dataFolder = teamDataFolder(o['dataFolder'], bad);
  const allowance = teamAllowance(o['allowance'], bad);
  return {
    id: folder,
    description: o['description'],
    members,
    entry,
    persist,
    roots: o['roots'] === undefined ? [] : parseRoots(o['roots'], (rule) => bad(rule)),
    ...(allowance === undefined ? {} : { allowance }),
    ...teamEvict(o['evict'], allowance, bad),
    ...(o['resume'] === undefined ? {} : { resume: teamResume(o['resume'], { entry, persist }, bad) }),
    spaces:
      o['spaces'] === undefined
        ? []
        : teamSpaces(
            o['spaces'],
            members.map((m) => m.name),
            bad,
          ),
    ...(workspace === undefined ? {} : { workspace }),
    ...dataFolder,
    ...teamNotesField(
      o['notes'],
      members.map((m) => m.name),
      scopes,
      bad,
    ),
  };
}

/** A team's `notes` when given (team-notes R3), as parseTeam spreads it: `{}` when absent. */
function teamNotesField(
  raw: unknown,
  names: readonly string[],
  scopes: readonly NoteScope[],
  bad: (rule: string) => TeamDefinitionError,
): { readonly notes?: TeamNotes } {
  return raw === undefined ? {} : { notes: teamNotes(raw, names, scopes, bad) };
}

/** A kind's three keys (team-notes R3), closed. */
const NOTE_KIND_KEYS = ['kind', 'scope', 'writers'];

/**
 * A team's `notes` (docs/plans/archive/team-notes.md R3): a closed object `{kinds}`, 1 to 16 closed objects `{kind, scope,
 * writers}`, each kind's name matching NOTE_KIND_PATTERN and given once, its scope one of `scopes`, its writers 1 to 20
 * distinct names of the team's members ("everyone" is no member's). Anything else fails the load naming the rule.
 */
function teamNotes(
  raw: unknown,
  names: readonly string[],
  scopes: readonly NoteScope[],
  bad: (rule: string) => TeamDefinitionError,
): TeamNotes {
  const list =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.keys(raw).every((k) => k === 'kinds')
      ? (raw as Record<string, unknown>)['kinds']
      : undefined;
  if (!Array.isArray(list) || list.length < 1 || list.length > NOTE_KINDS_MAX)
    throw bad(`notes.kinds must be a list of 1 to ${String(NOTE_KINDS_MAX)} kinds`);
  const seen = new Set<string>();
  return { kinds: list.map((entry: unknown, i) => noteKind(entry, i, { names, scopes, seen }, bad)) };
}

/** One of a team's note kinds (R3), checked: a closed object `{kind, scope, writers}`. */
function noteKind(
  entry: unknown,
  i: number,
  team: { readonly names: readonly string[]; readonly scopes: readonly NoteScope[]; readonly seen: Set<string> },
  bad: (rule: string) => TeamDefinitionError,
): TeamNoteKind {
  const { names, scopes, seen } = team;
  const at = `notes.kinds[${String(i)}]`;
  if (
    typeof entry !== 'object' ||
    entry === null ||
    Array.isArray(entry) ||
    Object.keys(entry).length !== NOTE_KIND_KEYS.length ||
    !NOTE_KIND_KEYS.every((k) => k in entry)
  )
    throw bad(`${at} must be an object {"kind", "scope", "writers"}`);
  const { kind, scope, writers } = entry as Record<string, unknown>;
  if (typeof kind !== 'string' || !NOTE_KIND_PATTERN.test(kind) || seen.has(kind))
    throw bad(
      `${at}.kind ${JSON.stringify(kind)} must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter, and unique`,
    );
  seen.add(kind);
  if (!(scopes as readonly unknown[]).includes(scope)) {
    // Under the owner's `per-user` answer a server kind is refused, saying why (R2).
    const why = scopes.includes('server') ? '' : ": the owner's answer to team-notes-scope keeps every note per user";
    throw bad(`${at}.scope ${JSON.stringify(scope)} must be one of ${scopes.join(', ')}${why}`);
  }
  return { kind, scope: scope as NoteScope, writers: noteWriters(writers, names, at, bad) };
}

/** A kind's `writers` (R3): 1 to NOTE_WRITERS_MAX distinct names of the team's members. */
function noteWriters(
  raw: unknown,
  names: readonly string[],
  at: string,
  bad: (rule: string) => TeamDefinitionError,
): string[] {
  const rule = (what: unknown): TeamDefinitionError =>
    bad(
      `${at}.writers must name 1 to ${String(NOTE_WRITERS_MAX)} of the team's members: ${JSON.stringify(what)} is not one`,
    );
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > NOTE_WRITERS_MAX) throw rule(raw);
  const seen = new Set<unknown>();
  for (const writer of raw) {
    if (typeof writer !== 'string' || !names.includes(writer) || seen.has(writer)) throw rule(writer);
    seen.add(writer);
  }
  return raw as string[];
}

/**
 * A team's `evict` (image-generation R40): only `"oldest"`, kept; absent, nothing. Refused beside an allowance that
 * sizes the space, under which no returned file is ever dropped (film-crew R32a); an allowance of posts alone, every
 * space figure 0, leaves the space to the eviction (the image team's builds, release 0.2.11's gate, 2026-12-08).
 */
function teamEvict(
  raw: unknown,
  allowance: Allowance | undefined,
  bad: (rule: string) => TeamDefinitionError,
): { readonly evict?: 'oldest' } {
  if (raw === undefined) return {};
  if (raw !== 'oldest') throw bad(`evict must be "oldest" when given, not ${JSON.stringify(raw)}`);
  if (allowance !== undefined && sizesSpace(allowance))
    throw bad(
      'evict and an allowance that sizes the space are refused together: under such an allowance no returned file is dropped',
    );
  return { evict: 'oldest' };
}

/** A team's `dataFolder` (model-training-team R21, Answered 34): only `true`, kept; absent, nothing. */
function teamDataFolder(raw: unknown, bad: (rule: string) => TeamDefinitionError): { readonly dataFolder?: true } {
  if (raw === undefined) return {};
  if (raw !== true) throw bad(`dataFolder must be true when given, not ${JSON.stringify(raw)}`);
  return { dataFolder: true };
}

/** One of `members` (collaborating-agents R11): {name, recipe} and the optional topics and workspace mode (coding-team R8). */
function parseMember(props: {
  readonly raw: unknown;
  readonly at: number;
  readonly seen: Set<string>;
  /** Whether the team declares a workspace, so that every member says its mode. */
  readonly workspace: boolean;
  readonly bad: (rule: string, member?: string | null) => TeamDefinitionError;
}): { name: string; recipe: string; topics: string[]; workspace?: WorkspaceMode } {
  const { raw: m, at: i, seen, bad } = props;
  if (typeof m !== 'object' || m === null || Array.isArray(m))
    throw bad(`members[${String(i)}] must be an object {"name", "recipe"}`);
  const mo = m as Record<string, unknown>;
  const name = typeof mo['name'] === 'string' ? mo['name'] : `members[${String(i)}]`;
  for (const key of Object.keys(mo))
    if (!['name', 'recipe', 'topics', 'workspace'].includes(key)) throw bad(`unknown field ${key}`, name);
  for (const key of ['name', 'recipe']) if (!(key in mo)) throw bad(`missing field ${key}`, name);
  if (typeof mo['name'] !== 'string' || !NAME_PATTERN.test(mo['name']))
    throw bad(`name must match ${String(NAME_PATTERN)}`, name);
  if (name === USER_BASE || name === HARNESS_HANDLE || name === EVERYONE)
    throw bad(`name must not be "${USER_BASE}", "${HARNESS_HANDLE}" or "${EVERYONE}"`, name);
  if (/-\d+$/.test(name)) throw bad('name must not end in -<digits>: the channel adds the number', name);
  if (seen.has(name)) throw bad('name is used by two members', name);
  seen.add(name);
  const recipe = mo['recipe'];
  if (
    typeof recipe !== 'string' ||
    isAbsolute(recipe) ||
    !recipe.endsWith('.json') ||
    recipe.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw bad("recipe must be a relative path to a .json recipe file inside the team's folder", name);
  }
  const mode = memberWorkspace(mo['workspace'], props.workspace, (rule) => bad(rule, name));
  return {
    name,
    recipe,
    topics: mo['topics'] === undefined ? [] : memberTopics(mo['topics'], (rule) => bad(rule, name)),
    ...(mode === undefined ? {} : { workspace: mode }),
  };
}

/** A team's `workspace` (docs/plans/archive/coding-team.md R8): exactly `{"path": "/repo"}`; a host path is never one. */
function teamWorkspace(raw: unknown, bad: (rule: string) => TeamDefinitionError): TeamWorkspace {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    Array.isArray(raw) ||
    Object.keys(raw).length !== 1 ||
    (raw as Record<string, unknown>)['path'] !== '/repo'
  )
    throw bad(
      'workspace must be {"path": "/repo"}: the workspace is a docker volume inside asha\'s VM, never a host path (docs/plans/archive/coding-team.md R8)',
    );
  return { path: '/repo' };
}

/**
 * A member's `workspace` (coding-team R8): "read-write" or "read-only", required on every member of a team that
 * declares a workspace and refused on a member of any other; undefined there.
 */
function memberWorkspace(
  raw: unknown,
  declared: boolean,
  bad: (rule: string) => TeamDefinitionError,
): WorkspaceMode | undefined {
  if (!declared) {
    if (raw !== undefined)
      throw bad('workspace is given, but the team declares none (docs/plans/archive/coding-team.md R8)');
    return undefined;
  }
  if (raw === undefined)
    throw bad(
      'missing field workspace: the team declares a workspace, so each member says "read-write" or "read-only" (docs/plans/archive/coding-team.md R8)',
    );
  if (raw !== 'read-write' && raw !== 'read-only')
    throw bad('workspace must be "read-write" or "read-only" (docs/plans/archive/coding-team.md R8)');
  return raw;
}

/**
 * A team's `spaces` (docs/plans/archive/model-training-team.md R29): 1 to 4 closed objects {name, members, bytes, entries}, the
 * name matching SPACE_NAME and none twice, 1 to 8 of the team's member names none twice, and bytes and entries whole
 * numbers from 1 to SPACE_MAX_BOUND. Anything else fails the load naming the field.
 */
function teamSpaces(raw: unknown, names: readonly string[], bad: (rule: string) => TeamDefinitionError): TeamSpace[] {
  const shape = '{"name", "members", "bytes", "entries"}';
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > TEAM_MAX_SPACES)
    throw bad(`spaces must be a list of 1 to ${String(TEAM_MAX_SPACES)} objects ${shape}`);
  const seen = new Set<string>();
  return raw.map((space: unknown, i) => {
    const at = `spaces[${String(i)}]`;
    if (typeof space !== 'object' || space === null || Array.isArray(space))
      throw bad(`${at} must be an object ${shape}`);
    const o = space as Record<string, unknown>;
    for (const key of Object.keys(o))
      if (!['name', 'members', 'bytes', 'entries'].includes(key)) throw bad(`${at}: unknown field ${key}`);
    for (const key of ['name', 'members', 'bytes', 'entries'])
      if (!(key in o)) throw bad(`${at}: missing field ${key}`);
    const { name, members, bytes, entries } = o;
    if (typeof name !== 'string' || !SPACE_NAME.test(name)) throw bad(`${at}.name must match ${String(SPACE_NAME)}`);
    if (seen.has(name)) throw bad(`${at}.name "${name}" is used by two spaces`);
    seen.add(name);
    return {
      name,
      members: spaceMembers(members, names, at, bad),
      bytes: spaceBound(bytes, `${at}.bytes`, bad),
      entries: spaceBound(entries, `${at}.entries`, bad),
    };
  });
}

/** A space's `members` (R29): 1 to SPACE_MAX_MEMBERS names of the team's members, none twice. */
function spaceMembers(
  raw: unknown,
  names: readonly string[],
  at: string,
  bad: (rule: string) => TeamDefinitionError,
): string[] {
  if (
    !Array.isArray(raw) ||
    raw.length < 1 ||
    raw.length > SPACE_MAX_MEMBERS ||
    raw.some((m) => typeof m !== 'string') ||
    new Set(raw).size !== raw.length
  )
    throw bad(
      `${at}.members must be a list of 1 to ${String(SPACE_MAX_MEMBERS)} of the team's member names, none twice`,
    );
  const members = raw as string[];
  const stranger = members.find((m) => !names.includes(m));
  if (stranger !== undefined) throw bad(`${at}.members names "${stranger}", who is not a member of the team`);
  return members;
}

/** A space's `bytes` or `entries` (R29): a whole number from 1 to SPACE_MAX_BOUND. */
function spaceBound(raw: unknown, field: string, bad: (rule: string) => TeamDefinitionError): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > SPACE_MAX_BOUND)
    throw bad(`${field} must be a whole number from 1 to ${String(SPACE_MAX_BOUND)}`);
  return raw;
}

/**
 * A team's `resume` (docs/plans/archive/film-crew.md R29a): a closed object `{member, text}`, `member` the team's entry — a
 * member, never "everyone" — and `text` 1 to 200 characters; refused unless the team persists its files, since the
 * record a relaunch resumes from is kept with them.
 */
function teamResume(
  raw: unknown,
  team: { readonly entry: string; readonly persist: readonly ChannelAsset[] },
  bad: (rule: string) => TeamDefinitionError,
): TeamResume {
  const shape = `resume must be an object {"member", "text"}, text of 1 to ${String(RESUME_TEXT_MAX)} characters`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad(shape);
  const o = raw as Record<string, unknown>;
  const { member, text } = o;
  if (Object.keys(o).some((key) => key !== 'member' && key !== 'text') || typeof member !== 'string') throw bad(shape);
  if (typeof text !== 'string' || text.length < 1 || text.length > RESUME_TEXT_MAX) throw bad(shape);
  if (!team.persist.includes('files'))
    throw bad('resume needs persist to name "files": the record a relaunch resumes from is kept with the saved files');
  if (team.entry === EVERYONE)
    throw bad(`resume needs the team's entry to be one member, not "${EVERYONE}": that member is the one resumed`);
  if (member !== team.entry)
    throw bad(`resume.member must be the team's entry member, "${team.entry}", not ${JSON.stringify(member)}`);
  return { member, text };
}

/** A team's `allowance` (docs/plans/archive/film-crew.md R32): `{base, units}` as allowanceProblem rules it, or the load fails naming the figure. */
function teamAllowance(raw: unknown, bad: (rule: string) => TeamDefinitionError): Allowance | undefined {
  if (raw === undefined) return undefined;
  const problem = allowanceProblem(raw);
  if (problem !== undefined) throw bad(problem);
  return raw as Allowance;
}

/**
 * A team's `entry` (docs/plans/archive/team-default-recipient.md R1): the name of one of its members, or EVERYONE. Anything else
 * fails the load, naming the members it could have named.
 */
function teamEntry(raw: unknown, names: readonly string[], bad: (rule: string) => TeamDefinitionError): string {
  if (typeof raw === 'string' && (raw === EVERYONE || names.includes(raw))) return raw;
  const choices = [...names, EVERYONE].map((n) => `"${n}"`).join(', ');
  throw bad(`entry must name one of its members or "${EVERYONE}" (${choices}), not ${JSON.stringify(raw)}`);
}

/** A member's `topics` (patterns-phase-3 R20): 1 to TEAM_MAX_TOPICS distinct names, each matching NAME_PATTERN. */
function memberTopics(raw: unknown, bad: (rule: string) => TeamDefinitionError): string[] {
  const rule = `topics must be a list of 1 to ${String(TEAM_MAX_TOPICS)} distinct topic names, each matching ${String(NAME_PATTERN)}`;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > TEAM_MAX_TOPICS) throw bad(rule);
  for (const [i, topic] of raw.entries()) {
    if (typeof topic !== 'string' || !NAME_PATTERN.test(topic)) throw bad(rule);
    if (raw.indexOf(topic) !== i) throw bad(`${rule}: "${topic}" is named twice`);
  }
  return raw as string[];
}

/**
 * A team's `persist` (R1): "board" (the blackboard) and "files" (the channel file space, docs/plans/archive/agent-files.md
 * R15), each at most once.
 */
function teamPersist(raw: unknown, bad: (rule: string) => TeamDefinitionError): ChannelAsset[] {
  const allowed = 'it names "board" and "files"';
  if (!Array.isArray(raw)) throw bad('persist must be a list naming "board" and "files"');
  const seen: ChannelAsset[] = [];
  for (const value of raw) {
    if (!(CHANNEL_ASSETS as readonly unknown[]).includes(value))
      throw bad(`persist names ${JSON.stringify(value)}, which a team cannot persist: ${allowed}`);
    if (seen.includes(value as ChannelAsset)) throw bad(`persist names ${JSON.stringify(value)} twice`);
    seen.push(value as ChannelAsset);
  }
  return seen;
}
