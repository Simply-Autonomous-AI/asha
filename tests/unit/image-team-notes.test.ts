// What the Image Generation team remembers of its image models (docs/plans/archive/image-team-decides.md R2 to R5, R8; A2, A3,
// A5), the pure rules of images/image-generation-director/src/team-notes.ts by exact value: the notes a look writes —
// each kind an item holds for the build's own picture, only the kinds a correction had to mend, none where the critic
// marked an item neither way — with a key of the command and the model, one of two texts and the picture's name, and no
// word of a request; the notes counted in builds, not looks, two channels' `b1` two builds, a note the director does
// not write set aside; the writer's `Note:` lines, filtered, ordered and cut at twelve, and read back strictly; and
// what the notes must show before another model starts a job, at each bound. Then the same through the director's own
// turns (images/image-generation-director/src/protocol.ts) over a scripted `context.notes`: the exact writes of each
// look, with no word of a request whatever the members say (the canary); the exact reads before each of the writer's
// consults and the consult's whole text; notes that fail, each logged, the build and its reply as without them; and the
// agent suites' own count of the notes, from a build's transcript, the same.

import { describe, expect, it } from 'vitest';

import {
  correctAskOf,
  correctionName,
  correctionSeed,
  finishAnswer,
  handler,
  lookAsk,
  RUNG_NOTES,
  rungTokens,
  sidesLines,
  writerAskOf,
  type Analysis,
} from '../../images/image-generation-director/src/protocol.js';
import { HarnessRequestError, type DeliveryHandler } from '../../src/agent-sdk/index.js';
import type { Delivery, NotesWriteRequest, OfferedLadder } from '../../src/shared/protocol.js';
import { expectCorrectNotes, expectedNoteLines, lookNotes, writerConsult } from '../agents/image-generation-support.js';
import {
  buildsOf,
  kindsHeld,
  kindsOfItems,
  notedRungRefusal,
  noteLines,
  outcomeNotes,
  readNoteLine,
  type NotedLook,
  type ReadNote,
  type RungCount,
} from '../../images/image-generation-director/src/team-notes.js';

/** A note as the store gives it back, its channel, key, outcome and picture. */
const note = (channel: string, key: string, text: string, picture: string, kind = 'rung-placement'): ReadNote => ({
  kind,
  key,
  text,
  evidence: [picture],
  origin: { channel },
});

describe('notes written from a look (R2; A2, A3)', () => {
  const edit: NotedLook = {
    picture: 'b3',
    command: 'edit',
    rung: 'rung-x',
    kinds: ['placement', 'other'],
    marks: { met: [2], unmet: [1] },
    accepted: false,
  };

  it('the build’s own picture writes each kind its items hold, placement first', () => {
    expect(outcomeNotes(edit)).toEqual([
      { kind: 'rung-placement', key: 'edit:rung-x', text: 'outcome=missed', evidence: ['b3'] },
      { kind: 'rung-other', key: 'edit:rung-x', text: 'outcome=met', evidence: ['b3'] },
    ]);
    // Two items of one kind are one note, met only when both are.
    const two = { ...edit, kinds: ['other', 'other'] as const };
    expect(outcomeNotes(two)).toEqual([
      { kind: 'rung-other', key: 'edit:rung-x', text: 'outcome=missed', evidence: ['b3'] },
    ]);
    expect(outcomeNotes({ ...two, marks: { met: [1, 2], unmet: [] } })).toEqual([
      { kind: 'rung-other', key: 'edit:rung-x', text: 'outcome=met', evidence: ['b3'] },
    ]);
  });

  it('a correction writes only the kinds with an item not met in the look it answered', () => {
    const redraw: NotedLook = {
      picture: 'b3e',
      command: 'generate',
      rung: 'rung-y',
      kinds: ['placement', 'other'],
      marks: { met: [1, 2], unmet: [] },
      accepted: true,
      answered: { met: [2], unmet: [1] },
    };
    expect(outcomeNotes(redraw)).toEqual([
      { kind: 'rung-placement', key: 'generate:rung-y', text: 'outcome=met', evidence: ['b3e'] },
    ]);
    expect(outcomeNotes({ ...redraw, answered: { met: [1], unmet: [2] } })).toEqual([
      { kind: 'rung-other', key: 'generate:rung-y', text: 'outcome=met', evidence: ['b3e'] },
    ]);
    // Every item already met, the critic asking for something no item says: nothing to credit or blame.
    expect(outcomeNotes({ ...redraw, answered: { met: [1, 2], unmet: [] } })).toEqual([]);
  });

  it('a kind with an item marked neither way is left out', () => {
    expect(outcomeNotes({ ...edit, marks: { met: [], unmet: [1] } })).toEqual([
      { kind: 'rung-placement', key: 'edit:rung-x', text: 'outcome=missed', evidence: ['b3'] },
    ]);
  });

  it('a build with no items writes one note of the rest, met when the critic accepted, a correction of it too', () => {
    const none: NotedLook = { ...edit, command: 'generate', kinds: [], marks: { met: [], unmet: [] }, accepted: true };
    expect(outcomeNotes(none)).toEqual([
      { kind: 'rung-other', key: 'generate:rung-x', text: 'outcome=met', evidence: ['b3'] },
    ]);
    expect(outcomeNotes({ ...none, picture: 'b3e2', accepted: false, answered: { met: [], unmet: [] } })).toEqual([
      { kind: 'rung-other', key: 'generate:rung-x', text: 'outcome=missed', evidence: ['b3e2'] },
    ]);
  });

  it('names the kinds a request holds and those of the items given, each once, placement first', () => {
    expect([kindsHeld([]), kindsHeld(['other', 'placement', 'other']), kindsHeld(['other'])]).toEqual([
      ['other'],
      ['placement', 'other'],
      ['other'],
    ]);
    expect([
      kindsOfItems([], []),
      kindsOfItems(['other', 'placement'], [1, 2]),
      kindsOfItems(['other', 'placement'], [2]),
      kindsOfItems(['other', 'placement'], []),
    ]).toEqual([['other'], ['placement', 'other'], ['placement'], []]);
  });
});

describe('the notes counted in builds and said as note lines (R4, R5; A5)', () => {
  /** A5's nine: rung-x missed by three looks of one build and one of another; rung-z made by two; three of generate. */
  const NINE: readonly ReadNote[] = [
    note('a', 'edit:rung-x', 'outcome=missed', 'b1'),
    note('a', 'edit:rung-x', 'outcome=missed', 'b1e'),
    note('a', 'edit:rung-x', 'outcome=missed', 'b1e2'),
    note('b', 'edit:rung-x', 'outcome=missed', 'b4'),
    note('a', 'edit:rung-z', 'outcome=met', 'b2e'),
    note('b', 'edit:rung-z', 'outcome=met', 'b7e'),
    note('a', 'generate:rung-x', 'outcome=met', 'b1e3'),
    note('a', 'generate:rung-y', 'outcome=missed', 'b3'),
    note('b', 'generate:rung-y', 'outcome=missed', 'b3'),
  ];

  it('a build counts once for each model and kind, as made when any of its looks was; a channel’s b3 is its own', () => {
    expect(buildsOf(NINE)).toEqual({
      counts: [
        { command: 'edit', rung: 'rung-x', kind: 'placement', made: 0, missed: 2 },
        { command: 'edit', rung: 'rung-z', kind: 'placement', made: 2, missed: 0 },
        { command: 'generate', rung: 'rung-x', kind: 'placement', made: 1, missed: 0 },
        { command: 'generate', rung: 'rung-y', kind: 'placement', made: 0, missed: 2 },
      ],
      unread: [],
    });
    const mended = [...NINE.slice(0, 3), note('a', 'edit:rung-x', 'outcome=met', 'b1e3')];
    expect(buildsOf(mended).counts).toEqual([
      { command: 'edit', rung: 'rung-x', kind: 'placement', made: 1, missed: 0 },
    ]);
    // The other kind is a count of its own.
    expect(buildsOf([note('a', 'edit:rung-x', 'outcome=met', 'b1', 'rung-other')]).counts).toEqual([
      { command: 'edit', rung: 'rung-x', kind: 'other', made: 1, missed: 0 },
    ]);
  });

  it('a note the director does not write is counted nowhere and given back', () => {
    const odd = [
      note('a', 'edit:rung-x', 'outcome=maybe', 'b1'),
      note('a', 'redraw:rung-x', 'outcome=met', 'b1'),
      note('a', 'edit:rung-x', 'outcome=met', 'b1e6'),
      { ...note('a', 'edit:rung-x', 'outcome=met', 'b1'), evidence: [] },
      { ...note('a', 'edit:rung-x', 'outcome=met', 'b1'), evidence: ['b1', 'b2'] },
      note('a', 'edit:rung-x', 'outcome=met', 'b1', 'rung-colour'),
    ];
    expect(buildsOf(odd)).toEqual({ counts: [], unread: odd });
  });

  it('a line a model and kind of the commands and kinds asked for, the most builds first', () => {
    const { counts } = buildsOf(NINE);
    expect(noteLines(counts, ['edit'], ['placement'])).toEqual([
      'Note: edit rung-x placement: made it in 0 builds, missed in 2',
      'Note: edit rung-z placement: made it in 2 builds, missed in 0',
    ]);
    expect(noteLines(counts, ['generate', 'edit'], ['placement'])).toEqual([
      'Note: edit rung-x placement: made it in 0 builds, missed in 2',
      'Note: edit rung-z placement: made it in 2 builds, missed in 0',
      'Note: generate rung-y placement: made it in 0 builds, missed in 2',
      'Note: generate rung-x placement: made it in 1 builds, missed in 0',
    ]);
    expect(noteLines(counts, ['edit'], ['other'])).toEqual([]);
    const both: RungCount[] = [
      { command: 'edit', rung: 'rung-x', kind: 'placement', made: 1, missed: 0 },
      { command: 'edit', rung: 'rung-x', kind: 'other', made: 0, missed: 1 },
    ];
    expect(noteLines(both, ['edit'], ['placement', 'other'])).toEqual([
      'Note: edit rung-x other: made it in 0 builds, missed in 1',
      'Note: edit rung-x placement: made it in 1 builds, missed in 0',
    ]);
  });

  it('fourteen countable keys give twelve lines, the two with the fewest builds left out', () => {
    const counts = Array.from({ length: 14 }, (_, i): RungCount => ({
      command: 'edit',
      rung: `rung-${String(i + 1).padStart(2, '0')}`,
      kind: 'placement',
      made: i + 1,
      missed: 0,
    }));
    expect(noteLines(counts, ['edit'], ['placement'])).toEqual(
      Array.from(
        { length: 12 },
        (_, i) =>
          `Note: edit rung-${String(14 - i).padStart(2, '0')} placement: made it in ${String(14 - i)} builds, missed in 0`,
      ),
    );
  });

  it('a line reads back as the count it says, and any other line as none', () => {
    const count: RungCount = { command: 'generate', rung: 'hidream-i1-full', kind: 'other', made: 3, missed: 12 };
    const [line = ''] = noteLines([count], ['generate'], ['other']);
    expect(readNoteLine(line)).toEqual(count);
    expect(
      [
        'Note: free words',
        `${line}.`,
        line.replace('other', 'colour'),
        line.replace('generate', 'redraw'),
        line.slice('Note: '.length),
        line.replace('3', '-3'),
      ].map(readNoteLine),
    ).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });
});

describe('what the notes must show before another model starts a job (R8, condition 5)', () => {
  const line = (rung: string, made: number, missed: number, kind = 'placement'): string =>
    `Note: edit ${rung} ${kind}: made it in ${String(made)} builds, missed in ${String(missed)}`;
  const MADE = line('rung-z', 2, 0);

  it.each([
    ['the usual missed in two builds, the named made it', [line('rung-x', 0, 2), MADE], undefined],
    ['the usual missed more than it made', [line('rung-x', 2, 3), MADE], undefined],
    ['the named made it in one build', [line('rung-x', 0, 2), line('rung-z', 1, 0)], undefined],
    ['the usual missed in one build', [line('rung-x', 0, 1), MADE], 'not shown by the notes'],
    ['the usual made as many as it missed', [line('rung-x', 2, 2), MADE], 'not shown by the notes'],
    ['the named made as many as it missed', [line('rung-x', 0, 2), line('rung-z', 1, 1)], 'not shown by the notes'],
    ['the named made none', [line('rung-x', 0, 2), line('rung-z', 0, 0)], 'not shown by the notes'],
    ['no line of the named', [line('rung-x', 0, 2)], 'not shown by the notes'],
    ['no line of the usual', [MADE], 'not shown by the notes'],
    [
      'lines of the other kind alone',
      [line('rung-x', 0, 2, 'other'), line('rung-z', 2, 0, 'other')],
      'not shown by the notes',
    ],
    ['no lines', [], 'not shown by the notes'],
  ])('%s', (_, lines, refusal) => {
    expect(notedRungRefusal('rung-x', 'rung-z', lines)).toBe(refusal);
  });
});

type HandlerContext = Parameters<DeliveryHandler>[1];
type Notes = NonNullable<HandlerContext['notes']>;
type Written = Omit<NotesWriteRequest, 'conversation'>;

/** The team's store as a test scripts it: what a read of a kind gives, and what a write answers. */
interface Store {
  readonly read?: (kind: string) => unknown;
  readonly write?: (note: Written) => unknown;
}

const BUILD_RECORD = JSON.stringify({
  command: 'generate',
  pipeline: 'rung-y',
  prompt: 'A mug.',
  aspect: 'square',
  seed: 1,
});

const EDIT_RECORD = JSON.stringify({
  command: 'edit',
  pipeline: 'rung-x',
  instruction: 'Make it red.',
  source: '/channel/b1.png',
  seed: 3,
});

/**
 * The director alone on a scripted team: its consults, posts and log, and every read and write of the notes, in order.
 * The channel holds b1's and b3's pictures and records. `answers` gives each member's answer to a consult; the artist's
 * are written here as the artist writes them, since the artist keeps no notes.
 */
function directorOn(store: Store | null = {}) {
  const kept = {
    consults: [] as { to: string; text: string }[],
    posts: [] as string[],
    replies: [] as { text: string; files: readonly string[] }[],
    log: [] as [level: string, event: string, fields: unknown][],
    reads: [] as unknown[],
    writes: [] as Written[],
  };
  const log = (level: string) => (event: string, fields: unknown) => kept.log.push([level, event, fields]);
  const notes = {
    kinds: [],
    read: async (request: Parameters<Notes['read']>[0]) => {
      kept.reads.push(request);
      return (await store?.read?.(request.kinds[0] ?? '')) ?? { ok: true, value: { notes: [] } };
    },
    write: async (request: Written) => {
      kept.writes.push(request);
      return (await store?.write?.(request)) ?? { ok: true, value: { note: request, evicted: 0 } };
    },
  };
  const tools: Readonly<Record<string, string>> = {
    list_files: JSON.stringify({
      entries: ['b1.png', 'b1.json', 'b3.png', 'b3.json'].map((name) => ({ name, type: 'file', size: 1 })),
    }),
    write_file: JSON.stringify({ path: '/channel/b3-shown.json', size: 1 }),
  };
  const run = (call: { name: string; arguments: { path?: string } }): Promise<string> => {
    const record = call.arguments.path === '/channel/b3.json' ? EDIT_RECORD : BUILD_RECORD;
    const page = JSON.stringify({ content: record, size: record.length });
    return Promise.resolve(call.name === 'read_file' ? page : (tools[call.name] ?? ''));
  };
  const context = {
    handle: 'director-1',
    log: { warn: log('warn'), info: log('info'), error: log('error') },
    tools: { definitions: [], run },
    roster: () =>
      Promise.resolve(
        ['analyst', 'writer', 'artist', 'critic'].map((m) => ({ handle: `${m}-1`, recipe: m, description: '' })),
      ),
    consult: (props: { requests: readonly { to: string; text: string }[] }) => {
      kept.consults.push(...props.requests.map(({ to, text }) => ({ to: to.replace('-1', ''), text })));
      return Promise.resolve({ ok: true });
    },
    post: (props: { text: string }) => Promise.resolve(kept.posts.push(props.text)),
    replyWithFiles: (props: { text: string; files: readonly string[] }) => {
      kept.replies.push({ text: props.text, files: props.files });
      return Promise.resolve({ ok: true });
    },
    ...(store === null ? {} : { notes }),
  } as unknown as HandlerContext;
  /** The director's turn on `member`'s answer to the consult `text`. */
  const answer = (member: string, text: string, said: string): Promise<void> => {
    const call = {
      role: 'gather',
      requests: [{ to: `${member}-1`, text }],
      answers: [{ from: `${member}-1`, outcome: 'answered', text: said }],
    };
    return handler(
      { deliveryId: 'd1', message: { conversation: 'c1', kind: 'internal', text: '', call } } as unknown as Delivery,
      context,
    );
  };
  /** Every consult from the `from`th on answered by `answers`, until the director consults no one. */
  const answerAll = async (answers: (to: string, text: string) => string, from = 0): Promise<void> => {
    const asked = kept.consults[from];
    if (asked === undefined) return;
    await answer(asked.to, asked.text, answers(asked.to, asked.text));
    await answerAll(answers, from + 1);
  };
  return { kept, answer, run: answerAll };
}

const LADDER: OfferedLadder = {
  argument: 'pipeline',
  default: 'rung-x',
  budgetGiB: 50,
  rungs: ['rung-x', 'rung-y', 'rung-z'].map((value) => ({
    value,
    peakGiB: 10,
    benchmarkSeconds: 9,
    steps: 4,
    summary: value,
    fits: true,
  })),
};
/** The artist's answer to a consult, every correction on the rung its order names. */
function artistSays(text: string): string {
  if (text.startsWith('finish b3')) return finishAnswer(['kept b3'], LADDER);
  if (text.startsWith('generate')) return 'drew b3 generate=rung-x edit=rung-z s=9 quality=default other=rung-y';
  const order = JSON.parse(/^Order: (.*)$/m.exec(text)?.[1] ?? '{}') as { approach: string; rung: string };
  const k = text.split('\n').filter((l) => l.startsWith('Tried: ')).length + 1;
  const [verb, command] = order.approach === 'edit' ? ['edited', 'edit'] : ['redrew', 'generate'];
  return `${verb} ${correctionName(3, k)} ${command}=${order.rung} s=9 seed=${String(correctionSeed(3, k))}`;
}

/** An edit build of b1 on rung-x with one item of each kind: A2's. */
const ITEMS = ['the UFO at the far left', 'the sky darker'];
const editOf = (items: readonly string[]): Analysis => ({
  case: 'edit-build',
  image: '/channel/b1.png',
  change: 'the UFO at the left',
  ...(items.length === 0 ? {} : { items }),
});
// The look line names every rung of LADDER, so a correction may name any (image-team-decides R10).
const EDIT_TOKENS = rungTokens({
  edit: 'rung-x',
  seconds: '9',
  quality: 'default',
  other: 'rung-z',
  instead: 'rung-y',
  refused: [],
});
const editLook = (items = ITEMS): string => lookAsk(3, 'Move the UFO.', EDIT_TOKENS, editOf(items), '/channel/b1.png');
const FAR_LEFT = 'BOX 1: [10, 100, 200, 300]';
const CENTRED = 'BOX 1: [400, 400, 600, 600]';
const MISSED = `SEEN: a UFO.\nITEM 1: not met\n${CENTRED}\nITEM 2: met\nREVISE: move it`;
const REDRAW_Y = 'MOVE: redraw\nRUNG: rung-y\nA UFO at the far left of a dark sky.';

describe('notes written by the director, look by look (R2; A2)', () => {
  it('an edit build’s look writes each kind; its correction, a redraw accepted, the one it had to mend', async () => {
    const { kept, answer, run } = directorOn();
    await answer('critic', editLook(), MISSED);
    expect(kept.writes).toEqual([
      { kind: 'rung-placement', key: 'edit:rung-x', text: 'outcome=missed', evidence: ['b3'] },
      { kind: 'rung-other', key: 'edit:rung-x', text: 'outcome=met', evidence: ['b3'] },
    ]);
    await run((to, text) => {
      if (to === 'writer') return REDRAW_Y;
      return to === 'artist' ? artistSays(text) : `SEEN: a UFO.\nITEM 1: met\n${FAR_LEFT}\nITEM 2: met\nACCEPT`;
    });
    expect(kept.writes.slice(2)).toEqual([
      { kind: 'rung-placement', key: 'generate:rung-y', text: 'outcome=met', evidence: ['b3e'] },
    ]);
    expect([kept.replies.map((r) => r.files.at(-1)), kept.posts]).toEqual([['/channel/b3e.json'], []]);
    expect(kept.log.filter(([level]) => level !== 'info')).toEqual([]);
  });

  it('a correction that is an edit is noted on the rung it ran on, and one still wrong as missed', async () => {
    const { kept, answer, run } = directorOn();
    await answer('critic', editLook(), MISSED);
    let looks = 0;
    await run((to, text) => {
      if (to === 'writer') return 'MOVE: edit\nRUNG: rung-z\nMove the UFO to the far left.';
      if (to === 'artist') return artistSays(text);
      looks += 1;
      return looks === 1 ? MISSED : 'SEEN: a UFO.';
    });
    // The second look gave no verdict, so it wrote nothing.
    expect(kept.writes.slice(2)).toEqual([
      { kind: 'rung-placement', key: 'edit:rung-z', text: 'outcome=missed', evidence: ['b3e'] },
    ]);
  });

  it('an item marked neither way, no items, and no verdict', async () => {
    const unmarked = directorOn();
    await unmarked.answer('critic', editLook(), `SEEN: a UFO.\nITEM 1: not met\n${CENTRED}\nREVISE: move it`);
    expect(unmarked.kept.writes).toEqual([
      { kind: 'rung-placement', key: 'edit:rung-x', text: 'outcome=missed', evidence: ['b3'] },
    ]);
    const bare = directorOn();
    const tokens = rungTokens({ generate: 'rung-y', edit: 'rung-x', seconds: '9', quality: 'default', refused: [] });
    const look = lookAsk(3, 'a mug', tokens, { case: 'new' });
    await bare.answer('critic', look, 'SEEN: a mug.\nACCEPT');
    expect(bare.kept.writes).toEqual([
      { kind: 'rung-other', key: 'generate:rung-y', text: 'outcome=met', evidence: ['b3'] },
    ]);
    const none = directorOn();
    await none.answer('critic', look, 'SEEN: a mug.');
    expect([none.kept.writes, none.kept.reads]).toEqual([[], []]);
  });
});

describe('the canary: no word of a request, a member or a picture reaches a note (R2; A3)', () => {
  it('a build of five corrections whose every text holds one writes only models, outcomes and pictures', async () => {
    const { kept, answer, run } = directorOn();
    await answer(
      'analyst',
      'classify\nHistory: none\nClassify this request: a CanaryMessage at the far left',
      'CASE: new\nITEM 1: the CanaryItem at the far left\nITEM 2: a CanarySky',
    );
    await run((to, text) => {
      if (to === 'artist') return artistSays(text);
      if (to === 'critic')
        return `SEEN: a CanarySeen.\nITEM 1: not met\n${CENTRED}\nITEM 2: met\nREVISE: the CanaryRevise`;
      if (text.startsWith('caption')) return 'SHAPE: square\nQUALITY: default\nA CanaryCaption.';
      const k = text.split('\n').filter((l) => l.startsWith('Tried: ')).length;
      const move = k % 2 === 0 ? 'edit\nRUNG: rung-z' : 'redraw\nRUNG: rung-y';
      return `KIND: CanaryKind\nMOVE: ${move}\nWHY: the CanaryWhy\nThe CanaryInstruction ${String(k)}.`;
    });
    const missed = (key: string, picture: string): Written => ({
      kind: 'rung-placement',
      key,
      text: 'outcome=missed',
      evidence: [picture],
    });
    expect(kept.writes).toEqual([
      missed('generate:rung-x', 'b3'),
      { kind: 'rung-other', key: 'generate:rung-x', text: 'outcome=met', evidence: ['b3'] },
      missed('edit:rung-z', 'b3e'),
      missed('generate:rung-y', 'b3e2'),
      missed('edit:rung-z', 'b3e3'),
      missed('generate:rung-y', 'b3e4'),
      missed('edit:rung-z', 'b3e5'),
    ]);
    expect(JSON.stringify(kept.writes)).not.toMatch(/canary/i);
    expect(kept.replies.map((r) => r.files.length)).toEqual([7]);
    // The words were there to leak: every consult of the writer's and the critic's held some.
    expect(kept.consults.filter((c) => c.to !== 'artist').every((c) => c.text.includes('Canary'))).toBe(true);
    expect(kept.consults.map((c) => c.to)).toEqual([
      'writer',
      'artist',
      'critic',
      ...Array.from({ length: 5 }, () => ['writer', 'artist', 'critic']).flat(),
      'artist',
    ]);
  });
});

describe('notes that fail: logged, the build as without them (R3, R4; A4)', () => {
  /** A2's build to its reply, over `store`. */
  const built = async (store: Store) => {
    const { kept, answer, run } = directorOn(store);
    await answer('critic', editLook(), MISSED);
    await run((to, text) => {
      if (to === 'writer') return REDRAW_Y;
      return to === 'artist' ? artistSays(text) : `SEEN: a UFO.\nITEM 1: met\n${FAR_LEFT}\nITEM 2: met\nACCEPT`;
    });
    return { ...kept, warned: kept.log.filter(([level]) => level === 'warn') };
  };
  const timedOut = (): never => {
    throw new HarnessRequestError('/agent/v1/notes/write', 503, 'busy');
  };
  const THREW = 'harness rejected /agent/v1/notes/write: HTTP 503: busy';
  const PLACEMENT = 'Note: edit rung-x placement: made it in 0 builds, missed in 1';

  it.each([
    ['refused', () => ({ ok: false, reason: 'notes_full', detail: 'd' }), 'notes_full: d'],
    ['a request that throws', timedOut, THREW],
    [
      'the request’s bound',
      () => Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
      'The operation was aborted due to timeout',
    ],
    [
      'a connection that failed',
      () => Promise.reject(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') })),
      'fetch failed: connect ECONNREFUSED',
    ],
  ])('a write: %s', async (_case, write, reason) => {
    const well = await built({});
    const failed = await built({ write });
    const unwritten = (kind: string, key: string, outcome: string) => [
      'warn',
      'director.note_unwritten',
      { kind, key, outcome, reason },
    ];
    expect(failed.warned).toEqual([
      unwritten('rung-placement', 'edit:rung-x', 'missed'),
      unwritten('rung-other', 'edit:rung-x', 'met'),
      unwritten('rung-placement', 'generate:rung-y', 'met'),
    ]);
    expect([failed.consults, failed.replies, failed.posts]).toEqual([well.consults, well.replies, []]);
  });

  it('a key the store would refuse is never sent', async () => {
    const { kept, answer } = directorOn();
    const tokens = rungTokens({ edit: 'Rung/X', seconds: '9', quality: 'default', refused: [] });
    const look = lookAsk(3, 'a mug', tokens, editOf([]), '/channel/b1.png');
    await answer('critic', look, 'SEEN: a mug.\nACCEPT');
    expect(kept.writes).toEqual([]);
    expect(kept.log).toEqual([
      [
        'warn',
        'director.note_unwritten',
        {
          kind: 'rung-other',
          key: 'edit:Rung/X',
          outcome: 'met',
          reason: 'key: 1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit',
        },
      ],
    ]);
    expect(kept.consults.map((c) => c.to)).toEqual(['artist']);
  });

  it.each([
    ['refused', () => ({ ok: false, reason: 'no_delivery', detail: 'd' }), 'no_delivery: d'],
    ['a request that throws', timedOut, THREW],
  ])('a read: %s', async (_case, read, reason) => {
    const well = await built({});
    const failed = await built({ read });
    expect(failed.warned).toEqual([['warn', 'director.notes_unread', { kind: 'rung-placement', reason }]]);
    expect([failed.consults, failed.replies, failed.posts]).toEqual([well.consults, well.replies, []]);
    expect(failed.consults.some((c) => c.text.includes('\nNote: '))).toBe(false);
  });

  it('one of two reads failed: the consult goes with no line of either', async () => {
    const { kept, answer } = directorOn({
      read: (kind) =>
        kind === 'rung-other'
          ? { ok: false, reason: 'no_delivery', detail: 'd' }
          : { ok: true, value: { notes: [note('a', 'edit:rung-x', 'outcome=missed', 'b1')] } },
    });
    await answer('critic', editLook(), `SEEN: a UFO.\nITEM 1: not met\n${CENTRED}\nITEM 2: not met\nREVISE: move it`);
    expect(kept.log).toEqual([['warn', 'director.notes_unread', { kind: 'rung-other', reason: 'no_delivery: d' }]]);
    expect(correctAskOf(kept.consults[0]?.text ?? '').notes).toEqual([]);
  });

  it('a note of another text is logged and not counted, the rest are', async () => {
    const odd = note('a', 'edit:rung-x', 'outcome=maybe', 'b1');
    const { kept, answer } = directorOn({
      read: () => ({ ok: true, value: { notes: [odd, note('a', 'edit:rung-x', 'outcome=missed', 'b2')] } }),
    });
    await answer('critic', editLook(), MISSED);
    expect(kept.log).toEqual([
      [
        'warn',
        'director.note_unread',
        { kind: 'rung-placement', key: 'edit:rung-x', text: 'outcome=maybe', evidence: ['b1'] },
      ],
    ]);
    expect(correctAskOf(kept.consults[0]?.text ?? '').notes).toEqual([PLACEMENT]);
  });

  it('a team with no notes is a defect, thrown at the first use', async () => {
    const { kept, answer } = directorOn(null);
    const declared = "the image team's team.json declares no notes";
    await expect(answer('critic', editLook(), MISSED)).rejects.toThrow(declared);
    const classify = 'classify\nHistory: none\nClassify this request: a mug';
    await expect(answer('analyst', classify, 'CASE: new')).rejects.toThrow(declared);
    expect(kept.consults).toEqual([]);
  });
});

describe('note lines in the writer’s consults (R4, R5; A5)', () => {
  const READ = (kind: string) => ({ kinds: [kind], scopes: ['server'], limit: 50 });
  /** A5's nine, of both commands, in the store's order, the newest first. */
  const NINE = [
    note('b', 'generate:rung-y', 'outcome=missed', 'b3'),
    note('b', 'edit:rung-z', 'outcome=met', 'b7e'),
    note('b', 'edit:rung-x', 'outcome=missed', 'b4'),
    note('a', 'generate:rung-y', 'outcome=missed', 'b3'),
    note('a', 'edit:rung-z', 'outcome=met', 'b2e'),
    note('a', 'generate:rung-x', 'outcome=met', 'b1e3'),
    note('a', 'edit:rung-x', 'outcome=missed', 'b1e2'),
    note('a', 'edit:rung-x', 'outcome=missed', 'b1e'),
    note('a', 'edit:rung-x', 'outcome=missed', 'b1'),
  ];
  const store: Store = {
    read: (kind) => ({ ok: true, value: { notes: kind === 'rung-placement' ? NINE : [] } }),
  };
  const classify = (message: string): string => `classify\nHistory: none\nClassify this request: ${message}`;
  const X_LINE = 'Note: edit rung-x placement: made it in 0 builds, missed in 2';
  const Z_LINE = 'Note: edit rung-z placement: made it in 2 builds, missed in 0';

  it('an instruct consult carries the edit models’ lines before its Sides line, whole', async () => {
    const items = ['the Space Needle off to the side'];
    const { kept, answer } = directorOn(store);
    await answer(
      'analyst',
      classify('Move the Space Needle aside.'),
      `CASE: edit-build\nIMAGE: b1\nCHANGE: the Space Needle aside\nITEM 1: ${items[0] ?? ''}`,
    );
    const [sides = ''] = sidesLines(editOf(items));
    expect(sides).toMatch(/^Sides: ITEM 1 puts a thing at a side/);
    expect(kept.consults).toEqual([
      {
        to: 'writer',
        text: [
          'instruct',
          'Image: /channel/b1.png',
          'The analyst read the request as:',
          'CASE: edit-build',
          'IMAGE: /channel/b1.png',
          'CHANGE: the Space Needle aside',
          `ITEM 1: ${items[0] ?? ''}`,
          X_LINE,
          Z_LINE,
          sides,
          'Write the edit instruction for this request: Move the Space Needle aside.',
        ].join('\n'),
      },
    ]);
    expect(kept.reads).toEqual([READ('rung-placement')]);
    expect([kept.writes, kept.log]).toEqual([[], []]);
    // Read back with its lines; a line of any other form is not the director's.
    const text = kept.consults[0]?.text ?? '';
    expect(writerAskOf(text).notes).toEqual([X_LINE, Z_LINE]);
    expect(() => writerAskOf(text.replace(Z_LINE, 'Note: free words'))).toThrow(
      "the writer's gather is not the director's consult",
    );
    expect(() => writerAskOf(text.replace(`${Z_LINE}\n${sides}`, `${sides}\n${Z_LINE}`))).toThrow(
      "the writer's gather is not the director's consult",
    );
  });

  it('a caption consult takes the generate models’ lines; a request that places nothing reads the other kind alone', async () => {
    const placed = directorOn(store);
    await placed.answer('analyst', classify('a mug at the left'), 'CASE: new\nITEM 1: a mug at the far left');
    expect(writerAskOf(placed.kept.consults[0]?.text ?? '').notes).toEqual([
      'Note: generate rung-y placement: made it in 0 builds, missed in 2',
      'Note: generate rung-x placement: made it in 1 builds, missed in 0',
    ]);
    const other = directorOn(store);
    await other.answer('analyst', classify('a blue mug'), 'CASE: new\nITEM 1: a blue mug');
    expect(other.kept.reads).toEqual([READ('rung-other')]);
    expect(writerAskOf(other.kept.consults[0]?.text ?? '').notes).toBeUndefined();
    const bare = directorOn(store);
    await bare.answer('analyst', classify('a blue mug'), 'CASE: new');
    expect(bare.kept.reads).toEqual([READ('rung-other')]);
    const both = directorOn(store);
    await both.answer('analyst', classify('x'), 'CASE: new\nITEM 1: a blue mug\nITEM 2: a mug at the far left');
    expect(both.kept.reads).toEqual([READ('rung-placement'), READ('rung-other')]);
  });

  it('a correct consult reads the kinds still missed, after its own look is written, and takes both commands’ lines', async () => {
    const order: string[] = [];
    const { kept, answer } = directorOn({
      read: (kind) => {
        order.push(`read ${kind}`);
        return store.read?.(kind);
      },
      write: (n) => {
        order.push(`write ${n.kind}`);
        return undefined;
      },
    });
    const all = `SEEN: a UFO.\nITEM 1: not met\n${CENTRED}\nITEM 2: not met\nREVISE: move it`;
    await answer('critic', editLook(), all);
    expect(kept.reads).toEqual([READ('rung-placement'), READ('rung-other')]);
    expect(order).toEqual(['write rung-placement', 'write rung-other', 'read rung-placement', 'read rung-other']);
    const text = kept.consults[0]?.text ?? '';
    expect(text.split('\n').slice(4, 9)).toEqual([
      X_LINE,
      Z_LINE,
      'Note: generate rung-y placement: made it in 0 builds, missed in 2',
      'Note: generate rung-x placement: made it in 1 builds, missed in 0',
      `Rungs: ${RUNG_NOTES}`,
    ]);
    expect(correctAskOf(text).notes).toEqual(text.split('\n').slice(4, 8));

    const one = directorOn(store);
    await one.answer('critic', editLook(), MISSED);
    expect(one.kept.reads).toEqual([READ('rung-placement')]);
    // Every item met and still a REVISE: no kind is missed, so nothing is read and no line is said.
    const met = directorOn(store);
    await met.answer('critic', editLook(), `SEEN: x.\nITEM 1: met\n${FAR_LEFT}\nITEM 2: met\nREVISE: sharper`);
    expect([met.kept.reads, correctAskOf(met.kept.consults[0]?.text ?? '').notes]).toEqual([[], []]);
  });

  it.each([
    [
      'caption',
      'a mug at the far left',
      'CASE: new\nITEM 1: a mug at the far left',
      'it gives no shape line (SHAPE: square, portrait or landscape)',
    ],
    [
      'instruct',
      'the UFO to the left',
      'CASE: edit-build\nIMAGE: b1\nCHANGE: the UFO to the left\nITEM 1: the UFO at the far left',
      'it gives no instruction',
    ],
  ])(
    'a %s consult asked again is the first but for its why, its lines included, and reads nothing',
    async (step, message, read, why) => {
      const { kept, answer } = directorOn(store);
      await answer('analyst', classify(message), read);
      const [first = { to: '', text: '' }] = kept.consults;
      expect([first.text.split('\n')[0], first.text.match(/^Note: /gm)?.length]).toEqual([step, 2]);
      await answer('writer', first.text, 'QUALITY: default\n - ');
      expect(kept.consults[1]?.text).toBe(first.text.replace('\nWrite the ', `\nAsked again: ${why}\nWrite the `));
      expect(kept.reads).toEqual([READ('rung-placement')]);
    },
  );

  it.each([
    ['redo-generate', 'caption', 'b1', 'generate'],
    ['redo-edit', 'instruct', 'b3', 'edit'],
  ])('a %s’s consult takes the lines of its own command’s models', async (kase, step, base, command) => {
    const { kept, answer } = directorOn(store);
    const read = `CASE: ${kase}\nBASE: ${base}\nCHANGE: a mug at the far left\nITEM 1: a mug at the far left`;
    await answer('analyst', classify('again, the mug at the left'), read);
    const asked = writerAskOf(kept.consults[0]?.text ?? '');
    expect([kept.consults[0]?.text.split(' ')[0], asked.analysis.case]).toEqual([step, kase]);
    expect(asked.notes?.map((l) => l.split(' ')[1])).toEqual([command, command]);
  });

  it('a model the look line says is gone has no line in a correct consult, and the rest keep theirs', async () => {
    const { kept, answer } = directorOn(store);
    await answer(
      'critic',
      editLook().replace(EDIT_TOKENS, `${EDIT_TOKENS} gone=edit:rung-z gone=generate:rung-x`),
      MISSED,
    );
    expect(correctAskOf(kept.consults[0]?.text ?? '').notes).toEqual([
      X_LINE,
      'Note: generate rung-y placement: made it in 0 builds, missed in 2',
    ]);
  });

  // The gate's fixture suite on the studio (2026-12-11, at bc5c5f277): an edit build's Basis line came back with its
  // keys in another order, so the consult asked again was not the one it repeats.
  it('a correction of an edit of a drawn picture, asked again, is the first consult character for character but for its why', async () => {
    const { kept, answer } = directorOn(store);
    await answer('critic', editLook(), MISSED);
    const [first = { to: '', text: '' }] = kept.consults;
    expect(first.text.split('\n')[2]).toBe(
      'Basis: {"caption":"A mug.","aspect":"square","pipeline":"rung-y","instruction":"Make it red."}',
    );
    await answer('writer', first.text, 'I would move it.');
    expect(kept.consults[1]?.text).toBe(
      first.text.replace(
        '\nCorrect the picture ',
        '\nAsked again: its MOVE line, none, is neither edit nor redraw\nCorrect the picture ',
      ),
    );
  });

  it('a consult asked again carries the lines of the one it repeats, and reads nothing', async () => {
    const { kept, answer } = directorOn(store);
    await answer('critic', editLook(), MISSED);
    const [first = { to: '', text: '' }] = kept.consults;
    await answer('writer', first.text, 'I would move it.');
    const { again, ...repeated } = correctAskOf(kept.consults[1]?.text ?? '');
    expect([again, repeated]).toEqual(['its MOVE line, none, is neither edit nor redraw', correctAskOf(first.text)]);
    expect(repeated.notes).toHaveLength(4);
    expect(kept.reads).toHaveLength(1);
  });
});

describe('the agent suites’ own count of the notes is the director’s (tests/agents/image-generation-support.ts)', () => {
  /** A store that keeps what is written, as the daemon does, the newest first. */
  const keeping = (held: ReadNote[]): Store => ({
    read: (kind) => ({ ok: true, value: { notes: held.filter((n) => n.kind === kind) } }),
    write: (n) => {
      held.unshift({ ...n, evidence: n.evidence ?? [], origin: { channel: 'main' } });
      return undefined;
    },
  });

  it('from the critic’s consults and answers alone: every note written, and the Note lines of every consult after', async () => {
    const earlier = [note('main', 'generate:rung-y', 'outcome=missed', 'b2')];
    const held = [...earlier];
    const { kept, answer, run } = directorOn(keeping(held));
    const said: string[] = [MISSED];
    await answer('critic', editLook(), MISSED);
    await run((to, text) => {
      if (to === 'artist') return artistSays(text);
      if (to === 'critic') {
        // The third look accepts; the second leaves both items not met.
        const accepted = `SEEN: a UFO.\nITEM 1: met\n${FAR_LEFT}\nITEM 2: met\nACCEPT`;
        said.push(said.length === 2 ? accepted : MISSED.replace('ITEM 2: met', 'ITEM 2: not met'));
        return said.at(-1) ?? '';
      }
      return text.includes('\nTried: ') ? 'MOVE: edit\nRUNG: rung-z\nMove it to the far left.' : REDRAW_Y;
    });
    const looks = [editLook(), ...kept.consults.filter((c) => c.to === 'critic').map((c) => c.text)];
    const asks = kept.consults.filter((c) => c.to === 'writer').map((c) => c.text);
    const noted = lookNotes('main', looks, said);
    expect([looks.length, asks.length]).toEqual([3, 2]);
    expect(noted.flat().toReversed()).toEqual(held.slice(0, -1));
    expect(noted.flat().map((n) => [n.key, n.kind, n.text, n.evidence[0]])).toEqual([
      ['edit:rung-x', 'rung-placement', 'outcome=missed', 'b3'],
      ['edit:rung-x', 'rung-other', 'outcome=met', 'b3'],
      ['generate:rung-y', 'rung-placement', 'outcome=missed', 'b3e'],
      ['edit:rung-z', 'rung-placement', 'outcome=met', 'b3e2'],
      ['edit:rung-z', 'rung-other', 'outcome=met', 'b3e2'],
    ]);
    expectCorrectNotes('x', asks, earlier, noted);
    expect(() => {
      expectCorrectNotes('x', asks, [], noted);
    }).toThrow('x: the Note lines of the correction after look 1');

    // The next build's first consult, on the same server.
    const next = directorOn(keeping(held));
    const classify = 'classify\nHistory: none\nClassify this request: a mug';
    await next.answer('analyst', classify, 'CASE: new\nITEM 1: a mug at the far left');
    const notes = expectedNoteLines([...earlier, ...noted.flat()], ['generate'], ['placement']);
    expect(notes).toEqual(['Note: generate rung-y placement: made it in 0 builds, missed in 2']);
    expect(next.kept.consults[0]?.text).toBe(
      writerConsult({
        step: 'caption',
        lines: ['CASE: new', 'ITEM 1: a mug at the far left'],
        earlier: [],
        notes,
        message: 'a mug',
      }),
    );
  });

  it('counts the newest fifty of a kind, as a read gives them', () => {
    const old = Array.from({ length: 50 }, (_, i) => note('main', 'edit:rung-x', 'outcome=met', `b${String(i + 2)}`));
    const all = [note('main', 'edit:rung-z', 'outcome=met', 'b1'), ...old];
    expect(expectedNoteLines(all, ['edit'], ['placement'])).toEqual([
      'Note: edit rung-x placement: made it in 50 builds, missed in 0',
    ]);
  });
});
