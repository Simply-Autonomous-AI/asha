// `asha --notes team=<team> [kind=<kind>] [channel=<channel> user=<id>]` (docs/plans/archive/team-notes.md R17): a team's
// notes, one line a note, through `GET /v1/notes` when a daemon answers, else from the files under the daemon's lock,
// as `--list-state` reads them. Every argument is checked before any path is formed or any request is sent.

import { notesQueryProblem } from '../daemon/notes/service.js';
import { boundedSignal } from '../shared/abort.js';
import { present } from '../shared/assert-present.js';
import { daemonRefusedLine } from '../shared/lines.js';
import { Routes, type NotesListResponse, type TeamNote } from '../shared/protocol.js';
import { EXIT, findDaemonAfterStop, type Ctx } from './commands.js';
import { offline } from './state.js';

/** The command line's one form (R17), the `✗` line of any other. */
const NOTES_USAGE = '--notes takes team=<team> [kind=<kind>] [channel=<channel> user=<id>]';

/** The arguments `--notes` takes, each at most once. */
const NOTES_KEYS = ['team', 'kind', 'channel', 'user'] as const;

/** `--notes`' query: its team, and the kind, channel and user when given. */
interface NotesQuery {
  readonly team: string;
  readonly kind: string | undefined;
  readonly channel: string | undefined;
  readonly user: string | undefined;
}

/** The arguments as a query, or the `✗` line's text: the usage for a malformed line, else the argument at fault. */
function parseNotesArgs(argv: readonly string[]): NotesQuery | string {
  // Every return typed as the result, as parseResetArgs' are (sonarjs/function-return-type).
  const result = (r: NotesQuery | string): NotesQuery | string => r;
  const values = new Map<string, string>();
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const key = arg.slice(0, Math.max(eq, 0));
    if (!(NOTES_KEYS as readonly string[]).includes(key) || values.has(key)) return result(NOTES_USAGE);
    values.set(key, arg.slice(eq + 1));
  }
  const team = values.get('team');
  if (team === undefined) return result(NOTES_USAGE);
  const query = { team, kind: values.get('kind'), channel: values.get('channel'), user: values.get('user') };
  return result(notesQueryProblem(query) ?? query);
}

/** One note's line (R17): `<at> server …` or `<at> user <channel>/<user> …`, its text as JSON, its evidence. */
function noteLine(note: TeamNote): string {
  const where =
    note.scope === 'server'
      ? 'server'
      : `user ${present(note.channel, "a user note's channel")}/${present(note.user, "a user note's user")}`;
  return `${note.at} ${where} ${note.kind} ${note.key} ${note.author} ${JSON.stringify(note.text)} [${note.evidence.join(',')}]`;
}

/** The notes through the daemon, or offline with none answering; undefined once a failure is printed. */
async function listedNotes(ctx: Ctx, query: NotesQuery): Promise<NotesListResponse | undefined> {
  const daemon = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (daemon.kind === 'failed') return undefined;
  const filter = {
    ...(query.kind === undefined ? {} : { kind: query.kind }),
    ...(query.channel === undefined ? {} : { channel: query.channel }),
    ...(query.user === undefined ? {} : { user: query.user }),
  };
  if (daemon.kind === 'running') {
    const url = new URL(`http://127.0.0.1:${String(daemon.port)}${Routes.notes}`);
    for (const [key, value] of Object.entries({ team: query.team, ...filter })) url.searchParams.set(key, value);
    const response = await ctx.fetch(url.toString(), {
      headers: { authorization: `Bearer ${daemon.credential}` },
      signal: boundedSignal(ctx.timing.streamIdleMs),
    });
    if (!response.ok) {
      ctx.stderr(daemonRefusedLine('refused the notes listing', response.status, await response.text()));
      return undefined;
    }
    return (await response.json()) as NotesListResponse;
  }
  return offline(ctx, (_state, notes) => notes.listNotes(query.team, filter), { notes: [], files: 0, bytes: 0 });
}

/** `asha --notes …` (R17): one line a note, newest first, then the total; `no notes for team <team>`; exit 0. */
export async function notesCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const query = parseNotesArgs(argv);
  if (typeof query === 'string') {
    ctx.stderr(`✗ ${query}\n`);
    return EXIT.usage;
  }
  const listed = await listedNotes(ctx, query);
  if (listed === undefined) return EXIT.failed;
  if (listed.notes.length === 0) {
    ctx.stdout(`no notes for team ${query.team}\n`);
    return EXIT.ok;
  }
  for (const note of listed.notes) ctx.stdout(`${noteLine(note)}\n`);
  ctx.stdout(`total ${String(listed.notes.length)} notes, ${String(listed.bytes)} bytes\n`);
  return EXIT.ok;
}
