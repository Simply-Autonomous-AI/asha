// The intake (docs/plans/model-training-team.md R35, R36; A39's unit half and A38's intake half): the rule that accepts
// or refuses a proposal, imports its findings and finds a slot no file fills; the listing `inspect` writes, checked;
// the intake's answer form; and the director's turns that consult it once, judge each file by its class, write the
// `intake` event before anything is frozen and give each place's files to its block (Answered 24 and 70).

import { describe, expect, it } from 'vitest';

import {
  importedLine,
  judgeProposal,
  placesOf,
  unfilledSlot,
  type IntakeContext,
  type ListedFile,
} from '../../images/model-training-director/src/intake.js';
import {
  joinPlace,
  judgeEnd,
  parseIntakeAnswer,
  parseListing,
  toolsOf,
  unreadCode,
} from '../../images/model-training-director/src/intake-steps.js';
import { gapStep } from '../../images/model-training-director/src/gaps.js';
import type { LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import { parseSpec } from '../../images/model-training-director/src/spec.js';
import { preparationWrites } from '../../images/model-training-director/src/writing.js';
import { Turns } from '../../images/model-training-director/src/turns.js';
import { BASE, common, FACTS, NOW, portsOf, ScriptedJobs, type Scripted } from '../helpers/model-training-turns.js';

const sha = (c: string): string => c.repeat(64);

/** An `input/` of 6 files. */
const LISTING: readonly ListedFile[] = [
  { path: 'input/rows-nov.jsonl', bytes: 48211907, sha256: sha('1'), lines: 13412, readsAs: ['rows'] },
  { path: 'input/select-vera.jsonl', bytes: 911442, sha256: sha('2'), lines: 266, readsAs: ['tool-gate-set'] },
  { path: 'input/checkout.jsonl', bytes: 80211, sha256: sha('3'), lines: 120, readsAs: ['behaviour-set'] },
  { path: 'input/checkout-tools.json', bytes: 2210, sha256: sha('4'), lines: 61, readsAs: ['tools'] },
  { path: 'input/ITERATIONS.md', bytes: 30412, sha256: sha('5'), lines: 512, readsAs: ['text'] },
  { path: 'input/notes.md', bytes: 1210, sha256: sha('6'), lines: 40, readsAs: ['text'] },
];

const CONTEXT: IntakeContext = {
  listing: LISTING,
  slots: [
    { class: 'training-rows', slot: 'train', kind: null },
    { class: 'evaluation-set', slot: 'select', kind: 'tool-gate' },
    { class: 'evaluation-set', slot: 'support', kind: 'behaviour' },
    { class: 'target-tool-set', slot: 'checkout', kind: null },
    { class: 'notes', slot: 'notes', kind: null },
  ],
  sets: new Map([
    ['select', 'tool-gate'],
    ['support', 'behaviour'],
    ['checkout', 'behaviour'],
  ]),
};

const FINDING = {
  kind: 'data',
  target: 'remove-rows:answer-at-start',
  measure: 'tool-gate.score',
  set: 'select',
  direction: 'up',
};

type File = Record<string, unknown>;

function proposal(): { files: File[] } {
  return {
    files: [
      {
        path: 'input/rows-nov.jsonl',
        sha256: sha('1'),
        class: 'training-rows',
        slot: 'train',
        reason: 'rows-in-training-form',
      },
      {
        path: 'input/select-vera.jsonl',
        sha256: sha('2'),
        class: 'evaluation-set',
        slot: 'select',
        reason: 'recorded-turns-with-reply',
      },
      {
        path: 'input/checkout.jsonl',
        sha256: sha('3'),
        class: 'evaluation-set',
        slot: 'support',
        reason: 'items-with-expected-behaviour',
      },
      {
        path: 'input/checkout-tools.json',
        sha256: sha('4'),
        class: 'target-tool-set',
        slot: 'checkout',
        reason: 'tool-definitions',
      },
      {
        path: 'input/ITERATIONS.md',
        sha256: sha('5'),
        class: 'findings',
        slot: null,
        reason: 'earlier-ledger-or-report',
        findings: [FINDING],
      },
      { path: 'input/notes.md', sha256: sha('6'), class: 'notes', slot: 'notes', reason: 'prose-notes' },
    ],
  };
}

function fault(change: (p: { files: File[] }) => void): unknown {
  const p = proposal();
  change(p);
  const decision = judgeProposal(p, CONTEXT);
  return decision.ok ? 'accepted' : decision.fault;
}

const at = (p: { files: File[] }, i: number): File => p.files[i] as File;

describe('model training: the intake proposal (A39)', () => {
  it('accepts the proposal, every file once, and imports its finding', () => {
    expect(judgeProposal(proposal(), CONTEXT)).toEqual({
      ok: true,
      files: [
        { path: 'input/rows-nov.jsonl', sha256: sha('1'), class: 'training-rows', slot: 'train' },
        { path: 'input/select-vera.jsonl', sha256: sha('2'), class: 'evaluation-set', slot: 'select' },
        { path: 'input/checkout.jsonl', sha256: sha('3'), class: 'evaluation-set', slot: 'support' },
        { path: 'input/checkout-tools.json', sha256: sha('4'), class: 'target-tool-set', slot: 'checkout' },
        { path: 'input/ITERATIONS.md', sha256: sha('5'), class: 'findings', slot: null },
        { path: 'input/notes.md', sha256: sha('6'), class: 'notes', slot: 'notes' },
      ],
      imported: [
        {
          id: 'i-1',
          key: 'data/remove-rows:answer-at-start/tool-gate.score@select/up',
          source: { path: 'input/ITERATIONS.md', sha256: sha('5') },
        },
      ],
      rejected: [],
    });
  });

  it('accepts several files in one place and joins each place in path order, as the owner chose (record model-training-intake-two-files-one-slot, option c)', () => {
    const listing: ListedFile[] = [
      ...LISTING,
      { path: 'input/rows-dec.jsonl', bytes: 1200, sha256: sha('7'), lines: 30, readsAs: ['rows'] },
      { path: 'input/select-anna.jsonl', bytes: 9000, sha256: sha('8'), lines: 20, readsAs: ['tool-gate-set'] },
    ];
    const p = proposal();
    p.files.push(
      {
        path: 'input/select-anna.jsonl',
        sha256: sha('8'),
        class: 'evaluation-set',
        slot: 'select',
        reason: 'recorded-turns-with-reply',
      },
      {
        path: 'input/rows-dec.jsonl',
        sha256: sha('7'),
        class: 'training-rows',
        slot: 'train',
        reason: 'rows-in-training-form',
      },
    );
    const decision = judgeProposal(p, { ...CONTEXT, listing });
    if (!decision.ok) throw new Error(decision.fault);
    expect(placesOf(decision.files, CONTEXT.slots)).toEqual([
      { class: 'training-rows', slot: 'train', paths: ['input/rows-dec.jsonl', 'input/rows-nov.jsonl'] },
      { class: 'evaluation-set', slot: 'select', paths: ['input/select-anna.jsonl', 'input/select-vera.jsonl'] },
      { class: 'evaluation-set', slot: 'support', paths: ['input/checkout.jsonl'] },
      { class: 'target-tool-set', slot: 'checkout', paths: ['input/checkout-tools.json'] },
      { class: 'notes', slot: 'notes', paths: ['input/notes.md'] },
    ]);
  });

  it('refuses one that leaves a file out, lists one twice, lists a seventh or gives another sha256', () => {
    expect(fault((p) => p.files.pop())).toBe('input/notes.md is left out');
    expect(fault((p) => p.files.push({ ...at(p, 5) }))).toBe('input/notes.md is listed twice');
    expect(
      fault((p) =>
        p.files.push({ path: 'input/seventh.md', sha256: sha('7'), class: 'unused', slot: null, reason: 'not-text' }),
      ),
    ).toBe('input/seventh.md is not a file of input/');
    expect(
      fault((p) => {
        at(p, 0).sha256 = sha('9');
      }),
    ).toBe("input/rows-nov.jsonl is given another sha256 than the listing's");
  });

  it('refuses the class objectives, and a slot the specification named a file for', () => {
    expect(
      fault((p) => {
        at(p, 5).class = 'objectives';
      }),
    ).toBe('input/notes.md has the class objectives, which is not of the list');
    expect(
      fault((p) => {
        at(p, 3).class = 'target-system-prompt';
        at(p, 3).reason = 'system-prompt';
      }),
    ).toBe(
      'input/checkout-tools.json fills target-system-prompt checkout, a slot the specification did not leave to the intake',
    );
  });

  it('refuses training-rows for a file that reads as a tool-gate set, or as rows and a tool-gate set', () => {
    expect(
      fault((p) => {
        Object.assign(at(p, 1), { class: 'training-rows', slot: 'train' });
      }),
    ).toBe('input/select-vera.jsonl is classed training-rows but reads as tool-gate-set');
    const both: IntakeContext = {
      ...CONTEXT,
      listing: LISTING.map((f, i) => (i === 0 ? { ...f, readsAs: ['rows', 'tool-gate-set'] } : f)),
    };
    const decision = judgeProposal(proposal(), both);
    expect(decision).toEqual({
      ok: false,
      fault: 'input/rows-nov.jsonl is classed training-rows but reads as rows, tool-gate-set',
    });
  });

  it.each([
    ['notes', ['behaviour-set', 'text']],
    ['notes', ['tool-gate-set', 'text']],
    ['notes', ['loop-gate-set', 'text']],
    ['notes', ['rows', 'text']],
    ['findings', ['behaviour-set', 'text']],
    ['branding', ['rows', 'image']],
  ] as const)('refuses %s for a file that reads as %j: rows or a set never reach a member as text', (cls, readsAs) => {
    const context: IntakeContext = {
      ...CONTEXT,
      listing: LISTING.map((f, i) => (i === 5 ? { ...f, readsAs } : f)),
    };
    const p = proposal();
    const notes = at(p, 5);
    if (cls === 'findings') Object.assign(notes, { class: 'findings', slot: null, findings: [] });
    if (cls === 'branding') Object.assign(notes, { class: 'branding', slot: null, reason: 'image-or-card-text' });
    expect(judgeProposal(p, context)).toEqual({
      ok: false,
      fault: `input/notes.md is classed ${cls} but reads as ${readsAs.join(', ')}`,
    });
  });

  it('refuses evaluation-set for a behaviour slot of a file that reads as rows alone', () => {
    expect(
      fault((p) => {
        Object.assign(at(p, 0), { class: 'evaluation-set', slot: 'support' });
      }),
    ).toBe('input/rows-nov.jsonl is classed evaluation-set but reads as rows');
  });

  it.each(['budget', 'text', 'where'])('refuses a file holding the key %s', (key) => {
    expect(
      fault((p) => {
        at(p, 5)[key] = 'x';
      }),
    ).toBe(`file "input/notes.md" holds the key ${key}, which the record has not`);
  });

  it('refuses findings on a file not of class findings, and a key at the top', () => {
    expect(
      fault((p) => {
        at(p, 5).findings = [FINDING];
      }),
    ).toBe('file "input/notes.md" holds the key findings, which the record has not');
    expect(
      fault((p) => {
        Object.assign(p, { budget: { iterations: 3 } });
      }),
    ).toBe('the proposal holds the key budget, which the record has not');
  });
});

describe('model training: imported findings, the intake half (A38)', () => {
  function judged(findings: unknown[]) {
    const p = proposal();
    at(p, 4).findings = findings;
    const decision = judgeProposal(p, CONTEXT);
    if (!decision.ok) throw new Error(decision.fault);
    return decision;
  }

  it('lists, with its rule, a finding outside the vocabulary, of an unnamed set, of a set written select.0, of direction same, or with a key text or where', () => {
    const decision = judged([
      { ...FINDING, target: 'temperature' },
      { ...FINDING, set: 'elsewhere' },
      { ...FINDING, set: 'select.0' },
      { ...FINDING, direction: 'same' },
      { ...FINDING, text: 'it helped' },
      { ...FINDING, where: 'row 7' },
      { ...FINDING, measure: 'tool-gate.vibes' },
    ]);
    expect(decision.imported).toEqual([]);
    expect(decision.rejected).toEqual([
      { path: 'input/ITERATIONS.md', index: 0, rule: 'its kind and target are not of the vocabulary' },
      { path: 'input/ITERATIONS.md', index: 1, rule: 'its set is no set the specification names' },
      { path: 'input/ITERATIONS.md', index: 2, rule: 'its set is no set the specification names' },
      { path: 'input/ITERATIONS.md', index: 3, rule: 'its direction is neither up nor down' },
      { path: 'input/ITERATIONS.md', index: 4, rule: 'holds the key text' },
      { path: 'input/ITERATIONS.md', index: 5, rule: 'holds the key where' },
      { path: 'input/ITERATIONS.md', index: 6, rule: "its measure is not one of the engine's" },
    ]);
  });

  it('lists, with its rule, a finding that names a source of its own: its source is its file of input/ alone', () => {
    const decision = judged([{ ...FINDING, source: 'notes/elsewhere.md' }, FINDING]);
    expect(decision.rejected).toEqual([{ path: 'input/ITERATIONS.md', index: 0, rule: 'holds the key source' }]);
    expect(decision.imported).toEqual([
      {
        id: 'i-1',
        key: 'data/remove-rows:answer-at-start/tool-gate.score@select/up',
        source: { path: 'input/ITERATIONS.md', sha256: sha('5') },
      },
    ]);
  });

  it('imports nothing of a findings file that is not a file of input/, or not at its listed sha256', () => {
    const outside = proposal();
    at(outside, 4).path = 'elsewhere/ITERATIONS.md';
    at(outside, 4).findings = [FINDING];
    expect(judgeProposal(outside, CONTEXT)).toEqual({
      ok: false,
      fault: 'elsewhere/ITERATIONS.md is not a file of input/',
    });
    const changed = proposal();
    at(changed, 4).sha256 = sha('9');
    at(changed, 4).findings = [FINDING];
    expect(judgeProposal(changed, CONTEXT)).toEqual({
      ok: false,
      fault: "input/ITERATIONS.md is given another sha256 than the listing's",
    });
  });

  it("gives the strategist an imported finding's id and key, marked imported, and nothing else of it", () => {
    const [finding] = judged([FINDING]).imported;
    const line = importedLine(finding as Parameters<typeof importedLine>[0]);
    expect(line).toBe(
      'imported finding i-1 data/remove-rows:answer-at-start/tool-gate.score@select/up (imported, not measured)',
    );
    expect(line).not.toContain('ITERATIONS');
    expect(line).not.toContain(sha('5'));
  });

  it('imports the first 256 of 300 that pass, and drops a second with an earlier key', () => {
    const recipe = ['learningRate', 'rank', 'alpha', 'dropout', 'epochs', 'stopAfter', 'maxSeqTokens', 'gradAccum'];
    const shapes = ['call', 'answer-at-start', 'answer-after-result', 'text-and-call', 'other'];
    const data = ['add-rows', 'remove-rows', 'replace-rows'].flatMap((op) => shapes.map((shape) => `${op}:${shape}`));
    const pairs = [...recipe.map((t) => ['recipe', t]), ...data.map((t) => ['data', t])];
    const passing = pairs
      .flatMap(([kind, target]) =>
        ['tool-gate.score', 'tool-gate.looped-pct', 'behaviour.pass-pct'].flatMap((measure) =>
          ['select', 'support', 'checkout'].flatMap((set) =>
            ['up', 'down'].map((direction) => ({ kind, target, measure, set, direction })),
          ),
        ),
      )
      .slice(0, 300);
    expect(passing).toHaveLength(300);
    const decision = judged([passing[0], ...passing]);
    expect(decision.imported).toHaveLength(256);
    expect(decision.imported[255]).toEqual({
      id: 'i-256',
      key: 'data/remove-rows:answer-at-start/tool-gate.score@support/down',
      source: { path: 'input/ITERATIONS.md', sha256: sha('5') },
    });
    expect(decision.rejected[0]).toEqual({
      path: 'input/ITERATIONS.md',
      index: 1,
      rule: "its key is an earlier finding's",
    });
    expect(decision.rejected.slice(1).map((r) => r.rule)).toEqual(Array<string>(44).fill('beyond the first 256'));
  });
});

describe('model training: a slot no file fills (A39)', () => {
  it('names the first slot left to the intake that no applied file fills, never the notes', () => {
    expect(
      unfilledSlot(CONTEXT.slots, [
        { class: 'training-rows', slot: 'train' },
        { class: 'evaluation-set', slot: 'support' },
        { class: 'target-tool-set', slot: 'checkout' },
      ]),
    ).toBe('select');
    expect(
      unfilledSlot(CONTEXT.slots, [
        { class: 'training-rows', slot: 'train' },
        { class: 'evaluation-set', slot: 'select' },
        { class: 'evaluation-set', slot: 'support' },
        { class: 'target-tool-set', slot: 'checkout' },
      ]),
    ).toBeNull();
  });
});

// ---- The intake's steps and its turns (Answered 70) ----

/** A listing entry as `inspect` writes it (R36). */
const entry = (path: string, c: string, readsAs: readonly string[], copy?: string): Record<string, unknown> => ({
  path,
  bytes: 1000,
  sha256: sha(c),
  lines: 10,
  readsAs,
  ...(copy === undefined ? {} : { copy }),
});

/** An `input/` of 6 files, in path order: two of rows, two tool-gate sets, the findings and the notes. */
const SIX = [
  entry('input/ITERATIONS.md', '5', ['text'], 'files/ITERATIONS.md'),
  entry('input/a-rows.jsonl', '1', ['rows']),
  entry('input/b-rows.jsonl', '2', ['rows']),
  entry('input/c-select.jsonl', '3', ['tool-gate-set']),
  entry('input/d-select.jsonl', '4', ['tool-gate-set']),
  entry('input/notes.md', '6', ['text'], 'files/notes.md'),
];

describe('model training: the listing inspect writes (A39, R36)', () => {
  it('reads a listing of 6 files, a copy for the two that read as text alone and none for rows or a set', () => {
    const read = parseListing({ files: SIX, slots: ['train'], sets: [] });
    expect(read).toEqual({
      ok: true,
      value: SIX.map((e) => ({ ...e, copy: (e.copy as string | undefined) ?? null })),
    });
    if (!read.ok) throw new Error(read.fault);
    expect(read.value.filter((f) => f.copy !== null).map((f) => f.path)).toEqual([
      'input/ITERATIONS.md',
      'input/notes.md',
    ]);
  });

  it('refuses a listing that copies a file read as rows or as a set, or leaves a text file uncopied within the bounds', () => {
    const copied = (i: number, readsAs: readonly string[]) =>
      parseListing({ files: SIX.map((e, j) => (j === i ? { ...e, readsAs, copy: 'files/x' } : e)) });
    expect(copied(1, ['rows'])).toEqual({ ok: false, fault: 'input/a-rows.jsonl reads as rows and has a copy' });
    expect(copied(3, ['tool-gate-set'])).toEqual({
      ok: false,
      fault: 'input/c-select.jsonl reads as tool-gate-set and has a copy',
    });
    expect(copied(1, ['rows', 'text'])).toEqual({
      ok: false,
      fault: 'input/a-rows.jsonl reads as rows, text and has a copy',
    });
    const uncopied = SIX.map((e, j) => (j === 5 ? entry('input/notes.md', '6', ['text']) : e));
    expect(parseListing({ files: uncopied })).toEqual({
      ok: false,
      fault: 'input/notes.md reads as text alone and has no copy',
    });
  });

  it('copies a text file whole within 262,144 bytes a file and 4,194,304 in all, and no larger one', () => {
    const big = (bytes: number, copy: boolean) =>
      parseListing({ files: [{ ...entry('input/a.md', '1', ['text'], copy ? 'files/a.md' : undefined), bytes }] });
    expect(big(262_144, true).ok).toBe(true);
    expect(big(262_145, false).ok).toBe(true);
    expect(big(262_145, true)).toEqual({
      ok: false,
      fault: 'input/a.md has a copy past the bounds of 262,144 bytes a file and 4,194,304 in all',
    });
    const sixteen = Array.from({ length: 17 }, (_, i) => ({
      ...entry(`input/n${String(i).padStart(2, '0')}.md`, 'a', ['text'], `files/n${String(i).padStart(2, '0')}.md`),
      bytes: 262_144,
    }));
    expect(parseListing({ files: sixteen.slice(0, 16) }).ok).toBe(true);
    expect(parseListing({ files: sixteen })).toEqual({
      ok: false,
      fault: 'input/n16.md has a copy past the bounds of 262,144 bytes a file and 4,194,304 in all',
    });
  });

  it('refuses a listing out of path order, a path outside input/, a bad sha256 or format, and a stray key', () => {
    expect(parseListing({ files: [SIX[1], SIX[0]] })).toEqual({
      ok: false,
      fault: 'input/ITERATIONS.md is not after input/a-rows.jsonl in path order',
    });
    expect(parseListing({ files: [entry('input/../train/x', '1', ['rows'])] })).toEqual({
      ok: false,
      fault: '"input/../train/x" is not a path of input/',
    });
    expect(parseListing({ files: [{ ...entry('input/a', '1', ['rows']), sha256: 'A'.repeat(64) }] })).toEqual({
      ok: false,
      fault: "input/a's sha256 is not 64 hex digits",
    });
    expect(parseListing({ files: [entry('input/a', '1', ['spreadsheet'])] })).toEqual({
      ok: false,
      fault: "input/a's readsAs is not a list of the formats",
    });
    expect(parseListing({ files: [{ ...entry('input/a', '1', ['rows']), text: 'x' }] })).toEqual({
      ok: false,
      fault: 'an entry holds the key text',
    });
    expect(parseListing({ files: [], where: 'x' })).toEqual({ ok: false, fault: 'it holds the key where' });
  });
});

describe('model training: the intake answer form (A39)', () => {
  it('reads INTAKE <file of the space intake> on the last line, refusing a path that leaves the space', () => {
    expect(parseIntakeAnswer('Sorted.\nINTAKE proposal.json\n')).toEqual({ ok: true, value: 'proposal.json' });
    expect(parseIntakeAnswer('INTAKE out/p.json')).toEqual({ ok: true, value: 'out/p.json' });
    expect(parseIntakeAnswer('INTAKE ../train/rows.jsonl')).toEqual({
      ok: false,
      fault: '../train/rows.jsonl is not a file of the space intake',
    });
    expect(parseIntakeAnswer('INTAKE proposal.json\nthanks')).toEqual({
      ok: false,
      fault: 'the last line is not INTAKE <file of the space intake>',
    });
  });

  it('says what a failed judge means: a changed file, one that does not read as its class, or another end', () => {
    const line = 'stopped: block import-rows failed (input changed: input/a-rows.jsonl)';
    expect(judgeEnd(line, 'input changed: input/a-rows.jsonl', line)).toBe('changed');
    const unread = 'stopped: block import-rows failed (no row parses)';
    expect(judgeEnd(unread, 'no row parses', unread)).toBe('unread');
    expect(judgeEnd('stopped: time (import-rows)', 'job x ended timed_out', unread)).toBe('other');
  });
});

describe('model training: the intake in the director turns (A39, R35, R36, Answered 70)', () => {
  const SPEC_TARGET_PATH = '/roots/job/spec.json';
  /** A specification that leaves the rows, the set select and the notes to the intake. */
  const SPEC = {
    base: BASE,
    objectives: [{ measure: 'tool-gate.score', set: 'select', compare: 'at least', value: 80 }],
    methods: ['lora-sft'],
    evals: {
      supplied: [{ id: 'select', kind: 'tool-gate', folder: 'intake' }],
      update: [],
      write: [],
      public: false,
      maxNewSets: 0,
    },
    data: { train: 'intake', licence: 'owned', publicLicences: [] },
    release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
    notes: 'intake',
  };
  const jid = (n: number): string => `c0${String(n).padStart(14, '0')}`;
  const file = (path: string, c: string, cls: string, slot: string | null, reason: string) => ({
    path,
    sha256: sha(c),
    class: cls,
    slot,
    reason,
  });
  const FINDING = {
    kind: 'data',
    target: 'remove-rows:answer-at-start',
    measure: 'tool-gate.score',
    set: 'select',
    direction: 'up',
  };
  /** The intake's proposal: both row files to train, both sets to select (Answered 24), the findings and the notes. */
  const PROPOSAL = {
    files: [
      { ...file('input/ITERATIONS.md', '5', 'findings', null, 'earlier-ledger-or-report'), findings: [FINDING] },
      file('input/a-rows.jsonl', '1', 'training-rows', 'train', 'rows-in-training-form'),
      file('input/b-rows.jsonl', '2', 'training-rows', 'train', 'rows-in-training-form'),
      file('input/c-select.jsonl', '3', 'evaluation-set', 'select', 'recorded-turns-with-reply'),
      file('input/d-select.jsonl', '4', 'evaluation-set', 'select', 'recorded-turns-with-reply'),
      file('input/notes.md', '6', 'notes', 'notes', 'prose-notes'),
    ],
  };
  const NONE = { added: 0, removed: 0, replaced: 0 };
  const SHAPES = {
    call: NONE,
    'answer-at-start': NONE,
    'answer-after-result': NONE,
    'text-and-call': NONE,
    other: NONE,
  };
  const rows = (n: number): Scripted => ({
    result: { ...common('import-rows', {}), rows: n, tokens: n * 10, shapes: SHAPES },
  });
  const frozen = (items: number, given: Readonly<Record<string, string>> = {}): Scripted => ({
    result: {
      ...common('validate-evals', given),
      set: { id: 'select', version: 0, kind: 'tool-gate', items },
      dropped: {},
      assertions: {},
    },
    outputs: [{ path: 'set.jsonl', size: 10, sha256: sha('d') }],
  });
  /** The launch's inspect of the specification, then the inspect of input/ listing 6 files. */
  const OPENING: readonly Scripted[] = [
    {
      result: { ...common('inspect', {}), bytes: 2048, count: 1 },
      outputs: [{ path: 'spec.json', size: 2048, sha256: sha('e') }],
    },
    { result: { ...common('inspect', {}), bytes: 6000, count: 6 } },
  ];

  /** Runs the turns from an empty ledger: `next` deliveries, a gather `answer` after the ask, as `steps` say. */
  async function run(
    script: readonly Scripted[],
    steps: readonly (
      { readonly kind: 'next' } | { readonly kind: 'gather'; readonly text: string; readonly attempt?: 1 | 2 }
    )[],
    over: {
      readonly proposal?: unknown;
      readonly spec?: unknown;
      readonly listing?: readonly unknown[];
      /** The copies `inspect` made, by their `files/` path (R36). */
      readonly copies?: readonly (readonly [string, string])[];
    } = {},
  ) {
    const jobs = new ScriptedJobs(script);
    jobs.collected.set(jid(2), ['/spaces/intake/listing/listing.json']);
    // Any job a test freezes a set with is collected (R29): its dropped ids and its copy for the space measure.
    for (let n = 3; n <= 12; n += 1) jobs.collected.set(jid(n), []);
    const held = portsOf({
      jobs,
      ledger: [],
      spec: over.spec ?? SPEC,
      served: {
        servers: [3],
        removed: { ok: true },
        space: [],
        intake: [['proposal.json', JSON.stringify(over.proposal ?? PROPOSAL)]],
        collected: [
          [`${jid(2)} listing.json`, JSON.stringify({ files: over.listing ?? SIX })],
          ...(over.copies ?? COPIES).map(([name, text]) => [`${jid(2)} ${name}`, text] as const),
        ],
      },
    });
    const turns = new Turns(held.ports, FACTS);
    for (const step of steps)
      await turns.turn(
        step.kind === 'next'
          ? { kind: 'next' }
          : {
              kind: 'gather',
              tag: `training iteration 0 intake try ${String(step.attempt ?? 1)}`,
              tried: { kind: 'answer', text: step.text },
            },
      );
    return { ...held, jobs };
  }
  /** The copies of the two text files of SIX. */
  const COPIES: readonly (readonly [string, string])[] = [
    ['files/ITERATIONS.md', '# iterations\n'],
    ['files/notes.md', 'Answers at the start of a turn hurt the score.\n'],
  ];
  const NEXTS = (n: number) => Array.from({ length: n }, () => ({ kind: 'next' as const }));
  const ANSWER = { kind: 'gather' as const, text: 'INTAKE proposal.json' };

  it('consults the intake once with the listing, the slots and the sets; reads its proposal; judges each file; records the intake event before any frozen one', async () => {
    const script = [
      ...OPENING,
      rows(600),
      rows(400),
      frozen(100),
      frozen(166),
      rows(1000),
      { result: { ...common('review-data', { set: jid(7) }), checked: 1000, refused: 0 } },
      frozen(266, { train: jid(7) }),
    ];
    const { jobs, calls, events } = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(9)]);
    const asks = calls.filter((c) => c.startsWith('consult '));
    expect(asks).toEqual([
      [
        'consult intake',
        'training iteration 0 intake try 1',
        'Sort the files of input/: the listing is /spaces/intake/listing/listing.json, the copies of the files that read as text or tools alone beside it.',
        'slot training-rows train',
        'slot evaluation-set select tool-gate',
        'slot notes notes',
        'set select tool-gate',
        'Write your proposal to a file of the space intake and answer INTAKE <file>.',
      ].join('\n'),
    ]);
    expect(jobs.calls.filter((c) => c.startsWith('start ') || c.startsWith('collect '))).toEqual([
      `start inspect {"spec":"/roots/job","copy":"space:measure/spec"}`,
      'start inspect {"target":"/roots/job/input","intake":"space:intake/listing"}',
      `collect ${jid(2)}`,
      `start import_rows {"rows":"/roots/job/input/a-rows.jsonl","sha256":"${sha('1')}","base":"${BASE}"}`,
      `start import_rows {"rows":"/roots/job/input/b-rows.jsonl","sha256":"${sha('2')}","base":"${BASE}"}`,
      `start validate_evals {"spec":"${SPEC_TARGET_PATH}","set":"select","version":0,"draft":"/roots/job/input/c-select.jsonl","sha256":"${sha('3')}","base":"${BASE}","dropped":"space:eval/dropped/intake-3"}`,
      `start validate_evals {"spec":"${SPEC_TARGET_PATH}","set":"select","version":0,"draft":"/roots/job/input/d-select.jsonl","sha256":"${sha('4')}","base":"${BASE}","dropped":"space:eval/dropped/intake-4"}`,
      `start import_rows {"rows":"/roots/job/input","place":"space:intake/places/training-rows-train.json","base":"${BASE}"}`,
      `start review_data {"set":"${jid(7)}"}`,
      `start validate_evals {"spec":"${SPEC_TARGET_PATH}","set":"select","version":0,"draft":"/roots/job/input","place":"space:intake/places/evaluation-set-select.json","train":"${jid(7)}","base":"${BASE}","dropped":"space:eval/dropped/select.0","measure":"space:measure/select.0.jsonl"}`,
      `collect ${jid(9)}`,
    ]);
    // Each place's files in path order (the owner's Answered 24), written to the space intake before its job.
    expect(calls.filter((c) => c.startsWith('writeSpace '))).toEqual([
      `writeSpace intake places/training-rows-train.json {"files":[{"path":"input/a-rows.jsonl","sha256":"${sha('1')}"},{"path":"input/b-rows.jsonl","sha256":"${sha('2')}"}]}\n`,
      `writeSpace intake places/evaluation-set-select.json {"files":[{"path":"input/c-select.jsonl","sha256":"${sha('3')}"},{"path":"input/d-select.jsonl","sha256":"${sha('4')}"}]}\n`,
    ]);
    const kinds = events
      .map((e) => (e.event === 'job' ? `job ${e.block} ${e.of ?? ''}` : e.event))
      .filter((e) => e !== 'started');
    expect(kinds).toEqual([
      'job inspect spec',
      'launch',
      'job inspect input',
      'consulted',
      'job import-rows intake:input/a-rows.jsonl',
      'job import-rows intake:input/b-rows.jsonl',
      'job validate-evals intake:input/c-select.jsonl',
      'job validate-evals intake:input/d-select.jsonl',
      'intake',
      'imported',
      'job import-rows rows',
      'job review-data rows',
      'job validate-evals select.0',
      'frozen',
      'prepared',
    ]);
    const intake = events.find((e) => e.event === 'intake');
    expect(intake).toEqual({
      event: 'intake',
      at: NOW,
      files: [
        { ...file('input/ITERATIONS.md', '5', 'findings', null, 'earlier-ledger-or-report'), applied: 'findings' },
        { ...file('input/a-rows.jsonl', '1', 'training-rows', 'train', 'rows-in-training-form'), applied: 'train' },
        { ...file('input/b-rows.jsonl', '2', 'training-rows', 'train', 'rows-in-training-form'), applied: 'train' },
        {
          ...file('input/c-select.jsonl', '3', 'evaluation-set', 'select', 'recorded-turns-with-reply'),
          applied: 'set select',
        },
        {
          ...file('input/d-select.jsonl', '4', 'evaluation-set', 'select', 'recorded-turns-with-reply'),
          applied: 'set select',
        },
        { ...file('input/notes.md', '6', 'notes', 'notes', 'prose-notes'), applied: 'notes' },
      ],
      rejected: [],
    });
    expect(events.filter((e) => e.event === 'imported')).toEqual([
      {
        event: 'imported',
        at: NOW,
        finding: {
          id: 'i-1',
          key: 'data/remove-rows:answer-at-start/tool-gate.score@select/up',
          source: { path: 'input/ITERATIONS.md', sha256: sha('5') },
        },
      },
    ]);
    // The space intake and the channel's space hold no byte of a set or of rows: only the two places' names and digests.
    expect(
      calls.filter(
        (c) => c.startsWith('writeText ') || c.startsWith('writeSpace train') || c.startsWith('writeSpace eval'),
      ),
    ).toEqual([]);
  });

  it('screens a notes file the intake applied only after the preparation, withholding one that matches a held-out item', async () => {
    const opening = [
      ...OPENING,
      rows(600),
      rows(400),
      frozen(100),
      frozen(166),
      rows(1000),
      { result: { ...common('review-data', { set: jid(7) }), checked: 1000, refused: 0 } },
      frozen(266, { train: jid(7) }),
      { result: { ...common('leak', { set: jid(7), 'frozen.1': jid(9) }), matches: 0 } },
    ];
    const screened = async (match: boolean) => {
      const script = [...opening, { result: { ...common('screen', { 'frozen.1': jid(9) }), match } }];
      return run(script, [...NEXTS(3), ANSWER, ...NEXTS(11)]);
    };
    const held = await screened(true);
    expect(held.jobs.calls.filter((c) => c.startsWith('start leak') || c.startsWith('start screen'))).toEqual([
      `start leak {"set":"${jid(7)}","frozen":["${jid(9)}"],"input":"/roots/job/input"}`,
      `start screen {"text":"/roots/job/input/notes.md","frozen":["${jid(9)}"]}`,
    ]);
    const kinds = held.events
      .map((e) => (e.event === 'job' ? `job ${e.block}` : e.event))
      .filter((e) => e !== 'started');
    expect(kinds.slice(kinds.indexOf('prepared'))).toEqual(['prepared', 'job leak', 'job screen', 'notes']);
    expect(held.events.at(-1)).toEqual({
      event: 'notes',
      at: NOW,
      files: [{ path: 'input/notes.md', given: false, code: 'matches-a-held-out-item' }],
    });
    const clear = await screened(false);
    expect(clear.events.at(-1)).toEqual({ event: 'notes', at: NOW, files: [{ path: 'input/notes.md', given: true }] });
  });

  it('asks once more when the proposal is refused, then ends stopped: consult intake (malformed)', async () => {
    const twice = { files: PROPOSAL.files.slice(1) };
    const { calls, events } = await run(OPENING, [...NEXTS(3), ANSWER, { ...ANSWER, attempt: 2 }], { proposal: twice });
    const asks = calls.filter((c) => c.startsWith('consult '));
    expect(asks).toHaveLength(2);
    expect(asks[1]).toContain('training iteration 0 intake try 2');
    expect(asks[1]).toContain(
      'Your last answer was refused: input/ITERATIONS.md is left out. Answer again in your forms.',
    );
    expect(events.at(-1)).toEqual({
      event: 'result',
      at: NOW,
      result: 'stopped: consult intake (malformed)',
      best: 0,
      detail: 'input/ITERATIONS.md is left out',
    });
    expect(events.some((e) => e.event === 'intake' || e.event === 'consulted')).toBe(false);
  });

  it('refuses an answer naming a file the space intake does not hold', async () => {
    const { calls } = await run(OPENING, [...NEXTS(3), { kind: 'gather', text: 'INTAKE other.json' }]);
    expect(calls.filter((c) => c.startsWith('consult ')).at(-1)).toContain(
      'Your last answer was refused: the space intake holds no file other.json.',
    );
  });

  it('records a training-rows file import-rows cannot read unused, does-not-read-as-training-rows, and applies the others', async () => {
    const script = [
      ...OPENING,
      { state: 'failed' as const, reason: 'no line parses as a row' },
      rows(400),
      frozen(100),
      frozen(166),
      rows(400),
    ];
    const { jobs, events } = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(6)]);
    const intake = events.find((e) => e.event === 'intake');
    expect(intake?.event === 'intake' ? intake.files[1] : null).toEqual({
      ...file('input/a-rows.jsonl', '1', 'training-rows', 'train', 'rows-in-training-form'),
      unused: 'does-not-read-as-training-rows',
    });
    expect(events.find((e) => e.event === 'job' && e.of === 'intake:input/a-rows.jsonl')).toEqual({
      event: 'job',
      at: NOW,
      iteration: 0,
      block: 'import-rows',
      job: jid(3),
      state: 'failed',
      of: 'intake:input/a-rows.jsonl',
    });
    // The one row file left is its place, given by its path and sha256.
    expect(jobs.calls.filter((c) => c.startsWith('start import_rows')).at(-1)).toBe(
      `start import_rows {"rows":"/roots/job/input/b-rows.jsonl","sha256":"${sha('2')}","base":"${BASE}"}`,
    );
  });

  it('ends stopped: specification changed when a file no longer has the listing sha256', async () => {
    const script = [...OPENING, { state: 'failed' as const, reason: 'input changed: input/a-rows.jsonl' }];
    const { events } = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(1)]);
    expect(events.at(-1)).toEqual({
      event: 'result',
      at: NOW,
      result: 'stopped: specification changed',
      best: 0,
      detail: 'input changed: input/a-rows.jsonl',
    });
    expect(events.some((e) => e.event === 'intake')).toBe(false);
  });

  it('ends stopped: specification changed when a file of a place changed after it was judged', async () => {
    const script = [
      ...OPENING,
      rows(600),
      rows(400),
      frozen(100),
      frozen(166),
      { state: 'failed' as const, reason: 'input changed: input/b-rows.jsonl' },
    ];
    const { events } = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(6)]);
    expect(events.at(-1)).toEqual({
      event: 'result',
      at: NOW,
      result: 'stopped: specification changed',
      best: 0,
      detail: 'input changed: input/b-rows.jsonl',
    });
  });

  it('ends stopped: preparation (no input was found for select) when no file fills an objective set', async () => {
    const none = {
      files: PROPOSAL.files.map((f) =>
        f.class === 'evaluation-set' ? { ...f, class: 'unused', slot: null, reason: 'not-recognised' } : f,
      ),
    };
    const script = [...OPENING, rows(600), rows(400)];
    const { events } = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(4)], { proposal: none });
    expect(events.at(-1)).toEqual({
      event: 'result',
      at: NOW,
      result: 'stopped: preparation (no input was found for select)',
      best: 0,
    });
    const intake = events.find((e) => e.event === 'intake');
    expect(intake?.event === 'intake' ? intake.files[3] : null).toEqual({
      ...file('input/c-select.jsonl', '3', 'unused', null, 'not-recognised'),
      unused: 'not-recognised',
    });
  });

  it('ends stopped: block inspect failed when the listing copies a set or lists other than it counted, recording nothing of input/', async () => {
    const counted = [OPENING[0] as Scripted, { result: { ...common('inspect', {}), bytes: 6000, count: 5 } }];
    const five = await run(counted, NEXTS(2));
    expect(five.events.at(-1)).toEqual({
      event: 'result',
      at: NOW,
      result: 'stopped: block inspect failed (result: listing.json lists 6 files of the 5 counted)',
      best: 0,
    });
    expect(five.events.some((e) => e.event === 'job' && e.of === 'input')).toBe(false);
    const copied = SIX.map((e, j) => (j === 3 ? { ...e, copy: 'files/c-select.jsonl' } : e));
    const leaked = await run(OPENING, NEXTS(2), { listing: copied });
    expect(leaked.events.at(-1)).toEqual({
      event: 'result',
      at: NOW,
      result:
        'stopped: block inspect failed (result: listing.json: input/c-select.jsonl reads as tool-gate-set and has a copy)',
      best: 0,
    });
  });

  it('exports an update of a set the intake placed from its frozen version 0, having no folder of its own', async () => {
    const spec = {
      ...SPEC,
      evals: { ...SPEC.evals, update: [{ set: 'select', instruction: 'evals/select-update.md', maxChangedPct: 20 }] },
    };
    const script = [
      ...OPENING,
      rows(600),
      rows(400),
      frozen(100),
      frozen(166),
      rows(1000),
      { result: { ...common('review-data', { set: jid(7) }), checked: 1000, refused: 0 } },
      frozen(266, { train: jid(7) }),
      { result: { ...common('export-evals', { set: jid(9) }), items: 266 } },
    ];
    const { jobs } = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(9)], { spec });
    expect(jobs.calls.filter((c) => c.startsWith('start export_evals'))).toEqual([
      `start export_evals {"set":"${jid(9)}","out":"space:eval/updates/select/working.jsonl"}`,
    ]);
  });

  it('with no file in input/, consults no intake and writes no intake event', async () => {
    const empty = [OPENING[0] as Scripted, { result: { ...common('inspect', {}), bytes: 0, count: 0 } }];
    const { calls, events } = await run(empty, NEXTS(3));
    expect(calls.some((c) => c.startsWith('consult '))).toBe(false);
    expect(events.some((e) => e.event === 'intake')).toBe(false);
    expect(events.at(-1)).toEqual({
      event: 'result',
      at: NOW,
      result: 'stopped: preparation (no input was found for train)',
      best: 0,
    });
  });
  /** SIX and the texts an update and a target take from the intake (Answered 76): two of each prose, two tool sets. */
  const TEXTS = [
    entry('input/ITERATIONS.md', '5', ['text'], 'files/ITERATIONS.md'),
    entry('input/a-rows.jsonl', '1', ['rows']),
    entry('input/b-rows.jsonl', '2', ['rows']),
    entry('input/c-select.jsonl', '3', ['tool-gate-set']),
    entry('input/d-select.jsonl', '4', ['tool-gate-set']),
    entry('input/e-update-1.md', '7', ['text'], 'files/e-update-1.md'),
    entry('input/e-update-2.md', '8', ['text'], 'files/e-update-2.md'),
    entry('input/f-prompt.md', '9', ['text'], 'files/f-prompt.md'),
    entry('input/g-tools-1.json', 'a', ['tools'], 'files/g-tools-1.json'),
    entry('input/g-tools-2.json', 'b', ['tools'], 'files/g-tools-2.json'),
    entry('input/h-flow.md', 'c', ['text'], 'files/h-flow.md'),
    entry('input/notes.md', '6', ['text'], 'files/notes.md'),
  ];
  const TEXT_COPIES: readonly (readonly [string, string])[] = [
    ...COPIES,
    ['files/e-update-1.md', 'Make the refunds harder.\n'],
    ['files/e-update-2.md', 'Keep every id.'],
    ['files/f-prompt.md', 'You are the checkout assistant.\n'],
    ['files/g-tools-1.json', '[{"name":"lookup_order","parameters":{"type":"object"}}]\n'],
    ['files/g-tools-2.json', '[{"name":"refund","parameters":{"type":"object"}}]'],
    ['files/h-flow.md', 'Look the order up, then answer.\n'],
  ];
  const TEXTS_PROPOSAL = {
    files: [
      ...PROPOSAL.files.slice(0, 5),
      file('input/e-update-1.md', '7', 'update-instruction', 'select', 'update-instruction'),
      file('input/e-update-2.md', '8', 'update-instruction', 'select', 'update-instruction'),
      file('input/f-prompt.md', '9', 'target-system-prompt', 'checkout', 'system-prompt'),
      file('input/g-tools-1.json', 'a', 'target-tool-set', 'checkout', 'tool-definitions'),
      file('input/g-tools-2.json', 'b', 'target-tool-set', 'checkout', 'tool-definitions'),
      file('input/h-flow.md', 'c', 'target-workflow', 'checkout', 'workflow-description'),
      ...PROPOSAL.files.slice(5),
    ],
  };
  const WRITE = {
    id: 'checkout',
    systemPrompt: 'intake',
    toolSet: 'intake',
    workflow: 'intake',
    items: 200,
    minItems: 150,
    mix: { call: 60, 'no-call': 20, answer: 20 },
  };
  /** The launch's inspects, the listing of input/ counting `count` files. */
  const opening = (count: number): readonly Scripted[] => [
    OPENING[0] as Scripted,
    { result: { ...common('inspect', {}), bytes: 6000, count } },
  ];
  /** From `count` files: the judges, the intake event, the rows imported and reviewed, and select frozen as version 0. */
  const prepared = (count: number): readonly Scripted[] => [
    ...opening(count),
    rows(600),
    rows(400),
    frozen(100),
    frozen(166),
    rows(1000),
    { result: { ...common('review-data', { set: jid(7) }), checked: 1000, refused: 0 } },
    frozen(266, { train: jid(7) }),
  ];
  const evalWrites = (calls: readonly string[]) => calls.filter((c) => c.startsWith('writeSpace eval '));

  it("gives the eval-writer an update's instruction the intake placed, its two files joined in path order (Answered 76)", async () => {
    const spec = {
      ...SPEC,
      evals: { ...SPEC.evals, update: [{ set: 'select', instruction: 'intake', maxChangedPct: 20 }] },
    };
    const script = [...prepared(8), { result: { ...common('export-evals', { set: jid(9) }), items: 266 } }];
    const { calls, events } = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(10)], {
      spec,
      proposal: { files: [...TEXTS_PROPOSAL.files.slice(0, 7), ...TEXTS_PROPOSAL.files.slice(11)] },
      listing: [...TEXTS.slice(0, 7), ...TEXTS.slice(11)],
      copies: TEXT_COPIES,
    });
    // The second file has no line break of its own: the join ends it with one.
    expect(evalWrites(calls)).toEqual([
      'writeSpace eval updates/select/instruction.md Make the refunds harder.\nKeep every id.\n',
    ]);
    const intake = events.find((e) => e.event === 'intake');
    expect(intake?.event === 'intake' ? intake.files.map((f) => f.applied ?? f.unused) : null).toEqual([
      'findings',
      'train',
      'train',
      'set select',
      'set select',
      'update select',
      'update select',
      'notes',
    ]);
    expect(calls.filter((c) => c.startsWith('consult eval-writer')).at(-1)).toContain(
      'instruction /spaces/eval/updates/select/instruction.md',
    );
  });

  it("gives the eval-writer a target's three texts the intake placed, its two tool sets joined as one list (Answered 76)", async () => {
    const spec = { ...SPEC, evals: { ...SPEC.evals, write: [WRITE] } };
    const { calls } = await run(prepared(10), [...NEXTS(3), ANSWER, ...NEXTS(9)], {
      spec,
      proposal: { files: [...TEXTS_PROPOSAL.files.slice(0, 5), ...TEXTS_PROPOSAL.files.slice(7)] },
      listing: [...TEXTS.slice(0, 5), ...TEXTS.slice(7)],
      copies: TEXT_COPIES,
    });
    expect(evalWrites(calls)).toEqual([
      'writeSpace eval targets/checkout/system-prompt.md You are the checkout assistant.\n',
      'writeSpace eval targets/checkout/tool-set.json [{"name":"lookup_order","parameters":{"type":"object"}},{"name":"refund","parameters":{"type":"object"}}]\n',
      'writeSpace eval targets/checkout/workflow.md Look the order up, then answer.\n',
    ]);
  });

  it('leaves unused, does-not-read-as-<class>, a target text with no copy and a tool set that does not parse, before the intake event (Answered 76)', async () => {
    const spec = { ...SPEC, evals: { ...SPEC.evals, write: [WRITE] } };
    // The workflow past a copy's 262,144 bytes, so inspect made no copy of it.
    const listing = [...TEXTS.slice(0, 5), ...TEXTS.slice(7)].map((e) =>
      e.path === 'input/h-flow.md' ? { ...entry('input/h-flow.md', 'c', ['text']), bytes: 262_145 } : e,
    );
    const { events } = await run(prepared(10).slice(0, 6), [...NEXTS(3), ANSWER, ...NEXTS(6)], {
      spec,
      proposal: { files: [...TEXTS_PROPOSAL.files.slice(0, 5), ...TEXTS_PROPOSAL.files.slice(7)] },
      listing,
      copies: TEXT_COPIES.map(([name, text]) =>
        name === 'files/g-tools-2.json' ? ([name, '{"name":"refund"}'] as const) : ([name, text] as const),
      ),
    });
    const intake = events.find((e) => e.event === 'intake');
    expect(
      intake?.event === 'intake' ? intake.files.slice(5, 9).map((f) => [f.path, f.applied ?? f.unused]) : null,
    ).toEqual([
      ['input/f-prompt.md', 'target checkout'],
      ['input/g-tools-1.json', 'target checkout'],
      ['input/g-tools-2.json', 'does-not-read-as-target-tool-set'],
      ['input/h-flow.md', 'does-not-read-as-target-workflow'],
    ]);
    // The workflow's slot is then filled by no file, which ends the run as R36 says.
    expect(events.at(-1)).toMatchObject({ result: 'stopped: preparation (no input was found for checkout)' });
  });

  it('leaves a branding file unused when the specification names its own branding, and applies it to the card when it names none (Answered 77)', async () => {
    const listing = [...SIX, entry('input/z-logo.png', 'f', ['image'])];
    const proposal = {
      files: [...PROPOSAL.files, file('input/z-logo.png', 'f', 'branding', null, 'image-or-card-text')],
    };
    const brandingOf = async (branding: string | null) => {
      const spec = { ...SPEC, release: { ...SPEC.release, branding } };
      const { events } = await run(prepared(7).slice(0, 6), [...NEXTS(3), ANSWER, ...NEXTS(5)], {
        spec,
        proposal,
        listing,
      });
      const intake = events.find((e) => e.event === 'intake');
      return intake?.event === 'intake' ? intake.files.at(-1) : null;
    };
    expect(await brandingOf('branding')).toEqual({
      ...file('input/z-logo.png', 'f', 'branding', null, 'image-or-card-text'),
      unused: 'branding-named-by-the-specification',
    });
    expect(await brandingOf(null)).toEqual({
      ...file('input/z-logo.png', 'f', 'branding', null, 'image-or-card-text'),
      applied: 'card',
    });
  });

  it('gives a screened notes file the intake applied to the strategist and the analyst, and withholds one past 65,536 bytes in all (Answered 78)', async () => {
    const script = [
      ...prepared(6),
      { result: { ...common('leak', { set: jid(7), 'frozen.1': jid(9) }), matches: 0 } },
      { result: { ...common('screen', { 'frozen.1': jid(9) }), match: false } },
    ];
    const clear = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(11)]);
    expect(clear.events.at(-1)).toEqual({ event: 'notes', at: NOW, files: [{ path: 'input/notes.md', given: true }] });
    const big = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(11)], {
      copies: [['files/notes.md', 'x'.repeat(65_537)]],
    });
    expect(big.events.at(-1)).toEqual({
      event: 'notes',
      at: NOW,
      files: [{ path: 'input/notes.md', given: false, code: 'past-the-notes-bound' }],
    });
    const fits = await run(script, [...NEXTS(3), ANSWER, ...NEXTS(11)], {
      copies: [['files/notes.md', 'x'.repeat(65_536)]],
    });
    expect(fits.events.at(-1)).toEqual({ event: 'notes', at: NOW, files: [{ path: 'input/notes.md', given: true }] });
  });
});

describe('model training: the texts and branding the intake places (Answered 76, 77)', () => {
  it('joins a place: one file as it is, prose one after the other with a line break each, tool sets as one list', () => {
    expect(joinPlace('target-workflow', ['a'])).toBe('a');
    expect(joinPlace('target-workflow', ['a', 'b\n', 'c'])).toBe('a\nb\nc\n');
    expect(joinPlace('target-tool-set', ['[{"name":"x"}]', '[{"name":"y","parameters":{}}]\n'])).toBe(
      '[{"name":"x"},{"name":"y","parameters":{}}]\n',
    );
    expect(() => joinPlace('target-tool-set', ['[{"name":"x"}]', '{}'])).toThrow(
      'a tool set of a place does not parse as tools',
    );
  });

  it('reads a tool set as a JSON list of objects each with a name, and nothing else', () => {
    expect(toolsOf('[{"name":"x"}]')).toEqual([{ name: 'x' }]);
    expect(toolsOf('[]')).toEqual([]);
    for (const text of ['{"name":"x"}', '[{"title":"x"}]', '[{"name":1}]', '[1]', 'not json'])
      expect(toolsOf(text)).toBeNull();
  });

  it('codes a file the director leaves unused: no copy, a tool set that does not parse, branding the specification names', () => {
    expect(unreadCode({ class: 'target-workflow' }, null, false)).toBe('does-not-read-as-target-workflow');
    expect(unreadCode({ class: 'update-instruction' }, null, false)).toBe('does-not-read-as-update-instruction');
    expect(unreadCode({ class: 'target-workflow' }, 'text', false)).toBeNull();
    expect(unreadCode({ class: 'target-tool-set' }, '{}', false)).toBe('does-not-read-as-target-tool-set');
    expect(unreadCode({ class: 'target-tool-set' }, '[{"name":"x"}]', false)).toBeNull();
    expect(unreadCode({ class: 'branding' }, null, true)).toBe('branding-named-by-the-specification');
    expect(unreadCode({ class: 'branding' }, null, false)).toBeNull();
    expect(unreadCode({ class: 'notes' }, null, true)).toBeNull();
    expect(unreadCode({ class: 'training-rows' }, null, true)).toBeNull();
  });

  const SPEC_TEXTS = {
    base: 'ministral-3-8b-instruct-2512-bf16',
    objectives: [{ measure: 'behaviour.pass-pct', set: 'support', compare: 'at least', value: 90 }],
    methods: ['lora-sft'],
    evals: {
      supplied: [{ id: 'support', kind: 'behaviour', folder: 'heldout/support' }],
      update: [{ set: 'support', instruction: 'intake', maxChangedPct: 20 }],
      write: [
        {
          id: 'checkout',
          systemPrompt: 'intake',
          toolSet: 'evals/checkout-tools.json',
          workflow: 'intake',
          items: 200,
          minItems: 150,
          mix: { call: 60, 'no-call': 20, answer: 20 },
        },
      ],
      public: false,
      gap: { systemPrompt: 'intake', toolSet: 'intake', workflow: 'evals/gap-flow.md' },
    },
    data: { train: 'train', licence: 'owned', publicLicences: [] },
    release: { name: 'pico-v3', licence: 'apache-2.0', branding: null },
  };

  it("names each text's place: an update's instruction by its set, a target's by its id, a gap's own files by gap", () => {
    const parsed = parseSpec(SPEC_TEXTS);
    if (!parsed.ok) throw new Error(parsed.message);
    const [update, write] = preparationWrites(parsed.spec);
    expect(update?.texts.map((t) => [t.from, t.place])).toEqual([
      ['intake', { class: 'update-instruction', slot: 'support' }],
    ]);
    expect(write?.texts.map((t) => [t.from, t.place])).toEqual([
      ['intake', { class: 'target-system-prompt', slot: 'checkout' }],
      [{ path: 'evals/checkout-tools.json' }, { class: 'target-tool-set', slot: 'checkout' }],
      ['intake', { class: 'target-workflow', slot: 'checkout' }],
    ]);
    const verdict = { event: 'verdict', iteration: 1, missed: ['behaviour.pass-pct@support.0'], gap: 'refunds' };
    const screened = { event: 'job', iteration: 1, block: 'screen', of: 'gap-1', state: 'succeeded' };
    const step = gapStep(parsed.spec, [verdict, screened] as unknown as readonly LedgerEvent[], 330_000);
    expect(step?.step === 'writing' ? step.set.texts.map((t) => [t.name, t.from, t.place]) : step).toEqual([
      ['targets/gap-1/system-prompt.md', 'intake', { class: 'target-system-prompt', slot: 'gap' }],
      ['targets/gap-1/tool-set.json', 'intake', { class: 'target-tool-set', slot: 'gap' }],
      ['targets/gap-1/workflow.md', { path: 'evals/gap-flow.md' }, { class: 'target-workflow', slot: 'gap' }],
      ['gaps/gap-1/gap.txt', { text: 'refunds' }, undefined],
    ]);
    const onTarget = parseSpec({ ...SPEC_TEXTS, evals: { ...SPEC_TEXTS.evals, gap: { target: 'checkout' } } });
    if (!onTarget.ok) throw new Error(onTarget.message);
    const targeted = gapStep(onTarget.spec, [verdict, screened] as unknown as readonly LedgerEvent[], 330_000);
    expect(targeted?.step === 'writing' ? targeted.set.texts.slice(0, 3).map((t) => t.place?.slot) : targeted).toEqual([
      'checkout',
      'checkout',
      'checkout',
    ]);
  });
});
