// `asha --list-state` and `asha --reset-state` (docs/plans/archive/agent-persistence.md R5, R16): what is saved, removing
// it, and erasing one user's memory. Through the daemon's control API when a daemon answers; only when none does,
// on the files themselves, holding the daemon's own lock (daemon.lock) so no daemon can start meanwhile. An erase
// needs the container runtime, so it always goes through a daemon, started if none answers.

import { access } from 'node:fs/promises';

import { LockHeld, acquirePidLock } from '../daemon/process/index.js';
import { HeldUploads } from '../daemon/files/held.js';
import { StateInsideGitTree, StateStore, nodeStateFs, selectorProblem } from '../daemon/state/index.js';
import { NOTES_TEAM_ID, TeamNotesStore } from '../daemon/notes/index.js';
import { TranscriptFolder, nodeTranscriptFiles, transcriptsDir } from '../daemon/transcripts/index.js';
import { boundedSignal } from '../shared/abort.js';
import { present } from '../shared/assert-present.js';
import { harnessPaths, insideGitTree } from '../shared/paths.js';
import {
  Routes,
  userIdProblem,
  type StateEraseEvent,
  type StateListResponse,
  type StateRefusalReason,
  type StateResetResponse,
  type StateSelector,
} from '../shared/protocol.js';
import {
  EXIT,
  findDaemonAfterStop,
  notEventStream,
  runningDaemon,
  sseEvents,
  streamCut,
  type Ctx,
} from './commands.js';
import { idleAbort, type IdleAbort } from './idle-abort.js';
import { readAnswer } from './interactive.js';
import { daemonRefusedLine, silenceLine } from '../shared/lines.js';
import {
  ERASE_CLOSED,
  ErasePrinter,
  listLines,
  narrowed,
  onlyKeptWorkspaces,
  nothingMatchesLine,
  refusalLine,
  removedLines,
} from '../shared/state-lines.js';

// Shared with the portal's page (docs/plans/archive/portal.md R15); re-exported for the CLI's own tests.
/** The arguments of `--reset-state`: the selector, `user=` for an erase, and `--yes`. */
interface ResetArgs {
  readonly selector: StateSelector;
  readonly user: string | undefined;
  readonly yes: boolean;
}

/** parseResetArgs' scan of argv: `all`, `--yes` and the once-only `key=value`s, or the problem naming what is wrong. */
type ScannedResetArgs = { readonly all: boolean; readonly yes: boolean; readonly values: Map<string, string> } | string;

/** scanResetArgs' error, typed as its result (see messageArgsProblem in commands.ts on why every return must go through one). */
function scanResetArgsProblem(message: string): ScannedResetArgs {
  return message;
}

/** scanResetArgs' success, typed the same way as scanResetArgsProblem. */
function scanResetArgsOk(all: boolean, yes: boolean, values: Map<string, string>): ScannedResetArgs {
  return { all, yes, values };
}

/** parseResetArgs' scan of its argument words, before any of them are checked against each other. */
function scanResetArgs(argv: readonly string[]): ScannedResetArgs {
  let all = false;
  let yes = false;
  const values = new Map<string, string>();
  for (const arg of argv) {
    if (arg === 'all') {
      if (all) return scanResetArgsProblem('all given twice');
      all = true;
      continue;
    }
    if (arg === '--yes') {
      yes = true;
      continue;
    }
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : '';
    if (!['channel', 'name', 'team', 'user', 'notes'].includes(key))
      return scanResetArgsProblem(`unrecognized argument: ${arg}`);
    if (values.has(key)) return scanResetArgsProblem(`${key}= given twice`);
    values.set(key, arg.slice(eq + 1));
  }
  return scanResetArgsOk(all, yes, values);
}

/** parseResetArgs' error, typed as its result (see messageArgsProblem in commands.ts on why every return must go through one). */
function resetArgsProblem(message: string): ResetArgs | string {
  return message;
}

/** parseResetArgs' success, typed the same way as resetArgsProblem. */
function resetArgsOk(args: ResetArgs): ResetArgs | string {
  return args;
}

/**
 * Parses `--reset-state`'s arguments (R5, R16): `all` or `channel=` with optional `name=` and `team=` (which needs
 * `name=`), optional `user=` and `--yes`. Each selector checked before any path is formed. Returns the problem as
 * the `✗` line's text (exit 2) when malformed.
 */
/** parseResetArgs' channel/name/team check: the problem naming what is wrong, or undefined once it is a valid selector. */
function selectorArgsProblem(
  all: boolean,
  channel: string | undefined,
  name: string | undefined,
  team: string | undefined,
): string | undefined {
  if (all === (channel !== undefined))
    return '--reset-state takes all, or channel=<channel> [name=<name> [team=<team>]]';
  if (all && (name !== undefined || team !== undefined)) return 'all names nothing else';
  if (team !== undefined && name === undefined) return 'team= needs name=';
  return selectorProblem({
    ...(channel === undefined ? {} : { channel }),
    ...(name === undefined ? {} : { name }),
    ...(team === undefined ? {} : { team }),
  });
}

/** parseResetArgs' user= check (R16): needs channel=, and a valid user ID. */
function userArgProblem(all: boolean, user: string | undefined): string | undefined {
  if (user === undefined) return undefined;
  if (all) return 'user= needs channel=: a user ID names a person only on one channel';
  return userIdProblem(user, { isDefault: false });
}

/** `--reset-state notes=<team> [--yes]` (docs/plans/archive/team-notes.md R15): every notes file of one team. */
interface NotesResetArgs {
  readonly notes: string;
  readonly yes: boolean;
}

/** parseResetArgs' `notes=` (team-notes R15): alone but for `--yes`, a team's id checked before any path is formed. */
function notesResetArgs(all: boolean, yes: boolean, values: Map<string, string>): NotesResetArgs | string {
  const team = present(values.get('notes'), 'notes=, just found');
  // Every return typed as the result, as resetArgsProblem's and resetArgsOk's are (sonarjs/function-return-type).
  const result = (r: NotesResetArgs | string): NotesResetArgs | string => r;
  if (all || values.size !== 1) return result('notes= names nothing else');
  if (!NOTES_TEAM_ID.test(team)) return result(`notes: ${JSON.stringify(team)} is not a team's id`);
  return result({ notes: team, yes });
}

function parseResetArgs(argv: readonly string[]): ResetArgs | NotesResetArgs | string {
  const scanned = scanResetArgs(argv);
  if (typeof scanned === 'string') return resetArgsProblem(scanned);
  const { all, yes, values } = scanned;
  if (values.has('notes')) return notesResetArgs(all, yes, values);
  const channel = values.get('channel');
  const name = values.get('name');
  const team = values.get('team');
  const user = values.get('user');
  const problem = selectorArgsProblem(all, channel, name, team);
  if (problem !== undefined) return resetArgsProblem(problem);
  const userProblem = userArgProblem(all, user);
  if (userProblem !== undefined) return resetArgsProblem(userProblem);
  const selector: StateSelector = all
    ? { all: true }
    : {
        channel: present(channel, 'channel, since all is false and all === (channel !== undefined) was checked'),
        ...(name === undefined ? {} : { name }),
        ...(team === undefined ? {} : { team }),
      };
  return resetArgsOk({ selector, user, yes });
}

/**
 * The saved state's files, when no daemon answers (R5): the daemon's own lock taken for the command, as a daemon
 * takes it at start, and released at its end; a live holder refuses it. Undefined once a refusal is printed.
 */
export async function offline<T>(
  ctx: Ctx,
  use: (store: StateStore, notes: TeamNotesStore, uploads: HeldUploads) => Promise<T>,
  whenNoHome: T,
): Promise<T | undefined> {
  const paths = harnessPaths(ctx.env);
  try {
    await access(paths.home);
  } catch (error) {
    // No home: nothing was ever saved, and nothing is created to say so.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return whenNoHome;
    throw error;
  }
  const logger = ctx.createLogger(paths);
  let release: () => Promise<void>;
  try {
    release = await acquirePidLock({ file: paths.daemonLock, pid: ctx.pid, isAlive: ctx.isAlive, logger });
  } catch (error) {
    if (error instanceof LockHeld) {
      ctx.stderr(`✗ ${error.message}\n`);
      return undefined;
    }
    throw error;
  }
  try {
    // The teams' notes (docs/plans/archive/team-notes.md R1, R15, R17), listed and reset with the rest, as the daemon's are.
    // Each asks saved state's git-tree check first (agent-persistence R2), as the daemon's do.
    const notes: TeamNotesStore = new TeamNotesStore({
      dir: paths.stateDir,
      fs: nodeStateFs,
      clock: () => new Date(),
      logger,
      guard: () => state.guard(),
    });
    const state: StateStore = new StateStore({
      dir: paths.stateDir,
      fs: nodeStateFs,
      logger,
      clock: () => new Date(),
      insideGitTree,
      // The channels' transcripts, listed and reset with the rest (docs/plans/archive/inspectable-logs.md R6): no daemon
      // writes them while this command holds the daemon's lock.
      transcripts: new TranscriptFolder({ dir: transcriptsDir(paths.logsDir), files: nodeTranscriptFiles }),
      notes,
    });
    // The files people sent that wait (docs/plans/archive/applications.md R81a), listed and reset as the daemon's are.
    const uploads = new HeldUploads({
      dir: paths.uploadsDir,
      logger,
      clock: () => new Date(),
      randomHex: () => {
        throw new Error('no file is taken with no daemon');
      },
      ownSecrets: () => [],
      free: () => 0,
    });
    await uploads.load();
    return await use(state, notes, uploads);
  } catch (error) {
    if (error instanceof StateInsideGitTree) {
      ctx.stderr(`✗ ${error.message}\n`);
      return undefined;
    }
    throw error;
  } finally {
    await release();
  }
}

/** Sends a request to the daemon's control API, bounded like every other short one. */
async function control(
  ctx: Ctx,
  daemon: { readonly port: number; readonly credential: string },
  route: string,
  body?: unknown,
): Promise<Response> {
  return ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${daemon.credential}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: boundedSignal(ctx.timing.streamIdleMs),
  });
}

/** What is saved, through the daemon or, with none, from the files. Undefined once a failure is printed. */
async function listed(ctx: Ctx): Promise<StateListResponse | undefined> {
  const daemon = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (daemon.kind === 'failed') return undefined;
  if (daemon.kind === 'running') {
    const response = await control(ctx, daemon, Routes.state);
    if (!response.ok) {
      ctx.stderr(daemonRefusedLine('refused the listing', response.status, await response.text()));
      return undefined;
    }
    return (await response.json()) as StateListResponse;
  }
  return offline(ctx, async (store, _notes, uploads) => uploads.listedWith(await store.list()), {
    assets: [],
    pending: [],
    totalBytes: 0,
  });
}

/** `asha --list-state` (R5): one line per saved asset and per record of unsaved deliveries, then the total; `nothing saved`. */
export async function listState(ctx: Ctx): Promise<number> {
  const found = await listed(ctx);
  if (found === undefined) return EXIT.failed;
  for (const line of listLines(found)) ctx.stdout(`${line}\n`);
  return EXIT.ok;
}

/**
 * The confirmation `all`, `channel=…` and an erase without `name=` need (R5, R16): the matching lines and total
 * printed, then on a terminal the typed word `reset` — one line read, and the input closed after it (readAnswer) —
 * off one `--yes`; anything else, the end of input or an interrupt too, is `✗ reset cancelled`.
 */
async function confirmed(ctx: Ctx, args: { readonly yes: boolean }, matching: StateListResponse): Promise<boolean> {
  for (const line of listLines(matching)) ctx.stdout(`${line}\n`);
  if (ctx.input.isTerminal) {
    ctx.stderr('type reset to remove them: ');
    if ((await readAnswer(ctx.input, ctx.signal))?.trim() === 'reset') return true;
  } else if (args.yes) {
    return true;
  }
  ctx.stderr('✗ reset cancelled\n');
  return false;
}

/** resetState's confirmation, shared by the daemon and offline paths: false once a refusal is printed. */
async function confirmMatching(ctx: Ctx, args: ResetArgs, matching: StateListResponse): Promise<boolean> {
  if (matching.assets.length === 0 && matching.pending.length === 0) {
    ctx.stderr(`${nothingMatchesLine(args.selector)}\n`);
    return false;
  }
  return confirmed(ctx, args, matching);
}

/** resetState's reset through the daemon (R5). */
async function resetThroughDaemon(
  ctx: Ctx,
  daemon: { readonly port: number; readonly credential: string },
  args: ResetArgs,
  needsConfirmation: boolean,
): Promise<number> {
  if (needsConfirmation) {
    const all = await listed(ctx);
    if (all === undefined) return EXIT.failed;
    if (!(await confirmMatching(ctx, args, narrowed(all, args.selector, false)))) return EXIT.failed;
  }
  const response = await control(ctx, daemon, Routes.stateReset, args.selector);
  if (response.status === 409) {
    const refusal = (await response.json()) as { error: string; reason: StateRefusalReason };
    ctx.stderr(`${refusalLine(refusal.reason, refusal.error, args.selector)}\n`);
    return EXIT.failed;
  }
  if (!response.ok) {
    ctx.stderr(daemonRefusedLine('refused the reset', response.status, await response.text()));
    return EXIT.failed;
  }
  for (const line of removedLines(((await response.json()) as StateResetResponse).removed)) ctx.stdout(`${line}\n`);
  return EXIT.ok;
}

/** resetState's reset offline (R5): the daemon's own lock taken for the command. */
async function resetOffline(ctx: Ctx, args: ResetArgs, needsConfirmation: boolean): Promise<number> {
  const outcome = await offline<number>(
    ctx,
    async (store, _notes, uploads) => {
      if (needsConfirmation) {
        const all = uploads.listedWith(await store.list());
        if (!(await confirmMatching(ctx, args, narrowed(all, args.selector, false)))) return EXIT.failed;
      }
      const saved = await store.reset(args.selector);
      const removed = [...(saved === 'nothing_matches' ? [] : saved), ...(await uploads.reset(args.selector))];
      if (removed.length === 0) {
        ctx.stderr(`${nothingMatchesLine(args.selector)}\n`);
        return EXIT.failed;
      }
      for (const line of removedLines(removed)) ctx.stdout(`${line}\n`);
      return EXIT.ok;
    },
    -1,
  );
  if (outcome === undefined) return EXIT.failed;
  if (outcome === -1) {
    ctx.stderr(`${nothingMatchesLine(args.selector)}\n`);
    return EXIT.failed;
  }
  return outcome;
}

/** The `✗` line when a team has no notes saved (team-notes R15). */
const noNotesLine = (team: string): string => `✗ nothing saved matches notes=${team}\n`;

/** A team's notes files in a listing (team-notes R15): what `notes=<team>` removes. */
function teamNotes(listing: StateListResponse, team: string): StateListResponse {
  const assets = listing.assets.filter((a) => a.kind === 'team' && a.identity.startsWith(`${team}/`));
  return { assets, pending: [], totalBytes: assets.reduce((n, a) => n + a.bytes, 0) };
}

/**
 * `asha --reset-state notes=<team> [--yes]` (docs/plans/archive/team-notes.md R15): the team's notes files listed and confirmed
 * as `all` is, then removed through the daemon or, with none, offline under its lock.
 */
async function resetNotes(ctx: Ctx, args: NotesResetArgs): Promise<number> {
  const daemon = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (daemon.kind === 'failed') return EXIT.failed;
  const confirm = async (listing: StateListResponse): Promise<boolean> => {
    const matching = teamNotes(listing, args.notes);
    if (matching.assets.length === 0) {
      ctx.stderr(noNotesLine(args.notes));
      return false;
    }
    return confirmed(ctx, args, matching);
  };
  if (daemon.kind === 'running') {
    const all = await listed(ctx);
    if (all === undefined || !(await confirm(all))) return EXIT.failed;
    const response = await control(ctx, daemon, Routes.stateReset, { notes: args.notes });
    if (response.status === 409) {
      const refusal = (await response.json()) as { error: string; reason: StateRefusalReason };
      ctx.stderr(refusal.reason === 'nothing_matches' ? noNotesLine(args.notes) : `✗ ${refusal.error}\n`);
      return EXIT.failed;
    }
    if (!response.ok) {
      ctx.stderr(daemonRefusedLine('refused the reset', response.status, await response.text()));
      return EXIT.failed;
    }
    for (const line of removedLines(((await response.json()) as StateResetResponse).removed)) ctx.stdout(`${line}\n`);
    return EXIT.ok;
  }
  const outcome = await offline<number>(
    ctx,
    async (store) => {
      if (!(await confirm(await store.list()))) return EXIT.failed;
      const removed = await store.resetNotes(args.notes);
      if (removed === 'nothing_matches') {
        ctx.stderr(noNotesLine(args.notes));
        return EXIT.failed;
      }
      for (const line of removedLines(removed)) ctx.stdout(`${line}\n`);
      return EXIT.ok;
    },
    -1,
  );
  if (outcome === -1) ctx.stderr(noNotesLine(args.notes));
  return outcome === undefined || outcome === -1 ? EXIT.failed : outcome;
}

/** `asha --reset-state …` (R5; with `user=`, R16's erase; `notes=`, team-notes R15). */
export async function resetState(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const args = parseResetArgs(argv);
  if (typeof args === 'string') {
    ctx.stderr(`✗ ${args}\n`);
    return EXIT.usage;
  }
  if ('notes' in args) return resetNotes(ctx, args);
  if (args.user !== undefined) return eraseUser(ctx, args);
  const needsConfirmation = 'all' in args.selector || args.selector.name === undefined;
  const daemon = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (daemon.kind === 'failed') return EXIT.failed;
  if (daemon.kind === 'running') return resetThroughDaemon(ctx, daemon, args, needsConfirmation);
  return resetOffline(ctx, args, needsConfirmation);
}

/** eraseUser's selector type: `args.selector` narrowed to the channel-selector shape `user=` requires. */
type EraseSelector = { readonly channel: string; readonly name?: string; readonly team?: string };

/** eraseUser's confirmation (R16), needed only without `name=`: the matching lines and total, then the typed word. */
async function confirmEraseSelection(ctx: Ctx, args: ResetArgs, selector: EraseSelector): Promise<number | undefined> {
  if (selector.name !== undefined) return undefined;
  const all = await listed(ctx);
  if (all === undefined) return EXIT.failed;
  const matching = narrowed(all, selector, true);
  if (matching.assets.length === 0) {
    // A kept workspace alone: the daemon says it is kept, with nothing to confirm (ruling R197).
    if (onlyKeptWorkspaces(all, selector)) return undefined;
    ctx.stderr(`${nothingMatchesLine(selector)}\n`);
    return EXIT.failed;
  }
  if (!(await confirmed(ctx, args, matching))) return EXIT.failed;
  return undefined;
}

/** eraseUser's POST, once answered: the stream of StateEraseEvent, each printed as it comes. */
async function followEraseStream(
  ctx: Ctx,
  response: Response,
  selector: EraseSelector,
  user: string,
  idle: Pick<IdleAbort, 'reset'>,
): Promise<number> {
  if (response.status === 409) {
    const refusal = (await response.json()) as { error: string; reason: StateRefusalReason };
    ctx.stderr(`${refusalLine(refusal.reason, refusal.error, selector)}\n`);
    return EXIT.failed;
  }
  if (!response.ok || response.body === null) {
    ctx.stderr(daemonRefusedLine('refused the erase', response.status, await response.text()));
    return EXIT.failed;
  }
  if (notEventStream(ctx, response, 'erase')) return EXIT.failed;
  const events = sseEvents(response.body, () => {
    idle.reset();
  });
  const printer = new ErasePrinter(ctx, user);
  for await (const raw of events) {
    const code = printer.handle(raw as StateEraseEvent);
    if (code !== undefined) return code;
  }
  ctx.stderr(ERASE_CLOSED);
  return EXIT.failed;
}

/**
 * R16's erase: through a daemon — started if none answers — as a stream of StateEraseEvent, each printed as it
 * comes; bounded by the stream's inactivity bound, which the daemon's heartbeats keep from firing while it works.
 * Exit 0 when every identity was erased (or held nothing of the user), else 1.
 */
async function eraseUser(ctx: Ctx, args: ResetArgs): Promise<number> {
  const selector = args.selector as EraseSelector;
  const user = present(args.user, 'args.user, since resetState calls eraseUser only when it is given');
  const daemon = await runningDaemon(ctx);
  if (daemon === undefined) return EXIT.failed;
  const confirmResult = await confirmEraseSelection(ctx, args, selector);
  if (confirmResult !== undefined) return confirmResult;
  // No interrupt ends an erase: --reset-state runs at the top level, whose ctx.signal nothing aborts (Ctrl-C ends asha).
  const idle = idleAbort(ctx.timing.streamIdleMs, undefined);
  const controller = idle.controller;
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.stateReset}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.credential}` },
      body: JSON.stringify({ ...selector, user }),
      signal: controller.signal,
    });
    return await followEraseStream(ctx, response, selector, user, idle);
  } catch (error) {
    if (streamCut(error)) {
      ctx.stderr(`${ERASE_CLOSED.slice(0, -1)} (${String(streamCut(error))})\n`);
      return EXIT.failed;
    }
    if (controller.signal.aborted) {
      ctx.stderr(silenceLine(ctx.timing.streamIdleMs));
      return EXIT.failed;
    }
    throw error;
  } finally {
    idle.dispose();
  }
}
