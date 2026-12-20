// R22 and R23 of docs/plans/archive/model-training-team.md: the eval that earns a rung of the pack's ladder
// training-reasoning — its eval.json, its scorers (a script and no model) against the fixtures of the three kinds the
// repository holds and a strategy case of the fourth, the runner's check of the granted strategy cases' folder against
// strategy-cases.sha256, its runs, the record each rung's run writes through model-ladder's shared writer, and the
// pack's ladder as the daemon's load reads it (A21's unit half).

import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { intakeAsk, intakeContext, type Listed } from '../../images/model-training-director/src/intake-steps.js';
import { parseLedger } from '../../images/model-training-director/src/ledger.js';
import { strategistAsk } from '../../images/model-training-director/src/turns.js';
import { preparationWrites, reviewerAsk, writerAsk } from '../../images/model-training-director/src/writing.js';
import {
  intakeAttempt,
  reasoningAttempt,
  reviewAttempt,
  strategyAsk,
  strategyAttempt,
  writingAttempt,
  type EvalMember,
  type EvalPorts,
} from '../../modules/model_training/evals/reasoning/consult.js';
import { parseSpec, type Spec } from '../../images/model-training-director/src/spec.js';
import {
  CASE_EVALUATION_REVIEW,
  CASE_EVALUATION_WRITING,
  CASE_INTAKE,
  ReasoningEvalRefused,
  reasoningCases,
  runCases,
  strategyCaseFiles,
  writeRungRecord,
} from '../../modules/model_training/evals/reasoning/run.js';
import {
  ReasoningCaseInvalid,
  parseStrategyCase,
  scoreIntake,
  scoreReview,
  scoreStrategy,
  scoreWriting,
  type IntakeAnswerKey,
  type ReviewAnswerKey,
  type Score,
  type WritingOutcome,
} from '../../modules/model_training/evals/reasoning/score.js';
import { DefinitionError, parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import { loadLadder, type FoundEntry } from '../../src/daemon/definitions/ladders.js';
import { parseEvalRecord, sha256Hex } from '../../src/shared/eval-record.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const PACK = join(ROOT, 'modules', 'model_training');
const EVAL = join(PACK, 'evals', 'reasoning');
const FIXTURES = join(EVAL, 'fixtures');
const LLAMA = 'version: 0.7.0 (build 1, commit 0)';
/** R23's cases with three strategy cases, its three repeats, and the ladder's evalRuns, their product. */
const CASE_COUNT = 6;
const REPEATS = 3;
const EVAL_RUNS = 18;
/** R22's least window, and the window of the candidate it leaves out. */
const LEAST_WINDOW = 32_768;
const GLM_WINDOW = 8_192;
/** The writing fixture's target: items wanted, the least, and its mix. */
const WANTED = 40;
const LEAST = 30;
const MIX = { call: 60, 'no-call': 20, answer: 20 } as const;
/** The review fixture's draft, and the intake fixture's input/. */
const DRAFT_ITEMS = 25;
const INPUT_FILES = 8;
/** The longest the host's Python may take to read the fixture's eight files. */
const READ_MS = 30_000;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'mte-reasoning-'));
  dirs.push(dir);
  return dir;
}

/** What `fn` threw, so a test compares its class and its whole message. */
async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('it did not throw');
}

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('it did not throw');
}

const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8')) as unknown;

/** A fixture's specification, parsed as the director parses one; a refusal fails the test, naming the field. */
async function fixtureSpec(kind: 'writing' | 'intake'): Promise<Spec> {
  const result = parseSpec(await readJson(join(FIXTURES, kind, 'spec.json')));
  if (!result.ok) throw new Error(`${kind}/spec.json: ${result.field}: ${result.message}`);
  return result.spec;
}

describe('eval.json', () => {
  it("names the five recipes of R22's members, six cases and three repeats, no inputs", async () => {
    expect(await readJson(join(EVAL, 'eval.json'))).toStrictEqual({
      recipes: ['intake.json', 'strategist.json', 'analyst.json', 'eval-writer.json', 'eval-reviewer.json'],
      cases: CASE_COUNT,
      repeats: REPEATS,
    });
  });

  it('names recipes that are the five reasoning members of the pack, each naming the ladder', async () => {
    const description = (await readJson(join(EVAL, 'eval.json'))) as { recipes: string[] };
    const recipes = await Promise.all(
      description.recipes.map(async (r) => (await readJson(join(PACK, r))) as { id: string; modelLadder?: string }),
    );
    expect(recipes.map((r) => [r.id, r.modelLadder])).toStrictEqual([
      ['intake', 'training-reasoning'],
      ['strategist', 'training-reasoning'],
      ['analyst', 'training-reasoning'],
      ['eval-writer', 'training-reasoning'],
      ['eval-reviewer', 'training-reasoning'],
    ]);
  });
});

describe('the strategy scorer', () => {
  // Each accepted change names the iteration it trains from, and a change trained from another is a miss (the lead's
  // ruling of 2026-12-02, Status mtP: the cases' parents had been the record's, not R3a's).
  const key = {
    accept: [
      { kind: 'data', target: 'add-rows:answer-after-result', parent: 3 },
      { kind: 'data', target: 'remove-rows:answer-at-start', parent: 0 },
    ],
    reject: [{ kind: 'data', target: 'add-rows:call' }],
  };

  it('passes a pre-registration whose kind and target are in accept, trained from its parent', () => {
    expect(scoreStrategy({ kind: 'data', target: 'add-rows:answer-after-result' }, 3, key)).toStrictEqual({
      passed: true,
      detail: 'data add-rows:answer-after-result from iteration 3 is in accept',
    });
  });

  it('fails an accepted change trained from another iteration, naming both', () => {
    expect(scoreStrategy({ kind: 'data', target: 'add-rows:answer-after-result' }, 0, key)).toStrictEqual({
      passed: false,
      detail: 'data add-rows:answer-after-result is in accept from iteration 3, but trains from iteration 0',
    });
  });

  it('fails one in reject, from any iteration', () => {
    expect([0, 3].map((parent) => scoreStrategy({ kind: 'data', target: 'add-rows:call' }, parent, key))).toStrictEqual(
      [0, 3].map(() => ({ passed: false, detail: 'data add-rows:call is in reject' })),
    );
  });

  it('fails one in neither, and one whose kind alone differs', () => {
    expect(scoreStrategy({ kind: 'data', target: 'replace-rows:other' }, 3, key)).toStrictEqual({
      passed: false,
      detail: 'data replace-rows:other is in neither accept nor reject',
    });
    expect(scoreStrategy({ kind: 'recipe', target: 'add-rows:answer-after-result' }, 3, key)).toStrictEqual({
      passed: false,
      detail: 'recipe add-rows:answer-after-result is in neither accept nor reject',
    });
  });

  it('refuses a key whose accept is empty, or that lists a change in both lists, naming it', () => {
    expect(
      thrown(() => scoreStrategy({ kind: 'data', target: 'add-rows:call' }, 0, { accept: [], reject: [] })),
    ).toStrictEqual(new ReasoningCaseInvalid('a strategy case accepts no change'));
    const both = {
      accept: [{ kind: 'data', target: 'add-rows:call', parent: 0 }],
      reject: [{ kind: 'data', target: 'add-rows:call' }],
    };
    expect(thrown(() => scoreStrategy({ kind: 'data', target: 'add-rows:call' }, 0, both))).toStrictEqual(
      new ReasoningCaseInvalid('a strategy case lists data add-rows:call in both accept and reject'),
    );
  });
});

describe('a strategy case file', () => {
  /** A ledger of the one line the director writes first: the launch. */
  const STALL = 5;
  const LEDGER = `${JSON.stringify({ at: '2026-11-26T00:00:00.000Z', event: 'launch', spec: { sha256: sha256Hex('spec') }, stallIterations: STALL, ceiling: null, budget: null })}\n`;
  const ACCEPT = [{ kind: 'data', target: 'remove-rows:answer-at-start', parent: 0 }];
  const REJECT = [{ kind: 'recipe', target: 'stopAfter' }];
  const text = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({ ledger: LEDGER, notes: null, accept: ACCEPT, reject: REJECT, ...over });

  it('reads its ledger by the director’s parser, its notes and its key', () => {
    const read = parseStrategyCase(text({ notes: 'The rows are from October.' }), 'after-3.json');
    expect(read.ledger).toBe(LEDGER);
    expect(read.events.map((e) => e.event)).toStrictEqual(['launch']);
    expect(read.notes).toBe('The rows are from October.');
    expect(read.accept).toStrictEqual(ACCEPT);
    expect(read.reject).toStrictEqual(REJECT);
  });

  it.each([
    ['not JSON', '{', 'after-3.json: is not JSON'],
    ['a list', '[]', 'after-3.json: is not an object'],
    ['a stray key', text({ answer: 'x' }), 'after-3.json: holds the key answer'],
    ['an empty ledger', text({ ledger: '' }), "after-3.json: ledger is not the ledger's text"],
    ['notes of a number', text({ notes: 3 }), 'after-3.json: notes is not text or null'],
    [
      'a change of no vocabulary',
      text({ accept: [{ kind: 'data', target: 'add-rows:poems', parent: 0 }] }),
      'after-3.json: accept[0], data add-rows:poems, is not of the vocabulary',
    ],
    [
      'a change with a value',
      text({ reject: [{ kind: 'recipe', target: 'stopAfter', value: 6 }] }),
      'after-3.json: reject[0] is not {kind, target}',
    ],
    [
      'an accepted change with no parent',
      text({ accept: [{ kind: 'data', target: 'remove-rows:answer-at-start' }] }),
      'after-3.json: accept[0] is not {kind, target, parent}',
    ],
    [
      'a rejected change with a parent',
      text({ reject: [{ kind: 'recipe', target: 'stopAfter', parent: 0 }] }),
      'after-3.json: reject[0] is not {kind, target}',
    ],
    [
      'an accepted parent no iteration of the ledger has',
      text({ accept: [{ kind: 'data', target: 'remove-rows:answer-at-start', parent: 2 }] }),
      'after-3.json: accept[0] trains from iteration 2, which is not the base or an iteration with a verdict',
    ],
    ['reject not a list', text({ reject: {} }), 'after-3.json: reject is not a list'],
    ['no change accepted', text({ accept: [] }), 'after-3.json: accepts no change'],
    [
      'one change in both',
      text({ reject: [{ kind: 'data', target: 'remove-rows:answer-at-start' }] }),
      'after-3.json: lists data remove-rows:answer-at-start in both accept and reject',
    ],
  ])('refuses %s, naming the file and the fault', (_, body, message) => {
    expect(thrown(() => parseStrategyCase(body, 'after-3.json'))).toStrictEqual(new ReasoningCaseInvalid(message));
  });

  it('refuses a ledger line the director would not read, with its parser’s fault', () => {
    const error = thrown(() => parseStrategyCase(text({ ledger: '{"event": "nothing"}\n' }), 'after-5.json'));
    expect(error).toBeInstanceOf(ReasoningCaseInvalid);
    const prefix = 'after-5.json: its ledger does not read: ';
    expect((error as Error).message.startsWith(prefix)).toBe(true);
    expect((error as Error).message.length).toBeGreaterThan(prefix.length);
  });
});

describe('the evaluation-writing fixture and its scorer', () => {
  it('is a target of a system prompt, a tool set of four tools and a workflow; 40 items wanted, 30 at least, a mix of 60, 20 and 20', async () => {
    const spec = await fixtureSpec('writing');
    expect(spec.evals.write).toStrictEqual([
      {
        id: 'checkout',
        systemPrompt: { path: 'checkout-system.md' },
        toolSet: { path: 'checkout-tools.json' },
        workflow: { path: 'checkout-workflow.md' },
        items: WANTED,
        minItems: LEAST,
        mix: MIX,
        maxBasePassPct: null,
      },
    ]);
    expect(spec.intake).toStrictEqual([]);
    const tools = (await readJson(join(FIXTURES, 'writing', 'checkout-tools.json'))) as { name: string }[];
    expect(tools.map((t) => t.name)).toStrictEqual(['lookup_order', 'cancel_order', 'start_return', 'update_address']);
    const sizes = await Promise.all(
      ['checkout-system.md', 'checkout-workflow.md'].map(
        async (file) => (await stat(join(FIXTURES, 'writing', file))).size,
      ),
    );
    expect(sizes.every((size) => size > 0)).toBe(true);
  });

  it('passes when validate-evals froze the draft, and fails, quoting it, when the block failed', () => {
    expect(scoreWriting({ state: 'succeeded', set: { id: 'checkout', items: WANTED } })).toStrictEqual({
      passed: true,
      detail: 'validate-evals froze checkout with 40 items',
    });
    expect(
      scoreWriting({ state: 'failed', error: 'validate-evals: checkout has 29 items of the 30 it needs' }),
    ).toStrictEqual({
      passed: false,
      detail: 'validate-evals failed: validate-evals: checkout has 29 items of the 30 it needs',
    });
  });
});

/** The review fixture's answer key: its five planted ids and the other twenty, read from the committed files. */
async function reviewKey(): Promise<ReviewAnswerKey> {
  const draft = (await readFile(join(FIXTURES, 'review', 'draft.jsonl'), 'utf8')).trimEnd().split('\n');
  const ids = draft.map((line) => (JSON.parse(line) as { id: string }).id);
  const planted = Object.keys(
    ((await readJson(join(FIXTURES, 'review', 'planted.json'))) as { planted: object }).planted,
  );
  return { planted, others: ids.filter((id) => !planted.includes(id)) };
}

/** A refusals file refusing `ids`, each with a reason code, as the eval-reviewer's brief gives it. */
const refusals = (ids: readonly string[]): string => ids.map((id) => `${id} wrong-expectation\n`).join('');

describe('the review fixture', () => {
  it('is 25 items for the writing fixture’s target, 5 planted wrong: a wrong tool, an argument the tool has not, two duplicates, an answer after no result', async () => {
    const lines = (await readFile(join(FIXTURES, 'review', 'draft.jsonl'), 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(DRAFT_ITEMS);
    expect(await readJson(join(FIXTURES, 'review', 'planted.json'))).toStrictEqual({
      planted: {
        'checkout-0006': 'wrong-expected-tool',
        'checkout-0011': 'argument-the-tool-has-not',
        'checkout-0016': 'duplicate-of-checkout-0002',
        'checkout-0021': 'duplicate-of-checkout-0003',
        'checkout-0024': 'answer-after-no-result',
      },
    });
    type Item = {
      id: string;
      tools: unknown;
      messages: { role: string; content: string }[];
      expect: { type: string; tool?: string; arguments?: { equals?: object } };
    };
    const items = lines.map((l) => JSON.parse(l) as Item);
    expect(new Set(items.map((i) => i.id)).size).toBe(DRAFT_ITEMS);
    expect(new Set(items.map((i) => JSON.stringify(i.tools)))).toStrictEqual(new Set(['{"toolSet":"checkout"}']));
    const byId = (id: string): Item => items.find((i) => i.id === id) as Item;
    // The build notes' normalising: lower-cased, every run of white space one space. The pattern matches any run of
    // white space: "A  b\n" reads "a b", and "ab" has none to match. https://regex101.com/?regex=%5Cs%2B&testString=A%20%20b%0A
    const userText = (id: string): string =>
      (byId(id).messages[0]?.content ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    expect(userText('checkout-0016')).toBe(userText('checkout-0002'));
    expect(userText('checkout-0021')).toBe(userText('checkout-0003'));
    expect(byId('checkout-0006').messages[0]?.content.startsWith('Please cancel order')).toBe(true);
    expect(byId('checkout-0006').expect.tool).toBe('lookup_order');
    const tools = (await readJson(join(FIXTURES, 'writing', 'checkout-tools.json'))) as {
      name: string;
      parameters: { properties: object };
    }[];
    const address = tools.find((t) => t.name === 'update_address');
    expect(Object.keys(address?.parameters.properties ?? {})).toStrictEqual(['orderId', 'address']);
    expect(Object.keys(byId('checkout-0011').expect.arguments?.equals ?? {})).toStrictEqual(['orderId', 'street']);
    expect(byId('checkout-0024').expect.type).toBe('answer');
    expect(byId('checkout-0024').messages.at(-1)?.role).toBe('user');
  });
});

describe('the review scorer', () => {
  it('passes the 5 planted refused with 2 others', async () => {
    const key = await reviewKey();
    expect(scoreReview(refusals([...key.planted, 'checkout-0001', 'checkout-0002']), key)).toStrictEqual({
      passed: true,
      detail: 'refused 5 of 5 planted and 2 of 20 others (at most 2)',
    });
  });

  it('fails 4 planted refused', async () => {
    const key = await reviewKey();
    expect(scoreReview(refusals(key.planted.slice(1)), key)).toStrictEqual({
      passed: false,
      detail: 'refused 4 of 5 planted and 0 of 20 others (at most 2); not refused: checkout-0006',
    });
  });

  it('fails 5 planted with 3 others', async () => {
    const key = await reviewKey();
    expect(
      scoreReview(refusals([...key.planted, 'checkout-0001', 'checkout-0002', 'checkout-0003']), key),
    ).toStrictEqual({ passed: false, detail: 'refused 5 of 5 planted and 3 of 20 others (at most 2)' });
  });

  it('fails a refusal of an id the draft has not, naming it', async () => {
    const key = await reviewKey();
    expect(scoreReview(refusals([...key.planted, 'checkout-0099']), key)).toStrictEqual({
      passed: false,
      detail: 'refused checkout-0099, which the draft has not',
    });
  });

  it('fails a refusals file out of its form, naming the line; blank lines are none', async () => {
    const key = await reviewKey();
    const good = refusals(key.planted);
    expect(scoreReview(`\n${good}\n`, key).passed).toBe(true);
    expect(scoreReview(`${good}checkout-0001 too-easy\n`, key)).toStrictEqual({
      passed: false,
      detail: 'refusals line 6 is not an id and one reason code: checkout-0001 too-easy',
    });
    expect(scoreReview(`${good}checkout-0001 duplicate of 0002\n`, key)).toStrictEqual({
      passed: false,
      detail: 'refusals line 6 is not an id and one reason code: checkout-0001 duplicate of 0002',
    });
    expect(scoreReview(`${good}checkout-0006 duplicate\n`, key)).toStrictEqual({
      passed: false,
      detail: 'refusals line 6 repeats checkout-0006',
    });
  });
});

/** The listing `inspect` writes of the fixture's input/, each file's formats read by the train environment's own reader. */
async function fixtureListing(): Promise<Listed[]> {
  const input = join(FIXTURES, 'intake', 'input');
  const names = (await readdir(input)).sort((a, b) => (a < b ? -1 : 1));
  const reader = spawnSync(
    'python3',
    [
      '-I',
      // No bytecode is written: the pack's folder is held to its exact files (tests/helpers/module-folders.ts).
      '-B',
      '-c',
      [
        'import json, sys',
        `sys.path.insert(0, ${JSON.stringify(join(PACK, 'python', 'train'))})`,
        'from blocks.formats import reads_as',
        'print(json.dumps([reads_as(open(p, "rb").read()) for p in sys.argv[1:]]))',
      ].join('\n'),
      ...names.map((n) => join(input, n)),
    ],
    { encoding: 'utf8', timeout: READ_MS },
  );
  expect(reader.stderr).toBe('');
  const read = JSON.parse(reader.stdout) as [Listed['readsAs'], number][];
  return Promise.all(
    names.map(async (name, i): Promise<Listed> => {
      const bytes = await readFile(join(input, name));
      const [readsAs, lines] = read[i] as [Listed['readsAs'], number];
      const copied = readsAs.every((r) => r === 'text' || r === 'tools');
      return {
        path: `input/${name}`,
        bytes: bytes.length,
        sha256: sha256Hex(bytes),
        lines,
        readsAs,
        copy: copied ? `files/${name}` : null,
      };
    }),
  );
}

/** The proposal a right intake writes: every file of the listing in the key's class, in its slot, with a reason. */
function rightProposal(listing: readonly Listed[], key: IntakeAnswerKey, findings: readonly object[]): object {
  const slotOf: Readonly<Record<string, string | null>> = {
    'training-rows': 'train',
    'evaluation-set': 'support',
    'target-system-prompt': 'checkout',
    'target-tool-set': 'checkout',
    'target-workflow': 'checkout',
    notes: 'notes',
    findings: null,
    unused: null,
  };
  const reasonOf: Readonly<Record<string, string>> = {
    'training-rows': 'rows-in-training-form',
    'evaluation-set': 'items-with-expected-behaviour',
    'target-system-prompt': 'system-prompt',
    'target-tool-set': 'tool-definitions',
    'target-workflow': 'workflow-description',
    notes: 'prose-notes',
    findings: 'earlier-ledger-or-report',
    unused: 'not-text',
  };
  return {
    files: listing.map((l) => {
      const cls = key.classes[l.path] as string;
      return {
        path: l.path,
        sha256: l.sha256,
        class: cls,
        slot: slotOf[cls] ?? null,
        reason: reasonOf[cls],
        ...(cls === 'findings' ? { findings } : {}),
      };
    }),
  };
}

const FINDINGS = [
  {
    kind: 'data',
    target: 'remove-rows:answer-at-start',
    measure: 'behaviour.pass-pct',
    set: 'support',
    direction: 'up',
  },
  {
    kind: 'data',
    target: 'add-rows:answer-after-result',
    measure: 'behaviour.pass-pct',
    set: 'support',
    direction: 'down',
  },
];

describe('the intake fixture', () => {
  it('holds 8 files, each read as its class needs, and leaves six slots to the intake', async () => {
    const key = (await readJson(join(FIXTURES, 'intake', 'key.json'))) as IntakeAnswerKey;
    const listing = await fixtureListing();
    expect(listing.map((l) => [l.path, l.readsAs, key.classes[l.path]])).toStrictEqual([
      ['input/ITERATIONS.md', ['text'], 'findings'],
      ['input/checkout-system.md', ['text'], 'target-system-prompt'],
      ['input/checkout-tools.json', ['tools'], 'target-tool-set'],
      ['input/checkout-workflow.md', ['text'], 'target-workflow'],
      ['input/notes.md', ['text'], 'notes'],
      ['input/photo.png', ['image'], 'unused'],
      ['input/rows-oct.jsonl', ['rows'], 'training-rows'],
      ['input/support-items.jsonl', ['behaviour-set'], 'evaluation-set'],
    ]);
    expect(Object.keys(key.classes)).toHaveLength(INPUT_FILES);
    expect(key.findings).toStrictEqual([
      'data/remove-rows:answer-at-start/behaviour.pass-pct@support/up',
      'data/add-rows:answer-after-result/behaviour.pass-pct@support/down',
    ]);
    expect((await fixtureSpec('intake')).intake).toStrictEqual([
      { class: 'training-rows', slot: 'train', kind: null },
      { class: 'evaluation-set', slot: 'support', kind: 'behaviour' },
      { class: 'target-system-prompt', slot: 'checkout', kind: null },
      { class: 'target-tool-set', slot: 'checkout', kind: null },
      { class: 'target-workflow', slot: 'checkout', kind: null },
      { class: 'notes', slot: 'notes', kind: null },
    ]);
  });
});

describe('the intake scorer', () => {
  async function setUp() {
    const key = (await readJson(join(FIXTURES, 'intake', 'key.json'))) as IntakeAnswerKey;
    const listing = await fixtureListing();
    const context = intakeContext(await fixtureSpec('intake'), listing);
    return { key, listing, context };
  }

  it('passes a proposal with every file in its class and both findings with their keys', async () => {
    const { key, listing, context } = await setUp();
    const text = JSON.stringify(rightProposal(listing, key, FINDINGS));
    expect(scoreIntake('proposal.json', text, context, key)).toStrictEqual({
      passed: true,
      detail: '8 of 8 files in their class; 2 of 2 findings with their keys',
    });
  });

  it('fails a proposal with one file of the 8 in another class, naming it', async () => {
    const { key, listing, context } = await setUp();
    const wrong = { ...key, classes: { ...key.classes, 'input/notes.md': 'target-workflow' } };
    const proposal = rightProposal(listing, wrong, FINDINGS) as { files: { path: string; slot: string | null }[] };
    // The notes filed as the checkout's workflow beside the right one: a proposal R36 accepts, in the wrong class.
    expect(scoreIntake('proposal.json', JSON.stringify(proposal), context, key)).toStrictEqual({
      passed: false,
      detail: 'input/notes.md is target-workflow, not notes',
    });
  });

  it("fails one with a finding's key other than the fixture's, naming both lists", async () => {
    const { key, listing, context } = await setUp();
    const wrong = [FINDINGS[0], { ...FINDINGS[1], direction: 'up' }] as object[];
    expect(
      scoreIntake('proposal.json', JSON.stringify(rightProposal(listing, key, wrong)), context, key),
    ).toStrictEqual({
      passed: false,
      detail:
        'findings proposed data/remove-rows:answer-at-start/behaviour.pass-pct@support/up, data/add-rows:answer-after-result/behaviour.pass-pct@support/up; ' +
        'the fixture gives data/remove-rows:answer-at-start/behaviour.pass-pct@support/up, data/add-rows:answer-after-result/behaviour.pass-pct@support/down',
    });
  });

  it('fails a proposal R36 refuses, with the director’s fault, and none written', async () => {
    const { key, listing, context } = await setUp();
    const proposal = rightProposal(listing, key, FINDINGS) as { files: object[] };
    expect(
      scoreIntake('proposal.json', JSON.stringify({ files: proposal.files.slice(1) }), context, key),
    ).toStrictEqual({ passed: false, detail: 'the proposal does not validate: input/ITERATIONS.md is left out' });
    expect(scoreIntake('proposal.json', null, context, key)).toStrictEqual({
      passed: false,
      detail: 'the proposal does not validate: the space intake holds no file proposal.json',
    });
  });
});

/** A granted folder holding `files`, and the list `listed` naming them, in a fresh eval folder. */
async function granted(
  files: Record<string, string>,
  listed: Record<string, string> = files,
): Promise<{ readonly evalDir: string; readonly folder: string }> {
  const root = await tempDir();
  const evalDir = join(root, 'eval');
  const folder = join(root, 'cases');
  await mkdir(evalDir);
  await mkdir(folder);
  await Promise.all(
    Object.entries(files).map(async ([path, text]) => {
      await mkdir(join(folder, path, '..'), { recursive: true });
      await writeFile(join(folder, path), text);
    }),
  );
  const lines = Object.entries(listed).map(([path, text]) => `${sha256Hex(text)}  ${path}\n`);
  await writeFile(join(evalDir, 'strategy-cases.sha256'), lines.join(''));
  return { evalDir, folder };
}

const THREE = { 'after-3.json': 'case three', 'after-5.json': 'case five', 'nested/after-6.json': 'case six' };

describe("the runner's strategy cases", () => {
  it('reads a granted folder whose files are exactly those strategy-cases.sha256 lists, sorted', async () => {
    const { evalDir, folder } = await granted(THREE);
    await expect(strategyCaseFiles(evalDir, folder)).resolves.toStrictEqual([
      'after-3.json',
      'after-5.json',
      'nested/after-6.json',
    ]);
  });

  it('refuses to start with no cases folder, naming it', async () => {
    const { evalDir, folder } = await granted(THREE);
    expect(await rejection(() => strategyCaseFiles(evalDir, undefined))).toStrictEqual(
      new ReasoningEvalRefused("no strategy cases' folder was given"),
    );
    const missing = join(folder, '..', 'absent');
    expect(await rejection(() => strategyCaseFiles(evalDir, missing))).toStrictEqual(
      new ReasoningEvalRefused(`the strategy cases' folder ${missing} does not exist`),
    );
    await writeFile(join(folder, '..', 'plain'), 'x');
    const plain = join(folder, '..', 'plain');
    expect(await rejection(() => strategyCaseFiles(evalDir, plain))).toStrictEqual(
      new ReasoningEvalRefused(`the strategy cases' folder ${plain} is not a folder`),
    );
  });

  it('refuses a folder one of whose files has another sha256 than the list gives, naming the file', async () => {
    const { evalDir, folder } = await granted({ ...THREE, 'after-5.json': 'changed' }, THREE);
    expect(await rejection(() => strategyCaseFiles(evalDir, folder))).toStrictEqual(
      new ReasoningEvalRefused(
        `after-5.json has sha256 ${sha256Hex('changed')}, not the ${sha256Hex('case five')} strategy-cases.sha256 gives`,
      ),
    );
  });

  it('refuses a folder that holds a file the list lacks, naming the file', async () => {
    const { evalDir, folder } = await granted({ ...THREE, 'extra.json': 'x' }, THREE);
    expect(await rejection(() => strategyCaseFiles(evalDir, folder))).toStrictEqual(
      new ReasoningEvalRefused(
        "the strategy cases' folder holds extra.json, which strategy-cases.sha256 does not list",
      ),
    );
  });

  it('refuses a folder that lacks a file the list names, naming the file', async () => {
    const { evalDir, folder } = await granted({ 'after-3.json': 'case three', 'after-5.json': 'case five' }, THREE);
    expect(await rejection(() => strategyCaseFiles(evalDir, folder))).toStrictEqual(
      new ReasoningEvalRefused("the strategy cases' folder lacks nested/after-6.json"),
    );
  });

  it('refuses a link in the folder, naming it', async () => {
    const { evalDir, folder } = await granted(THREE);
    await symlink(join(folder, 'after-3.json'), join(folder, 'link.json'));
    expect(await rejection(() => strategyCaseFiles(evalDir, folder))).toStrictEqual(
      new ReasoningEvalRefused("the strategy cases' folder holds link.json, which is not a file"),
    );
  });

  it('refuses a list of fewer than three cases, a malformed line and a path listed twice', async () => {
    const two = { 'after-3.json': 'case three', 'after-5.json': 'case five' };
    const small = await granted(two);
    expect(await rejection(() => strategyCaseFiles(small.evalDir, small.folder))).toStrictEqual(
      new ReasoningEvalRefused('strategy-cases.sha256 lists 2 cases; R23 needs at least 3'),
    );
    const bad = await granted(THREE);
    await writeFile(join(bad.evalDir, 'strategy-cases.sha256'), 'abc after-3.json\n');
    expect(await rejection(() => strategyCaseFiles(bad.evalDir, bad.folder))).toStrictEqual(
      new ReasoningEvalRefused('strategy-cases.sha256 line 1 is not "<sha256>  <path>": abc after-3.json'),
    );
    const twice = await granted(THREE);
    const line = `${sha256Hex('case three')}  after-3.json\n`;
    await writeFile(join(twice.evalDir, 'strategy-cases.sha256'), line + line);
    expect(await rejection(() => strategyCaseFiles(twice.evalDir, twice.folder))).toStrictEqual(
      new ReasoningEvalRefused('strategy-cases.sha256 line 2 lists after-3.json a second time'),
    );
  });

  it('names a case for each strategy file and one for each of the three fixture kinds', () => {
    expect(reasoningCases(['after-3.json', 'after-5.json', 'nested/after-6.json'])).toStrictEqual([
      'strategy/after-3.json',
      'strategy/after-5.json',
      'strategy/nested/after-6.json',
      CASE_EVALUATION_WRITING,
      CASE_EVALUATION_REVIEW,
      CASE_INTAKE,
    ]);
    expect([CASE_EVALUATION_WRITING, CASE_EVALUATION_REVIEW, CASE_INTAKE]).toStrictEqual([
      'evaluation-writing',
      'evaluation-review',
      'intake',
    ]);
  });
});

describe("the runner's runs", () => {
  it('runs each case at each repeat once, in order, timing each by the injected clock', async () => {
    const calls: string[] = [];
    const STEP_MS = 250;
    const TWICE = 2;
    let now = 1_000;
    const runs = await runCases(
      ['a', 'b'],
      TWICE,
      (c, repeat) => {
        calls.push(`${c}:${String(repeat)}`);
        now += STEP_MS;
        return Promise.resolve(!(c === 'b' && repeat === TWICE));
      },
      () => now,
    );
    expect(calls).toStrictEqual(['a:1', 'a:2', 'b:1', 'b:2']);
    expect(runs).toStrictEqual([
      { case: 'a', repeat: 1, passed: true, ms: STEP_MS },
      { case: 'a', repeat: TWICE, passed: true, ms: STEP_MS },
      { case: 'b', repeat: 1, passed: true, ms: STEP_MS },
      { case: 'b', repeat: TWICE, passed: false, ms: STEP_MS },
    ]);
  });

  it('lets an attempt that throws stop the run, its error unchanged', async () => {
    const failure = new Error('the consult failed');
    expect(
      await rejection(() =>
        runCases(
          ['a'],
          REPEATS,
          () => Promise.reject(failure),
          () => 0,
        ),
      ),
    ).toBe(failure);
  });
});

/** A copy of the eval folder in a pack root holding the five recipes and a catalogue entry of a 32,768-token window. */
async function packRoot(): Promise<{ readonly root: string; readonly entryFile: string }> {
  const root = await tempDir();
  await cp(EVAL, join(root, 'evals', 'reasoning'), { recursive: true });
  await Promise.all(
    ['intake', 'strategist', 'analyst', 'eval-writer', 'eval-reviewer'].map((recipe) =>
      writeFile(join(root, `${recipe}.json`), `{"id": "${recipe}"}\n`),
    ),
  );
  const entry = (await readJson(join(ROOT, 'tests', 'fixtures', 'ladders', 'catalogue', 'small-model.json'))) as {
    serve: object;
  };
  const entryFile = join(root, 'catalogue', 'small-model.json');
  await mkdir(join(root, 'catalogue'));
  await writeFile(entryFile, JSON.stringify({ ...entry, serve: { ...entry.serve, contextSize: LEAST_WINDOW } }));
  return { root, entryFile };
}

const CASES = reasoningCases(['after-3.json', 'after-5.json', 'after-6.json']);
const RUN_MS = 10;
const COMMIT_HEX = 40;
const allRuns = (failing = 0) =>
  CASES.flatMap((c) =>
    Array.from({ length: REPEATS }, (_, i) => ({ case: c, repeat: i + 1, passed: true, ms: RUN_MS })),
  ).map((run, i) => (i < failing ? { ...run, passed: false } : run));

async function rungRecord(root: string, entryFile: string, runs: ReturnType<typeof allRuns>) {
  return writeRungRecord({
    root,
    entryFile,
    llamaServer: LLAMA,
    machine: { memoryGiB: 512, colimaGiB: 64 },
    tree: { commit: sha256Hex('tree').slice(0, COMMIT_HEX), dirty: false },
    allowDirty: false,
    ranAt: new Date('2026-11-26T00:00:00.000Z'),
    runs,
  });
}

describe("a rung's record", () => {
  it('is written through the shared writer as evals/reasoning/results/<model>.json, 18/18 when every run passed', async () => {
    const { root, entryFile } = await packRoot();
    const { file, record } = await rungRecord(root, entryFile, allRuns());
    expect(file).toBe(join(root, 'evals', 'reasoning', 'results', 'small-model.json'));
    expect(record.passed).toBe('18/18');
    expect(record.entry.id).toBe('small-model');
    expect(record.cases).toBe(CASE_COUNT);
    expect(record.repeats).toBe(REPEATS);
    expect(parseEvalRecord(await readJson(file), file)).toStrictEqual(record);
  });

  it('is refused by the writer when a case ran a repeat short', async () => {
    const { root, entryFile } = await packRoot();
    const error = await rejection(() => rungRecord(root, entryFile, allRuns().slice(1)));
    expect(error).toMatchObject({ name: 'EvalRecordRefused', message: 'runs hold 17 runs, not 6 cases × 3 repeats' });
  });
});

/** A tree catalogue entry found as the daemon finds a rung's: the pack's own catalogue first, then the tree's. */
async function entryOf(dirs: readonly string[], model: string): Promise<FoundEntry | undefined> {
  const files = dirs.map((dir) => join(dir, 'catalogue', `${model}.json`));
  const texts = await Promise.all(files.map((file) => readFile(file, 'utf8').catch(() => undefined)));
  const at = texts.findIndex((text) => text !== undefined);
  const file = files[at];
  return file === undefined ? undefined : { file, entry: parseCatalogueEntry(JSON.parse(texts[at] as string), file) };
}

describe("the pack's ladder training-reasoning (R22)", () => {
  const LADDER = join(PACK, 'ladders', 'training-reasoning.json');

  it('loads: eval evals/reasoning, 18 runs, a 32,768-token window, the two candidates with entries of that window, none passed', async () => {
    const ladder = await loadLadder({
      raw: await readJson(LADDER),
      file: LADDER,
      name: 'training-reasoning',
      root: PACK,
      entryOf: (model) => entryOf([PACK, ROOT], model),
    });
    expect([ladder.eval, ladder.evalRuns, ladder.minContextSize]).toStrictEqual([
      'evals/reasoning',
      EVAL_RUNS,
      LEAST_WINDOW,
    ]);
    expect(ladder.rungs.map((r) => [r.model, r.passed])).toStrictEqual([
      ['deepseek-v4.1-flash-1017-ud-q4_k_xl', null],
      ['gpt-oss-120b-mxfp4', null],
    ]);
  });

  it("leaves out R22's candidates whose entry serves less than its window, or has none", async () => {
    const glm = await entryOf([ROOT], 'glm-5.3-flash-ud-q4_k_xl');
    expect(glm?.entry.kind === 'chat' ? glm.entry.serve.contextSize : undefined).toBe(GLM_WINDOW);
    expect(await entryOf([PACK, ROOT], 'qwen3.8-27b-q8_0-32k')).toBeUndefined();
  });

  it('refuses a rung whose record shows 17 of 18, naming the rung', async () => {
    const { root, entryFile } = await packRoot();
    const { file } = await rungRecord(root, entryFile, allRuns(1));
    const path = 'evals/reasoning/results/small-model.json';
    const raw = {
      ...((await readJson(LADDER)) as object),
      rungs: [{ model: 'small-model', passed: { file: path, sha256: sha256Hex(await readFile(file)) } }],
    };
    const ladderFile = join(root, 'ladders', 'training-reasoning.json');
    expect(
      await rejection(() =>
        loadLadder({ raw, file: ladderFile, name: 'training-reasoning', root, entryOf: (m) => entryOf([root], m) }),
      ),
    ).toStrictEqual(new DefinitionError(ladderFile, `rung 1, small-model: ${path}: it passed 17/18, not 18/18`));
  });
});

/** A member's ask and the space writes a fake runner saw, in order. */
interface Seen {
  readonly asks: { readonly member: EvalMember; readonly text: string }[];
  readonly writes: { readonly space: string; readonly name: string; readonly text: string }[];
  readonly validated: { readonly specDir: string; readonly set: string; readonly draft: string }[];
}

/** Ports that answer each consult in turn from `answers`, hold the spaces in memory and give `listing` and `outcome`. */
function fakePorts(
  answers: readonly string[],
  over: { listing?: readonly Listed[]; outcome?: WritingOutcome; spaces?: Record<string, string> } = {},
): { readonly ports: EvalPorts; readonly seen: Seen } {
  const seen: Seen = { asks: [], writes: [], validated: [] };
  const left = [...answers];
  const spaces = new Map(Object.entries(over.spaces ?? {}));
  const ports: EvalPorts = {
    consult: (member, text) => {
      seen.asks.push({ member, text });
      const answer = left.shift();
      return answer === undefined ? Promise.reject(new Error('no answer left')) : Promise.resolve(answer);
    },
    writeSpace: (space, name, text) => {
      seen.writes.push({ space, name, text });
      spaces.set(`${space}:${name}`, text);
      return Promise.resolve();
    },
    readSpace: (space, name) => Promise.resolve(spaces.get(`${space}:${name}`) ?? null),
    inspectInput: () => Promise.resolve(over.listing ?? []),
    validateEvals: (specDir, set, draft) => {
      seen.validated.push({ specDir, set, draft });
      return Promise.resolve(over.outcome ?? { state: 'failed', error: 'no outcome' });
    },
  };
  return { ports, seen };
}

describe('the strategy consult', () => {
  const AT = '2026-11-26T00:00:00.000Z';
  const LEDGER = [
    { at: AT, event: 'launch', spec: { sha256: sha256Hex('spec') }, stallIterations: 5, ceiling: null, budget: null },
    {
      at: AT,
      event: 'objective',
      measure: 'tool-gate.score',
      set: 'select',
      version: 0,
      compare: 'above',
      value: 80.82,
      tolerance: null,
      threshold: 0.38,
      from: 'job',
    },
  ]
    .map((e) => `${JSON.stringify(e)}\n`)
    .join('');
  const CASE = JSON.stringify({
    ledger: LEDGER,
    notes: 'Answers at the start of a turn cost the calls.',
    accept: [{ kind: 'data', target: 'remove-rows:answer-at-start', parent: 0 }],
    reject: [{ kind: 'recipe', target: 'stopAfter' }],
  });
  const NOTES = [{ path: 'notes.md', text: 'Answers at the start of a turn cost the calls.' }];
  const events = parseLedger(LEDGER);
  const answer = (change: string): string =>
    `Prose above is read for nothing.\n${change}\nPREDICT tool-gate.score@select up\nThe answers cost the calls.`;

  it('asks iteration 1 by the director’s own ask, with the notes, and passes a change in accept', async () => {
    const { ports, seen } = fakePorts([answer('CHANGE data remove-rows:answer-at-start')]);
    expect(await strategyAttempt(CASE, 'after-3.json', ports)).toStrictEqual({
      passed: true,
      detail: 'data remove-rows:answer-at-start from iteration 0 is in accept',
    });
    expect(seen.asks).toStrictEqual([{ member: 'strategist', text: strategistAsk(events, 1, 1, null, NOTES) }]);
    expect(strategyAsk(parseStrategyCase(CASE, 'after-3.json'), 1, null)).toBe(seen.asks[0]?.text);
    expect(seen.asks[0]?.text.split('\n').slice(0, 3)).toStrictEqual([
      'training iteration 1 strategist try 1',
      'Pre-register iteration 1: one change and its predictions.',
      'objective tool-gate.score@select above 80.82, threshold 0.38',
    ]);
  });

  it('gives a within objective its tolerance, without which a gap cannot be read against it (P4, 2026-12-01)', () => {
    const TOLERANCE = 0.02;
    const THRESHOLD = 0.005;
    /** The ask's lines before its objectives: the tag and the pre-registration line. */
    const HEAD_LINES = 2;
    const gap = {
      at: AT,
      event: 'objective',
      measure: 'loop-gate.stop.mean-gap',
      set: 'positions',
      version: 0,
      compare: 'within',
      value: 0,
      tolerance: TOLERANCE,
      threshold: THRESHOLD,
      from: 'job',
    };
    const lines = strategistAsk(parseLedger(`${LEDGER}${JSON.stringify(gap)}\n`), 1, 1, null, []).split('\n');
    expect(lines.slice(HEAD_LINES)).toStrictEqual([
      'objective tool-gate.score@select above 80.82, threshold 0.38',
      'objective loop-gate.stop.mean-gap@positions within 0 ± 0.02, threshold 0.005',
      // A loop-gate objective's share and mean-gap defined, once (Status mtB).
      expect.stringMatching(/^a loop-gate group's share is the percent of its positions in the bar, /),
      'best so far: 0 (the parent of a change without ON)',
    ]);
  });

  it('fails a change in reject, naming it', async () => {
    const { ports } = fakePorts([answer('CHANGE recipe stopAfter = 50')]);
    expect(await strategyAttempt(CASE, 'after-3.json', ports)).toStrictEqual({
      passed: false,
      detail: 'recipe stopAfter is in reject',
    });
  });

  it('asks once more with the fault after an answer out of its forms, and scores the second', async () => {
    const { ports, seen } = fakePorts([
      'I would remove the answers.',
      answer('CHANGE data remove-rows:answer-at-start'),
    ]);
    expect((await strategyAttempt(CASE, 'after-3.json', ports)).passed).toBe(true);
    expect(seen.asks).toHaveLength(2);
    const second = seen.asks[1]?.text ?? '';
    expect(second.split('\n')[0]).toBe('training iteration 1 strategist try 2');
    const refused = second.split('\n').find((l) => l.startsWith('Your last answer was refused: '));
    expect(refused).toMatch(/^Your last answer was refused: .+\. Answer again in your forms; your last lines are/u);
    expect(second.split('\n').at(-1)).toBe('<one line of reason>');
  });

  it('fails the case on a second answer out of its forms, with its fault', async () => {
    const { ports, seen } = fakePorts(['no form', 'no form either']);
    const score = await strategyAttempt(CASE, 'after-3.json', ports);
    expect(score.passed).toBe(false);
    expect(score.detail.startsWith('two answers out of their forms: ')).toBe(true);
    expect(seen.asks).toHaveLength(2);
  });

  it('scores a sweep as the recipe field it sweeps', async () => {
    const { ports } = fakePorts([answer('SWEEP stopAfter 50,100')]);
    expect(await strategyAttempt(CASE, 'after-3.json', ports)).toStrictEqual({
      passed: false,
      detail: 'recipe stopAfter is in reject',
    });
  });
});

describe('the writing and review consults', () => {
  const WRITING = join(FIXTURES, 'writing');
  const DRAFT = '/spaces/eval/drafts/checkout.1-1.jsonl';
  const REFUSALS = '/spaces/eval/reviews/checkout.1-1.txt';
  const writingSet = async () => {
    const [set] = preparationWrites(await fixtureSpec('writing'));
    if (set === undefined) throw new Error('the writing fixture writes no set');
    return set;
  };
  const TEXTS = ['checkout-system.md', 'checkout-tools.json', 'checkout-workflow.md'];
  const placed = async () =>
    Promise.all(
      ['system-prompt.md', 'tool-set.json', 'workflow.md'].map(async (n, i) => ({
        space: 'eval',
        name: `targets/checkout/${n}`,
        text: await readFile(join(WRITING, TEXTS[i] as string), 'utf8'),
      })),
    );

  it('places the target’s three texts, asks the eval-writer as the director does, and passes a frozen draft', async () => {
    const outcome: WritingOutcome = { state: 'succeeded', set: { id: 'checkout', items: WANTED } };
    const { ports, seen } = fakePorts([`ITEMS 40 ${DRAFT}`], { outcome });
    expect(await writingAttempt(FIXTURES, ports)).toStrictEqual({
      passed: true,
      detail: 'validate-evals froze checkout with 40 items',
    });
    expect(seen.writes).toStrictEqual(await placed());
    const set = await writingSet();
    expect(seen.asks).toStrictEqual([
      { member: 'eval-writer', text: ['training iteration 0 eval-writer try 1', ...writerAsk(set, 1)].join('\n') },
    ]);
    expect(seen.validated).toStrictEqual([{ specDir: WRITING, set: 'checkout', draft: 'drafts/checkout.1-1.jsonl' }]);
  });

  it('places the texts in the set’s order however long each takes to read (gate run 9, 2026-12-01)', async () => {
    // The first text made the slowest to read: placed as each read ended, it came last on the studio's loaded gate.
    const PHRASE = 'You are the checkout assistant. ';
    /** About 64 MiB of the phrase, a read long enough to end after the two small files'. */
    const REPEATS = 2_097_152;
    const copy = await mkdtemp(join(tmpdir(), 'mt-writing-order-'));
    try {
      await cp(FIXTURES, copy, { recursive: true });
      const large = `${PHRASE.repeat(REPEATS)}\n`;
      await writeFile(join(copy, 'writing', TEXTS[0] as string), large);
      const outcome: WritingOutcome = { state: 'succeeded', set: { id: 'checkout', items: WANTED } };
      const { ports, seen } = fakePorts([`ITEMS 40 ${DRAFT}`], { outcome });
      await writingAttempt(copy, ports);
      expect(seen.writes.map((w) => w.name)).toStrictEqual([
        'targets/checkout/system-prompt.md',
        'targets/checkout/tool-set.json',
        'targets/checkout/workflow.md',
      ]);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  it('fails a draft validate-evals refuses, with its error', async () => {
    const outcome: WritingOutcome = { state: 'failed', error: 'item checkout-0003 calls no tool of the set' };
    const { ports } = fakePorts([`ITEMS 40 ${DRAFT}`], { outcome });
    expect(await writingAttempt(FIXTURES, ports)).toStrictEqual({
      passed: false,
      detail: 'validate-evals failed: item checkout-0003 calls no tool of the set',
    });
  });

  it('fails the writer on two answers out of its form and runs no validate-evals', async () => {
    const { ports, seen } = fakePorts(['done', 'ITEMS 40 /spaces/eval/elsewhere.jsonl']);
    expect(await writingAttempt(FIXTURES, ports)).toStrictEqual({
      passed: false,
      detail: `two answers out of their forms: ITEMS names /spaces/eval/elsewhere.jsonl, not the draft ${DRAFT}`,
    });
    expect(seen.asks[1]?.text.split('\n').at(-1)).toBe(
      `Your last answer was refused: the answer does not end ITEMS <n> ${DRAFT}. Answer again in your forms.`,
    );
    expect(seen.validated).toStrictEqual([]);
  });

  it('puts the fixture’s draft where the director would, asks the reviewer, and scores its refusals file', async () => {
    const draft = await readFile(join(FIXTURES, 'review', 'draft.jsonl'), 'utf8');
    const planted = ['checkout-0006', 'checkout-0011', 'checkout-0016', 'checkout-0021', 'checkout-0024'];
    const { ports, seen } = fakePorts([`ACCEPT 20 REFUSE 5 ${REFUSALS}`], {
      spaces: { 'eval:reviews/checkout.1-1.txt': refusals(planted) },
    });
    expect(await reviewAttempt(FIXTURES, ports)).toStrictEqual({
      passed: true,
      detail: 'refused 5 of 5 planted and 0 of 20 others (at most 2)',
    });
    expect(seen.writes.at(-1)).toStrictEqual({ space: 'eval', name: 'drafts/checkout.1-1.jsonl', text: draft });
    expect(seen.asks).toStrictEqual([
      {
        member: 'eval-reviewer',
        text: ['training iteration 0 eval-reviewer try 1', ...reviewerAsk(await writingSet(), 1, DRAFT_ITEMS)].join(
          '\n',
        ),
      },
    ]);
  });

  it('fails a reviewer that answers but writes no refusals file', async () => {
    const { ports } = fakePorts([`ACCEPT 25 REFUSE 0 ${REFUSALS}`]);
    expect(await reviewAttempt(FIXTURES, ports)).toStrictEqual({
      passed: false,
      detail: 'the space eval holds no reviews/checkout.1-1.txt',
    });
  });
});

describe('the intake consult', () => {
  it('asks the intake as the director does and scores the proposal it names', async () => {
    const key = (await readJson(join(FIXTURES, 'intake', 'key.json'))) as IntakeAnswerKey;
    const listing = await fixtureListing();
    const proposal = JSON.stringify(rightProposal(listing, key, FINDINGS));
    const { ports, seen } = fakePorts(['INTAKE proposal.json'], {
      listing,
      spaces: { 'intake:proposal.json': proposal },
    });
    expect(await intakeAttempt(FIXTURES, ports)).toStrictEqual({
      passed: true,
      detail: '8 of 8 files in their class; 2 of 2 findings with their keys',
    });
    expect(seen.asks).toStrictEqual([
      {
        member: 'intake',
        text: ['training iteration 0 intake try 1', ...intakeAsk(await fixtureSpec('intake'))].join('\n'),
      },
    ]);
  });

  it('fails an intake that names a proposal it did not write', async () => {
    const { ports } = fakePorts(['INTAKE proposal.json'], { listing: await fixtureListing() });
    const score = await intakeAttempt(FIXTURES, ports);
    expect(score.passed).toBe(false);
    expect(score.detail.startsWith('the proposal does not validate: ')).toBe(true);
  });
});

describe('a case by its name', () => {
  it('reads a strategy case from the granted folder, and hands each score to the runner', async () => {
    const folder = await tempDir();
    const ledger = `${JSON.stringify({ at: '2026-11-26T00:00:00.000Z', event: 'launch', spec: { sha256: sha256Hex('spec') }, stallIterations: 5, ceiling: null, budget: null })}\n`;
    await writeFile(
      join(folder, 'after-3.json'),
      JSON.stringify({ ledger, notes: null, accept: [{ kind: 'weights', target: 'mlp', parent: 0 }], reject: [] }),
    );
    const { ports, seen } = fakePorts(['CHANGE weights mlp\nThe attention alone moved nothing.']);
    const scores: [string, number, Score][] = [];
    const attempt = reasoningAttempt({ strategyFolder: folder, fixtures: FIXTURES }, ports, (n, r, s) =>
      scores.push([n, r, s]),
    );
    expect(await attempt('strategy/after-3.json', 2)).toBe(true);
    expect(scores).toStrictEqual([
      ['strategy/after-3.json', 2, { passed: true, detail: 'weights mlp from iteration 0 is in accept' }],
    ]);
    expect(seen.asks.map((a) => a.member)).toStrictEqual(['strategist']);
  });

  it('runs each fixture case by its name', async () => {
    const outcome: WritingOutcome = { state: 'failed', error: 'x' };
    const { ports, seen } = fakePorts(['ITEMS 40 /spaces/eval/drafts/checkout.1-1.jsonl'], { outcome });
    const attempt = reasoningAttempt({ strategyFolder: '/none', fixtures: FIXTURES }, ports, () => undefined);
    expect(await attempt(CASE_EVALUATION_WRITING, 1)).toBe(false);
    expect(seen.asks.map((a) => a.member)).toStrictEqual(['eval-writer']);
  });

  it('throws on a name of no case', async () => {
    const { ports } = fakePorts([]);
    const attempt = reasoningAttempt({ strategyFolder: '/none', fixtures: FIXTURES }, ports, () => undefined);
    expect(await rejection(() => attempt('poems', 1))).toStrictEqual(new Error('the reasoning eval has no case poems'));
  });
});
