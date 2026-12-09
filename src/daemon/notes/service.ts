// The notes routes' answers (docs/plans/archive/team-notes.md R4–R7, R12, R13, R17): who may read and write a team's notes,
// checked in R6's order — the body's shape, membership, the team's declaration, the delivery held, the kinds, the
// writer, the values, the users cap — the first failing check answering; every refusal logged with its detail.

import { NOTE_KIND_PATTERN, noteValueProblem, readShape, writeShape } from '../../shared/notes.js';
import {
  NAME_PATTERN,
  userIdProblem,
  type NoteScope,
  type NotesListResponse,
  type NotesReadResponse,
  type NotesRefusal,
  type NotesWriteResponse,
  type WelcomeNotes,
} from '../../shared/protocol.js';
import type { TeamNotes } from '../definitions/index.js';
import type { Logger } from '../log.js';
import { NOTES_TEAM_ID, type TeamNotesStore } from './index.js';

/** A body that did not parse (R6 step 1): its parser's message, which names no byte of it. */
export class NotesBodyUnparsed {
  constructor(readonly message: string) {}
}

/** The caller of a notes route, as the supervisor knows it from the token (R4, R5): never from the body. */
export interface NotesCaller {
  readonly handle: string;
  /** Its team's id; null for an agent launched alone. */
  readonly team: string | null;
  /** It was launched with its team (memberTarget): not alone, not by the space route, not by a member's launch. */
  readonly teamMember: boolean;
  /** Its member name in its team (`launch.name`). */
  readonly member: string | null;
  /** Its team's declaration; undefined for a team without notes. */
  readonly notes: TeamNotes | undefined;
  readonly channel: string;
  /** The conversations it holds a delivery in now. */
  readonly held: readonly string[];
  /** A conversation's asker as the channel records it; undefined when unknown. */
  readonly askerOf: (conversation: string) => string | undefined;
}

/** A route's answer: its value, or a refusal with its detail (R6). */
export type NotesAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: NotesRefusal; readonly detail: string };

/** What `GET /v1/notes` takes (R17), each checked before any path is formed. */
export interface NotesListQuery {
  readonly team: string;
  readonly kind?: string;
  readonly channel?: string;
  readonly user?: string;
}

/** The welcome's `notes` for `member` of a team that declares them (R12): every kind, and whether it writes it. */
export function welcomeNotes(notes: TeamNotes, member: string): WelcomeNotes {
  return {
    kinds: notes.kinds.map((k) => ({ kind: k.kind, scope: k.scope, write: k.writers.includes(member) })),
  };
}

/**
 * The problem with a `GET /v1/notes` query (R17), naming the argument, or undefined: `team` against the team-id rule,
 * `kind` against R3's, `channel` against NAME_PATTERN, `user` against the user-ID rule; `channel` and `user` together.
 */
export function notesQueryProblem(query: {
  readonly team: string | undefined;
  readonly kind: string | undefined;
  readonly channel: string | undefined;
  readonly user: string | undefined;
}): string | undefined {
  const { team, kind, channel, user } = query;
  if (team === undefined || !NOTES_TEAM_ID.test(team)) return `team: ${JSON.stringify(team ?? '')} is not a team's id`;
  if (kind !== undefined && !NOTE_KIND_PATTERN.test(kind))
    return `kind: ${JSON.stringify(kind)} is not 1 to 32 lowercase letters, digits and hyphens, starting with a letter`;
  if ((channel === undefined) !== (user === undefined)) return 'channel and user: given together, or neither';
  if (channel !== undefined && !NAME_PATTERN.test(channel))
    return `channel: ${JSON.stringify(channel)} does not match ${String(NAME_PATTERN)}`;
  const userProblem = user === undefined ? undefined : userIdProblem(user, { isDefault: false });
  if (userProblem !== undefined) return `user: ${userProblem}`;
  return undefined;
}

/** What the service is built with: the store, the scopes offered (R2) and the daemon's logger. */
export interface TeamNotesServiceProps {
  readonly store: TeamNotesStore;
  readonly scopes: readonly NoteScope[];
  readonly logger: Logger;
}

/** R6's steps 2 to 4 passed: the caller's team, its declaration, the conversation's user. */
interface Admitted {
  readonly team: string;
  readonly member: string;
  readonly notes: TeamNotes;
  readonly user: string;
}

type Refused = { readonly ok: false; readonly reason: NotesRefusal; readonly detail: string };

/** The notes routes' answers (R4–R7, R13). */
export class TeamNotesService {
  constructor(private readonly props: TeamNotesServiceProps) {}

  /** A refusal, logged `team_notes.refused` at warn with its detail (R13). */
  private refused(caller: NotesCaller, route: 'read' | 'write', reason: NotesRefusal, detail: string): Refused {
    this.props.logger.warn('team_notes.refused', { team: caller.team, handle: caller.handle, route, reason, detail });
    return { ok: false, reason, detail };
  }

  /** R6's steps 2 to 4: membership, the team's declaration, the delivery held and its asker. */
  private admit(
    caller: NotesCaller,
    conversation: string,
  ): Admitted | { readonly reason: NotesRefusal; readonly detail: string } {
    if (!caller.teamMember || caller.team === null || caller.member === null)
      return {
        reason: 'not_a_member',
        detail: `${caller.handle} is not a member launched with its team: a team's notes are read and written by its own members`,
      };
    if (caller.notes === undefined)
      return { reason: 'no_notes', detail: `team ${caller.team} declares no notes in its team.json` };
    const user = caller.askerOf(conversation);
    if (user === undefined || !caller.held.includes(conversation))
      return { reason: 'no_delivery', detail: `${caller.handle} holds no delivery in conversation ${conversation}` };
    return { team: caller.team, member: caller.member, notes: caller.notes, user };
  }

  /** R6 step 5: the first kind the team does not declare, as its refusal's detail. */
  private static unknownKind(admitted: Admitted, kinds: readonly string[]): string | undefined {
    const declared = admitted.notes.kinds.map((k) => k.kind);
    const unknown = kinds.find((k) => !declared.includes(k));
    return unknown === undefined
      ? undefined
      : `team ${admitted.team} declares no note kind ${unknown}; its kinds: ${declared.join(', ')}`;
  }

  /** `POST /agent/v1/notes/read` (R6, R10): the notes, newest first, logged `team_notes.read`. */
  async read(caller: NotesCaller, body: unknown): Promise<NotesAnswer<NotesReadResponse>> {
    const shape =
      body instanceof NotesBodyUnparsed
        ? { ok: false as const, detail: body.message }
        : readShape(body, this.props.scopes);
    if (!shape.ok) return this.refused(caller, 'read', 'invalid_arguments', shape.detail);
    const request = shape.value;
    const admitted = this.admit(caller, request.conversation);
    if ('reason' in admitted) return this.refused(caller, 'read', admitted.reason, admitted.detail);
    const unknown = TeamNotesService.unknownKind(admitted, request.kinds);
    if (unknown !== undefined) return this.refused(caller, 'read', 'unknown_kind', unknown);
    const notes = await this.props.store.read(admitted.team, {
      scopes: request.scopes,
      kinds: request.kinds,
      ...(request.keys === undefined ? {} : { keys: request.keys }),
      channel: caller.channel,
      user: admitted.user,
      limit: request.limit,
    });
    this.props.logger.info('team_notes.read', {
      team: admitted.team,
      handle: caller.handle,
      conversation: request.conversation,
      kinds: request.kinds,
      scopes: request.scopes,
      returned: notes.map((n) => n.id),
    });
    return { ok: true, value: { notes } };
  }

  /** `POST /agent/v1/notes/write` (R6, R7): the note as stored, or a refusal with nothing written. */
  async write(caller: NotesCaller, body: unknown): Promise<NotesAnswer<NotesWriteResponse>> {
    const shape = body instanceof NotesBodyUnparsed ? { ok: false as const, detail: body.message } : writeShape(body);
    if (!shape.ok) return this.refused(caller, 'write', 'invalid_arguments', shape.detail);
    const request = shape.value;
    const admitted = this.admit(caller, request.conversation);
    if ('reason' in admitted) return this.refused(caller, 'write', admitted.reason, admitted.detail);
    const unknown = TeamNotesService.unknownKind(admitted, [request.kind]);
    if (unknown !== undefined) return this.refused(caller, 'write', 'unknown_kind', unknown);
    const kind = admitted.notes.kinds.find((k) => k.kind === request.kind);
    if (kind === undefined || !kind.writers.includes(admitted.member))
      return this.refused(
        caller,
        'write',
        'not_a_writer',
        `${admitted.member} may not write ${request.kind} notes: team ${admitted.team}'s team.json names its writers: ${(kind?.writers ?? []).join(', ')}`,
      );
    const problem = noteValueProblem(request, kind.scope);
    if (problem !== undefined) return this.refused(caller, 'write', 'invalid_arguments', problem);
    const written = await this.props.store.write({
      team: admitted.team,
      scope: kind.scope,
      kind: request.kind,
      key: request.key,
      text: request.text,
      evidence: request.evidence ?? [],
      author: admitted.member,
      origin: { channel: caller.channel, conversation: request.conversation },
      user: admitted.user,
    });
    if (!written.ok)
      return this.refused(
        caller,
        'write',
        'notes_full',
        `team ${admitted.team} keeps notes for at most 256 users; remove some with asha --reset-state`,
      );
    return { ok: true, value: { note: written.note, evicted: written.evicted } };
  }

  /** `GET /v1/notes` (R17): the query checked first, then the team's notes. */
  list(query: NotesListQuery): Promise<NotesListResponse> {
    return this.props.store.listNotes(query.team, {
      ...(query.kind === undefined ? {} : { kind: query.kind }),
      ...(query.channel === undefined ? {} : { channel: query.channel }),
      ...(query.user === undefined ? {} : { user: query.user }),
    });
  }
}
