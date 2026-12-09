// Team notes (docs/plans/archive/team-notes.md R1, R8–R11, R15–R17): small typed notes a team's members write and read, kept
// by the daemon under ASHA_HOME/state/teams/<team>/notes/ — the server scope in `server.json`, each user's in
// `user/<channel>/<key>.json`, `<key>` the first 16 hex digits of sha256("<channel>/<user>") (the memory image's per-user key rule).
// Directories 0700, files 0600, each file replaced whole (temporary, fsync, rename) by the state store's StateFs.
// Every write, file creation and removal of one team's notes runs on one promise chain per team, so a removal never
// interleaves with a write and the user cap is exact. The notes are the server's records, never an image's memory:
// no container holds them, and only the notes routes, `GET /v1/notes` and the state routes read them.

import { createHash } from 'node:crypto';
import { dirname, join, relative } from 'node:path';

import { present } from '../../shared/assert-present.js';
import { NOTES_FILE_MAX_BYTES, NOTES_FILE_MAX_NOTES, NOTES_USERS_MAX } from '../../shared/notes.js';
import { byCodeUnit } from '../../shared/order.js';
import {
  NAME_PATTERN,
  userIdProblem,
  type NoteOrigin,
  type NoteScope,
  type NotesListResponse,
  type StateAsset,
  type TeamNote,
} from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import { StateStoreCorrupt, type StateFs } from '../state/index.js';

/**
 * The team-id rule (teams.ts TEAM_ID): what `<team>` must match before a path is formed (R1). Matches "suite-notes",
 * not "../x" (https://regex101.com/?regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D*%24&testString=suite-notes%0A..%2Fx).
 */
export const NOTES_TEAM_ID = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * A user file's name (R1): 16 hex digits and `.json`. Matches "0123456789abcdef.json", not ".x.json.1.tmp"
 * (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B16%7D%5C.json%24&testString=0123456789abcdef.json%0A.x.json.1.tmp).
 */
const USER_FILE = /^[0-9a-f]{16}\.json$/;

/** The first hex digits of a sha256 a user key and a note id keep (R1, R7). */
const ID_HEX = 16;

/** A notes file's schema (R1). */
const SCHEMA = 1;

/** A note as its file holds it (R1): exactly these keys. */
interface StoredNote {
  readonly id: string;
  readonly kind: string;
  readonly key: string;
  readonly text: string;
  readonly evidence: readonly string[];
  readonly author: string;
  readonly at: string;
  readonly origin: NoteOrigin;
}

/** A notes file (R1): exactly these keys, a user file adding `channel` and `user`. */
interface NotesFile {
  readonly schema: typeof SCHEMA;
  readonly team: string;
  readonly scope: NoteScope;
  readonly channel?: string;
  readonly user?: string;
  /** The count of notes ever written to the file: the next note's ordinal is this plus one (R7). */
  readonly written: number;
  readonly notes: readonly StoredNote[];
}

const FILE_KEYS = ['schema', 'team', 'scope', 'written', 'notes'];
const USER_FILE_KEYS = ['schema', 'team', 'scope', 'channel', 'user', 'written', 'notes'];
const NOTE_KEYS = ['id', 'kind', 'key', 'text', 'evidence', 'author', 'at', 'origin'];
const ORIGIN_KEYS = ['channel', 'conversation'];

/**
 * A notes file that does not parse or breaks R1 (R11): the route fails 500 through the server's handler, never an empty
 * answer; the remedy is the team's reset.
 */
export class TeamNotesCorrupt extends Error {
  constructor(
    readonly path: string,
    readonly team: string,
    detail: string,
  ) {
    super(`team notes are corrupt: ${path}: ${detail}; remove them with asha --reset-state notes=${team}`);
    this.name = 'TeamNotesCorrupt';
  }
}

/** A path part named before it is formed (R1) is not what its rule allows: a defect in the caller, which checks first. */
export class NotesNameInvalid extends Error {
  constructor(what: string, value: string) {
    super(`${what} ${JSON.stringify(value)} cannot name a team notes file`);
    this.name = 'NotesNameInvalid';
  }
}

/** What TeamNotesStore is built with: the state directory, the state store's filesystem, its clock and logger. */
export interface TeamNotesStoreProps {
  /** ASHA_HOME/state: the notes live under its `teams/`. */
  readonly dir: string;
  readonly fs: StateFs;
  readonly clock: () => Date;
  readonly logger: Logger;
  /**
   * Saved state's git-tree check (agent-persistence R2): StateStore.guard, which throws StateInsideGitTree when
   * ASHA_HOME/state is in a git tree. Every read, write, listing, removal and the start's clean-up asks it first, so no
   * note is read from or written into a git tree.
   */
  readonly guard: () => Promise<void>;
}

/** One note to write (R7): what the caller gave, the author and origin the daemon sets, and its user. */
export interface NoteToWrite {
  readonly team: string;
  readonly scope: NoteScope;
  readonly kind: string;
  readonly key: string;
  readonly text: string;
  readonly evidence: readonly string[];
  readonly author: string;
  readonly origin: NoteOrigin;
  /** The conversation's asker: whose file a user note goes to; for a server note, the origin's user, logged only. */
  readonly user: string;
}

/** A write's outcome: the note and its evictions, or the users cap (R9), nothing written. */
export type NoteWritten =
  | { readonly ok: true; readonly note: TeamNote; readonly evicted: number }
  | { readonly ok: false; readonly reason: 'notes_full' };

/** What a read takes (R10): the scopes, kinds and keys asked for, the caller's channel and user, and the limit. */
export interface NotesQuery {
  readonly scopes: readonly NoteScope[];
  readonly kinds: readonly string[];
  readonly keys?: readonly string[];
  readonly channel: string;
  readonly user: string;
  readonly limit: number;
}

/** What a removal names (R15, R16): every team's notes, one team's, every team's of one channel, or one user's there. */
export type NotesRemoval =
  { readonly all: true } | { readonly team: string } | { readonly channel: string; readonly user?: string };

/** One removed notes file (R15, R16): its team, identity, notes and bytes. */
export interface NotesRemoved {
  readonly team: string;
  readonly identity: string;
  /** The channel of a user file; undefined for the server file and an unreadable entry. */
  readonly channel: string | undefined;
  readonly notes: number;
  readonly bytes: number;
}

/** One file of a team's notes, found on disk: where it is and how it is named in listings. */
interface FoundFile {
  readonly team: string;
  readonly path: string;
  readonly identity: string;
  readonly channel: string | undefined;
  /** A file the store does not write (a stray, a misnamed one): listed `unreadable`, removed with its team. */
  readonly stray: boolean;
}

/** `<key>` of a user file (R1): the first 16 hex digits of sha256("<channel>/<user>"), the memory image's per-user key rule. */
export function userKey(channel: string, user: string): string {
  return createHash('sha256').update(`${channel}/${user}`).digest('hex').slice(0, ID_HEX);
}

/** Every path part checked before a path is formed (R1). */
function checkTeam(team: string): void {
  if (!NOTES_TEAM_ID.test(team)) throw new NotesNameInvalid('team', team);
}
function checkChannel(channel: string): void {
  if (!NAME_PATTERN.test(channel)) throw new NotesNameInvalid('channel', channel);
}
function checkUser(user: string): void {
  if (userIdProblem(user, { isDefault: false }) !== undefined) throw new NotesNameInvalid('user', user);
}

/** Whether `value` is an object whose keys are exactly `keys`. */
function exactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

/** A stored note's problem against R1, or undefined. */
function noteProblem(note: unknown, i: number): string | undefined {
  if (!exactly(note, NOTE_KEYS)) return `notes[${String(i)}] is not exactly {${NOTE_KEYS.join(', ')}}`;
  const strings = ['id', 'kind', 'key', 'text', 'author', 'at'].every((k) => typeof note[k] === 'string');
  const evidence = note['evidence'];
  if (!strings || !Array.isArray(evidence) || evidence.some((e) => typeof e !== 'string'))
    return `notes[${String(i)}] has a field of the wrong type`;
  const origin = note['origin'];
  if (
    !exactly(origin, ORIGIN_KEYS) ||
    typeof origin['channel'] !== 'string' ||
    typeof origin['conversation'] !== 'string'
  )
    return `notes[${String(i)}].origin is not exactly {channel, conversation}`;
  return undefined;
}

/** A notes file's text parsed and checked whole against R1 for `team` and `scope`; anything else is TeamNotesCorrupt. */
function parseNotesFile(raw: Buffer, path: string, team: string, scope: NoteScope): NotesFile {
  const bad = (detail: string): TeamNotesCorrupt => new TeamNotesCorrupt(path, team, detail);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    throw bad(`not JSON (${(error as Error).name})`);
  }
  const keys = scope === 'user' ? USER_FILE_KEYS : FILE_KEYS;
  if (!exactly(parsed, keys)) throw bad(`not exactly {${keys.join(', ')}}`);
  if (parsed['schema'] !== SCHEMA || parsed['team'] !== team || parsed['scope'] !== scope)
    throw bad(`not schema ${String(SCHEMA)} of team ${team}, scope ${scope}`);
  if (scope === 'user' && (typeof parsed['channel'] !== 'string' || typeof parsed['user'] !== 'string'))
    throw bad('its channel and user are not strings');
  const notes = parsed['notes'];
  const written = parsed['written'];
  if (!Array.isArray(notes)) throw bad('notes is not a list');
  if (typeof written !== 'number' || !Number.isInteger(written) || written < notes.length)
    throw bad('written is not a whole number of at least its notes');
  const problem = notes.map((n, i) => noteProblem(n, i)).find((p) => p !== undefined);
  if (problem !== undefined) throw bad(problem);
  return parsed as unknown as NotesFile;
}

/** A file's text as written (R8): its JSON and one newline. */
function fileText(file: NotesFile): string {
  return `${JSON.stringify(file)}\n`;
}

/** A stored note as the routes answer it (R6). */
function asTeamNote(note: StoredNote, scope: NoteScope): TeamNote {
  const { id, kind, key, text, evidence, author, at, origin } = note;
  return { id, scope, kind, key, text, evidence, author, at, origin };
}

/** The note's id (R7): the first 16 hex digits of sha256 of its fields and its ordinal in its file. */
function noteId(n: NoteToWrite, ordinal: number, at: string): string {
  const channel = n.scope === 'user' ? n.origin.channel : '-';
  const user = n.scope === 'user' ? n.user : '-';
  const text = [n.team, n.scope, channel, user, String(ordinal), at, n.author, n.kind, n.key, n.text].join('\n');
  return createHash('sha256').update(text).digest('hex').slice(0, ID_HEX);
}

/** Whether a removal names a found file (R15, R16): all of it, its team's, its channel's, or its user's file there. */
function removes(which: NotesRemoval, f: FoundFile): boolean {
  if ('all' in which || 'team' in which) return true;
  if (f.channel !== which.channel) return false;
  return (
    which.user === undefined || f.identity === `${f.team}/user/${which.channel}/${userKey(which.channel, which.user)}`
  );
}

/** A note as `GET /v1/notes` lists it, with its place in its file (R17). */
interface Listed {
  readonly note: TeamNote;
  readonly pos: number;
}

/** A file's notes of `kind` (all when undefined) as R17 lists them: a user note with its channel and user. */
function listed(file: NotesFile, kind: string | undefined): Listed[] {
  return file.notes.flatMap((note, pos) =>
    kind === undefined || note.kind === kind
      ? [
          {
            note: {
              ...asTeamNote(note, file.scope),
              ...(file.scope === 'user' ? { channel: file.channel, user: file.user } : {}),
            },
            pos,
          },
        ]
      : [],
  );
}

/** R17's order: newest first, then server before user, then channel, then user, then the later in its file. */
function byListOrder(a: Listed, b: Listed): number {
  const rank = (s: NoteScope): number => (s === 'server' ? 0 : 1);
  return (
    byCodeUnit(b.note.at, a.note.at) ||
    rank(a.note.scope) - rank(b.note.scope) ||
    byCodeUnit(a.note.channel ?? '', b.note.channel ?? '') ||
    byCodeUnit(a.note.user ?? '', b.note.user ?? '') ||
    b.pos - a.pos
  );
}

/** The store of every team's notes (R1, R8–R11). */
export class TeamNotesStore {
  /** Each team's last write, file creation or removal: the next waits for it (R11). */
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly props: TeamNotesStoreProps) {}

  private get teamsDir(): string {
    return join(this.props.dir, 'teams');
  }

  private notesDir(team: string): string {
    checkTeam(team);
    return join(this.teamsDir, team, 'notes');
  }

  private serverPath(team: string): string {
    return join(this.notesDir(team), 'server.json');
  }

  private userPath(team: string, channel: string, user: string): string {
    checkChannel(channel);
    checkUser(user);
    return join(this.notesDir(team), 'user', channel, `${userKey(channel, user)}.json`);
  }

  /** `fn` run on the team's chain (R11): after the team's last change has settled, whatever its outcome. */
  private onChain<T>(team: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(team) ?? Promise.resolve()).then(fn);
    this.chains.set(
      team,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async readFile(path: string, team: string, scope: NoteScope): Promise<NotesFile | undefined> {
    const raw = await this.props.fs.readFile(path);
    return raw === undefined ? undefined : parseNotesFile(raw, path, team, scope);
  }

  /**
   * The notes of the requested scopes, kinds and keys for the caller's channel and user (R10): newest first, then a
   * user note before a server note, then the later in its file; at most `limit`. Creates nothing.
   */
  async read(team: string, query: NotesQuery): Promise<TeamNote[]> {
    await this.props.guard();
    const found: { readonly note: StoredNote; readonly scope: NoteScope; readonly pos: number }[] = [];
    for (const scope of query.scopes) {
      const path = scope === 'server' ? this.serverPath(team) : this.userPath(team, query.channel, query.user);
      const file = await this.readFile(path, team, scope);
      for (const [pos, note] of (file?.notes ?? []).entries())
        if (query.kinds.includes(note.kind) && (query.keys === undefined || query.keys.includes(note.key)))
          found.push({ note, scope, pos });
    }
    const scopeRank = (s: NoteScope): number => (s === 'user' ? 0 : 1);
    found.sort((a, b) => byCodeUnit(b.note.at, a.note.at) || scopeRank(a.scope) - scopeRank(b.scope) || b.pos - a.pos);
    return found.slice(0, query.limit).map((f) => asTeamNote(f.note, f.scope));
  }

  /**
   * One note written (R7–R9, R11), on the team's chain: appended to its file, the file's oldest notes removed first
   * until it fits 500 notes and 262,144 bytes, each logged; a 257th user file refused `notes_full`, nothing written.
   * The note is renamed into place before this settles.
   */
  async write(n: NoteToWrite): Promise<NoteWritten> {
    await this.props.guard();
    const path = n.scope === 'server' ? this.serverPath(n.team) : this.userPath(n.team, n.origin.channel, n.user);
    return this.onChain(n.team, async () => {
      const before = await this.readFile(path, n.team, n.scope);
      if (before === undefined && n.scope === 'user' && (await this.userFiles(n.team)) >= NOTES_USERS_MAX) {
        this.props.logger.warn('team_notes.full', { team: n.team, users: NOTES_USERS_MAX });
        return { ok: false, reason: 'notes_full' } as const;
      }
      const at = this.props.clock().toISOString();
      const written = (before?.written ?? 0) + 1;
      const note: StoredNote = {
        id: noteId(n, written, at),
        kind: n.kind,
        key: n.key,
        text: n.text,
        evidence: n.evidence,
        author: n.author,
        at,
        origin: n.origin,
      };
      const notes = [...(before?.notes ?? []), note];
      const make = (kept: readonly StoredNote[]): NotesFile => ({
        schema: SCHEMA,
        team: n.team,
        scope: n.scope,
        ...(n.scope === 'user' ? { channel: n.origin.channel, user: n.user } : {}),
        written,
        notes: kept,
      });
      let evicted = 0;
      let file = make(notes);
      while (file.notes.length > NOTES_FILE_MAX_NOTES || Buffer.byteLength(fileText(file)) > NOTES_FILE_MAX_BYTES) {
        const gone = present(file.notes[0], 'the oldest note, since the newest alone always fits');
        this.props.logger.info('team_notes.evicted', {
          team: n.team,
          scope: n.scope,
          channel: n.scope === 'user' ? n.origin.channel : gone.origin.channel,
          user: n.scope === 'user' ? n.user : null,
          id: gone.id,
          kind: gone.kind,
          key: gone.key,
          at: gone.at,
        });
        evicted += 1;
        file = make(file.notes.slice(1));
      }
      const text = fileText(file);
      await this.ensureDir(dirname(path));
      await this.props.fs.replaceFile(path, text);
      this.props.logger.info('team_notes.written', {
        team: n.team,
        scope: n.scope,
        channel: n.origin.channel,
        conversation: n.origin.conversation,
        user: n.user,
        kind: n.kind,
        key: n.key,
        id: note.id,
        author: n.author,
        text: n.text,
        evidence: n.evidence,
        bytes: Buffer.byteLength(text),
      });
      return { ok: true, note: asTeamNote(note, n.scope), evicted } as const;
    });
  }

  /** The count of a team's user files (R9). */
  private async userFiles(team: string): Promise<number> {
    const users = join(this.notesDir(team), 'user');
    let count = 0;
    for (const channel of (await this.props.fs.list(users)) ?? [])
      if (channel.kind === 'directory')
        count += ((await this.props.fs.list(join(users, channel.name))) ?? []).filter(
          (e) => e.kind === 'file' && USER_FILE.test(e.name),
        ).length;
    return count;
  }

  /**
   * Creates a notes directory when it does not exist, then fsyncs each directory above it up to the state directory's
   * parent, so the new directories survive a crash (as StateStore.ensureDir).
   */
  private async ensureDir(dir: string): Promise<void> {
    if ((await this.props.fs.list(dir)) !== undefined) return;
    await this.props.fs.mkdirp(dir);
    const top = dirname(this.props.dir);
    for (
      let parent = dirname(dir);
      relative(top, parent) !== '' && !relative(top, parent).startsWith('..');
      parent = dirname(parent)
    )
      await this.props.fs.fsyncDir(parent);
    await this.props.fs.fsyncDir(top);
  }

  /** The teams with a notes folder, by name; a name that is not a team's is skipped (the walk refuses links). */
  private async teams(): Promise<string[]> {
    return ((await this.props.fs.list(this.teamsDir)) ?? [])
      .filter((e) => e.kind === 'directory' && NOTES_TEAM_ID.test(e.name))
      .map((e) => e.name)
      .sort(byCodeUnit);
  }

  /** Every file under one team's notes, the server's first, then each channel's users in name order. */
  private async files(team: string): Promise<FoundFile[]> {
    const dir = this.notesDir(team);
    const out: FoundFile[] = [];
    for (const e of ((await this.props.fs.list(dir)) ?? []).sort((a, b) => byCodeUnit(a.name, b.name))) {
      if (e.name === 'server.json' && e.kind === 'file')
        out.push({ team, path: join(dir, e.name), identity: `${team}/server`, channel: undefined, stray: false });
      else if (e.name !== 'user' || e.kind !== 'directory')
        out.push({ team, path: join(dir, e.name), identity: `${team}/${e.name}`, channel: undefined, stray: true });
    }
    const users = join(dir, 'user');
    for (const c of ((await this.props.fs.list(users)) ?? []).sort((a, b) => byCodeUnit(a.name, b.name))) {
      if (c.kind !== 'directory' || !NAME_PATTERN.test(c.name)) {
        out.push({
          team,
          path: join(users, c.name),
          identity: `${team}/user/${c.name}`,
          channel: undefined,
          stray: true,
        });
        continue;
      }
      for (const f of ((await this.props.fs.list(join(users, c.name))) ?? []).sort((a, b) =>
        byCodeUnit(a.name, b.name),
      )) {
        const stray = f.kind !== 'file' || !USER_FILE.test(f.name);
        out.push({
          team,
          path: join(users, c.name, f.name),
          identity: `${team}/user/${c.name}/${stray ? f.name : f.name.slice(0, -'.json'.length)}`,
          channel: c.name,
          stray,
        });
      }
    }
    return out;
  }

  /** A found file read whole: its notes and bytes, or undefined for a stray or a corrupt file. */
  private async readFound(f: FoundFile): Promise<{ readonly file: NotesFile; readonly bytes: number } | undefined> {
    if (f.stray) return undefined;
    const raw = present(await this.props.fs.readFile(f.path), `${f.path}, just listed`);
    try {
      return {
        file: parseNotesFile(raw, f.path, f.team, f.channel === undefined ? 'server' : 'user'),
        bytes: raw.byteLength,
      };
    } catch (error) {
      if (error instanceof TeamNotesCorrupt) return undefined;
      throw error;
    }
  }

  /** The bytes of a path, a file or a tree, not following links. */
  private async bytesOf(path: string): Promise<number> {
    const entries = await this.props.fs.list(path).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
      throw error;
    });
    if (entries === undefined) return this.props.fs.size(path);
    let bytes = 0;
    for (const e of entries) bytes += await this.bytesOf(join(path, e.name));
    return bytes;
  }

  /**
   * Each notes file as `GET /v1/state` lists it (R15): `{kind: 'team', identity, asset: 'notes', bytes, savedAt: its
   * newest note's at, full: false, tainted: false}`; a stray or corrupt one `unreadable`, `savedAt` `unknown`, so the
   * reset that clears it can be confirmed.
   */
  async list(): Promise<StateAsset[]> {
    await this.props.guard();
    const assets: StateAsset[] = [];
    for (const team of await this.teams())
      for (const f of await this.files(team)) {
        const read = await this.readFound(f);
        if (read === undefined) {
          assets.push({
            kind: 'team',
            identity: f.identity,
            asset: 'unreadable',
            bytes: await this.bytesOf(f.path),
            savedAt: 'unknown',
            full: false,
            tainted: false,
          });
          continue;
        }
        const newest =
          [...read.file.notes]
            .map((n) => n.at)
            .sort(byCodeUnit)
            .at(-1) ?? 'unknown';
        assets.push({
          kind: 'team',
          identity: f.identity,
          asset: 'notes',
          bytes: read.bytes,
          savedAt: newest,
          full: false,
          tainted: false,
        });
      }
    return assets;
  }

  /** The files a removal names, by team (R15, R16). */
  private async named(which: NotesRemoval): Promise<FoundFile[]> {
    const teams = 'team' in which ? [which.team] : await this.teams();
    const out: FoundFile[] = [];
    for (const team of teams) out.push(...(await this.files(team)).filter((f) => removes(which, f)));
    return out;
  }

  /**
   * Removes what `which` names (R15, R16), each team's on its chain, after any write in flight: every team's notes,
   * one team's, every team's user files of a channel, or one user's file there. Each removal is logged `state.reset`
   * and returned with its notes and bytes.
   */
  async remove(which: NotesRemoval): Promise<NotesRemoved[]> {
    await this.props.guard();
    if ('team' in which) checkTeam(which.team);
    if ('channel' in which) {
      checkChannel(which.channel);
      if (which.user !== undefined) checkUser(which.user);
    }
    const removed: NotesRemoved[] = [];
    // A team whose first write is still on its chain has no folder yet: it is named too, so its removal waits for it.
    const teams =
      'team' in which ? [which.team] : [...new Set([...(await this.teams()), ...this.chains.keys()])].sort(byCodeUnit);
    for (const team of teams)
      removed.push(
        ...(await this.onChain(team, async () => {
          const files = (await this.named(which)).filter((f) => f.team === team);
          const out: NotesRemoved[] = [];
          for (const f of files) {
            const read = await this.readFound(f);
            out.push({
              team,
              identity: f.identity,
              channel: f.channel,
              notes: read?.file.notes.length ?? 0,
              bytes: read?.bytes ?? (await this.bytesOf(f.path)),
            });
          }
          if ('all' in which || 'team' in which) {
            if (files.length > 0) {
              await this.props.fs.remove(join(this.teamsDir, team));
              await this.props.fs.fsyncDir(this.teamsDir);
            }
          } else {
            for (const f of files) await this.props.fs.remove(f.path);
            for (const parent of new Set(files.map((f) => dirname(f.path)))) await this.props.fs.fsyncDir(parent);
          }
          return out;
        })),
      );
    for (const r of removed)
      this.props.logger.info('state.reset', { kind: 'team', identity: r.identity, asset: 'notes', bytes: r.bytes });
    return removed;
  }

  /**
   * A team's notes as `GET /v1/notes` and `asha --notes` show them (R17): the server's and every user's — or one user's
   * when `channel` and `user` are given — of `kind` when given; newest first, then server before user, then channel,
   * then user, then the later in its file; each user note with its channel and user. A corrupt file throws.
   */
  async listNotes(
    team: string,
    filter: { readonly kind?: string; readonly channel?: string; readonly user?: string },
  ): Promise<NotesListResponse> {
    await this.props.guard();
    const paths: { readonly path: string; readonly scope: NoteScope }[] = [];
    if (filter.channel !== undefined && filter.user !== undefined)
      paths.push({ path: this.userPath(team, filter.channel, filter.user), scope: 'user' });
    else
      for (const f of await this.files(team))
        if (!f.stray) paths.push({ path: f.path, scope: f.channel === undefined ? 'server' : 'user' });
    const found: Listed[] = [];
    let files = 0;
    let bytes = 0;
    for (const { path, scope } of paths) {
      const raw = await this.props.fs.readFile(path);
      if (raw === undefined) continue;
      const file = parseNotesFile(raw, path, team, scope);
      files += 1;
      bytes += raw.byteLength;
      found.push(...listed(file, filter.kind));
    }
    return { notes: found.toSorted(byListOrder).map((f) => f.note), files, bytes };
  }

  /**
   * At the daemon's start, before any launch (R11): every `.*.tmp` under `teams/` — a crash's leftover of
   * writePrivateFile — removed and logged `state.orphan_removed` at warn; a link or special file there is
   * StateStoreCorrupt.
   */
  async cleanupAtStart(): Promise<void> {
    await this.props.guard();
    await this.cleanDir(this.teamsDir, undefined);
  }

  private async cleanDir(dir: string, identity: string | undefined): Promise<void> {
    for (const e of ((await this.props.fs.list(dir)) ?? []).sort((a, b) => byCodeUnit(a.name, b.name))) {
      const path = join(dir, e.name);
      if (e.kind === 'directory') {
        const rel = relative(this.teamsDir, path).split('/');
        // `<team>` for the notes folder itself, `<team>/user/<channel>` for a channel's users.
        const next = rel.length === 1 ? rel[0] : rel.filter((part) => part !== 'notes').join('/');
        await this.cleanDir(path, next);
      } else if (e.kind !== 'file')
        throw new StateStoreCorrupt(
          path,
          `a ${e.kind === 'symlink' ? 'symbolic link' : 'special file'}: the store holds only directories and regular files`,
        );
      else if (e.name.startsWith('.') && e.name.endsWith('.tmp')) {
        await this.props.fs.remove(path);
        this.props.logger.warn('state.orphan_removed', { kind: 'team', identity: identity ?? '', file: e.name });
      }
    }
  }
}
