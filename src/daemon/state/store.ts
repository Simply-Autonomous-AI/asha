// Where saved state lives and how it is written (docs/plans/archive/agent-persistence.md R2, R4, R5, R6, R11): under
// ASHA_HOME/state/, `agents/<channel>/<team or ->/<name>/` for an agent and `channels/<channel>/` for a channel,
// directories 0700 and files 0600, never in a git tree. Each identity holds `current.json`, the pointer, naming its
// promoted generation `gen-<n>/`, which holds one file per asset: a normalised tar for /memory and /workspace, JSON
// for the board, and for a channel that persists its files `files.tar` beside `files-table.json` (agent-files R15).
// A checkpoint writes `gen-<n+1>/` beside it — created exclusively, every file written and fsynced,
// the directory fsynced — then replaces `current.json` (write, fsync, rename) and fsyncs the identity directory, and
// only then deletes the previous generation (PRINCIPLES §13: a unique name, promoted on success). A crash at any
// point leaves the previous pointer and its generation intact; the next start removes what a crash left behind.
//
// A channel under an allowance saves its files in increments instead (docs/plans/archive/film-crew.md R34): each generation
// holds `files-delta.tar`, the files copied by its checkpoint, and `files-index.json`, every saved path with the
// generation that holds its bytes; `files-returned.json` and the space's bounds are saved beside the file table. Its
// pointer names every generation the index refers to, and one stays until no promoted index does.
//
// A team's spaces private to some members (docs/plans/archive/model-training-team.md R29) are saved with the channel's files,
// each beside them in the same generation: `space.<name>.tar` when the files are saved whole, and in increments
// `space.<name>.index.json` with `space.<name>.delta.tar`, as the channel's own. A space name holds no `.`, so no
// two of these names meet. The pointer's `spaces` records each, and keeps every generation a space's index refers to.

import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';

import { channelBoundsProblem, type ChannelBounds } from '../../shared/allowance.js';
import { present } from '../../shared/assert-present.js';
import { SPACE_MAX_BYTES, SPACE_MAX_ENTRIES } from '../../shared/files.js';
import { byCodeUnit } from '../../shared/order.js';
import {
  NAME_PATTERN,
  type AgentAsset,
  type ChannelAsset,
  type StateAsset,
  type StateListResponse,
  type StatePending,
  type StateRemoved,
  type StateSelector,
} from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import type { NotesRemoved, TeamNotesStore } from '../notes/index.js';
import { ReplacedNotSynced } from '../private-file/index.js';
import type { TranscriptArchive } from '../transcripts/index.js';
import type { ByteRange, StateFile, StateFs } from './fs.js';
import { PendingRecord, PendingRecordInvalid } from './pending.js';
import { TAR_BLOCK, TarNormaliser, padOf, tarEntryHeader, type NormaliseFailure, type NormaliseResult } from './tar.js';

/** A persisted agent: its channel, its team (null for a recipe launched alone, stored as `-`) and its name (R2). */
export interface AgentIdentity {
  readonly channel: string;
  readonly team: string | null;
  readonly name: string;
}

/** How an identity is written in logs, listings and messages: `<channel>/<team or ->/<name>`. */
export function identityKey(id: AgentIdentity): string {
  return `${id.channel}/${id.team ?? '-'}/${id.name}`;
}

/** The team-id rule (collaborating-agents R11, teams.ts TEAM_ID): what a `team=` selector must match (R5). */
const TEAM_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** ASHA_HOME/state is inside a git tree: nothing is read or written there (R2). */
export class StateInsideGitTree extends Error {
  constructor(readonly dir: string) {
    super(
      `${dir} is inside a git tree (a .git at or above it): saved state is never kept in one (docs/plans/archive/agent-persistence.md R2); set ASHA_HOME outside it`,
    );
    this.name = 'StateInsideGitTree';
  }
}

/** Something in ASHA_HOME/state is not what the store writes: a link, a special file, a malformed pointer (R11). */
export class StateStoreCorrupt extends Error {
  constructor(
    readonly path: string,
    detail: string,
  ) {
    super(`saved state is corrupt: ${path}: ${detail}; remove it with asha --reset-state`);
    this.name = 'StateStoreCorrupt';
  }
}

/**
 * A promotion whose pointer was renamed into place but whose identity directory's fsync then failed (R4) — the sync
 * replaceFile makes after its rename (ReplacedNotSynced, R2-DESIGN-040) or the store's own after it: the pointer
 * names the new generation, so neither generation is removed — discard() removes nothing — and the next start
 * removes the one the pointer does not name. Only the rename's durability is in doubt.
 */
class PromotionUnsynced extends Error {
  constructor(
    readonly identityDir: string,
    readonly generation: number,
    options: { readonly cause: unknown },
  ) {
    super(
      `${join(identityDir, 'current.json')} now names generation ${generation.toString()}, but syncing ${identityDir} failed: ${options.cause instanceof Error ? options.cause.message : String(options.cause)}; both generations are kept, and the next start removes the one it does not name`,
      options,
    );
    this.name = 'PromotionUnsynced';
  }
}

/** What a stored asset is: its bytes on disk, its regular files (a board's entries), and the sha256 of the file. */
export interface AssetRecord {
  readonly bytes: number;
  readonly files: number;
  readonly sha256: string;
}

/** An agent's `current.json` (R4). */
export interface AgentPointer {
  readonly kind: 'agent';
  readonly generation: number;
  readonly savedAt: string;
  readonly recipe: string;
  /** The recipe's image: the folder images/<name>/, never its tag (R12). */
  readonly image: string;
  /** The image's `asha.source` label. */
  readonly source: string;
  /** The image's `asha.state-schema` label, or `none` (R12). */
  readonly schema: string;
  readonly assets: Partial<Record<AgentAsset, AssetRecord>>;
  /** The acknowledged delivery this checkpoint follows; null for a stop's checkpoint with none in flight (R9 (b)). */
  readonly lastDelivery: string | null;
  /** Its handle when the checkpoint was written: the next launch's `resumed.previousHandle` (R8). */
  readonly handle: string;
  /**
   * The model ladder its recipe named and the rung its launch chose (docs/plans/archive/model-ladder.md R8): the next launch
   * takes that rung in place of a new choice. Absent for a recipe that names a model.
   */
  readonly ladder?: { readonly id: string; readonly model: string };
}

/** A channel's `current.json` (R4, R7, R14). */
export interface ChannelPointer {
  readonly kind: 'channel';
  readonly generation: number;
  readonly savedAt: string;
  /** The team whose `persist` names the channel's assets. */
  readonly team: string;
  readonly assets: Partial<Record<ChannelAsset, AssetRecord>>;
  readonly lastDelivery: null;
  /** Set once a checkpoint was written while an agent that keeps memory was online on the channel, until reset (R7). */
  readonly memoryTainted: boolean;
  /** The file table saved beside `files` (docs/plans/archive/agent-files.md R15): `files-table.json`, present with `files` only. */
  readonly filesTable?: AssetRecord;
  /**
   * Present when the files are saved in increments (docs/plans/archive/film-crew.md R34): `assets.files` is then the record of
   * `files-index.json`, and this names every generation whose `files-delta.tar` that index refers to — each is kept
   * while the pointer names it — with the saved files' bytes together and the space's saved entries bound, which the
   * restore's waits are sized from.
   */
  readonly filesIncrements?: SavedIncrements;
  /** The returned files saved beside the index (R32a, R34): `files-returned.json`, present with `filesIncrements` only. */
  readonly filesReturned?: AssetRecord;
  /** The files a stop's final checkpoint left unsaved (R34 item 3): `files-left.json`, present only when it left any. */
  readonly filesLeft?: AssetRecord;
  /**
   * The team's spaces saved with the files (model-training-team R29), by name; present with `files` only, and only
   * when a space is saved. Each is saved as the files are: whole, or in increments when `filesIncrements` is present.
   */
  readonly spaces?: Readonly<Record<string, SavedSpace>>;
}

/** A team space as saved with its channel's files (model-training-team R29). */
export interface SavedSpace {
  /** The record of `space.<name>.tar`, or in increments of `space.<name>.index.json`. */
  readonly files: AssetRecord;
  /** In increments (film-crew R34, as the channel's files): the generations its index refers to, its bytes and entries bound. */
  readonly increments?: SavedIncrements;
}

/** What a channel pointer says of files saved in increments (R34). */
export interface SavedIncrements {
  /** Every generation the promoted index refers to, ascending. */
  readonly generations: readonly number[];
  /** The bytes of every saved regular file together: what a restore copies in. */
  readonly bytes: number;
  /** The space's entries bound as saved (R32): a restored space's lock waits follow it. */
  readonly entries: number;
}

/** One entry of a saved space's index (R34): a folder, remade at a restore, or a file and where its bytes are. */
export type SavedIndexEntry =
  | { readonly path: string; readonly kind: 'dir'; readonly mtimeMs: number }
  | {
      readonly path: string;
      readonly kind: 'file';
      /** The generation whose `files-delta.tar` holds its bytes, and where they begin in it. */
      readonly generation: number;
      readonly offset: number;
      readonly size: number;
      /** The listing's value, at its full precision: what the next listing is compared with. */
      readonly mtimeMs: number;
      readonly sha256: string;
    };

/** A returned file as saved with its space (R32a): its record, and where it lies in the space. */
export interface SavedReturnedFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly conversation: string;
  /** Its upload's folder, for an attachment returned; absent for a file at the space's root. */
  readonly folder?: string;
}

/** `files-index.json` (R34): the space's bounds as saved (R32), and every saved path, in code-unit order. */
export interface SavedFilesIndex {
  readonly bounds: ChannelBounds;
  readonly entries: readonly SavedIndexEntry[];
}

/** One record of a persisted channel's file table (agent-files R6, R15): exactly these five fields. */
export interface SavedFileRecord {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly user: string;
  readonly time: string;
}

/** The file the file table is saved in, beside `files.tar` (agent-files R15). */
const FILES_TABLE_FILE = 'files-table.json';
/** The files a channel under an allowance saves in each generation (film-crew R34). */
const FILES_INDEX_FILE = 'files-index.json';
const FILES_DELTA_FILE = 'files-delta.tar';
const FILES_RETURNED_FILE = 'files-returned.json';
const FILES_LEFT_FILE = 'files-left.json';
/** A channel's resume record, in its identity directory beside `current.json` (film-crew R29a). */
const RESUME_FILE = 'resume.json';
/** A channel's deleted returned files, beside `current.json` (docs/plans/archive/files-delete-rename.md R17). */
const FILES_DELETED_FILE = 'files-deleted.json';

/**
 * A returned file deleted while its channel's saved state held it (docs/plans/archive/files-delete-rename.md R17): every id of
 * it that went, its place below `/channel`, the deleted record's size and sha256, and when (ISO 8601).
 */
export interface FilesDeletedEntry {
  readonly ids: readonly string[];
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly at: string;
}

/**
 * R17's last sentence: the entries the returned files still hold one id of; an entry none of whose ids is held is
 * never applied again, since a new file of its name is not the one deleted.
 */
export function filesDeletedHeld(
  entries: readonly FilesDeletedEntry[],
  returned: readonly SavedReturnedFile[],
): FilesDeletedEntry[] {
  const held = new Set(returned.map((r) => r.id));
  return entries.filter((entry) => entry.ids.some((id) => held.has(id)));
}
/** A team space's files in a generation (model-training-team R29): its whole tar, or its index and delta. */
const spaceTarFile = (name: string): string => `space.${name}.tar`;
const spaceIndexFile = (name: string): string => `space.${name}.index.json`;
const spaceDeltaFile = (name: string): string => `space.${name}.delta.tar`;
/** A space's name as team.json allows it (definitions/teams.ts SPACE_NAME): a saved one is read only so named. */
const SAVED_SPACE_NAME = /^[a-z][a-z0-9-]{0,15}$/;

/**
 * A channel's resume record (docs/plans/archive/film-crew.md R29a), written by the daemon alone, on its entry member's call:
 * whether a relaunch resumes it, and the user, the conversation and the message it was working for, with the time.
 */
export interface ResumeRecord {
  readonly resume: boolean;
  readonly user: string;
  readonly conversation: string;
  readonly message: string;
  /** ISO 8601. */
  readonly at: string;
}

/** A `current.json`: an agent's or a channel's, told apart by `kind`. */
export type Pointer = AgentPointer | ChannelPointer;

/** The stored file of an asset. */
function assetFile(asset: AgentAsset | ChannelAsset): string {
  return asset === 'board' ? 'board.json' : `${asset}.tar`;
}

/** What StateStore is built with: its directory (ASHA_HOME/state), filesystem, logger, clock and git-tree check. */
export interface StateStoreProps {
  readonly dir: string;
  readonly fs: StateFs;
  readonly logger: Logger;
  readonly clock: () => Date;
  /** `insideGitTree` of src/shared/paths.ts, injected so a test can count its calls (A2). */
  readonly insideGitTree: (path: string) => Promise<boolean>;
  /**
   * The channels' transcripts (docs/plans/archive/inspectable-logs.md R6): listed and reset as each channel's `transcript`
   * asset. Absent: none is listed or removed (a store made without a home's logs, in a unit test).
   */
  readonly transcripts?: TranscriptArchive;
  /**
   * The teams' notes (docs/plans/archive/team-notes.md R15): listed and reset with the rest, `kind: 'team'`. Absent: none is
   * listed or removed (a store made in a unit test without them).
   */
  readonly notes?: Pick<TeamNotesStore, 'list' | 'remove'>;
}

/** A removed notes file as a reset reports it (team-notes R15). */
function notesRemoved(r: NotesRemoved): StateRemoved {
  return { kind: 'team', identity: r.identity, asset: 'notes', bytes: r.bytes };
}

/** What of the teams' notes a reset's selector names (team-notes R15): all, a channel's users, or none for `name=`. */
function notesNamed(selector: StateSelector): { readonly all: true } | { readonly channel: string } | undefined {
  if ('all' in selector) return { all: true };
  return selector.name === undefined ? { channel: selector.channel } : undefined;
}

/** The bounds of one asset (R6): its regular files, their bytes together, and its entries (the root excluded). */
export interface AssetBounds {
  /** Most regular files. */
  readonly maxFiles: number;
  /** Most bytes the regular files hold together. */
  readonly maxBytes: number;
  /** Most entries, every directory and file counted but the root (R6: entries counted as they stream). */
  readonly maxEntries: number;
}

/**
 * R6: /workspace as agent-tools R9 bounds it, /memory about four users at the memory image's caps; each holds at
 * most twice its files in entries, room for every file in a directory of its own (R1-SECURITY-003).
 */
export const ASSET_BOUNDS: Readonly<Record<AgentAsset, AssetBounds>> = {
  workspace: { maxFiles: 256, maxBytes: 16 * 1024 * 1024, maxEntries: 512 },
  memory: { maxFiles: 4096, maxBytes: 64 * 1024 * 1024, maxEntries: 8192 },
};

/**
 * A channel's file space as saved (agent-files R11, R15; agent-persistence R6), bounded as the space is: 1,000
 * entries, every file and directory counted, and 256,000,000 bytes.
 */
export const FILES_BOUNDS: AssetBounds = {
  maxFiles: SPACE_MAX_ENTRIES,
  maxBytes: SPACE_MAX_BYTES,
  maxEntries: SPACE_MAX_ENTRIES,
};

/**
 * The store of saved state under ASHA_HOME/state (R2, R4, R5, R11): each identity's pointer and promoted generation,
 * checkpoints written and promoted as the file header says, listing, reset and the start's clean-up.
 */
export class StateStore {
  /** The git-tree check's answer, once asked in this run (R2): asked before the first read or write. */
  private checked: Promise<boolean> | undefined;
  /**
   * What each channel's promoted pointer says of its files saved in increments (docs/plans/archive/film-crew.md R34), by its
   * identity directory, as last read or promoted in this run: the start's clean-up reads every pointer before any
   * agent launches, so a launch's waits are sized from it with no read of their own.
   */
  private readonly increments = new Map<string, SavedIncrements>();
  /** Each channel's last change of its deleted returned files (R17): the next waits for it. */
  private readonly deletedChains = new Map<string, Promise<void>>();

  constructor(private readonly props: StateStoreProps) {}

  /** The store's directory, ASHA_HOME/state. */
  get dir(): string {
    return this.props.dir;
  }

  /** An agent's identity directory, `agents/<channel>/<team or ->/<name>/` (R2). */
  agentDir(id: AgentIdentity): string {
    return join(this.props.dir, 'agents', id.channel, id.team ?? '-', id.name);
  }

  /** A channel's identity directory, `channels/<channel>/` (R2). */
  channelDir(channel: string): string {
    return join(this.props.dir, 'channels', channel);
  }

  /**
   * The channels with an identity directory under `channels/` (R2), in code-unit order: each may hold a promoted
   * pointer. A name that is not a channel's, or an entry that is not a directory, is not one (`list` names them).
   */
  async savedChannels(): Promise<string[]> {
    await this.guard();
    const entries = (await this.props.fs.list(join(this.props.dir, 'channels'))) ?? [];
    return entries
      .filter((e) => e.kind === 'directory' && NAME_PATTERN.test(e.name))
      .map((e) => e.name)
      .sort(byCodeUnit);
  }

  /** Refuses every operation, with StateInsideGitTree, when ASHA_HOME/state is in a git tree (R2). Asked once a run. */
  async guard(): Promise<void> {
    this.checked ??= this.props.insideGitTree(this.props.dir);
    if (await this.checked) throw new StateInsideGitTree(this.props.dir);
  }

  /** Whether ASHA_HOME/state exists: the daemon's start applies the git-tree check only then (R2). */
  async exists(): Promise<boolean> {
    return (await this.props.fs.list(this.props.dir)) !== undefined;
  }

  /**
   * An agent's pointer, after the git-tree guard (R2): undefined when nothing is saved; a malformed one, or a
   * channel's in its place, is StateStoreCorrupt.
   */
  async readAgentPointer(id: AgentIdentity): Promise<AgentPointer | undefined> {
    await this.guard();
    const pointer = await this.readPointer(this.agentDir(id));
    if (pointer !== undefined && pointer.kind !== 'agent')
      throw new StateStoreCorrupt(join(this.agentDir(id), 'current.json'), 'not an agent pointer');
    return pointer;
  }

  /**
   * A channel's pointer, after the git-tree guard (R2): undefined when nothing is saved; a malformed one, or an
   * agent's in its place, is StateStoreCorrupt.
   */
  async readChannelPointer(channel: string): Promise<ChannelPointer | undefined> {
    await this.guard();
    const pointer = await this.readPointer(this.channelDir(channel));
    if (pointer !== undefined && pointer.kind !== 'channel')
      throw new StateStoreCorrupt(join(this.channelDir(channel), 'current.json'), 'not a channel pointer');
    return pointer;
  }

  /**
   * What the channel's promoted pointer says of its files saved in increments (film-crew R34), as this run last read or
   * promoted it: undefined when its files are not saved so, or nothing of it has been read yet. No I/O.
   */
  knownIncrements(channel: string): SavedIncrements | undefined {
    return this.increments.get(this.channelDir(channel));
  }

  /** Keeps what a pointer just read or promoted says of its increments (helper of {@link knownIncrements}). */
  private remember(dir: string, pointer: Pointer | undefined): void {
    const increments = pointer?.kind === 'channel' ? pointer.filesIncrements : undefined;
    if (increments === undefined) this.increments.delete(dir);
    else this.increments.set(dir, increments);
  }

  /**
   * The path of an asset of the promoted generation. A channel's files saved in increments (film-crew R34) are their
   * index, `files-index.json`: the bytes are in the generations it names ({@link deltaPath}).
   */
  assetPath(dir: string, pointer: Pointer, asset: AgentAsset | ChannelAsset): string {
    const incremental = asset === 'files' && pointer.kind === 'channel' && pointer.filesIncrements !== undefined;
    return join(dir, `gen-${pointer.generation.toString()}`, incremental ? FILES_INDEX_FILE : assetFile(asset));
  }

  /**
   * A generation's `files-delta.tar` (R34): the files its checkpoint copied; with `space`, that team space's
   * `space.<name>.delta.tar` (model-training-team R29).
   */
  deltaPath(dir: string, generation: number, space?: string): string {
    return join(dir, `gen-${generation.toString()}`, space === undefined ? FILES_DELTA_FILE : spaceDeltaFile(space));
  }

  /**
   * A saved team space's file in the promoted generation (model-training-team R29): `space.<name>.tar` saved whole, or
   * its index `space.<name>.index.json` in increments. Thrown for a space the pointer does not save.
   */
  spacePath(dir: string, pointer: ChannelPointer, name: string): string {
    const saved = pointer.spaces?.[name];
    if (saved === undefined) throw new Error(`spacePath: channel pointer saves no space ${name}`);
    const file = saved.increments === undefined ? spaceTarFile(name) : spaceIndexFile(name);
    return join(dir, `gen-${pointer.generation.toString()}`, file);
  }

  /**
   * A saved team space's index (R29, in increments as film-crew R34 has it); undefined for a space saved whole. Not
   * an index, or one naming a generation the space's record does not keep, is StateStoreCorrupt.
   */
  async readSpaceIndex(dir: string, pointer: ChannelPointer, name: string): Promise<SavedFilesIndex | undefined> {
    const saved = pointer.spaces?.[name];
    if (saved === undefined) throw new Error(`readSpaceIndex: channel pointer saves no space ${name}`);
    if (saved.increments === undefined) return undefined;
    const [path, parsed] = await this.readGenerationJson(dir, pointer, spaceIndexFile(name));
    const problem = filesIndexProblem(parsed, new Set(saved.increments.generations));
    if (problem !== undefined) throw new StateStoreCorrupt(path, `not a files index: ${problem}`);
    return parsed as SavedFilesIndex;
  }

  /** An asset of the promoted generation, whole (the board; an erase's unchanged /workspace). */
  async readAsset(dir: string, pointer: Pointer, asset: AgentAsset | ChannelAsset): Promise<Buffer> {
    const path = this.assetPath(dir, pointer, asset);
    const bytes = await this.props.fs.readFile(path);
    if (bytes === undefined)
      throw new StateStoreCorrupt(
        path,
        `the pointer names it (generation ${pointer.generation.toString()}) and it is missing`,
      );
    return bytes;
  }

  /** A stored file's size. */
  fileSize(path: string): Promise<number> {
    return this.props.fs.size(path);
  }

  /** A stored file's bytes in chunks as they are read — those of `range`, or the whole file (StateFs.stream). */
  stream(path: string, range?: ByteRange): AsyncIterable<Uint8Array> {
    return this.props.fs.stream(path, range);
  }

  /**
   * Checks an identity's directory before a restore reads it: every entry a directory or a regular file, walked with
   * lstat (R11); a link or special file is StateStoreCorrupt. Then each stored asset's sha256 against the pointer (R3).
   */
  async verify(dir: string, pointer: Pointer): Promise<void> {
    await this.walk(dir);
    const stored: [string, AssetRecord][] = (
      Object.entries(pointer.assets) as [AgentAsset | ChannelAsset, AssetRecord][]
    ).map(([asset, record]) => [this.assetPath(dir, pointer, asset), record]);
    if (pointer.kind === 'channel') stored.push(...this.besideFiles(dir, pointer));
    for (const [path, record] of stored) {
      const bytes = await this.props.fs.readFile(path);
      if (bytes === undefined)
        throw new StateStoreCorrupt(
          path,
          `the pointer names it (generation ${pointer.generation.toString()}) and it is missing`,
        );
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== record.sha256)
        throw new StateStoreCorrupt(path, `its sha256 ${sha256} is not the ${record.sha256} its pointer records`);
    }
    // Each kept generation's delta is there (R34): found here, before a restore starts, never part-way through one.
    // Its files' bytes are checked against the index as each is streamed.
    if (pointer.kind === 'channel') await this.deltasThere(dir, pointer);
  }

  /** The files a channel pointer records beside its assets, with their records: its file table, ledgers and team spaces. */
  private besideFiles(dir: string, pointer: ChannelPointer): [string, AssetRecord][] {
    const gen = join(dir, `gen-${pointer.generation.toString()}`);
    const stored: [string, AssetRecord][] = [];
    if (pointer.filesTable !== undefined) stored.push([join(gen, FILES_TABLE_FILE), pointer.filesTable]);
    if (pointer.filesReturned !== undefined) stored.push([join(gen, FILES_RETURNED_FILE), pointer.filesReturned]);
    if (pointer.filesLeft !== undefined) stored.push([join(gen, FILES_LEFT_FILE), pointer.filesLeft]);
    // Each team space saved with the files (model-training-team R29): its tar, or its index.
    for (const [name, saved] of Object.entries(pointer.spaces ?? {}))
      stored.push([this.spacePath(dir, pointer, name), saved.files]);
    return stored;
  }

  /** Each delta a channel pointer keeps is there (R34), the channel's and every team space's (R29): else StateStoreCorrupt. */
  private async deltasThere(dir: string, pointer: ChannelPointer): Promise<void> {
    for (const generation of pointer.filesIncrements?.generations ?? []) await this.deltaBytes(dir, generation);
    for (const [name, saved] of Object.entries(pointer.spaces ?? {}))
      for (const generation of saved.increments?.generations ?? []) await this.deltaBytes(dir, generation, name);
  }

  /** A channel's saved file table (agent-files R15): exactly five fields a record, else StateStoreCorrupt. */
  async readFilesTable(dir: string, pointer: ChannelPointer): Promise<SavedFileRecord[]> {
    if (pointer.filesTable === undefined) return [];
    const path = join(dir, `gen-${pointer.generation.toString()}`, FILES_TABLE_FILE);
    const raw = await this.props.fs.readFile(path);
    if (raw === undefined)
      throw new StateStoreCorrupt(
        path,
        `the pointer names it (generation ${pointer.generation.toString()}) and it is missing`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      throw new StateStoreCorrupt(path, `not JSON (${(error as Error).name})`);
    }
    const record = (r: unknown): r is SavedFileRecord => {
      const o = r as Record<string, unknown> | null;
      return (
        typeof o === 'object' &&
        o !== null &&
        Object.keys(o).sort(byCodeUnit).join() === 'path,sha256,size,time,user' &&
        typeof o['path'] === 'string' &&
        typeof o['size'] === 'number' &&
        typeof o['sha256'] === 'string' &&
        typeof o['user'] === 'string' &&
        typeof o['time'] === 'string'
      );
    };
    if (!Array.isArray(parsed) || !parsed.every(record))
      throw new StateStoreCorrupt(path, 'not a file table: expected [{path, size, sha256, user, time}]');
    return parsed;
  }

  /**
   * A stored JSON file of the channel's promoted generation, parsed, with its path and its bytes' sha256 (helper of the
   * readers below): missing, or not JSON, is StateStoreCorrupt.
   */
  private async readGenerationJson(
    dir: string,
    pointer: ChannelPointer,
    name: string,
  ): Promise<[string, unknown, string]> {
    const path = join(dir, `gen-${pointer.generation.toString()}`, name);
    const raw = await this.props.fs.readFile(path);
    if (raw === undefined)
      throw new StateStoreCorrupt(
        path,
        `the pointer names it (generation ${pointer.generation.toString()}) and it is missing`,
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      throw new StateStoreCorrupt(path, `not JSON (${(error as Error).name})`);
    }
    return [path, parsed, createHash('sha256').update(raw).digest('hex')];
  }

  /**
   * A channel's saved index (docs/plans/archive/film-crew.md R34): the space's bounds and every saved path; undefined when its
   * files are not saved in increments. A file that is not an index, or that names a generation its pointer does not
   * keep, is StateStoreCorrupt.
   */
  async readFilesIndex(dir: string, pointer: ChannelPointer): Promise<SavedFilesIndex | undefined> {
    if (pointer.filesIncrements === undefined) return undefined;
    const [path, parsed] = await this.readGenerationJson(dir, pointer, FILES_INDEX_FILE);
    const problem = filesIndexProblem(parsed, new Set(pointer.filesIncrements.generations));
    if (problem !== undefined) throw new StateStoreCorrupt(path, `not a files index: ${problem}`);
    return parsed as SavedFilesIndex;
  }

  /**
   * A channel's saved returned files (R32a, R34): its bytes the sha256 its pointer records and exactly their fields a
   * record, else StateStoreCorrupt; none when not saved. The sha256 is checked here, not only by `verify` before a
   * restore, since the saved files' download reads the list with no restore (image-generation R39; the short review of
   * 2026-12-06, low 5): a list changed on disk is never trusted to say which bytes a file is.
   */
  async readFilesReturned(dir: string, pointer: ChannelPointer): Promise<SavedReturnedFile[]> {
    if (pointer.filesReturned === undefined) return [];
    const [path, parsed, sha256] = await this.readGenerationJson(dir, pointer, FILES_RETURNED_FILE);
    if (!Array.isArray(parsed) || !parsed.every(isSavedReturned))
      throw new StateStoreCorrupt(
        path,
        'not a list of returned files: expected [{id, name, size, sha256, conversation, folder?}]',
      );
    if (sha256 !== pointer.filesReturned.sha256)
      throw new StateStoreCorrupt(
        path,
        `its sha256 ${sha256} is not the ${pointer.filesReturned.sha256} its pointer records`,
      );
    return parsed;
  }

  /**
   * Writes a channel's resume record (docs/plans/archive/film-crew.md R29a) as `resume.json` in its identity directory, beside
   * `current.json`: written to a temporary file, fsynced and renamed, so it survives a crash between checkpoints. It is
   * never in the channel's file space, where an agent could write one.
   */
  async writeResume(channel: string, record: ResumeRecord): Promise<void> {
    await this.guard();
    const dir = this.channelDir(channel);
    await this.ensureDir(dir);
    const { resume, user, conversation, message, at } = record;
    await this.props.fs.replaceFile(
      join(dir, RESUME_FILE),
      `${JSON.stringify({ resume, user, conversation, message, at })}\n`,
    );
  }

  /** A channel's resume record (R29a), or undefined when it has none; one that is not a record is StateStoreCorrupt. */
  async readResume(channel: string): Promise<ResumeRecord | undefined> {
    await this.guard();
    const path = join(this.channelDir(channel), RESUME_FILE);
    const raw = await this.props.fs.readFile(path);
    if (raw === undefined) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      throw new StateStoreCorrupt(path, `not JSON (${(error as Error).name})`);
    }
    if (!isResumeRecord(parsed))
      throw new StateStoreCorrupt(path, 'not a resume record: expected {resume, user, conversation, message, at}');
    return parsed;
  }

  /**
   * A channel's deleted returned files (docs/plans/archive/files-delete-rename.md R17): none when it has no `files-deleted.json`;
   * one that is not such a list is StateStoreCorrupt.
   */
  async readFilesDeleted(channel: string): Promise<FilesDeletedEntry[]> {
    await this.guard();
    const path = join(this.channelDir(channel), FILES_DELETED_FILE);
    const raw = await this.props.fs.readFile(path);
    if (raw === undefined) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch (error) {
      throw new StateStoreCorrupt(path, `not JSON (${(error as Error).name})`);
    }
    if (!Array.isArray(parsed) || !parsed.every(isFilesDeletedEntry))
      throw new StateStoreCorrupt(
        path,
        'not a list of deleted returned files: expected [{ids, path, size, sha256, at}]',
      );
    return parsed;
  }

  /**
   * Changes a channel's deleted returned files (R17), one change at a time for each channel in this store: `change` is
   * given the entries as they are and answers them as they are to be. Written as `writeResume` writes, beside
   * `current.json` and never in the channel's file space; none removes the file. Answers the entries written.
   */
  updateFilesDeleted(
    channel: string,
    change: (
      entries: readonly FilesDeletedEntry[],
    ) => readonly FilesDeletedEntry[] | Promise<readonly FilesDeletedEntry[]>,
  ): Promise<readonly FilesDeletedEntry[]> {
    const run = (this.deletedChains.get(channel) ?? Promise.resolve()).then(async () => {
      const before = await this.readFilesDeleted(channel);
      const after = (await change(before)).map(({ ids, path, size, sha256, at }) => ({ ids, path, size, sha256, at }));
      if (JSON.stringify(after) !== JSON.stringify(before)) await this.writeFilesDeleted(channel, after);
      return after;
    });
    // The next change waits for this one, whether it failed or not; its caller is told of its failure.
    this.deletedChains.set(
      channel,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** `files-deleted.json` replaced whole by `entries`, or removed for none (helper of {@link updateFilesDeleted}). */
  private async writeFilesDeleted(channel: string, entries: readonly FilesDeletedEntry[]): Promise<void> {
    const dir = this.channelDir(channel);
    if (entries.length === 0) {
      await this.props.fs.remove(join(dir, FILES_DELETED_FILE));
      await this.props.fs.fsyncDir(dir);
      return;
    }
    await this.ensureDir(dir);
    await this.props.fs.replaceFile(join(dir, FILES_DELETED_FILE), `${JSON.stringify(entries)}\n`);
  }

  /** One returned file deleted from a channel's saved state (R17), at the store's clock. */
  addFilesDeleted(channel: string, entry: Omit<FilesDeletedEntry, 'at'>): Promise<readonly FilesDeletedEntry[]> {
    const at = this.props.clock().toISOString();
    return this.updateFilesDeleted(channel, (entries) => [...entries, { ...entry, at }]);
  }

  /**
   * The identities the store holds a directory for under `channel`, by name: every agent of the channel that has ever been
   * persisted, running or not (chat step 11, R61: an erase of a thread reaches each one's record of unsaved deliveries).
   * An entry that is not a directory is not an identity and is skipped: the store keeps its records in directories only.
   */
  async agentsOf(channel: string): Promise<AgentIdentity[]> {
    await this.guard();
    return this.agentsUnder(channel, async (dir) =>
      ((await this.props.fs.list(dir)) ?? [])
        .filter((e) => e.kind === 'directory')
        .map((e) => e.name)
        .sort(byCodeUnit),
    );
  }

  /** The agent's record of unsaved deliveries (R9 (a)). */
  async pending(id: AgentIdentity): Promise<PendingRecord> {
    await this.guard();
    await this.ensureDir(this.agentDir(id));
    return PendingRecord.load({ fs: this.props.fs, dir: this.agentDir(id) });
  }

  /**
   * Begins a checkpoint of the identity at `dir`: `gen-<n+1>/` created exclusively beside the pointer (R4) — a
   * directory already there fails loudly (write_failed), untouched.
   */
  async begin(dir: string): Promise<GenerationWriter> {
    await this.guard();
    await this.ensureDir(dir);
    const current = await this.readPointer(dir);
    const generation = (current?.generation ?? 0) + 1;
    const genDir = join(dir, `gen-${generation.toString()}`);
    await this.props.fs.mkdirExclusive(genDir);
    return new GenerationWriter({
      ...this.props,
      identityDir: dir,
      genDir,
      generation,
      previous: current === undefined ? [] : keptGenerations(current),
      promoted: (pointer) => {
        this.remember(dir, pointer);
      },
    });
  }

  /** Marks or clears an asset as full (R6: its last save failed over_bound), for --list-state. */
  async setFull(dir: string, asset: AgentAsset | ChannelAsset, full: boolean): Promise<void> {
    await this.guard();
    const file = join(dir, 'full.json');
    const raw = await this.props.fs.readFile(file);
    const now = raw === undefined ? [] : parseFull(raw, file);
    const next = full ? [...new Set([...now, asset])] : now.filter((a) => a !== asset);
    if (next.length === now.length && next.every((a) => now.includes(a))) return;
    await this.ensureDir(dir);
    if (next.length === 0) await this.props.fs.remove(file);
    else await this.props.fs.replaceFile(file, `${JSON.stringify({ assets: next })}\n`);
    await this.props.fs.fsyncDir(dir);
  }

  /** Every saved asset and every record of unsaved deliveries that holds entries (R5). */
  async list(): Promise<StateListResponse> {
    await this.guard();
    const assets: StateAsset[] = [];
    const pending: StatePending[] = [];
    let totalBytes = 0;
    // A corrupt identity or a stray file is listed as `unreadable`, never hidden, so the reset that clears it can be confirmed.
    const unreadable = async (kind: 'agent' | 'channel', identity: string, path: string) => {
      const bytes = await this.treeBytes(path);
      assets.push({ kind, identity, asset: 'unreadable', bytes, savedAt: 'unknown', full: false, tainted: false });
      totalBytes += bytes;
    };
    const { identities, strays } = await this.tolerantIdentities();
    for (const s of strays) await unreadable(s.kind, s.identity, s.path);
    for (const { kind, identity, dir } of identities) {
      try {
        await this.listOne(kind, identity, dir, assets, pending, (n) => (totalBytes += n));
      } catch (error) {
        if (!(error instanceof StateStoreCorrupt) && !(error instanceof PendingRecordInvalid)) throw error;
        await unreadable(kind, identity, dir);
      }
    }
    for (const t of this.props.transcripts?.channels() ?? []) {
      assets.push({
        kind: 'channel',
        identity: t.channel,
        asset: 'transcript',
        bytes: t.bytes,
        savedAt: t.savedAt,
        full: false,
        tainted: false,
      });
      totalBytes += t.bytes;
    }
    // Each team's notes files (team-notes R15), after the channels'.
    for (const a of (await this.props.notes?.list()) ?? []) {
      assets.push(a);
      totalBytes += a.bytes;
    }
    return { assets, pending, totalBytes };
  }

  private async listOne(
    kind: 'agent' | 'channel',
    identity: string,
    dir: string,
    assets: StateAsset[],
    pending: StatePending[],
    add: (bytes: number) => void,
  ): Promise<void> {
    {
      let totalBytes = 0;
      const pointer = await this.readPointer(dir);
      const fullRaw = await this.props.fs.readFile(join(dir, 'full.json'));
      const full = fullRaw === undefined ? [] : parseFull(fullRaw, join(dir, 'full.json'));
      if (pointer !== undefined) {
        const tainted = pointer.kind === 'channel' && pointer.memoryTainted;
        for (const [asset, record] of Object.entries(pointer.assets) as [AgentAsset | ChannelAsset, AssetRecord][]) {
          // A channel's file table is listed with its files: they are saved, and reset, together (agent-files R15); so
          // are the returned files and every generation's copies of files saved in increments (film-crew R34).
          const bytes =
            record.bytes +
            (asset === 'files' && pointer.kind === 'channel' ? await this.filesBesideBytes(dir, pointer) : 0);
          assets.push({
            kind,
            identity,
            asset,
            bytes,
            savedAt: pointer.savedAt,
            full: full.includes(asset) || (asset === 'board' && record.files >= 256),
            tainted,
          });
          totalBytes += bytes;
        }
      }
      if (kind === 'agent') {
        const record = await PendingRecord.load({ fs: this.props.fs, dir });
        if (record.entries.length > 0) {
          pending.push({
            identity,
            bytes: record.bytes,
            savedAt: present(record.entries[0], 'first pending entry').savedAt,
          });
          totalBytes += record.bytes;
        }
      }
      add(totalBytes);
    }
  }

  /**
   * The bytes saved beside a channel's `files` asset and listed with it: its file table, and — for files saved in
   * increments (film-crew R34) — its returned files, what a final checkpoint left, and every kept generation's
   * `files-delta.tar` as it is on disk.
   */
  private async filesBesideBytes(dir: string, pointer: ChannelPointer): Promise<number> {
    let bytes =
      (pointer.filesTable?.bytes ?? 0) + (pointer.filesReturned?.bytes ?? 0) + (pointer.filesLeft?.bytes ?? 0);
    for (const generation of pointer.filesIncrements?.generations ?? [])
      bytes += await this.deltaBytes(dir, generation);
    // The team's spaces are saved, and reset, with the files (model-training-team R29): listed with them.
    for (const [name, saved] of Object.entries(pointer.spaces ?? {})) {
      bytes += saved.files.bytes;
      for (const generation of saved.increments?.generations ?? [])
        bytes += await this.deltaBytes(dir, generation, name);
    }
    return bytes;
  }

  /**
   * The bytes of a kept generation's `files-delta.tar` (R34). One that is missing is StateStoreCorrupt, as any file a
   * pointer names and the store cannot find: the channel then lists `unreadable` and a reset removes it, where a bare
   * ENOENT would fail every listing, reset and erase of the store.
   */
  private async deltaBytes(dir: string, generation: number, space?: string): Promise<number> {
    const path = this.deltaPath(dir, generation, space);
    try {
      return await this.props.fs.size(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      throw new StateStoreCorrupt(
        path,
        `the pointer keeps generation ${generation.toString()} for the files in it and it is missing`,
      );
    }
  }

  /**
   * Removes exactly what the selector names (R5): one agent, a channel's agents and its board and files, or
   * everything. Returns each asset and record removed, or `nothing_matches` when none is saved. Selectors are
   * pattern-checked by the caller before any path is formed (selectorProblem).
   */
  async reset(selector: StateSelector): Promise<StateRemoved[] | 'nothing_matches'> {
    await this.guard();
    // Read tolerantly: a corrupt pointer or record, or a stray file, is what a reset exists to clear (StateStoreCorrupt names it).
    const { identities, strays } = await this.tolerantIdentities();
    const matched = identities.filter((i) => matches(i, selector));
    const removed: StateRemoved[] = [];
    for (const { kind, identity, dir } of matched) removed.push(...(await this.removedFor(kind, identity, dir)));
    const strayed = strays.filter(
      (s) => 'all' in selector || (selector.name === undefined && s.channel === selector.channel),
    );
    for (const s of strayed)
      removed.push({ kind: s.kind, identity: s.identity, asset: 'unreadable', bytes: await this.treeBytes(s.path) });
    const transcribed = this.transcriptsNamed(selector);
    // Every team's notes for `all`, every team's user files of the channel for `channel=`, none for `name=` (team-notes
    // R15): each removed on its team's chain, after any write in flight, and logged there.
    const notes = this.props.notes;
    const notesWhich = notesNamed(selector);
    const notesGone =
      notes === undefined || notesWhich === undefined ? [] : (await notes.remove(notesWhich)).map(notesRemoved);
    if (removed.length === 0 && transcribed === undefined && notesGone.length === 0) return 'nothing_matches';
    for (const { dir } of matched) {
      await this.props.fs.remove(dir);
      this.increments.delete(dir);
    }
    for (const s of strayed) await this.props.fs.remove(s.path);
    // A reset removes identity directories and strays, never a parent of one: every parent is there to sync, and a
    // failure to sync one, a missing one included, fails the reset loudly (PRINCIPLES §11).
    for (const parent of new Set(matched.map((m) => join(m.dir, '..')))) await this.props.fs.fsyncDir(parent);
    if (transcribed !== undefined)
      for (const t of transcribed.archive.remove(transcribed.selector))
        removed.push({ kind: 'channel', identity: t.channel, asset: 'transcript', bytes: t.bytes });
    for (const r of removed)
      this.props.logger.info('state.reset', { kind: r.kind, identity: r.identity, asset: r.asset, bytes: r.bytes });
    return [...removed, ...notesGone];
  }

  /**
   * R16's erase of a user's notes (docs/plans/archive/team-notes.md R16): that user's file of the channel in every team, each
   * removed on its team's chain; none when there are no notes.
   */
  async eraseNotes(channel: string, user: string): Promise<readonly NotesRemoved[]> {
    await this.guard();
    return (await this.props.notes?.remove({ channel, user })) ?? [];
  }

  /**
   * `--reset-state notes=<team>` (docs/plans/archive/team-notes.md R15): every notes file of one team, or `nothing_matches`.
   * The team is checked against the team-id rule by the caller before any path is formed.
   */
  async resetNotes(team: string): Promise<StateRemoved[] | 'nothing_matches'> {
    await this.guard();
    const removed = ((await this.props.notes?.remove({ team })) ?? []).map(notesRemoved);
    return removed.length === 0 ? 'nothing_matches' : removed;
  }

  /**
   * The channels' transcripts a reset removes, as their board and files (docs/plans/archive/inspectable-logs.md R6 (b)): every
   * one for `all`, the channel's for `channel=`, none for `name=`; undefined when none is there to remove.
   */
  private transcriptsNamed(
    selector: StateSelector,
  ):
    | { readonly archive: TranscriptArchive; readonly selector: { readonly all: true } | { readonly channel: string } }
    | undefined {
    const archive = this.props.transcripts;
    if (archive === undefined) return undefined;
    if ('all' in selector) return archive.channels().length > 0 ? { archive, selector } : undefined;
    if (selector.name !== undefined) return undefined;
    const { channel } = selector;
    return archive.channels().some((t) => t.channel === channel) ? { archive, selector: { channel } } : undefined;
  }

  /**
   * R6 (c) of docs/plans/archive/inspectable-logs.md: the user's lines removed from every file of the channel's transcript;
   * none when the store has no transcripts.
   */
  eraseTranscript(channel: string, user: string): { readonly lines: number; readonly bytes: number } {
    return this.props.transcripts?.eraseUser(channel, user) ?? { lines: 0, bytes: 0 };
  }

  /**
   * Chat step 11 (R14, R53, R54): the lines of the user's thread removed from every file of the channel's transcript, one
   * day file a turn of the event loop; none when the store has no transcripts. `open` are the conversations of that
   * thread the channel holds, which the writer stops writing lines of.
   */
  async eraseThreadTranscript(
    channel: string,
    user: string,
    thread: string,
    open: readonly string[],
  ): Promise<{ readonly lines: number; readonly bytes: number }> {
    return (await this.props.transcripts?.eraseThread(channel, user, thread, open)) ?? { lines: 0, bytes: 0 };
  }

  /**
   * What a reset of `asset` removes beside the asset's own record (film-crew R34): for files saved in increments, the
   * record is the index alone, and the files are in the kept generations' deltas — counted as a listing counts them
   * ({@link filesBesideBytes}), so a reset reports what it removed. Nothing for any other asset, a whole save included.
   */
  private async incrementsBytes(dir: string, pointer: Pointer | undefined, asset: string): Promise<number> {
    if (asset !== 'files' || pointer?.kind !== 'channel' || pointer.filesIncrements === undefined) return 0;
    return this.filesBesideBytes(dir, pointer);
  }

  /**
   * One identity's assets and pending record, as reset() removes them; `unreadable`, whole, for one whose pointer or
   * record is corrupt. Extracted from reset() to keep its cognitive complexity within bound — the logic is unchanged.
   */
  private async removedFor(kind: 'agent' | 'channel', identity: string, dir: string): Promise<StateRemoved[]> {
    try {
      const found: StateRemoved[] = [];
      const pointer = await this.readPointer(dir);
      for (const [asset, record] of Object.entries(pointer?.assets ?? {}) as [AgentAsset | ChannelAsset, AssetRecord][])
        found.push({ kind, identity, asset, bytes: record.bytes + (await this.incrementsBytes(dir, pointer, asset)) });
      if (kind === 'agent') {
        const record = await PendingRecord.load({ fs: this.props.fs, dir });
        if (record.entries.length > 0) found.push({ kind, identity, asset: 'pending', bytes: record.bytes });
      }
      // A channel's resume record goes with it (film-crew R29a), whether or not anything else of it is saved.
      const resume = kind === 'channel' ? await this.props.fs.readFile(join(dir, RESUME_FILE)) : undefined;
      if (resume !== undefined) found.push({ kind, identity, asset: 'resume', bytes: resume.byteLength });
      return found;
    } catch (error) {
      if (!(error instanceof StateStoreCorrupt) && !(error instanceof PendingRecordInvalid)) throw error;
      return [{ kind, identity, asset: 'unreadable', bytes: await this.treeBytes(dir) }];
    }
  }

  /**
   * At the daemon's start, before any agent launches (R4, R11): walks the store with lstat — a link or special file
   * anywhere is StateStoreCorrupt — deletes every `gen-*` its identity's pointer does not name (`state.orphan_removed`,
   * warn) and every `.*.tmp` a crash left (a writePrivateFile it interrupted). Returns the agents whose records hold
   * entries, for the caller's orphaned-record check (R9 (h)).
   */
  async cleanupAtStart(): Promise<{ readonly withPending: readonly AgentIdentity[] }> {
    await this.guard();
    await this.walk(this.props.dir);
    const withPending: AgentIdentity[] = [];
    for (const { kind, identity, dir, agent } of await this.identities()) {
      const pointer = await this.readPointer(dir);
      const entries = (await this.props.fs.list(dir)) ?? [];
      // The generation the pointer names must be there before any other is removed: deleting the rest would leave
      // nothing to restore (R1-DESIGN-001). So must every generation a channel's files index refers to (film-crew
      // R34): each stays while the pointer names it.
      const kept = pointer === undefined ? [] : keptGenerations(pointer);
      requireGenerations(
        dir,
        kept,
        entries.map((e) => e.name),
      );
      for (const entry of entries) {
        if (/^gen-\d+$/.test(entry.name) && !kept.includes(Number(entry.name.slice(4)))) {
          await this.props.fs.remove(join(dir, entry.name));
          this.props.logger.warn('state.orphan_removed', { kind, identity, generation: Number(entry.name.slice(4)) });
        } else if (entry.name.startsWith('.') && entry.name.endsWith('.tmp')) {
          await this.props.fs.remove(join(dir, entry.name));
          this.props.logger.warn('state.orphan_removed', { kind, identity, file: entry.name });
        }
      }
      if (agent !== undefined && (await PendingRecord.load({ fs: this.props.fs, dir })).entries.length > 0)
        withPending.push(agent);
    }
    return { withPending };
  }

  /**
   * Creates an identity's directory when it does not exist, then fsyncs each directory above it up to the store's
   * parent, so the new directories themselves survive a crash (a pointer inside an unsynced directory could vanish).
   */
  private async ensureDir(dir: string): Promise<void> {
    if ((await this.props.fs.list(dir)) !== undefined) return;
    await this.props.fs.mkdirp(dir);
    const top = dirname(this.props.dir);
    for (
      let parent = dirname(dir);
      relative(top, parent) !== '' && !relative(top, parent).startsWith('..');
      parent = dirname(parent)
    ) {
      await this.props.fs.fsyncDir(parent);
    }
    await this.props.fs.fsyncDir(top);
  }

  /**
   * The agents under one channel's folder, by team (`-` for none) and name, each level's directories as `directories` lists
   * them: the one walk `identities` (strict: a stray is corrupt), `tolerantIdentities` and `agentsOf` (strays skipped) share.
   */
  private async agentsUnder(
    channel: string,
    directories: (dir: string) => Promise<string[]>,
  ): Promise<AgentIdentity[]> {
    const root = join(this.props.dir, 'agents', channel);
    const found: AgentIdentity[] = [];
    for (const team of await directories(root))
      for (const name of await directories(join(root, team)))
        found.push({ channel, team: team === '-' ? null : team, name });
    return found;
  }

  /** Every identity directory under the store, agents then channels, each named as listings name it. */
  private async identities(): Promise<
    { kind: 'agent' | 'channel'; identity: string; dir: string; agent?: AgentIdentity }[]
  > {
    const out: { kind: 'agent' | 'channel'; identity: string; dir: string; agent?: AgentIdentity }[] = [];
    for (const channel of await this.dirs(join(this.props.dir, 'agents')))
      for (const agent of await this.agentsUnder(channel, (dir) => this.dirs(dir)))
        out.push({ kind: 'agent', identity: identityKey(agent), dir: this.agentDir(agent), agent });
    for (const channel of await this.dirs(join(this.props.dir, 'channels')))
      out.push({ kind: 'channel', identity: channel, dir: this.channelDir(channel) });
    return out;
  }

  /**
   * Every identity directory, as identities() names them, and every entry that is not a directory where the store
   * keeps only directories (a stray file, a link) — for the reset, which removes what the strict walk refuses.
   */
  private async tolerantIdentities(): Promise<{
    identities: { kind: 'agent' | 'channel'; identity: string; dir: string; agent?: AgentIdentity }[];
    strays: { kind: 'agent' | 'channel'; identity: string; path: string; channel: string | undefined }[];
  }> {
    const identities: { kind: 'agent' | 'channel'; identity: string; dir: string; agent?: AgentIdentity }[] = [];
    const strays: { kind: 'agent' | 'channel'; identity: string; path: string; channel: string | undefined }[] = [];
    const split = async (dir: string, kind: 'agent' | 'channel', channel: string | undefined): Promise<string[]> => {
      const names: string[] = [];
      for (const e of (await this.props.fs.list(dir)) ?? []) {
        if (e.kind === 'directory') names.push(e.name);
        // Named as listings name its neighbours: its path under agents/ (`<channel>/…`) or channels/.
        else
          strays.push({
            kind,
            identity: relative(join(this.props.dir, kind === 'agent' ? 'agents' : 'channels'), join(dir, e.name)),
            path: join(dir, e.name),
            channel: channel ?? (kind === 'channel' ? e.name : undefined),
          });
      }
      return names.sort(byCodeUnit);
    };
    for (const channel of await split(join(this.props.dir, 'agents'), 'agent', undefined))
      for (const agent of await this.agentsUnder(channel, (dir) => split(dir, 'agent', channel)))
        identities.push({ kind: 'agent', identity: identityKey(agent), dir: this.agentDir(agent), agent });
    for (const channel of await split(join(this.props.dir, 'channels'), 'channel', undefined))
      identities.push({ kind: 'channel', identity: channel, dir: this.channelDir(channel) });
    return { identities, strays };
  }

  /** The bytes of every regular file under `path` (itself when it is one), not following links. */
  private async treeBytes(path: string): Promise<number> {
    let entries;
    try {
      entries = await this.props.fs.list(path);
    } catch (error) {
      // A stray file where a directory belongs: its own size.
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return this.props.fs.size(path);
      throw error;
    }
    if (entries === undefined) return 0;
    let bytes = 0;
    for (const e of entries) {
      if (e.kind === 'directory') bytes += await this.treeBytes(join(path, e.name));
      else if (e.kind === 'file') bytes += await this.props.fs.size(join(path, e.name));
    }
    return bytes;
  }

  /** The directories in `dir`, sorted; a link or special file there is StateStoreCorrupt. */
  private async dirs(dir: string): Promise<string[]> {
    const entries = (await this.props.fs.list(dir)) ?? [];
    for (const e of entries)
      if (e.kind !== 'directory')
        throw new StateStoreCorrupt(
          join(dir, e.name),
          `a ${e.kind === 'file' ? 'file' : e.kind} where the store keeps only directories`,
        );
    return entries.map((e) => e.name).sort(byCodeUnit);
  }

  /** Every entry under `dir`, not following links: directories and regular files only (R11). */
  private async walk(dir: string): Promise<void> {
    for (const entry of (await this.props.fs.list(dir)) ?? []) {
      const path = join(dir, entry.name);
      if (entry.kind === 'directory') await this.walk(path);
      else if (entry.kind !== 'file')
        throw new StateStoreCorrupt(
          path,
          `a ${entry.kind === 'symlink' ? 'symbolic link' : 'special file'}: the store holds only directories and regular files`,
        );
    }
  }

  private async readPointer(dir: string): Promise<Pointer | undefined> {
    const file = join(dir, 'current.json');
    const raw = await this.props.fs.readFile(file);
    const pointer = raw === undefined ? undefined : parsePointer(raw, file);
    this.remember(dir, pointer);
    return pointer;
  }
}

/** What a GenerationWriter writes: its identity's directory, its own generation's directory and number, and the previous. */
export interface GenerationWriterProps extends StateStoreProps {
  readonly identityDir: string;
  readonly genDir: string;
  readonly generation: number;
  /**
   * The generations the pointer keeps now — the one it names and, for a channel's files saved in increments, every one
   * its index refers to (film-crew R34): each the promoted pointer no longer keeps is deleted once this one is promoted.
   */
  readonly previous: readonly number[];
  /** Told the pointer once it is promoted: the store keeps what it says of its increments (StateStore.knownIncrements). */
  readonly promoted: (pointer: Pointer) => void;
}

/** Zeros written a megabyte at a time, to fill what a cut copy left of its entry. */
const ZEROS = Buffer.alloc(1 << 20);

/**
 * A generation's `files-delta.tar` being written (docs/plans/archive/film-crew.md R34): one tar entry for each file a
 * checkpoint copies out of the space, `channel/<path>`, its bytes streamed as they are copied. An entry's bytes begin
 * at the offset `begin` answers, which the index records: a restore reads them from there, never by reading the tar
 * through. A copy that ends inside its entry is `abandon`ed — the entry filled out with zeros, so the file stays a
 * well-formed tar — and is named by no index.
 */
export class DeltaWriter {
  private written = 0;
  /** The entry being written: the bytes of it still to come, and its padding to the block. */
  private entry: { left: number; pad: number } | undefined;

  constructor(
    private readonly file: StateFile,
    private readonly remove: () => Promise<void>,
  ) {}

  private async put(chunk: Uint8Array): Promise<void> {
    await this.file.write(chunk);
    this.written += chunk.byteLength;
  }

  /** Begins the entry of `path` (below the space's root), `size` bytes: the offset in the file where they begin. */
  async begin(path: string, size: number, mtime: number): Promise<number> {
    if (this.entry !== undefined) throw new Error(`DeltaWriter.begin: the entry before ${path} was not ended`);
    await this.put(tarEntryHeader(`channel/${path}`, 'file', size, mtime));
    this.entry = { left: size, pad: padOf(size) };
    return this.written;
  }

  /** The entry's next bytes. More than its header named is a defect of the caller, and throws. */
  async write(chunk: Uint8Array): Promise<void> {
    const entry = this.entry;
    if (entry === undefined || chunk.byteLength > entry.left)
      throw new Error('DeltaWriter.write: more bytes than the entry in hand holds');
    await this.put(chunk);
    entry.left -= chunk.byteLength;
  }

  /** Ends the entry in hand, every byte of it written: padded to the block. False when bytes of it are still missing. */
  async end(): Promise<boolean> {
    const entry = this.entry;
    if (entry === undefined) throw new Error('DeltaWriter.end: no entry is in hand');
    if (entry.left > 0) return false;
    this.entry = undefined;
    if (entry.pad > 0) await this.put(Buffer.alloc(entry.pad));
    return true;
  }

  /** Fills out the entry in hand with zeros, when there is one: its copy ended early, and no index names it. */
  async abandon(): Promise<void> {
    const entry = this.entry;
    if (entry === undefined) return;
    this.entry = undefined;
    for (let left = entry.left + entry.pad; left > 0;) {
      const chunk = ZEROS.subarray(0, Math.min(left, ZEROS.byteLength));
      await this.put(chunk);
      left -= chunk.byteLength;
    }
  }

  /** The archive's end marker, then its fsync and close — closed whatever fails before: the file's bytes. */
  async finish(): Promise<number> {
    try {
      await this.abandon();
      await this.put(Buffer.alloc(2 * TAR_BLOCK));
      await this.file.sync();
    } finally {
      await this.file.close();
    }
    return this.written;
  }

  /** Closes the file and removes it: a checkpoint that copied no file whole keeps no delta. */
  async discard(): Promise<void> {
    await this.file.close();
    await this.remove();
  }
}

/** A generation being written: its assets, then promote — or discard, which removes it and keeps the previous. */
export class GenerationWriter {
  private readonly records: Partial<Record<AgentAsset | ChannelAsset, AssetRecord>> = {};
  /** The file table's record, when one was written (agent-files R15). */
  private table: AssetRecord | undefined;
  /** What the pointer says of files saved in increments, once their index is written (film-crew R34). */
  private increments: SavedIncrements | undefined;
  private returned: AssetRecord | undefined;
  private left: AssetRecord | undefined;
  /** The team spaces written into this generation (model-training-team R29), by name. */
  private readonly spaces: Record<string, SavedSpace> = {};
  private finished = false;
  /** Set once promote's rename resolved: the pointer on disk names this generation (R1-DESIGN-001). */
  private renamed = false;

  constructor(private readonly props: GenerationWriterProps) {}

  /** The generation this writer writes, `gen-<n>`. */
  get generation(): number {
    return this.props.generation;
  }

  /**
   * Streams one asset's snapshot through the tar reader (R11) into `<asset>.tar`, bounded (R6); `feed` pushes the
   * copy's chunks and stops when a push reports a failure. The file is fsynced once complete. A failure leaves the
   * file for discard() to remove with the generation.
   */
  async writeTar(
    asset: AgentAsset | 'files',
    bounds: AssetBounds,
    feed: (push: (chunk: Uint8Array) => Promise<NormaliseFailure | undefined>) => Promise<void>,
    options: { readonly skip?: (name: string) => boolean } = {},
  ): Promise<NormaliseResult> {
    const written = await this.normalisedInto(assetFile(asset), asset === 'files' ? 'channel' : asset, bounds, feed, {
      ...options,
      // A channel's file space is rooted at channel/ (agent-files R15), its names up to 255 bytes in an upload's folder.
      ...(asset === 'files' ? { longNames: 'pax' as const } : {}),
    });
    if (written.result.ok) this.records[asset] = present(written.record, "a written tar's record");
    return written.result;
  }

  /**
   * A team space saved whole (model-training-team R29): its snapshot streamed through the tar reader into
   * `space.<name>.tar`, rooted at `channel/` as its holder mounts it, within the space's own bounds.
   */
  async writeSpaceTar(
    name: string,
    bounds: AssetBounds,
    feed: (push: (chunk: Uint8Array) => Promise<NormaliseFailure | undefined>) => Promise<void>,
  ): Promise<NormaliseResult> {
    const written = await this.normalisedInto(spaceTarFile(name), 'channel', bounds, feed, { longNames: 'pax' });
    if (written.result.ok) this.spaces[name] = { files: present(written.record, "a written tar's record") };
    return written.result;
  }

  /**
   * A team space's saved tar carried into this generation unchanged (R29): a space saved whole that no member has made
   * in this run, so its last save would otherwise be dropped. Its bytes are copied as stored and must hash to `saved`.
   */
  async carrySpaceTar(name: string, bytes: AsyncIterable<Uint8Array>, saved: AssetRecord): Promise<void> {
    const file = await this.props.fs.createFile(join(this.props.genDir, spaceTarFile(name)));
    const hash = createHash('sha256');
    try {
      for await (const chunk of bytes) {
        hash.update(chunk);
        await file.write(chunk);
      }
      const sha256 = hash.digest('hex');
      if (sha256 !== saved.sha256)
        throw new StateStoreCorrupt(
          spaceTarFile(name),
          `its sha256 ${sha256} is not the ${saved.sha256} its pointer records`,
        );
      await file.sync();
    } finally {
      await file.close();
    }
    this.spaces[name] = { files: saved };
  }

  /** One tar streamed through the reader into `name` of this generation, fsynced once complete: the result and record. */
  private async normalisedInto(
    name: string,
    root: string,
    bounds: AssetBounds,
    feed: (push: (chunk: Uint8Array) => Promise<NormaliseFailure | undefined>) => Promise<void>,
    options: { readonly skip?: (name: string) => boolean; readonly longNames?: 'pax' },
  ): Promise<{ readonly result: NormaliseResult; readonly record?: AssetRecord }> {
    const file = await this.props.fs.createFile(join(this.props.genDir, name));
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      const normaliser = new TarNormaliser({
        root,
        ...bounds,
        ...(options.longNames === undefined ? {} : { longNames: options.longNames }),
        ...(options.skip === undefined ? {} : { skip: options.skip }),
        write: async (chunk) => {
          hash.update(chunk);
          bytes += chunk.byteLength;
          await file.write(chunk);
        },
      });
      await feed((chunk) => normaliser.push(chunk));
      const result = normaliser.finish();
      if (!result.ok) return { result };
      await file.sync();
      return { result, record: { bytes, files: result.files, sha256: hash.digest('hex') } };
    } finally {
      await file.close();
    }
  }

  /** Writes a JSON asset (the board, R14), fsynced. `files` is what it counts (the board's entries). */
  async writeJson(asset: ChannelAsset, value: unknown, files: number): Promise<void> {
    await this.writeBytes(asset, Buffer.from(`${JSON.stringify(value)}\n`), files);
  }

  /** Writes a channel's file table beside its files (agent-files R15), fsynced; the pointer records it as `filesTable`. */
  async writeFilesTable(records: readonly SavedFileRecord[]): Promise<void> {
    const content = Buffer.from(
      `${JSON.stringify(records.map(({ path, size, sha256, user, time }) => ({ path, size, sha256, user, time })))}\n`,
    );
    const file = await this.props.fs.createFile(join(this.props.genDir, FILES_TABLE_FILE));
    try {
      await file.write(content);
      await file.sync();
    } finally {
      await file.close();
    }
    this.table = {
      bytes: content.byteLength,
      files: records.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  }

  /** Writes one JSON file of the generation, fsynced: its record. */
  private async writeJsonFile(name: string, value: unknown, files: number): Promise<AssetRecord> {
    const content = Buffer.from(`${JSON.stringify(value)}\n`);
    const file = await this.props.fs.createFile(join(this.props.genDir, name));
    try {
      await file.write(content);
      await file.sync();
    } finally {
      await file.close();
    }
    return { bytes: content.byteLength, files, sha256: createHash('sha256').update(content).digest('hex') };
  }

  /**
   * Opens the generation's `files-delta.tar` (docs/plans/archive/film-crew.md R34): the files this checkpoint copies; with
   * `space`, that team space's `space.<name>.delta.tar` (model-training-team R29).
   */
  async openDelta(space?: string): Promise<DeltaWriter> {
    const path = join(this.props.genDir, space === undefined ? FILES_DELTA_FILE : spaceDeltaFile(space));
    return new DeltaWriter(await this.props.fs.createFile(path), () => this.props.fs.remove(path));
  }

  /**
   * Writes the channel's files index (R34), fsynced: it is the generation's `files` asset, and the pointer keeps every
   * generation one of its files is in. `generations` are those, this one among them when it copied any.
   */
  async writeFilesIndex(index: SavedFilesIndex, space?: string): Promise<void> {
    const files = index.entries.filter((e) => e.kind === 'file');
    const record = await this.writeJsonFile(
      space === undefined ? FILES_INDEX_FILE : spaceIndexFile(space),
      index,
      files.length,
    );
    const increments = {
      generations: [...new Set(files.map((e) => e.generation))].sort((a, b) => a - b),
      bytes: files.reduce((n, e) => n + e.size, 0),
      entries: index.bounds.entries,
    };
    // A team space's index (model-training-team R29) is its own record; the channel's is the `files` asset.
    if (space !== undefined) {
      this.spaces[space] = { files: record, increments };
      return;
    }
    this.records.files = record;
    this.increments = increments;
  }

  /** Writes the channel's returned files beside its index (R32a, R34), fsynced. */
  async writeFilesReturned(records: readonly SavedReturnedFile[]): Promise<void> {
    this.returned = await this.writeJsonFile(
      FILES_RETURNED_FILE,
      records.map(({ id, name, size, sha256, conversation, folder }) => ({
        id,
        name,
        size,
        sha256,
        conversation,
        ...(folder === undefined ? {} : { folder }),
      })),
      records.length,
    );
  }

  /** Writes the paths a stop's final checkpoint left unsaved (R34 item 3), fsynced. */
  async writeFilesLeft(paths: readonly string[]): Promise<void> {
    this.left = await this.writeJsonFile(FILES_LEFT_FILE, paths, paths.length);
  }

  /** Writes an asset's bytes unchanged from the previous generation (an erase keeps every asset but /memory, R16). */
  async writeBytes(asset: AgentAsset | ChannelAsset, content: Uint8Array, files: number): Promise<void> {
    const file = await this.props.fs.createFile(join(this.props.genDir, assetFile(asset)));
    try {
      await file.write(content);
      await file.sync();
    } finally {
      await file.close();
    }
    this.records[asset] = {
      bytes: content.byteLength,
      files,
      sha256: createHash('sha256').update(content).digest('hex'),
    };
  }

  /**
   * Promotes the generation (R4): the generation directory fsynced, then `current.json` replaced (write, fsync,
   * rename) and the identity directory fsynced, then `state.promoted` logged, and only then the previous generation
   * deleted. `pointer` is everything but the generation, the time and the assets, which this writer fills in.
   */
  async promote<P extends Pointer>(
    pointer: Omit<P, 'generation' | 'savedAt' | 'assets'>,
    identity: string,
  ): Promise<P> {
    const { fs, logger } = this.props;
    await fs.fsyncDir(this.props.genDir);
    const promoted = {
      ...pointer,
      generation: this.props.generation,
      savedAt: this.props.clock().toISOString(),
      assets: { ...this.records },
      ...(this.table === undefined ? {} : { filesTable: this.table }),
      ...(this.increments === undefined ? {} : { filesIncrements: this.increments }),
      ...(this.returned === undefined ? {} : { filesReturned: this.returned }),
      ...(this.left === undefined ? {} : { filesLeft: this.left }),
      ...(Object.keys(this.spaces).length === 0 ? {} : { spaces: { ...this.spaces } }),
    } as unknown as P;
    try {
      await fs.replaceFile(join(this.props.identityDir, 'current.json'), `${JSON.stringify(promoted)}\n`);
    } catch (error) {
      // Renamed, and only the sync after it failed: the pointer names this generation (R2-DESIGN-040).
      if (!(error instanceof ReplacedNotSynced)) throw error;
      this.renamed = true;
      throw new PromotionUnsynced(this.props.identityDir, this.props.generation, { cause: error.cause });
    }
    // From the rename on, the pointer names this generation: it is never removed, whatever fails next.
    this.renamed = true;
    try {
      await fs.fsyncDir(this.props.identityDir);
    } catch (error) {
      throw new PromotionUnsynced(this.props.identityDir, this.props.generation, { cause: error });
    }
    this.finished = true;
    this.props.promoted(promoted);
    const records = [...Object.values<AssetRecord>(this.records), ...Object.values(this.spaces).map((s) => s.files)];
    logger.info('state.promoted', {
      identity,
      generation: this.props.generation,
      bytes: records.reduce((n, r) => n + r.bytes, 0),
      files: records.reduce((n, r) => n + r.files, 0),
    });
    // Every generation the pointer kept and no longer keeps (film-crew R34: one stays while a promoted index refers
    // to it, and is removed when none does).
    const kept = keptGenerations(promoted);
    for (const generation of this.props.previous.filter((g) => !kept.includes(g))) {
      try {
        await fs.remove(join(this.props.identityDir, `gen-${generation.toString()}`));
      } catch (error) {
        // The new generation is promoted; the old one is an orphan the next start removes (R4). Said, not swallowed.
        logger.error('state.cleanup_failed', { identity, generation, error });
      }
    }
    return promoted;
  }

  /**
   * Removes the unpromoted generation: the previous one stays as it was. After a PromotionUnsynced it removes
   * nothing, since the pointer names this generation; the next start removes the previous one (R4).
   */
  async discard(): Promise<void> {
    if (this.finished)
      throw new Error(`generation ${this.props.generation.toString()} was promoted; it cannot be discarded`);
    this.finished = true;
    if (this.renamed) return;
    await this.props.fs.remove(this.props.genDir);
  }
}

/** Throws StateStoreCorrupt for the first of `kept` whose `gen-<n>` is not among the identity directory's `names`. */
function requireGenerations(dir: string, kept: readonly number[], names: readonly string[]): void {
  for (const generation of kept)
    if (!names.includes(`gen-${generation.toString()}`))
      throw new StateStoreCorrupt(
        join(dir, `gen-${generation.toString()}`),
        `the pointer names it (generation ${generation.toString()}) and it is missing`,
      );
}

/** The generations a pointer keeps: the one it names, and every one a channel's files index refers to (film-crew R34). */
function keptGenerations(pointer: Pointer): number[] {
  const increments = pointer.kind === 'channel' ? (pointer.filesIncrements?.generations ?? []) : [];
  // And every one a team space's index refers to (model-training-team R29).
  const spaces =
    pointer.kind === 'channel'
      ? Object.values(pointer.spaces ?? {}).flatMap((saved) => saved.increments?.generations ?? [])
      : [];
  return [...new Set([pointer.generation, ...increments, ...spaces])];
}

/** Whether `value` is a resume record: exactly its five fields, each of its type. */
function isResumeRecord(value: unknown): value is ResumeRecord {
  return (
    isRecordObject(value) &&
    Object.keys(value).sort(byCodeUnit).join() === 'at,conversation,message,resume,user' &&
    typeof value['resume'] === 'boolean' &&
    ['user', 'conversation', 'message', 'at'].every((key) => typeof value[key] === 'string' && value[key] !== '')
  );
}

/** Whether `value` is a deleted returned file's entry (files-delete-rename R17): exactly its five fields. */
function isFilesDeletedEntry(value: unknown): value is FilesDeletedEntry {
  if (!isRecordObject(value) || Object.keys(value).sort(byCodeUnit).join() !== 'at,ids,path,sha256,size') return false;
  const { ids, path, size, sha256, at } = value;
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id) => typeof id === 'string' && RETURNED_FILE_ID.test(id)) &&
    typeof path === 'string' &&
    path !== '' &&
    isWhole(size, 0) &&
    typeof sha256 === 'string' &&
    SHA256.test(sha256) &&
    typeof at === 'string' &&
    at !== ''
  );
}

/** Whether a stored value is a whole number from `least`. */
function isWhole(value: unknown, least: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= least;
}

const SHA256 = /^[0-9a-f]{64}$/;

/**
 * A returned file's id (agent-files R12a): what a reply's file record carries, 32 lowercase hex, drawn from 16 random
 * bytes. `0123456789abcdef0123456789abcdef` matches; `../files.tar`, `0123ABCD…` and 31 or 33 hex do not
 * (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24). The one pattern the saved record, the space's download
 * and the saved files' download check (the short review of 2026-12-06, low 9: it was written three times).
 */
export const RETURNED_FILE_ID = /^[0-9a-f]{32}$/;

/** Whether `value` is one saved returned file: exactly its fields, `folder` optional. */
function isSavedReturned(value: unknown): value is SavedReturnedFile {
  if (!isRecordObject(value)) return false;
  const allowed = ['conversation', 'folder', 'id', 'name', 'sha256', 'size'];
  return (
    Object.keys(value).every((key) => allowed.includes(key)) &&
    typeof value['id'] === 'string' &&
    RETURNED_FILE_ID.test(value['id']) &&
    typeof value['name'] === 'string' &&
    isWhole(value['size'], 0) &&
    typeof value['sha256'] === 'string' &&
    SHA256.test(value['sha256']) &&
    typeof value['conversation'] === 'string' &&
    (value['folder'] === undefined || typeof value['folder'] === 'string')
  );
}

/** What is wrong with one entry of a files index, or undefined: a folder, or a file in a generation the pointer keeps. */
function indexEntryProblem(entry: unknown, kept: ReadonlySet<number>): string | undefined {
  if (!isRecordObject(entry) || typeof entry['path'] !== 'string' || entry['path'] === '')
    return 'an entry without a path';
  const path = entry['path'];
  // A restore writes `channel/<path>` into the space's holder: a path the store did not write — one that leaves the
  // space — is corrupt, as anything else it did not write is.
  if (path.startsWith('/') || path.split('/').some((part) => part === '' || part === '.' || part === '..'))
    return `${JSON.stringify(path)}: not a path below the space's root`;
  if (typeof entry['mtimeMs'] !== 'number' || !Number.isFinite(entry['mtimeMs'])) return `${path}: mtimeMs`;
  if (entry['kind'] === 'dir') return undefined;
  if (entry['kind'] !== 'file') return `${path}: kind must be "dir" or "file"`;
  if (!isWhole(entry['generation'], 1) || !kept.has(entry['generation']))
    return `${path}: its generation is not one the pointer keeps`;
  if (!isWhole(entry['offset'], 0) || !isWhole(entry['size'], 0)) return `${path}: offset and size`;
  return typeof entry['sha256'] === 'string' && SHA256.test(entry['sha256']) ? undefined : `${path}: sha256`;
}

/** What is wrong with a parsed `files-index.json`, or undefined (film-crew R34). */
function filesIndexProblem(value: unknown, kept: ReadonlySet<number>): string | undefined {
  if (!isRecordObject(value) || !Array.isArray(value['entries'])) return 'expected {bounds, entries}';
  // The bounds a restore applies before its first file: only what a `size` call could have left (R32).
  const bounds = channelBoundsProblem(value['bounds']);
  if (bounds !== undefined) return bounds;
  for (const entry of value['entries'] as unknown[]) {
    const problem = indexEntryProblem(entry, kept);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function matches(
  i: { kind: 'agent' | 'channel'; identity: string; agent?: AgentIdentity },
  selector: StateSelector,
): boolean {
  if ('all' in selector) return true;
  if (selector.name === undefined)
    return i.kind === 'channel'
      ? i.identity === selector.channel
      : present(i.agent, 'identity agent').channel === selector.channel;
  if (i.kind !== 'agent') return false;
  const agent = present(i.agent, 'identity agent');
  return agent.channel === selector.channel && agent.name === selector.name && agent.team === (selector.team ?? null);
}

/**
 * What is wrong with the parts of a reset's or an erase's selector, checked before any path is formed (R5): `channel=`
 * and `name=` must be channel names, `team=` a team id. Only the parts' patterns: which parts may be combined
 * (`team=` and `name=` need `channel=`, `team=` needs `name=`) is each caller's check (cli/state.ts, server.ts).
 */
export function selectorProblem(selector: {
  readonly channel?: string;
  readonly name?: string;
  readonly team?: string;
}): string | undefined {
  if (selector.channel !== undefined && !NAME_PATTERN.test(selector.channel))
    return `channel=${selector.channel} is not a valid channel name`;
  if (selector.name !== undefined && !NAME_PATTERN.test(selector.name))
    return `name=${selector.name} is not a valid agent name`;
  if (selector.team !== undefined && !TEAM_ID_PATTERN.test(selector.team))
    return `team=${selector.team} is not a valid team name`;
  return undefined;
}

function parseFull(raw: Buffer, file: string): (AgentAsset | ChannelAsset)[] {
  try {
    const o = JSON.parse(raw.toString('utf8')) as { assets?: unknown };
    if (
      Array.isArray(o.assets) &&
      o.assets.every((a) => ['memory', 'workspace', 'board', 'files'].includes(a as string))
    )
      return o.assets as (AgentAsset | ChannelAsset)[];
  } catch (error) {
    throw new StateStoreCorrupt(file, `not JSON (${(error as Error).name})`);
  }
  throw new StateStoreCorrupt(file, 'expected {"assets": [...]}');
}

/** Parses a pointer, strictly: a malformed one is StateStoreCorrupt, never a guess. */
export function parsePointer(raw: Buffer, file: string): Pointer {
  let o: unknown;
  try {
    o = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    throw new StateStoreCorrupt(file, `not JSON (${(error as Error).name})`);
  }
  // A function declaration, not a const arrow: TypeScript only narrows a later check (`assets`, below) past a call
  // to a never-returning function when it is one of these (confirmed with a minimal repro under this tsconfig).
  function bad(what: string): never {
    throw new StateStoreCorrupt(file, what);
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) bad('not an object');
  const pointer = o as Record<string, unknown>;
  if (pointer['kind'] !== 'agent' && pointer['kind'] !== 'channel') bad('kind must be "agent" or "channel"');
  if (
    typeof pointer['generation'] !== 'number' ||
    !Number.isInteger(pointer['generation']) ||
    pointer['generation'] < 1
  )
    bad('generation must be a whole number from 1');
  if (typeof pointer['savedAt'] !== 'string') bad('savedAt must be a string');
  const assets = pointer['assets'] as Record<string, unknown> | null;
  if (typeof assets !== 'object' || assets === null) bad('assets must be an object');
  checkPointerAssets(pointer, assets, bad);
  if (pointer['kind'] === 'agent') checkAgentPointerFields(pointer, bad);
  else checkChannelPointerFields(pointer, assets, bad);
  return o as Pointer;
}

/** Each entry of a pointer's `assets`: a known asset of its kind, and exactly {bytes, files, sha256}. */
function checkPointerAssets(
  pointer: Record<string, unknown>,
  assets: Record<string, unknown>,
  bad: (what: string) => never,
): void {
  const allowed = pointer['kind'] === 'agent' ? ['memory', 'workspace'] : ['board', 'files'];
  for (const [asset, record] of Object.entries(assets)) {
    if (!allowed.includes(asset)) bad(`assets.${asset} is not a ${String(pointer['kind'])}'s asset`);
    if (!isRecordObject(record)) bad(`assets.${asset} must be {bytes, files, sha256}`);
    const r = record;
    if (
      typeof r['bytes'] !== 'number' ||
      typeof r['files'] !== 'number' ||
      typeof r['sha256'] !== 'string' ||
      !/^[0-9a-f]{64}$/.test(r['sha256'])
    )
      bad(`assets.${asset} must be {bytes, files, sha256}`);
  }
}

/** An agent pointer's own fields: recipe, image, source, schema and handle as strings, and lastDelivery. */
function checkAgentPointerFields(pointer: Record<string, unknown>, bad: (what: string) => never): void {
  for (const key of ['recipe', 'image', 'source', 'schema', 'handle'])
    if (typeof pointer[key] !== 'string') bad(`${key} must be a string`);
  if (pointer['lastDelivery'] !== null && typeof pointer['lastDelivery'] !== 'string')
    bad('lastDelivery must be a string or null');
  const ladder = pointer['ladder'];
  if (ladder === undefined) return;
  if (
    !isRecordObject(ladder) ||
    Object.keys(ladder).sort(byCodeUnit).join() !== 'id,model' ||
    typeof ladder['id'] !== 'string' ||
    typeof ladder['model'] !== 'string'
  )
    bad('ladder must be {id, model}, two strings');
}

/** A channel pointer's own fields: team, memoryTainted, and filesTable (agent-files R15) when it is saved. */
function checkChannelPointerFields(
  pointer: Record<string, unknown>,
  assets: Record<string, unknown>,
  bad: (what: string) => never,
): void {
  if (typeof pointer['team'] !== 'string') bad('team must be a string');
  if (typeof pointer['memoryTainted'] !== 'boolean') bad('memoryTainted must be true or false');
  const table = pointer['filesTable'];
  if (table !== undefined && !isRecordObject(table)) bad('filesTable must be {bytes, files, sha256}');
  if (
    table !== undefined &&
    (typeof table['bytes'] !== 'number' ||
      typeof table['files'] !== 'number' ||
      typeof table['sha256'] !== 'string' ||
      !/^[0-9a-f]{64}$/.test(table['sha256']))
  )
    bad('filesTable must be {bytes, files, sha256}');
  if (table !== undefined && assets['files'] === undefined) bad('filesTable is saved only beside files');
  checkIncrementFields(pointer, assets, bad);
  checkSpaceFields(pointer, assets, bad);
}

/**
 * A channel pointer's saved team spaces (model-training-team R29): an object of names as team.json allows them, each
 * exactly {files} saved whole or {files, increments} in increments, as the channel's files are; only beside files.
 */
function checkSpaceFields(
  pointer: Record<string, unknown>,
  assets: Record<string, unknown>,
  bad: (what: string) => never,
): void {
  const spaces = pointer['spaces'];
  if (spaces === undefined) return;
  if (!isRecordObject(spaces) || Object.keys(spaces).length === 0) bad('spaces must be an object naming a space');
  if (assets['files'] === undefined) bad('spaces are saved only beside files');
  const incremental = pointer['filesIncrements'] !== undefined;
  for (const [name, saved] of Object.entries(spaces)) checkSavedSpace(name, saved, incremental, bad);
}

/**
 * Where a file list of a channel pointer may be saved: `filesLeft`, what a stop left unsaved, only in increments
 * (film-crew R34); `filesReturned` beside the files whole too (image-generation R39, the owner, 2026-12-06).
 */
function savedBeside(key: string, incremental: boolean, files: boolean, bad: (what: string) => never): void {
  if (key === 'filesLeft' && !incremental) bad(`${key} is saved only beside filesIncrements`);
  if (!files) bad(`${key} is saved only beside files`);
}

/** A channel pointer's fields for files saved in increments (film-crew R34): each well formed, and only beside files. */
function checkIncrementFields(
  pointer: Record<string, unknown>,
  assets: Record<string, unknown>,
  bad: (what: string) => never,
): void {
  const increments = pointer['filesIncrements'];
  if (increments !== undefined) {
    const generations: unknown = isRecordObject(increments) ? increments['generations'] : undefined;
    if (
      !isRecordObject(increments) ||
      !Array.isArray(generations) ||
      !generations.every((g) => isWhole(g, 1)) ||
      !isWhole(increments['bytes'], 0) ||
      !isWhole(increments['entries'], 1)
    )
      bad('filesIncrements must be {generations, bytes, entries}');
    if (assets['files'] === undefined) bad('filesIncrements is saved only beside files');
  }
  for (const key of ['filesReturned', 'filesLeft']) {
    const record = pointer[key];
    if (record === undefined) continue;
    if (
      !isRecordObject(record) ||
      typeof record['bytes'] !== 'number' ||
      typeof record['files'] !== 'number' ||
      typeof record['sha256'] !== 'string' ||
      !SHA256.test(record['sha256'])
    )
      bad(`${key} must be {bytes, files, sha256}`);
    savedBeside(key, increments !== undefined, assets['files'] !== undefined, bad);
  }
}

/** One saved team space of a channel pointer (R29): `{files}`, or `{files, increments}` when the files are in increments. */
function checkSavedSpace(name: string, saved: unknown, incremental: boolean, bad: (what: string) => never): void {
  if (!SAVED_SPACE_NAME.test(name)) bad(`spaces.${name}: not a space name`);
  const want = incremental ? 'files,increments' : 'files';
  if (!isRecordObject(saved) || Object.keys(saved).sort(byCodeUnit).join() !== want)
    bad(
      `spaces.${name} must be ${incremental ? '{files, increments}, as the files are saved in increments' : '{files}'}`,
    );
  if (!isAssetRecord(saved['files'])) bad(`spaces.${name}.files must be {bytes, files, sha256}`);
  if (incremental && !isIncrements(saved['increments']))
    bad(`spaces.${name}.increments must be {generations, bytes, entries}`);
}

/** Whether a stored value is an asset's record: {bytes, files, sha256}, the counts whole and the hash 64 hex. */
function isAssetRecord(value: unknown): boolean {
  return (
    isRecordObject(value) &&
    isWhole(value['bytes'], 0) &&
    isWhole(value['files'], 0) &&
    typeof value['sha256'] === 'string' &&
    SHA256.test(value['sha256'])
  );
}

/** Whether a stored value is what a pointer says of increments: {generations, bytes, entries}. */
function isIncrements(value: unknown): boolean {
  const generations: unknown = isRecordObject(value) ? value['generations'] : undefined;
  return (
    isRecordObject(value) &&
    Array.isArray(generations) &&
    generations.every((g) => isWhole(g, 1)) &&
    isWhole(value['bytes'], 0) &&
    isWhole(value['entries'], 1)
  );
}

/** Whether a pointer's field is a plain object whose fields can be read: never null, an array or a scalar. */
function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
