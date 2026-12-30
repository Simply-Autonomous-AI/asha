// The login notice's number and which stored numbers still count as agreed (docs/plans/chat.md, "Consent. Owner
// (2026-12-15): being logged in is enough": a server that agreed to an earlier text is not asked again).
//
// `agreementAccepted` is the one place the rule is written, over three constants: the present number, the oldest that
// still counts and the readable upper bound. Here: the rule with the constants as they are (5, 3 and 6: a server that
// agreed to text 3 or 4 is not asked again, a stored 6 is read at text 5's scope, texts 1 and 2 and 7 stay refused), the
// rule over a range given to it, the oldest number as a parameter, and the pin of the notice's words to their number,
// with the words of texts 3, 4 and 5 kept as fixtures. The sites that use the rule are in
// cloud-agreement-older-number.test.ts, and what holds them to it, the type of a stored number, in
// agreement-number-types.test.ts.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import { TELEMETRY_LINES } from '../../src/cli/login.js';
import {
  AGREEMENT_NUMBER,
  HELD_TEXT,
  OLDEST_ACCEPTED_AGREEMENT,
  READABLE_AGREEMENT,
  agreementAccepted,
  agreementAcceptedBetween,
  storedAgreement,
  type StoredAgreement,
} from '../../src/daemon/cloud/agreement-number.js';
import { agreementText, effectiveMode, type ChannelSettings } from '../../src/daemon/cloud/channel-settings.js';
import { byNumber } from '../../src/shared/order.js';

// The numbers of the texts the tests name, as they are numbered.
const TEXT_1 = 1;
const TEXT_2 = 2;
const TEXT_3 = 3;
const TEXT_4 = 4;
const TEXT_5 = 5;
const TEXT_6 = 6;
const TEXT_7 = 7;
const NO_TEXT = 0;
const FRACTION = 3.5;
/** Where a row of the pin table holds its pin, and where its rows after the first begin. */
const PIN = 1;
const AFTER_FIRST = 1;

/** What is no whole number, as a stored file or a caller may hold one: absent, fractional, not finite, not a number. */
const NOT_WHOLE: readonly (readonly [string, unknown])[] = [
  ['null', null],
  ['undefined', undefined],
  ['a fraction', FRACTION],
  ['NaN', Number.NaN],
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
  ['a string of digits', String(TEXT_3)],
  ['an object', {}],
  ['an array', [TEXT_3]],
  ['true', true],
];

/** The numbers from `first` to `last`. */
function range(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_each, index) => first + index);
}

/** A stored number of this value, however wrong a file that was read without its checks could make it. */
function stored(value: unknown): StoredAgreement | null | undefined {
  return value === null || value === undefined ? value : storedAgreement(value as number);
}

describe('agreementAccepted, with the constants as they are', () => {
  it('has a present number that is a text number, and an oldest that counts that is neither above it nor below 1', () => {
    expect(Number.isInteger(AGREEMENT_NUMBER)).toBe(true);
    expect(Number.isInteger(OLDEST_ACCEPTED_AGREEMENT)).toBe(true);
    expect(OLDEST_ACCEPTED_AGREEMENT).toBeGreaterThanOrEqual(TEXT_1);
    expect(AGREEMENT_NUMBER).toBeGreaterThanOrEqual(OLDEST_ACCEPTED_AGREEMENT);
  });

  it('accepts every number from the oldest to the readable one', () => {
    const numbers = range(OLDEST_ACCEPTED_AGREEMENT, READABLE_AGREEMENT);
    expect(numbers.map((number) => agreementAccepted(stored(number)))).toEqual(numbers.map(() => true));
  });

  it('refuses the number before the oldest, the one after the readable, zero, a negative and the largest whole number', () => {
    expect(
      [
        OLDEST_ACCEPTED_AGREEMENT - TEXT_1,
        READABLE_AGREEMENT + TEXT_1,
        NO_TEXT,
        -AGREEMENT_NUMBER,
        Number.MAX_SAFE_INTEGER,
      ].map((number) => agreementAccepted(stored(number))),
    ).toEqual([false, false, false, false, false]);
  });

  // The owner's answer, which holds before the new text and after it: text 3 stays good, texts 1 and 2 stay refused.
  it('accepts text 3, which a server that agreed to it keeps, and refuses texts 1 and 2', () => {
    expect([TEXT_3, TEXT_1, TEXT_2].map((number) => agreementAccepted(stored(number)))).toEqual([true, false, false]);
  });

  // The owner's answers (2026-12-16, `chat-api-legal-sentences` (a); 2026-12-20, D-0004 (a)) and FM-E06-S01-T07: text 5 is
  // the present one and texts 3 and 4 stay good; a stored 6 is read at text 5's scope before a later release stores 6,
  // and 7 is the first refused number above the readable bound.
  it('accepts texts 3, 4, 5 and 6, and refuses 1, 2, 7 and none (FM-E06-S01-T07)', () => {
    expect(
      [TEXT_3, TEXT_4, TEXT_5, TEXT_6, TEXT_1, TEXT_2, TEXT_7, null, undefined].map((number) =>
        agreementAccepted(stored(number)),
      ),
    ).toEqual([true, true, true, true, false, false, false, false, false]);
  });

  // FM-E02-S01-T02 (docs/plans/server.md#fleet-readings, R1, R11, A10, A12) and FM-E06-S01-T07: 0.2.17 stores 5 with its
  // login, a stored 3 or 4 stays good for channels and the figures as they were, and READABLE_AGREEMENT accepts a stored 6
  // at text 5's scope before any release stores 6.
  it('has the present number 5, the oldest that counts 3 and the readable upper bound 6 (FM-E06-S01-T07)', () => {
    expect([AGREEMENT_NUMBER, OLDEST_ACCEPTED_AGREEMENT, READABLE_AGREEMENT]).toEqual([TEXT_5, TEXT_3, TEXT_6]);
  });

  // A12 (R11) and FM-E06-S01-T07: a stored 3, 4, 5 and 6 are agreed for channels; held history and program names need a
  // stored 5 or a stored 6 read at text 5's scope.
  it('accepts a stored 3, 4, 5 and 6 for channels, and for the held text only a stored 5 or 6 (FM-E06-S01-T07)', () => {
    expect([TEXT_3, TEXT_4, TEXT_5, TEXT_6].map((number) => agreementAccepted(stored(number)))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect([TEXT_3, TEXT_4, TEXT_5, TEXT_6].map((number) => agreementAccepted(stored(number), HELD_TEXT))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect(agreementAccepted(stored(TEXT_5), TEXT_5)).toBe(true);
    expect(agreementAccepted(stored(TEXT_6), TEXT_5)).toBe(true);
    expect(agreementAccepted(stored(TEXT_4), TEXT_5)).toBe(false);
    expect(agreementAccepted(stored(TEXT_3), TEXT_5)).toBe(false);
  });

  it('never lets the readable bound be below the present number', () => {
    expect(READABLE_AGREEMENT).toBeGreaterThanOrEqual(AGREEMENT_NUMBER);
  });

  it.each(NOT_WHOLE)('refuses %s, which is no whole number', (_name, value) => {
    expect(agreementAccepted(stored(value))).toBe(false);
  });
});

describe('the rule, with a present number of 4 and an oldest of 3 given to it', () => {
  const accepted = (value: unknown): boolean => agreementAcceptedBetween(stored(value), TEXT_3, TEXT_4);

  it('accepts 3 and 4', () => {
    expect([accepted(TEXT_3), accepted(TEXT_4)]).toEqual([true, true]);
  });

  it.each([TEXT_1, TEXT_2, TEXT_5, TEXT_6, NO_TEXT, -TEXT_1, -TEXT_4, Number.MAX_SAFE_INTEGER])(
    'refuses %s',
    (value) => {
      expect(accepted(value)).toBe(false);
    },
  );

  it.each(NOT_WHOLE)('refuses %s, which is no whole number', (_name, value) => {
    expect(accepted(value)).toBe(false);
  });

  it('takes its range from its arguments and nothing else: one text alone, and a range of three', () => {
    const numbers = range(TEXT_1, TEXT_5);
    expect(numbers.map((value) => agreementAcceptedBetween(stored(value), TEXT_3, TEXT_3))).toEqual([
      false,
      false,
      true,
      false,
      false,
    ]);
    expect(numbers.map((value) => agreementAcceptedBetween(stored(value), TEXT_2, TEXT_4))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
  });
});

// A feature that needs a text of its own asks with the oldest number that feature needs; asked with none, the oldest
// that counts for the rest is the one. A caller can raise the line and never lower it: the oldest that counts for the
// rest is the floor.
describe('the oldest number as a parameter of agreementAccepted', () => {
  it("is today's oldest where none is given", () => {
    const numbers = range(TEXT_1, AGREEMENT_NUMBER);
    expect(numbers.map((number) => agreementAccepted(stored(number)))).toEqual(
      numbers.map((number) => agreementAccepted(stored(number), OLDEST_ACCEPTED_AGREEMENT)),
    );
  });

  it('raises the line: a later oldest refuses what the default accepts, and the present number is still the last', () => {
    expect([
      agreementAccepted(stored(AGREEMENT_NUMBER), AGREEMENT_NUMBER),
      agreementAccepted(stored(AGREEMENT_NUMBER), AGREEMENT_NUMBER + TEXT_1),
    ]).toEqual([true, false]);
  });

  it('never lowers the line: an oldest below the one that counts changes nothing, whatever it is', () => {
    const before = OLDEST_ACCEPTED_AGREEMENT - TEXT_1;
    expect(
      [before, NO_TEXT, -TEXT_1, -Infinity, Number.MIN_SAFE_INTEGER].map((oldest) =>
        agreementAccepted(stored(before), oldest),
      ),
    ).toEqual([false, false, false, false, false]);
    expect(agreementAccepted(stored(OLDEST_ACCEPTED_AGREEMENT), NO_TEXT)).toBe(true);
  });

  it('never accepts a number above the readable one, whatever oldest is asked', () => {
    expect(
      [NO_TEXT, TEXT_1, AGREEMENT_NUMBER, READABLE_AGREEMENT].map((oldest) =>
        agreementAccepted(stored(READABLE_AGREEMENT + TEXT_1), oldest),
      ),
    ).toEqual([false, false, false, false]);
  });

  it('accepts a stored 5 for an oldest of 4 or 5, and a stored 4 for an oldest of 5 not', () => {
    expect([
      agreementAccepted(stored(TEXT_5), TEXT_4),
      agreementAccepted(stored(TEXT_5), TEXT_5),
      agreementAccepted(stored(TEXT_4), TEXT_5),
    ]).toEqual([true, true, false]);
  });
});

// The pin. A text's words change only with its number: each number that has been the present one is held here with the
// sha256 of the words it had, taken when it was the present one. A number's entry is added together with its words and
// is never edited afterwards; new words are a new number, which the sites then ask a server about once, while a server
// that agreed to an earlier number the function still accepts is not asked.
//
// `notice` is `agreementText`, the notice `asha --login` and `asha --cloud channels` show, with `<id>` for the user
// its messages are posted as; `telemetry` is the lines `asha --login` prints before the code where the cloud offers
// live sessions without channels, the second of which names the same figures.
interface Pin {
  readonly notice: string;
  readonly telemetry: string;
}

const PINNED: Readonly<Record<number, Pin>> = {
  [TEXT_3]: {
    notice: '28d2ff43054a105ead4a00bf32cd58a6923c275a65ba9130dd125c848143ad74',
    telemetry: '5c3fa44149f2a5e293d29a0d9e170d93da4bfd7c1a895d8f6854ea39bc9794cb',
  },
  // 2026-12-16 (the owner's answer (a) to `chat-api-legal-sentences`): the notice adds the `use` row, the sentence on
  // outside services, "(the website sends applications nothing but reads)" and `asha --cloud apps off`; the load
  // figures' lines are not changed, so their hash repeats.
  [TEXT_4]: {
    notice: 'a8545bd724bff90d1e14d6dd5d97b280449b37188abac87b2cebc6970e23a01a',
    telemetry: '5c3fa44149f2a5e293d29a0d9e170d93da4bfd7c1a895d8f6854ea39bc9794cb',
  },
  // 2026-12-21 (the owner's answers (a) to D-0004, D-0006 and D-0008, 2026-12-20; FM-E02-S01-T02): the `see` row says the
  // server measures its load every 15 seconds while it runs, keeps the last 15 minutes in memory only, sends the
  // minutes it holds, and shows the owner alone program names while memory is low; the telemetry lines say the same.
  [TEXT_5]: {
    notice: 'e3ff5468c10aa49509c1c07cac558812fcd06f422811ab2e2bf77e342dc93a58',
    telemetry: '9fc020814a4f8f02231c0d0f1e92f5300206cfd9bc290fcf824c498f0f6ec5f9',
  },
};

/** The lines of text 4's `see` row, which text 5's row replaces. */
const TEXT_4_SEE_ROW_LINES = 3;

/** D-0004's approved `see` row, word for word (queue.json, answered a, 2026-12-20; plan R11), as the lines it is shown in. */
const D0004_SEE_ROW = [
  "  see    this server's load: CPU use, GPU use, memory, free disk, the number of running",
  '         agents, the ids of the loaded models, the names of installed applications and',
  '         the progress of their jobs. The server measures its load every 15 seconds while',
  '         it runs and keeps the last 15 minutes in memory only. Your browser receives them',
  "         while this server's page is open, starting with the minutes it already holds.",
  '         While memory is low, you alone also see the short names of the programs using',
  '         the most memory and how much each uses, never their arguments, files or paths',
];

/** D-0008's telemetry lines under text 5, word for word (queue.json, answered a, 2026-12-20; plan R13), in lines. */
const D0008_TELEMETRY_LINES = [
  'This server measures its load every 15 seconds while it runs and keeps the last 15 minutes in memory only.',
  "While this server's page is open, the account you bind can see it, starting with the minutes it holds:",
  'CPU use, GPU use, memory, free disk, the number of running agents and the ids of the loaded models.',
  'While memory is low, you alone also see the short names of the programs using the most memory.',
  'It travels encrypted between your browser and your server and is stored nowhere.',
  'Turn it off at any time on this machine:  asha --cloud telemetry off',
];

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The numbers of a table of pins, in order, with their pins. */
function rowsOf(table: Readonly<Record<number, Pin>>): (readonly [number, Pin])[] {
  return Object.entries(table)
    .map(([number, pin]) => [Number(number), pin] as const)
    .sort(([first], [second]) => byNumber(first, second));
}

/** The numbers whose words are those of the number before: a number with no new words, which no one may add. */
function repeatedWords(table: Readonly<Record<number, Pin>>): number[] {
  const rows = rowsOf(table);
  return rows
    .slice(AFTER_FIRST)
    .filter(([, pin], index) => {
      const before = rows[index]?.[PIN];
      return before?.notice === pin.notice && before.telemetry === pin.telemetry;
    })
    .map(([number]) => number);
}

/** The words text `number` had, as kept under tests/fixtures/agreement-texts. */
async function keptWords(number: number): Promise<Pin> {
  const read = async (name: string): Promise<string> =>
    sha256(await readFile(new URL(`../fixtures/agreement-texts/${String(number)}/${name}.txt`, import.meta.url)));
  return { notice: await read('notice'), telemetry: await read('telemetry') };
}

describe("the notice's words and their number", () => {
  it("pins the present number's words: changing them without raising the number fails", () => {
    expect(PINNED[AGREEMENT_NUMBER]).toEqual({
      notice: sha256(agreementText('<id>')),
      telemetry: sha256(TELEMETRY_LINES),
    });
  });

  it('holds a pin for every number the function accepts, and none for a number above the present one', () => {
    const pinned = Object.keys(PINNED).map(Number).sort(byNumber);
    expect(pinned.filter((number) => agreementAccepted(stored(number)))).toEqual(
      range(OLDEST_ACCEPTED_AGREEMENT, AGREEMENT_NUMBER),
    );
    expect(Math.max(...pinned)).toBe(AGREEMENT_NUMBER);
  });

  it('says the user the messages are posted as', () => {
    expect(agreementText('alice')).toContain('Messages from the website are posted as the user alice.');
  });

  it("keeps text 3's words as they were: the files under tests/fixtures/agreement-texts/3 are what its pin holds", async () => {
    expect(await keptWords(TEXT_3)).toEqual(PINNED[TEXT_3]);
  });

  it("keeps text 4's words: the files under tests/fixtures/agreement-texts/4 are what its pin holds", async () => {
    expect(await keptWords(TEXT_4)).toEqual(PINNED[TEXT_4]);
  });

  it("keeps text 5's words: the files under tests/fixtures/agreement-texts/5 are what its pin holds", async () => {
    expect(await keptWords(TEXT_5)).toEqual(PINNED[TEXT_5]);
  });

  // A12 (R11): the row is D-0004's, line for line, in the place text 4's row was, and nothing else of text 4's notice moved.
  it("says D-0004's approved row, line for line, as the notice's `see` row", () => {
    const lines = agreementText('<id>').split('\n');
    const first = lines.findIndex((line) => line.startsWith('  see '));
    expect(lines.slice(first, first + D0004_SEE_ROW.length)).toEqual(D0004_SEE_ROW);
    expect(lines[first + D0004_SEE_ROW.length]).toMatch(/^ {2}write /);
  });

  it("changes nothing of text 4's notice but its `see` row", async () => {
    const four = (await readFile(new URL('../fixtures/agreement-texts/4/notice.txt', import.meta.url), 'utf8')).split(
      '\n',
    );
    const five = agreementText('<id>').split('\n');
    const rowOf = (lines: readonly string[]): number => lines.findIndex((line) => line.startsWith('  see '));
    const after = (lines: readonly string[], row: number): string[] => lines.slice(rowOf(lines) + row);
    expect(five.slice(0, rowOf(five))).toEqual(four.slice(0, rowOf(four)));
    expect(after(five, D0004_SEE_ROW.length)).toEqual(after(four, TEXT_4_SEE_ROW_LINES));
  });

  // A12, A14 (R13): D-0008's lines word for word; the lines are text 5's, not text 4's.
  it("says D-0008's telemetry lines word for word", () => {
    expect(TELEMETRY_LINES.split('\n')).toEqual(D0008_TELEMETRY_LINES);
  });

  it("gives text 4 words of its own: its notice is not text 3's, and the load figures' lines are", () => {
    expect(PINNED[TEXT_4]?.notice).not.toBe(PINNED[TEXT_3]?.notice);
    expect(PINNED[TEXT_4]?.telemetry).toBe(PINNED[TEXT_3]?.telemetry);
  });

  it("states the present notice's words as they are kept, byte for byte, with the user's id where it goes", async () => {
    const kept = await readFile(
      new URL(`../fixtures/agreement-texts/${String(AGREEMENT_NUMBER)}/notice.txt`, import.meta.url),
      'utf8',
    );
    expect(agreementText('<id>')).toBe(kept);
  });

  it('keeps the number in agreement-number.js alone: channel-settings.js does not export it', async () => {
    expect(Object.keys(await import('../../src/daemon/cloud/channel-settings.js'))).not.toContain('AGREEMENT_NUMBER');
  });
});

describe('a number is new only with new words', () => {
  const FIRST: Pin = { notice: 'a', telemetry: 'b' };

  it('has no number in the pin table whose notice and telemetry are both those of the number before', () => {
    expect(repeatedWords(PINNED)).toEqual([]);
  });

  it('finds a number added with the words of the one before, but not one that changed either of them', () => {
    expect(repeatedWords({ [TEXT_3]: FIRST, [TEXT_4]: { ...FIRST } })).toEqual([TEXT_4]);
    expect(repeatedWords({ [TEXT_3]: FIRST, [TEXT_4]: { ...FIRST, notice: 'c' } })).toEqual([]);
    expect(repeatedWords({ [TEXT_3]: FIRST, [TEXT_4]: { ...FIRST, telemetry: 'c' } })).toEqual([]);
    expect(
      repeatedWords({ [TEXT_4]: { ...FIRST }, [TEXT_3]: FIRST, [TEXT_5]: { notice: 'c', telemetry: 'b' } }),
    ).toEqual([TEXT_4]);
  });
});

// FM-E02-S01-T02 (docs/plans/server.md#fleet-readings, R1, A10) and FM-E06-S01-T07: the relay's reading of channels.json
// with the real constants. A stored 5 and a stored 6 keep the mode the file holds, a stored 7 is read as not agreed, and
// what a login stores is 5.
describe('the relay reads a stored 5 and a stored 6, with the constants as they are', () => {
  const settings = (mode: ChannelSettings['mode'], number: number): ChannelSettings => ({
    hostId: 'host-1',
    mode,
    agreement: { number: storedAgreement(number), at: '2026-12-20T10:00:00.000Z', how: 'terminal' },
    user: 'olga',
  });

  it('keeps on, watch and off under a stored 5 or 6 (FM-E06-S01-T07)', () => {
    expect([
      effectiveMode(settings('on', TEXT_5)),
      effectiveMode(settings('watch', TEXT_5)),
      effectiveMode(settings('off', TEXT_5)),
      effectiveMode(settings('on', TEXT_6)),
      effectiveMode(settings('watch', TEXT_6)),
      effectiveMode(settings('off', TEXT_6)),
    ]).toEqual([
      { mode: 'on' },
      { mode: 'watch' },
      { mode: 'off', reason: 'off' },
      { mode: 'on' },
      { mode: 'watch' },
      { mode: 'off', reason: 'off' },
    ]);
  });

  it('turns on and watch off as not agreed under a stored 7', () => {
    expect([effectiveMode(settings('on', TEXT_7)), effectiveMode(settings('watch', TEXT_7))]).toEqual([
      { mode: 'off', reason: 'not_agreed' },
      { mode: 'off', reason: 'not_agreed' },
    ]);
  });
});

// A14 (R13) with D-0041 a and D-0042 a (2026-12-21): PRIVACY.md carries F10 with F19, only D-0004's two distinct
// extra sentences (not the four F10 repeats), D-0006's fits and the approved In short clause, word for word, read with
// its line breaks as one space.
describe('PRIVACY.md holds F10, the two distinct D-0004 sentences (D-0041 a), D-0042 summary clause and D-0006 fits', () => {
  const D0004_SENTENCES = [
    'We never see a sample and store none.',
    'A server whose owner agreed to an earlier text keeps to that text: it sends only measurements taken after the session opened, and no program names.',
  ];
  const D0041_REMOVED = [
    'A server measures its own load every 15 seconds while it runs and keeps the last 15 minutes in its memory, never on disk.',
    'Measurements leave the server only while a session is open, starting with those it already holds.',
    "While a server's memory is low, its owner's own session also receives the short names of up to five programs using the most memory, with the memory each uses, read from the computer's list of running programs: never an argument, a file name, a path or a user name.",
    'People the owner shares the server with never receive those names.',
  ];
  const D0042_CLAUSE =
    "asha sends it the server's load figures, and to the owner's own page while memory is low the short names of up to five programs using the most memory, and,";
  // The fits of the asha program's own text (F10, F11, F13 of D-0006); F12 is a check with no change.
  const D0006_FITS = [
    "asha measures its computer's load every 15 seconds while it runs and keeps the last 15 minutes in its memory, never on disk.",
    'While a session is open, and only then, it sends that browser the load:',
    'each by its catalogue id, starting with the measurements it already holds;',
    "While the memory is low, the owner's own session also receives the short names of up to five programs using the most memory, with the memory each uses, never an argument, a file name, a path or a user name; a person the server is shared with never receives them.",
    'A server whose owner agreed to an earlier text keeps to that text.',
    'CPU load, memory used and total, free disk, the number of running agents and the models in use',
    "never a channel name, a message, a prompt, a file name, a path, a user name or an agent's name",
    "this server's load figures where telemetry is on (not the names of programs),",
    'it has no usage tracking, measures its own load only in its memory, and sends nothing to the Company.',
  ];
  const read = async (): Promise<string> =>
    (await readFile(new URL('../../PRIVACY.md', import.meta.url), 'utf8')).replaceAll(/\s+/g, ' ');

  it.each([...D0004_SENTENCES, ...D0006_FITS, D0042_CLAUSE])('holds %s once', async (words) => {
    expect((await read()).split(words).length - 1).toBe(1);
  });

  it.each(D0041_REMOVED)('no longer repeats the D-0004 sentence %s', async (words) => {
    expect(await read()).not.toContain(words);
  });

  it('no longer says the sentences that D-0004 and D-0006 replaced', async () => {
    const text = await read();
    expect(text).not.toContain('it has no telemetry or usage tracking');
    expect(text).not.toContain('asha sends that browser every 15 seconds its load');
    expect(text).not.toContain("this server's load figures where telemetry is on, its channels' names");
  });
});
