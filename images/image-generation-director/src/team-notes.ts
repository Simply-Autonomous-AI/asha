// What the Image Generation team remembers of its image models (docs/plans/archive/image-team-decides.md R2, R4, R5, R8): pure
// rules over the team's notes (docs/plans/archive/team-notes.md), with no request, no log and no import of the
// director's script (protocol.ts), which reads and writes the notes. After each of the critic's looks the director
// writes what the model that drew the picture made or missed — its id, the command and `met` or `missed`, never a word
// of the request — and before each of the writer's consults it reads those notes back, counted in builds, so one
// build's many looks are never more than one build's proof.

import { byCodeUnit } from '../../../src/shared/order.js';
import type { NotesWriteRequest, TeamNote } from '../../../src/shared/protocol.js';

/** What an item of a request asks of the model: where a thing goes in the picture, or anything else. */
export type ItemKind = 'placement' | 'other';
/** The two commands a rung draws by. */
export type NoteCommand = 'generate' | 'edit';

/** The note kind each item's kind is kept under (R1): one each, so notes of one never push the other's out of a read. */
export const NOTE_KINDS: Readonly<Record<ItemKind, 'rung-placement' | 'rung-other'>> = {
  placement: 'rung-placement',
  other: 'rung-other',
};
/** The kinds in the order they are written and read. */
const KIND_ORDER: readonly ItemKind[] = ['placement', 'other'];

/** The kinds of `kinds`, each once, placement first; `other` alone for a request with no items (R2, R5). */
export const kindsHeld = (kinds: readonly ItemKind[]): readonly ItemKind[] =>
  kinds.length === 0 ? ['other'] : KIND_ORDER.filter((kind) => kinds.includes(kind));

/** The kinds of the items `numbers` names, from 1, each once, placement first; `other` alone when the request has no
 * items, and none when it has some and `numbers` names none. */
export const kindsOfItems = (kinds: readonly ItemKind[], numbers: readonly number[]): readonly ItemKind[] =>
  kinds.length === 0 ? ['other'] : KIND_ORDER.filter((kind) => numbers.some((k) => kinds[k - 1] === kind));

/** A look's marks, by item number from 1. */
interface Marks {
  readonly met: readonly number[];
  readonly unmet: readonly number[];
}

/** One look whose verdict was read, as its notes need it: the picture's name; the command and rung that drew it; each
 * item's kind, in order; the marks; whether the critic accepted; and for a correction, the marks of the look it
 * answered. */
export interface NotedLook {
  readonly picture: string;
  readonly command: NoteCommand;
  readonly rung: string;
  readonly kinds: readonly ItemKind[];
  readonly marks: Marks;
  readonly accepted: boolean;
  readonly answered?: Marks;
}

/** A note as the director writes it: the SDK fills the conversation. */
export type NoteWrite = Omit<NotesWriteRequest, 'conversation'>;

/** Whether every item of `kind` is met; undefined when the critic marked one neither way. A request with no items is
 * met when the critic accepted the picture. */
function outcomeOf(look: NotedLook, kind: ItemKind): boolean | undefined {
  if (look.kinds.length === 0) return look.accepted;
  const own = look.kinds.flatMap((k, i) => (k === kind ? [i + 1] : []));
  const marked = own.every((k) => look.marks.met.includes(k) || look.marks.unmet.includes(k));
  return marked ? own.every((k) => look.marks.met.includes(k)) : undefined;
}

/**
 * A look's notes (R2), at most one a kind, placement first. The build's own picture writes each kind its items hold; a
 * correction only the kinds with an item not met in the look it answered, so a model is never credited with what was
 * already right. A kind with an item marked neither way is left out. Each note is the model's key,
 * `<command>:<rung>`, its outcome, and the picture's name.
 */
export function outcomeNotes(look: NotedLook): NoteWrite[] {
  const { kinds, answered } = look;
  const asked = answered === undefined ? kindsHeld(kinds) : kindsOfItems(kinds, answered.unmet);
  return asked.flatMap((kind) => {
    const met = outcomeOf(look, kind);
    if (met === undefined) return [];
    return [
      {
        kind: NOTE_KINDS[kind],
        key: `${look.command}:${look.rung}`,
        text: met ? 'outcome=met' : 'outcome=missed',
        evidence: [look.picture],
      },
    ];
  });
}

/** One model's record at one kind of item, counted in builds (R4): those it made it in, and those it only missed in. */
export interface RungCount {
  readonly command: NoteCommand;
  readonly rung: string;
  readonly kind: ItemKind;
  readonly made: number;
  readonly missed: number;
}

/** What a count reads of a note. */
export type ReadNote = Pick<TeamNote, 'kind' | 'key' | 'text' | 'evidence'> & {
  readonly origin: Pick<TeamNote['origin'], 'channel'>;
};

/** A note's key: matches "edit:qwen-image-edit-2511" and "generate:z-image"; rejects "edit:" and "redraw:x". Tester:
 * https://regex101.com/?regex=%5E(generate%7Cedit)%3A(%5Ba-z0-9%5D%5Ba-z0-9.-%5D*)%24&testString=edit%3Aqwen-image-edit-2511%0Agenerate%3Az-image%0Aedit%3A%0Aredraw%3Ax */
const NOTE_KEY = /^(generate|edit):([a-z0-9][a-z0-9.-]*)$/;
/** A note's evidence, a picture's name, its build captured: matches "b19", "b19e" and "b19e5"; rejects "b19e6" and
 * "b19.png". Tester:
 * https://regex101.com/?regex=%5E(b%5Cd%2B)(%3F%3Ae%5B2-5%5D%3F)%3F%24&testString=b19%0Ab19e%0Ab19e5%0Ab19e6%0Ab19.png */
const NOTE_PICTURE = /^(b\d+)(?:e[2-5]?)?$/;

/** A note read: its model, its kind, its outcome and its build, a channel's `b<n>`; undefined for any other note. */
function readNote(
  note: ReadNote,
): (Pick<RungCount, 'command' | 'rung' | 'kind'> & { readonly met: boolean; readonly build: string }) | undefined {
  const kind = KIND_ORDER.find((k) => NOTE_KINDS[k] === note.kind);
  const key = NOTE_KEY.exec(note.key);
  const picture = note.evidence.length === 1 ? NOTE_PICTURE.exec(note.evidence[0] ?? '') : null;
  const met = note.text === 'outcome=met';
  if (kind === undefined || key === null || picture === null || (!met && note.text !== 'outcome=missed'))
    return undefined;
  return {
    command: key[1] as NoteCommand,
    rung: key[2] ?? '',
    kind,
    met,
    build: JSON.stringify([note.origin.channel, picture[1]]),
  };
}

/**
 * The notes counted in builds, not looks (R4): a build is a note's channel with the `b<n>` its evidence opens with, and
 * for each model and kind it counts once, as made when any of its notes says so, else as missed. A note the director
 * does not write — another key, text or evidence — is counted nowhere and returned in `unread`.
 */
export function buildsOf(notes: readonly ReadNote[]): {
  readonly counts: readonly RungCount[];
  readonly unread: readonly ReadNote[];
} {
  const read = notes.map((note) => ({ note, said: readNote(note) }));
  const said = read.flatMap((r) => (r.said === undefined ? [] : [r.said]));
  const keyOf = (s: Pick<RungCount, 'command' | 'rung' | 'kind'>): string => `${s.command} ${s.rung} ${s.kind}`;
  const counts = [...new Map(said.map((s) => [keyOf(s), s])).values()].map(({ command, rung, kind }): RungCount => {
    const own = said.filter((s) => keyOf(s) === keyOf({ command, rung, kind }));
    const made = new Set(own.filter((s) => s.met).map((s) => s.build)).size;
    return { command, rung, kind, made, missed: new Set(own.map((s) => s.build)).size - made };
  });
  return { counts, unread: read.filter((r) => r.said === undefined).map((r) => r.note) };
}

/** What opens a `Note:` line of the writer's consult. */
export const NOTE_LINE_KEY = 'Note: ';
/** The most `Note:` lines a consult carries (R5). */
const NOTE_LINES_MAX = 12;

/**
 * The writer's `Note:` lines (R5): one a model and kind among `commands` and `kinds`, those with the most builds first,
 * then by command, rung and kind; at most NOTE_LINES_MAX.
 */
export function noteLines(
  counts: readonly RungCount[],
  commands: readonly NoteCommand[],
  kinds: readonly ItemKind[],
): string[] {
  return counts
    .filter((c) => commands.includes(c.command) && kinds.includes(c.kind))
    .sort(
      (a, b) =>
        b.made + b.missed - (a.made + a.missed) ||
        byCodeUnit(a.command, b.command) ||
        byCodeUnit(a.rung, b.rung) ||
        byCodeUnit(a.kind, b.kind),
    )
    .slice(0, NOTE_LINES_MAX)
    .map(
      (c) =>
        `${NOTE_LINE_KEY}${c.command} ${c.rung} ${c.kind}: made it in ${String(c.made)} builds, missed in ${String(c.missed)}`,
    );
}

/** A `Note:` line: matches "Note: edit rung-x placement: made it in 0 builds, missed in 2"; rejects "Note: free
 * words". Tester:
 * https://regex101.com/?regex=%5ENote%3A%20(generate%7Cedit)%20(%5Ba-z0-9%5D%5Ba-z0-9.-%5D*)%20(placement%7Cother)%3A%20made%20it%20in%20(%5Cd%2B)%20builds%2C%20missed%20in%20(%5Cd%2B)%24&testString=Note%3A%20edit%20rung-x%20placement%3A%20made%20it%20in%200%20builds%2C%20missed%20in%202%0ANote%3A%20free%20words */
const NOTE_LINE =
  /^Note: (generate|edit) ([a-z0-9][a-z0-9.-]*) (placement|other): made it in (\d+) builds, missed in (\d+)$/;

/** A `Note:` line read back (noteLines' inverse), or undefined when it is not one. */
export function readNoteLine(line: string): RungCount | undefined {
  const read = NOTE_LINE.exec(line);
  if (read === null) return undefined;
  return {
    command: read[1] as NoteCommand,
    rung: read[2] ?? '',
    kind: read[3] as ItemKind,
    made: Number(read[4]),
    missed: Number(read[5]),
  };
}

/** The fewest builds the usual rung must have missed placement in before another starts a job (R8). */
const USUAL_MISSED_MIN = 2;

/**
 * Why the notes do not show that `named` should draw in place of `usual` (R8's condition 5), or undefined when they do:
 * of the placement counts on `lines` (one consult's `Note:` lines), the usual rung missed in USUAL_MISSED_MIN builds or
 * more and in more builds than it made it, and the named rung made it in more builds than it missed, so in at least one.
 */
export function notedRungRefusal(usual: string, named: string, lines: readonly string[]): string | undefined {
  const placement = (rung: string): Pick<RungCount, 'made' | 'missed'> =>
    lines.map(readNoteLine).find((c) => c?.kind === 'placement' && c.rung === rung) ?? { made: 0, missed: 0 };
  const was = placement(usual);
  const could = placement(named);
  const shown = was.missed >= USUAL_MISSED_MIN && was.missed > was.made && could.made > could.missed;
  return shown ? undefined : 'not shown by the notes';
}
