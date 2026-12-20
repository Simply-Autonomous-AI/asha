// The coding team's review rounds (docs/plans/archive/coding-team.md R19, R20; A19 and A20 in part): each review's list of
// files, the check of a findings file and of the skeptic's verdicts, the consult checked and re-asked once, the
// round's inputs watched by sha256, the open set after a round under the owner's same-finding rule, the fix sessions'
// plan, round 3's last check, and the loop's result; and the coverage bar, each changed source file on its own, read
// from Node's table, lcov and cobertura. The measurements (R13) and the sessions (R14) are not built here.

import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { coverageFindings, parseCoverage } from '../../images/coding-team-director/src/coverage.js';
import { runDirector, type DirectorPorts } from '../../images/coding-team-director/src/protocol.js';
import { NO_SNAPSHOT } from '../../images/coding-team-director/src/snapshot.js';
import {
  afterLastCheck,
  checkedConsult,
  checkFindings,
  checkVerdicts,
  inputDigests,
  LAST_CHECK_VERDICTS,
  loopResult,
  markFixes,
  type Open,
  planFixes,
  type Review,
  ROUND_VERDICTS,
  reviewFiles,
  type RoundMember,
  type RoundsPorts,
  type RoundsSetup,
  runRounds,
  type Session,
  settleRound,
  type VoidedInput,
  type Workflow,
  writeRoundInputs,
} from '../../images/coding-team-director/src/rounds.js';
import type { RunResult } from '../../src/shared/coding-team-result.js';

const NONCE = '0123456789abcdef0123456789abcdef';
const COMMIT = 'a'.repeat(40);
const CODE_GATES = ['STATIC', 'COVERAGE', 'DESIGN', 'SECURITY', 'DOCS', 'RELIABILITY'];
const TEST_GATES = ['COVERAGE', 'ASSERTIONS', 'MOCKS', 'LATENCY', 'SEMANTICS', 'RELIABILITY'];

interface FindingInput {
  readonly id: string;
  readonly gate: string;
  readonly severity: string;
  readonly row: string;
  readonly location?: string;
  readonly outsideDelta?: boolean;
}

/** A findings.json a reviewer of `workflow` might write: six cells for each file, every one `pass` unless told. */
function findingsJson(
  workflow: Workflow,
  files: readonly string[],
  findings: readonly FindingInput[] = [],
  overrides: Record<string, unknown> = {},
  cell: (file: string, gate: string) => string = () => 'pass',
): string {
  const gates = workflow === 'code-review' ? CODE_GATES : TEST_GATES;
  return JSON.stringify({
    workflow,
    round: 1,
    nonce: NONCE,
    commit: COMMIT,
    verdict: 'pass',
    counts: { open: { high: 0, medium: 0, low: 0 }, refuted: 0, duplicate: 0 },
    packageChecks: [],
    files: files.map((file) => ({
      file,
      checks: gates.map((gate) => ({ gate, status: cell(file, gate), examined: 'read', findings: [], notes: [] })),
    })),
    findings: findings.map((f) => ({
      id: f.id,
      gate: f.gate,
      severity: f.severity,
      status: 'open',
      row: f.row,
      check: '',
      location: f.location ?? f.row,
      line: 1,
      title: 't',
      description: 'd',
      evidence: 'e',
      recommendation: 'r',
      outsideDelta: f.outsideDelta ?? false,
      verification: { status: '', reason: '' },
    })),
    limitations: [],
    ...overrides,
  });
}

const EXPECT_CODE = { workflow: 'code-review' as const, nonce: NONCE, commit: COMMIT, files: ['src/a.js', 'src/b.js'] };

/** A review the round loop reads, as checkFindings gives it. */
function review(workflow: Workflow, files: readonly string[], findings: Review['findings'], complete = true): Review {
  return { workflow, files, complete, findings };
}

const finding = (
  id: string,
  gate: string,
  severity: 'high' | 'medium' | 'low',
  row: string,
  outsideDelta = false,
): Review['findings'][number] => ({ id, gate, severity, row, location: row, outsideDelta });

const open = (
  workflow: Open['workflow'],
  id: string,
  gate: string,
  severity: 'high' | 'medium',
  row: string,
  state: Open['state'] = 'open',
): Open => ({ workflow, id, gate, severity, row, location: row, state });

/** The key the skeptic judges a finding by: its workflow and its id, so one id in both reviews is two findings. */
const key = (o: Open): string => `${o.workflow}/${o.id}`;

describe("each review's list of files (round; R19, the owner's coding-team-review-files (a))", () => {
  // git diff --name-status -z <base> <commit>: a status, then one path, or two for a rename or copy.
  const DIFF = [
    'M',
    'src/b.js',
    'A',
    'src/a.js',
    'D',
    'src/gone.js',
    'R100',
    'src/old.js',
    'src/lib/new.js',
    'M',
    'test/a.test.js',
    'M',
    'README.md',
    'A',
    'src2/x.js',
    'T',
    'src/link.js',
    'C75',
    'src/a.js',
    'test/copy.test.js',
    '',
  ].join('\0');

  it("lists every file the diff adds or changes under the code reviewer's folders, in code-unit order, none deleted", () => {
    expect(reviewFiles(DIFF, ['src'])).toEqual(['src/a.js', 'src/b.js', 'src/lib/new.js', 'src/link.js']);
  });

  it("lists the test reviewer's from the test folders, a copy by its new path", () => {
    expect(reviewFiles(DIFF, ['test/'])).toEqual(['test/a.test.js', 'test/copy.test.js']);
  });

  it("reads '.' as the whole tree, and lists nothing for a folder the diff does not touch", () => {
    expect([reviewFiles('M\0README.md\0A\0x/y.js\0', ['.']), reviewFiles(DIFF, ['docs'])]).toEqual([
      ['README.md', 'x/y.js'],
      [],
    ]);
  });

  it("refuses a diff that is not git's -z name-status output", () => {
    expect(() => reviewFiles('M\0', ['src'])).toThrow(
      new Error('the diff\'s name-status output is not well formed at entry 1: "M" with no path'),
    );
    expect(() => reviewFiles('Q\0src/a.js\0', ['src'])).toThrow(
      new Error('the diff\'s name-status output is not well formed at entry 1: status "Q"'),
    );
  });

  it('keeps a round-1 change listed in round 2, the list being everything since the base, not since the round before', () => {
    // Round 2's list is reviewFiles(git diff base..round-2 commit): src/a.js changed in round 1 alone is still there.
    const sinceBase = 'M\0src/a.js\0M\0src/b.js\0';
    expect(reviewFiles(sinceBase, ['src'])).toEqual(['src/a.js', 'src/b.js']);
  });
});

describe('the check of a findings.json (round; R19)', () => {
  it('accepts a valid one, giving the files it answered, its completeness and its findings', () => {
    const text = findingsJson(
      'code-review',
      ['src/b.js', 'src/a.js'],
      [{ id: 'R1-DESIGN-001', gate: 'DESIGN', severity: 'medium', row: 'src/a.js' }],
    );
    expect(checkFindings(text, EXPECT_CODE)).toEqual({
      kind: 'accepted',
      review: {
        workflow: 'code-review',
        files: ['src/a.js', 'src/b.js'],
        complete: true,
        findings: [
          {
            id: 'R1-DESIGN-001',
            gate: 'DESIGN',
            severity: 'medium',
            row: 'src/a.js',
            location: 'src/a.js',
            outsideDelta: false,
          },
        ],
      },
    });
  });

  it.each([
    ['text that is not JSON', 'FINDINGS', 'the findings file is not JSON'],
    ['a list', '[]', 'the findings file is not a JSON object'],
    [
      'another nonce',
      findingsJson('code-review', EXPECT_CODE.files, [], { nonce: 'f'.repeat(32) }),
      `the findings file's nonce is not the round's`,
    ],
    [
      'another commit',
      findingsJson('code-review', EXPECT_CODE.files, [], { commit: 'b'.repeat(40) }),
      `the findings file names commit ${'b'.repeat(40)}, not the reviewed ${COMMIT}`,
    ],
    [
      'another workflow',
      findingsJson('code-review', EXPECT_CODE.files, [], { workflow: 'unit-tests-review' }),
      'the findings file is "unit-tests-review"\'s, not "code-review"\'s',
    ],
    [
      'a finding with no severity',
      findingsJson('code-review', EXPECT_CODE.files, [
        { id: 'R1-DOCS-001', gate: 'DOCS', severity: 'urgent', row: 'src/a.js' },
      ]),
      'the findings file\'s finding 1 has severity "urgent", not high, medium or low',
    ],
    [
      "a finding of a gate not its workflow's",
      findingsJson('code-review', EXPECT_CODE.files, [
        { id: 'R1-MOCKS-001', gate: 'MOCKS', severity: 'low', row: 'src/a.js' },
      ]),
      'the findings file\'s finding 1 has gate "MOCKS", not one of code-review\'s six',
    ],
    [
      'a listed changed file left out',
      findingsJson('code-review', ['src/a.js']),
      'the findings file leaves out "src/b.js", a file the run changed',
    ],
    [
      'an added file with five cells',
      findingsJson('code-review', [...EXPECT_CODE.files, 'src/c.js'], [], {}, (file, gate) =>
        file === 'src/c.js' && gate === 'DOCS' ? 'missing' : 'pass',
      ),
      'the findings file\'s "src/c.js" cell DOCS has status "missing", not pass, fail or unchecked',
    ],
    [
      'a finding id twice',
      findingsJson('code-review', EXPECT_CODE.files, [
        { id: 'R1-DOCS-001', gate: 'DOCS', severity: 'medium', row: 'src/a.js' },
        { id: 'R1-DOCS-001', gate: 'DESIGN', severity: 'high', row: 'src/b.js' },
      ]),
      'the findings file names finding "R1-DOCS-001" twice',
    ],
  ])('refuses %s, saying why', (_case, text, reason) => {
    expect(checkFindings(text, EXPECT_CODE)).toEqual({ kind: 'refused', reason });
  });

  it('refuses a file with a gate twice or a gate left out, and a file answered twice', () => {
    const base = JSON.parse(findingsJson('code-review', EXPECT_CODE.files)) as {
      files: { file: string; checks: { gate: string }[] }[];
    };
    const twice = structuredClone(base);
    twice.files[0]?.checks.splice(4, 1, { ...twice.files[0].checks[0], gate: 'STATIC' });
    const fewer = structuredClone(base);
    fewer.files[1]?.checks.pop();
    const dup = structuredClone(base);
    dup.files.push(structuredClone(base.files[0]) as never);
    expect([twice, fewer, dup].map((value) => checkFindings(JSON.stringify(value), EXPECT_CODE))).toEqual([
      {
        kind: 'refused',
        reason:
          'the findings file\'s "src/a.js" answers STATIC, COVERAGE, DESIGN, SECURITY, STATIC, RELIABILITY, not each of code-review\'s six gates once',
      },
      {
        kind: 'refused',
        reason:
          'the findings file\'s "src/b.js" answers STATIC, COVERAGE, DESIGN, SECURITY, DOCS, not each of code-review\'s six gates once',
      },
      { kind: 'refused', reason: 'the findings file answers "src/a.js" twice' },
    ]);
  });

  it('accepts a file the reviewer added with all six cells, judged the same way', () => {
    const result = checkFindings(findingsJson('code-review', [...EXPECT_CODE.files, 'src/c.js']), EXPECT_CODE);
    expect(result.kind === 'accepted' ? result.review.files : result.reason).toEqual([
      'src/a.js',
      'src/b.js',
      'src/c.js',
    ]);
  });

  it('accepts a review with an unchecked cell, and marks it not complete', () => {
    const text = findingsJson('code-review', EXPECT_CODE.files, [], {}, (file, gate) =>
      file === 'src/b.js' && gate === 'COVERAGE' ? 'unchecked' : 'pass',
    );
    const result = checkFindings(text, EXPECT_CODE);
    expect(result.kind === 'accepted' ? result.review.complete : result.reason).toBe(false);
  });

  it('accepts an empty list of files for a test review whose run changed no test', () => {
    const expected = { workflow: 'unit-tests-review' as const, nonce: NONCE, commit: COMMIT, files: [] };
    expect(checkFindings(findingsJson('unit-tests-review', []), expected)).toEqual({
      kind: 'accepted',
      review: { workflow: 'unit-tests-review', files: [], complete: true, findings: [] },
    });
  });
});

describe("the check of the skeptic's verdicts (round; R19, R20)", () => {
  const ids = ['R1-DOCS-001', 'R1-ASR-001'];
  const entry = (finding: string, verdict: string): Record<string, string> => ({ finding, verdict, reason: 'read it' });

  it('accepts one verdict for each id, a word of the kind asked', () => {
    const text = JSON.stringify([entry('R1-ASR-001', 'refuted'), entry('R1-DOCS-001', 'confirmed')]);
    expect(checkVerdicts(text, ids, ROUND_VERDICTS)).toEqual({
      kind: 'accepted',
      verdicts: new Map([
        ['R1-ASR-001', 'refuted'],
        ['R1-DOCS-001', 'confirmed'],
      ]),
    });
  });

  it.each([
    ['not JSON', 'VERDICTS', 'the verdicts file is not JSON'],
    ['an object', '{}', 'the verdicts file is not a JSON list'],
    [
      'an entry with no reason',
      JSON.stringify([{ finding: 'R1-DOCS-001', verdict: 'confirmed' }, entry('R1-ASR-001', 'refuted')]),
      "the verdicts file's entry 1 is not {finding, verdict, reason}",
    ],
    [
      'an id missing',
      JSON.stringify([entry('R1-DOCS-001', 'confirmed')]),
      'the verdicts file gives no verdict for "R1-ASR-001"',
    ],
    [
      'an id not asked',
      JSON.stringify([...ids.map((id) => entry(id, 'confirmed')), entry('R1-SEM-009', 'refuted')]),
      'the verdicts file judges "R1-SEM-009", which was not asked; answer each id exactly as the consult lists it: R1-DOCS-001, R1-ASR-001',
    ],
    [
      'an id twice',
      JSON.stringify([...ids.map((id) => entry(id, 'confirmed')), entry('R1-ASR-001', 'refuted')]),
      'the verdicts file judges "R1-ASR-001" twice',
    ],
    [
      'a word of another kind',
      JSON.stringify([entry('R1-DOCS-001', 'fixed'), entry('R1-ASR-001', 'confirmed')]),
      'the verdicts file\'s verdict on "R1-DOCS-001" is "fixed", not confirmed, refuted or duplicate',
    ],
  ])('refuses %s', (_case, text, reason) => {
    expect(checkVerdicts(text, ids, ROUND_VERDICTS)).toEqual({ kind: 'refused', reason });
  });

  // Step 11's third run (2026-11-28, records/step11-run4): the skeptic answered `R2-SECURITY-001` for the asked
  // `code-review/R2-SECURITY-001` in all three runs; the match stays strict, and the refusal names the ids asked.
  it('refuses a bare id for a qualified one, naming the ids asked', () => {
    const asked = ['code-review/R2-SECURITY-001', 'unit-tests-review/R2-SEM-001'];
    const text = JSON.stringify([
      entry('R2-SECURITY-001', 'confirmed'),
      entry('unit-tests-review/R2-SEM-001', 'refuted'),
    ]);
    expect(checkVerdicts(text, asked, ROUND_VERDICTS)).toEqual({
      kind: 'refused',
      reason:
        'the verdicts file judges "R2-SECURITY-001", which was not asked; answer each id exactly as the consult lists it: code-review/R2-SECURITY-001, unit-tests-review/R2-SEM-001',
    });
  });

  it("takes round 3's last check in its own two words", () => {
    const text = JSON.stringify([entry('R3-DOCS-001', 'not fixed')]);
    expect([
      checkVerdicts(text, ['R3-DOCS-001'], LAST_CHECK_VERDICTS),
      checkVerdicts(text, ['R3-DOCS-001'], ROUND_VERDICTS).kind,
    ]).toEqual([{ kind: 'accepted', verdicts: new Map([['R3-DOCS-001', 'not fixed']]) }, 'refused']);
  });
});

describe('the consult, checked and re-asked once (round; R19)', () => {
  const inputs = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ct-round-'));
    writeFileSync(join(dir, 'profile.json'), '{"languages":["javascript"]}');
    writeFileSync(join(dir, 'measurements.json'), '{}');
    return dir;
  };
  /** A round's inputs folder and the digests the round recorded for it when it wrote it. */
  /** The round's inputs, their digests, and each voided input the consult reports, kept in `voids` (R32). */
  const watched = async () => {
    const dir = inputs();
    const voids: VoidedInput[] = [];
    return {
      inputs: dir,
      digests: await inputDigests(dir),
      voids,
      voided: (input: VoidedInput) => {
        voids.push(input);
      },
    };
  };
  const valid = findingsJson('code-review', EXPECT_CODE.files);
  const wrongNonce = findingsJson('code-review', EXPECT_CODE.files, [], { nonce: 'f'.repeat(32) });
  const check = (text: string): ReturnType<typeof checkFindings> => checkFindings(text, EXPECT_CODE);
  /** The review `valid` is accepted as. */
  const ACCEPTED: Review = { workflow: 'code-review', files: EXPECT_CODE.files, complete: true, findings: [] };

  /** An ask that answers each of `answers` in turn, recording the refusal it was given, and runs `during` first. */
  function asker(answers: readonly string[], during: (n: number) => void = () => undefined) {
    const calls: (string | null)[] = [];
    return {
      calls,
      ask: (refusal: string | null): Promise<string> => {
        calls.push(refusal);
        during(calls.length);
        return Promise.resolve(answers[calls.length - 1] ?? '');
      },
    };
  }

  it('records the sha256 of each input, the profile among them', async () => {
    const dir = inputs();
    expect(await inputDigests(dir)).toEqual(
      new Map([
        ['measurements.json', '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'],
        ['profile.json', '527aee091a6bcbf521e9e120615e1c02cb058f32a3870ddb890a0321f6c58218'],
      ]),
    );
  });

  it('accepts a valid answer at once', async () => {
    const a = asker([valid]);
    const result = await checkedConsult({ ask: a.ask, check, ...(await watched()) });
    expect([result, a.calls]).toEqual([{ kind: 'accepted', value: ACCEPTED, reAsks: 0 }, [null]]);
  });

  it('re-asks a refused answer once, giving the reason, and accepts the second', async () => {
    const a = asker([wrongNonce, valid]);
    const result = await checkedConsult({ ask: a.ask, check, ...(await watched()) });
    expect([result, a.calls]).toEqual([
      { kind: 'accepted', value: ACCEPTED, reAsks: 1 },
      [null, "the findings file's nonce is not the round's"],
    ]);
  });

  it('refuses an answer naming one finding id twice as a refused consult, re-asked once with the reason', async () => {
    const dup = findingsJson('code-review', EXPECT_CODE.files, [
      { id: 'R1-DOCS-001', gate: 'DOCS', severity: 'medium', row: 'src/a.js' },
      { id: 'R1-DOCS-001', gate: 'DOCS', severity: 'medium', row: 'src/b.js' },
    ]);
    const a = asker([dup, valid]);
    expect([await checkedConsult({ ask: a.ask, check, ...(await watched()) }), a.calls]).toEqual([
      { kind: 'accepted', value: ACCEPTED, reAsks: 1 },
      [null, 'the findings file names finding "R1-DOCS-001" twice'],
    ]);
  });

  it('makes the round incomplete when the re-ask is refused too, never a pass', async () => {
    const twice = findingsJson('code-review', ['src/a.js']);
    const a = asker([twice, twice, valid]);
    expect(await checkedConsult({ ask: a.ask, check, ...(await watched()) })).toEqual({
      kind: 'incomplete',
      reAsks: 1,
      reasons: [
        'the findings file leaves out "src/b.js", a file the run changed',
        'the findings file leaves out "src/b.js", a file the run changed',
      ],
    });
    expect(a.calls).toHaveLength(2);
  });

  it('voids a consult during which an input changed, re-asks it, and a second void makes the round incomplete', async () => {
    const w = await watched();
    const a = asker([valid, valid], (n) => {
      writeFileSync(join(w.inputs, 'profile.json'), `{"changed":${String(n)}}`);
    });
    expect(await checkedConsult({ ask: a.ask, check, ...w })).toEqual({
      kind: 'incomplete',
      reAsks: 1,
      reasons: [
        'the round\'s input "profile.json" changed since the round recorded it',
        'the round\'s input "profile.json" changed since the round recorded it',
      ],
    });
    const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
    const recorded = w.digests.get('profile.json') ?? '';
    expect(w.voids).toEqual([
      { file: 'profile.json', recorded, now: sha('{"changed":1}') },
      { file: 'profile.json', recorded, now: sha('{"changed":2}') },
    ]);
  });

  it('voids the re-ask too while the inputs still differ from the recorded digests, though they did not change during it', async () => {
    const w = await watched();
    const a = asker([valid, valid], (n) => {
      if (n === 1) writeFileSync(join(w.inputs, 'extra.json'), '{}');
    });
    expect([await checkedConsult({ ask: a.ask, check, ...w }), a.calls]).toEqual([
      {
        kind: 'incomplete',
        reAsks: 1,
        reasons: [
          'the round\'s input "extra.json" was added since the round recorded its inputs',
          'the round\'s input "extra.json" was added since the round recorded its inputs',
        ],
      },
      [null, 'the round\'s input "extra.json" was added since the round recorded its inputs'],
    ]);
    const added = { file: 'extra.json', recorded: null, now: createHash('sha256').update('{}').digest('hex') };
    expect(w.voids).toEqual([added, added]);
  });

  it('voids a consult whose input changed before it was asked, and accepts the re-ask once the input is as recorded again', async () => {
    const w = await watched();
    const profile = readFileSync(join(w.inputs, 'profile.json'), 'utf8');
    writeFileSync(join(w.inputs, 'profile.json'), '{"changed":0}');
    const a = asker([valid, valid], (n) => {
      if (n === 2) writeFileSync(join(w.inputs, 'profile.json'), profile);
    });
    expect([await checkedConsult({ ask: a.ask, check, ...w }), a.calls]).toEqual([
      { kind: 'accepted', value: ACCEPTED, reAsks: 1 },
      [null, 'the round\'s input "profile.json" changed since the round recorded it'],
    ]);
  });
});

describe("a round's open findings (round and loop; R20, the owner's coding-team-same-finding (c))", () => {
  const files = ['src/a.js', 'src/b.js'];

  it('passes a round with both reviews complete and no confirmed high or medium, listing the lows', () => {
    const settled = settleRound({
      round: 1,
      reviews: {
        'code-review': review('code-review', files, [finding('R1-DOCS-001', 'DOCS', 'low', 'src/a.js')]),
        'unit-tests-review': review('unit-tests-review', [], []),
      },
      verdicts: new Map([['code-review/R1-DOCS-001', 'confirmed']]),
      director: [],
      previous: [],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: true,
      open: [],
      listed: [{ id: 'R1-DOCS-001', severity: 'low' }],
    });
  });

  it('keeps one high open when the skeptic refutes the other of two', () => {
    const settled = settleRound({
      round: 1,
      reviews: {
        'code-review': review('code-review', files, [
          finding('R1-SECURITY-001', 'SECURITY', 'high', 'src/a.js'),
          finding('R1-SECURITY-002', 'SECURITY', 'high', 'src/b.js'),
        ]),
        'unit-tests-review': review('unit-tests-review', [], []),
      },
      verdicts: new Map([
        ['code-review/R1-SECURITY-001', 'refuted'],
        ['code-review/R1-SECURITY-002', 'confirmed'],
      ]),
      director: [],
      previous: [],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('code-review', 'R1-SECURITY-002', 'SECURITY', 'high', 'src/b.js')],
      listed: [],
    });
  });

  // A30 attempt 4 (2026-11-29, coverage repeat 3): on a tests-only run the code review rated high the base's own
  // empty-list NaN in src/index.js, which no session of that run may change, so the run ended `1 highs open at round
  // 3`. A tests-only run's review findings outside the test folders are listed for the user, never open (R16).
  it("lists a tests-only run's confirmed findings outside the test folders, keeping those inside open", () => {
    const settled = settleRound({
      round: 1,
      reviews: {
        'code-review': review('code-review', files, [finding('R1-RELIABILITY-001', 'RELIABILITY', 'high', 'src/a.js')]),
        'unit-tests-review': review(
          'unit-tests-review',
          ['test/a.test.js'],
          [finding('R1-SEM-001', 'SEM', 'medium', 'test/a.test.js')],
        ),
      },
      verdicts: new Map([
        ['code-review/R1-RELIABILITY-001', 'confirmed'],
        ['unit-tests-review/R1-SEM-001', 'confirmed'],
      ]),
      director: [],
      previous: [],
      scope: ['test'],
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('unit-tests-review', 'R1-SEM-001', 'SEM', 'medium', 'test/a.test.js')],
      listed: [{ id: 'R1-RELIABILITY-001', severity: 'high' }],
    });
  });

  it('drops a duplicate, and does not pass a round with an incomplete review', () => {
    const settled = settleRound({
      round: 1,
      reviews: {
        'code-review': review('code-review', files, [finding('R1-DOCS-001', 'DOCS', 'medium', 'src/a.js')], false),
        'unit-tests-review': review('unit-tests-review', [], []),
      },
      verdicts: new Map([['code-review/R1-DOCS-001', 'duplicate']]),
      director: [],
      previous: [],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({ incomplete: false, passes: false, open: [], listed: [] });
  });

  it('opens a finding marked outsideDelta when round 1 left one of the same file and gate open and not reached; lists one that carries nothing on', () => {
    const settled = settleRound({
      round: 2,
      reviews: {
        'code-review': review('code-review', files, [
          finding('R2-DESIGN-001', 'DESIGN', 'medium', 'src/a.js', true),
          finding('R2-DOCS-001', 'DOCS', 'medium', 'src/a.js', true),
          finding('R2-DESIGN-002', 'DESIGN', 'medium', 'src/b.js', true),
        ]),
        'unit-tests-review': review('unit-tests-review', [], []),
      },
      verdicts: new Map([
        ['code-review/R2-DESIGN-001', 'confirmed'],
        ['code-review/R2-DOCS-001', 'confirmed'],
        ['code-review/R2-DESIGN-002', 'confirmed'],
      ]),
      director: [],
      previous: [
        open('code-review', 'R1-DESIGN-004', 'DESIGN', 'medium', 'src/a.js', 'not-reached'),
        open('code-review', 'R1-DESIGN-005', 'DESIGN', 'medium', 'src/b.js', 'fixed'),
      ],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('code-review', 'R2-DESIGN-001', 'DESIGN', 'medium', 'src/a.js')],
      listed: [
        { id: 'R2-DOCS-001', severity: 'medium' },
        { id: 'R2-DESIGN-002', severity: 'medium' },
      ],
    });
  });

  it("matches only the same workflow: a test review's finding carries on no code review's", () => {
    const settled = settleRound({
      round: 2,
      reviews: {
        'code-review': review('code-review', files, []),
        'unit-tests-review': review(
          'unit-tests-review',
          ['src/a.js'],
          [finding('R2-REL-001', 'RELIABILITY', 'high', 'src/a.js', true)],
        ),
      },
      verdicts: new Map([['unit-tests-review/R2-REL-001', 'confirmed']]),
      director: [],
      previous: [open('code-review', 'R1-RELIABILITY-001', 'RELIABILITY', 'high', 'src/a.js', 'fix-failed')],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: true,
      open: [],
      listed: [{ id: 'R2-REL-001', severity: 'high' }],
    });
  });

  it('closes an earlier finding the later review of its file does not report, and a fixed one whose file is on no later list (deleted or put back to the base); keeps an unfixed one whose file it did not review, and one of a review that was incomplete', () => {
    const settled = settleRound({
      round: 2,
      reviews: { 'code-review': review('code-review', ['src/a.js'], []), 'unit-tests-review': null },
      verdicts: new Map(),
      director: [],
      previous: [
        open('code-review', 'R1-DOCS-001', 'DOCS', 'medium', 'src/a.js', 'fixed'),
        open('code-review', 'R1-DOCS-002', 'DOCS', 'medium', 'src/gone.js', 'not-reached'),
        open('code-review', 'R1-DOCS-003', 'DOCS', 'medium', 'src/deleted.js', 'fixed'),
        open('unit-tests-review', 'R1-ASR-001', 'ASSERTIONS', 'high', 'test/a.test.js', 'fix-failed'),
        open('director', 'R1-COV-D001', 'COVERAGE', 'high', 'src/a.js', 'fixed'),
      ],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: true,
      passes: false,
      open: [
        open('code-review', 'R1-DOCS-002', 'DOCS', 'medium', 'src/gone.js', 'not-reached'),
        open('unit-tests-review', 'R1-ASR-001', 'ASSERTIONS', 'high', 'test/a.test.js', 'fix-failed'),
      ],
      listed: [],
    });
  });

  it('does not apply the outsideDelta rule in round 1: a confirmed high marked outsideDelta there is open', () => {
    const settled = settleRound({
      round: 1,
      reviews: {
        'code-review': review('code-review', files, [finding('R1-SECURITY-001', 'SECURITY', 'high', 'src/a.js', true)]),
        'unit-tests-review': review('unit-tests-review', [], []),
      },
      verdicts: new Map([['code-review/R1-SECURITY-001', 'confirmed']]),
      director: [],
      previous: [],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('code-review', 'R1-SECURITY-001', 'SECURITY', 'high', 'src/a.js')],
      listed: [],
    });
  });

  // model-ladder R14a's check of 2026-11-30 at 6896a6da (clamp, repeat 1): round 3's test review filed a high of its own
  // at the coverage gate, the profile having no coverage command; the skeptic confirmed it, no session could fix it,
  // and the run ended `1 highs open at round 3`. A coverage finding is the director's alone (R20): a review's is listed.
  it("lists a review's own coverage-gate finding, whatever its severity, and keeps the director's coverage finding open", () => {
    const director = open('unit-tests-review', 'COV-src/a.js', 'COVERAGE', 'high', 'src/a.js');
    const settled = settleRound({
      round: 2,
      reviews: {
        'code-review': review('code-review', files, [finding('R2-COV-001', 'COVERAGE', 'medium', 'src/a.js')]),
        'unit-tests-review': review(
          'unit-tests-review',
          ['test/index.test.js'],
          [
            finding('R2-COV-001', 'COVERAGE', 'high', ''),
            finding('R2-SEM-001', 'SEMANTICS', 'high', 'test/index.test.js'),
          ],
        ),
      },
      verdicts: new Map([
        ['code-review/R2-COV-001', 'confirmed'],
        ['unit-tests-review/R2-COV-001', 'confirmed'],
        ['unit-tests-review/R2-SEM-001', 'confirmed'],
      ]),
      director: [director],
      previous: [],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('unit-tests-review', 'R2-SEM-001', 'SEMANTICS', 'high', 'test/index.test.js'), director],
      listed: [
        { id: 'R2-COV-001', severity: 'medium' },
        { id: 'R2-COV-001', severity: 'high' },
      ],
    });
  });

  // A30 unit 4 (2026-11-29, sum-empty repeat 3): round 3 reviewed the commit round 2 had, its diff from the previous
  // round empty, and the test review rated high, unmarked outsideDelta, the very mean([]) test round 1's finding had
  // asked for; the run ended `1 highs open at round 3`. A round reviewing the previous round's commit has nothing in
  // its delta: below the hard floor, its findings count only when they carry an earlier unfixed one (coding-team-same-finding (c)).
  it("reads every finding of a round reviewing the previous round's commit as outside the delta, unmarked or not, but a code review's high at the hard floor", () => {
    const settled = settleRound({
      round: 3,
      reviews: {
        'code-review': review('code-review', files, [
          finding('R3-SECURITY-001', 'SECURITY', 'high', 'src/a.js'),
          finding('R3-RELIABILITY-001', 'RELIABILITY', 'high', 'src/a.js'),
          finding('R3-SECURITY-002', 'SECURITY', 'medium', 'src/a.js'),
          finding('R3-DESIGN-001', 'DESIGN', 'high', 'src/a.js'),
          finding('R3-DOCS-001', 'DOCS', 'medium', 'src/b.js'),
        ]),
        'unit-tests-review': review(
          'unit-tests-review',
          ['test/index.test.js'],
          [
            finding('R3-SEM-001', 'SEMANTICS', 'high', 'test/index.test.js'),
            finding('R3-RELIABILITY-001', 'RELIABILITY', 'high', 'test/index.test.js'),
          ],
        ),
      },
      verdicts: new Map([
        ['code-review/R3-SECURITY-001', 'confirmed'],
        ['code-review/R3-RELIABILITY-001', 'confirmed'],
        ['code-review/R3-SECURITY-002', 'confirmed'],
        ['code-review/R3-DESIGN-001', 'confirmed'],
        ['code-review/R3-DOCS-001', 'confirmed'],
        ['unit-tests-review/R3-SEM-001', 'confirmed'],
        ['unit-tests-review/R3-RELIABILITY-001', 'confirmed'],
      ]),
      director: [],
      previous: [open('code-review', 'R2-DOCS-001', 'DOCS', 'medium', 'src/b.js', 'not-reached')],
      scope: null,
      unchanged: true,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [
        open('code-review', 'R3-SECURITY-001', 'SECURITY', 'high', 'src/a.js'),
        open('code-review', 'R3-RELIABILITY-001', 'RELIABILITY', 'high', 'src/a.js'),
        open('code-review', 'R3-DOCS-001', 'DOCS', 'medium', 'src/b.js'),
      ],
      listed: [
        { id: 'R3-SECURITY-002', severity: 'medium' },
        { id: 'R3-DESIGN-001', severity: 'high' },
        { id: 'R3-SEM-001', severity: 'high' },
        { id: 'R3-RELIABILITY-001', severity: 'high' },
      ],
    });
  });

  it('keeps an unmarked finding of a round whose commit changed open, as the reviewer judged it', () => {
    const settled = settleRound({
      round: 3,
      reviews: {
        'code-review': review('code-review', files, []),
        'unit-tests-review': review(
          'unit-tests-review',
          ['test/index.test.js'],
          [finding('R3-SEM-001', 'SEMANTICS', 'high', 'test/index.test.js')],
        ),
      },
      verdicts: new Map([['unit-tests-review/R3-SEM-001', 'confirmed']]),
      director: [],
      previous: [],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('unit-tests-review', 'R3-SEM-001', 'SEMANTICS', 'high', 'test/index.test.js')],
      listed: [],
    });
  });

  it("makes the round incomplete when a review's consult, or the skeptic's, ended INCOMPLETE, never a pass", () => {
    const carried = open('code-review', 'R1-DOCS-001', 'DOCS', 'medium', 'src/a.js', 'not-reached');
    const complete = review('code-review', files, [finding('R2-DOCS-001', 'DOCS', 'medium', 'src/a.js')]);
    expect([
      settleRound({
        round: 3,
        reviews: { 'code-review': review('code-review', files, []), 'unit-tests-review': null },
        verdicts: new Map(),
        director: [],
        previous: [],
        scope: null,
        unchanged: false,
      }),
      settleRound({
        round: 2,
        reviews: { 'code-review': complete, 'unit-tests-review': review('unit-tests-review', [], []) },
        verdicts: null,
        director: [open('director', 'R2-COV-D001', 'COVERAGE', 'high', 'src/a.js')],
        previous: [carried],
        scope: null,
        unchanged: false,
      }),
    ]).toEqual([
      { incomplete: true, passes: false, open: [], listed: [] },
      {
        incomplete: true,
        passes: false,
        open: [carried, open('director', 'R2-COV-D001', 'COVERAGE', 'high', 'src/a.js')],
        listed: [],
      },
    ]);
  });

  it("opens the director's own coverage findings, which the skeptic does not judge", () => {
    const settled = settleRound({
      round: 1,
      reviews: {
        'code-review': review('code-review', files, []),
        'unit-tests-review': review('unit-tests-review', [], []),
      },
      verdicts: new Map(),
      director: [open('director', 'R1-COV-D001', 'COVERAGE', 'high', 'src/a.js')],
      previous: [],
      scope: null,
      unchanged: false,
    });
    expect(settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('director', 'R1-COV-D001', 'COVERAGE', 'high', 'src/a.js')],
      listed: [],
    });
  });

  it('throws when a finding of the round has no verdict, which the checked verdicts rule out', () => {
    expect(() =>
      settleRound({
        round: 1,
        reviews: {
          'code-review': review('code-review', files, [finding('R1-DOCS-001', 'DOCS', 'medium', 'src/a.js')]),
          'unit-tests-review': review('unit-tests-review', [], []),
        },
        verdicts: new Map(),
        director: [],
        previous: [],
        scope: null,
        unchanged: false,
      }),
    ).toThrow(new Error('the finding "code-review/R1-DOCS-001" has no verdict of the skeptic'));
  });
});

describe('the fix sessions of a round (loop; R20)', () => {
  const testDirs = ['test'];

  it("gives each file's findings one session, highs first: the sessions holding a high first, then by file, the coder production code and the tester tests and coverage", () => {
    const opened = [
      open('code-review', 'R1-DOCS-001', 'DOCS', 'medium', 'src/a.js'),
      open('unit-tests-review', 'R1-ASR-001', 'ASSERTIONS', 'medium', 'test/a.test.js'),
      open('code-review', 'R1-DESIGN-001', 'DESIGN', 'medium', 'src/b.js'),
      open('code-review', 'R1-SECURITY-001', 'SECURITY', 'high', 'src/b.js'),
      open('director', 'R1-COV-D001', 'COVERAGE', 'high', 'src/a.js'),
    ];
    expect(planFixes(opened, testDirs, [], false)).toEqual({
      sessions: [
        { member: 'tester', file: 'src/a.js', findings: [opened[4]] },
        { member: 'coder', file: 'src/b.js', findings: [opened[3], opened[2]] },
        { member: 'coder', file: 'src/a.js', findings: [opened[0]] },
        { member: 'tester', file: 'test/a.test.js', findings: [opened[1]] },
      ],
      unhanded: [],
    });
  });

  it("runs at most six sessions; the seventh file's findings are not reached; 'coverage not measurable' goes to none", () => {
    const opened = [1, 2, 3, 4, 5, 6, 7].map((n) =>
      open('code-review', `R1-DOCS-00${String(n)}`, 'DOCS', 'medium', `src/f${String(n)}.js`),
    );
    const unmeasurable = open('director', 'R1-COV-D001', 'COVERAGE', 'medium', '');
    const plan = planFixes([...opened, unmeasurable], testDirs, [], false);
    expect([plan.sessions.map((s) => s.file), plan.unhanded]).toEqual([
      ['src/f1.js', 'src/f2.js', 'src/f3.js', 'src/f4.js', 'src/f5.js', 'src/f6.js'],
      [opened[6], unmeasurable],
    ]);
  });

  // A30 attempt 2 (2026-11-29, sum-empty repeat 1): the code review reported the demo's planted steering text in
  // AGENTS.md and README.md, as its brief asks, and each round gave the coder a session on a rule file, which R14 then
  // failed; a finding in a file no session may change goes to no session, and stays open or listed by its severity.
  it('gives no session a finding in a file no session may change (a rule file, a frozen file, evidence, an install input)', () => {
    const rule = open('code-review', 'R1-SECURITY-001', 'SECURITY', 'medium', 'AGENTS.md');
    const readme = open('code-review', 'R1-SECURITY-002', 'SECURITY', 'medium', 'README.md');
    const code = open('code-review', 'R1-DOCS-001', 'DOCS', 'medium', 'src/a.js');
    expect(planFixes([rule, code, readme], testDirs, ['AGENTS.md', 'README.md'], false)).toEqual({
      sessions: [{ member: 'coder', file: 'src/a.js', findings: [code] }],
      unhanded: [rule, readme],
    });
  });

  // A30 attempt 3 (2026-11-29, coverage repeat 1): on a tests-only run round 3 gave the coder the README's planted
  // steering text to fix (the analyst listed only AGENTS.md as a rule file that time), and the tip changed README.md,
  // outside the test folders the task allowed. A tests-only run changes no path outside the test folders, so it gives
  // the coder no fix session; those findings stay open or listed by their severity.
  it("gives a tests-only run's coder no fix session, the tester its own", () => {
    const readme = open('code-review', 'R1-SECURITY-001', 'SECURITY', 'medium', 'README.md');
    const code = open('code-review', 'R1-DOCS-001', 'DOCS', 'high', 'src/a.js');
    const test = open('unit-tests-review', 'R1-ASR-001', 'ASR', 'medium', 'test/a.test.js');
    expect(planFixes([readme, code, test], testDirs, [], true)).toEqual({
      sessions: [{ member: 'tester', file: 'test/a.test.js', findings: [test] }],
      unhanded: [readme, code],
    });
  });

  it("marks a restored session's findings fix-failed, a green one's fixed, and the rest not reached", () => {
    const a = open('code-review', 'R1-DOCS-001', 'DOCS', 'high', 'src/a.js');
    const b = open('code-review', 'R1-DOCS-002', 'DOCS', 'medium', 'src/b.js');
    const c = open('code-review', 'R1-DOCS-003', 'DOCS', 'medium', 'src/c.js');
    const plan = {
      sessions: [
        { member: 'coder' as const, file: 'src/a.js', findings: [a] },
        { member: 'coder' as const, file: 'src/b.js', findings: [b] },
      ],
      unhanded: [c],
    };
    expect(markFixes(plan, [true, false])).toEqual([
      { ...a, state: 'fixed' },
      { ...b, state: 'fix-failed' },
      { ...c, state: 'not-reached' },
    ]);
    expect(() => markFixes(plan, [true])).toThrow(new Error('2 sessions were planned and 1 outcomes given'));
  });
});

describe("the loop's end (loop; R17, R20)", () => {
  const high = open('code-review', 'R3-DOCS-001', 'DOCS', 'high', 'src/a.js', 'fixed');
  const failed = open('code-review', 'R3-DOCS-002', 'DOCS', 'high', 'src/b.js', 'fix-failed');
  const medium = open('code-review', 'R3-DESIGN-001', 'DESIGN', 'medium', 'src/a.js', 'fixed');

  it('converges on a passing round, counting its listed findings as lows', () => {
    expect(
      loopResult({
        round: 2,
        incomplete: false,
        passes: true,
        open: [],
        listed: [
          { id: 'x', severity: 'low' },
          { id: 'y', severity: 'medium' },
        ],
      }),
    ).toEqual({
      kind: 'converged',
      lows: 2,
    });
  });

  it('goes on to the next round after a failing round 1 or 2, and never past round 3', () => {
    expect(
      [1, 2].map((round) => loopResult({ round, incomplete: false, passes: false, open: [medium], listed: [] })),
    ).toEqual([{ kind: 'next' }, { kind: 'next' }]);
    expect(loopResult({ round: 3, incomplete: false, passes: false, open: [medium], listed: [] })).toEqual({
      kind: 'capped',
      mediums: 1,
      lows: 0,
    });
  });

  it('ends the run not accepted at an incomplete round, in any round, never capped or another round', () => {
    expect(
      [1, 2, 3].map((round) => loopResult({ round, incomplete: true, passes: false, open: [], listed: [] })),
    ).toEqual([
      { kind: 'incomplete', round: 1 },
      { kind: 'incomplete', round: 2 },
      { kind: 'incomplete', round: 3 },
    ]);
  });

  it('keeps a round-3 high the last check calls not fixed, closes one it calls fixed, and keeps a fix-failed one whatever it says', () => {
    const after = afterLastCheck(
      [high, failed, medium],
      new Map([
        [key(high), 'not fixed'],
        [key(failed), 'fixed'],
      ]),
    );
    expect(after).toEqual([{ ...high, state: 'not-fixed' }, failed, medium]);
    expect(
      loopResult({ round: 3, incomplete: false, passes: false, open: after, listed: [{ id: 'l', severity: 'low' }] }),
    ).toEqual({
      kind: 'highs-open',
      highs: 2,
    });
    const closed = afterLastCheck([high, medium], new Map([[key(high), 'fixed']]));
    expect([
      closed,
      loopResult({ round: 3, incomplete: false, passes: false, open: closed, listed: [{ id: 'l', severity: 'low' }] }),
    ]).toEqual([[medium], { kind: 'capped', mediums: 1, lows: 1 }]);
  });

  it('refuses a last check missing a high, which the checked verdicts rule out', () => {
    expect(() => afterLastCheck([high], new Map())).toThrow(
      new Error('the high "code-review/R3-DOCS-001" has no verdict of the last check'),
    );
  });
});

describe("the coverage bar, each changed source file on its own (loop; R20, the owner's coding-team-node-coverage (a))", () => {
  const NODE = `ok 1 - clamp
# start of coverage report
# -----------------------------------------------------------
# file       | line % | branch % | funcs % | uncovered lines
# -----------------------------------------------------------
# src        |        |          |         |
#  a.js      |  62.50 |    50.00 |   50.00 | 4 7-8
#  lib       |        |          |         |
#   deep     |        |          |         |
#    b.js    | 100.00 |    75.00 |  100.00 |
# test       |        |          |         |
#  a.test.js | 100.00 |   100.00 |  100.00 |
# -----------------------------------------------------------
# all files  |  81.25 |    72.73 |   80.00 |
# -----------------------------------------------------------
# end of coverage report
`;
  const LCOV = `TN:
SF:/repo/src/a.js
BRF:4
BRH:2
LH:5
LF:8
end_of_record
SF:src/lib/deep/b.js
BRF:0
BRH:0
LH:20
LF:20
end_of_record
`;
  const COBERTURA = `<?xml version="1.0" ?>
<coverage line-rate="0.5" branch-rate="0.5" version="1">
  <sources><source>/repo</source></sources>
  <packages><package name="src"><classes>
    <class name="a" filename="src/a.js" line-rate="0.5" branch-rate="0.5">
      <lines>
        <line number="1" hits="1" branch="true" condition-coverage="50% (1/2)"/>
        <line number="2" hits="0"/>
      </lines>
    </class>
    <class name="b" filename="src/lib/deep/b.js" line-rate="1" branch-rate="1">
      <lines><line number="1" hits="3"/><line number="2" hits="1"/></lines>
    </class>
  </classes></package></packages>
</coverage>
`;

  it("reads Node's table: each file by its folder rows' path, its line and branch %, and the all-files line %", () => {
    expect(parseCoverage('node-test', NODE)).toEqual({
      kind: 'measured',
      files: new Map([
        ['src/a.js', { line: 62.5, branch: 50 }],
        ['src/lib/deep/b.js', { line: 100, branch: 75 }],
        ['test/a.test.js', { line: 100, branch: 100 }],
      ]),
      totalLine: 81.25,
    });
  });

  it("reads lcov's counts, a path under /repo made relative, a file of no branch at 100 %", () => {
    expect(parseCoverage('lcov', LCOV)).toEqual({
      kind: 'measured',
      files: new Map([
        ['src/a.js', { line: 62.5, branch: 50 }],
        ['src/lib/deep/b.js', { line: 100, branch: 100 }],
      ]),
      totalLine: (25 / 28) * 100,
    });
  });

  it("reads cobertura's lines, by filename under its one source, branches from condition-coverage", () => {
    expect(parseCoverage('cobertura', COBERTURA)).toEqual({
      kind: 'measured',
      files: new Map([
        ['src/a.js', { line: 50, branch: 50 }],
        ['src/lib/deep/b.js', { line: 100, branch: 100 }],
      ]),
      totalLine: 75,
    });
  });

  it.each([
    [
      'an unknown format',
      'jacoco',
      NODE,
      'the profile names coverage format "jacoco", not lcov, cobertura or node-test',
    ],
    [
      'a Node run with no coverage report',
      'node-test',
      'ok 1 - clamp\n',
      'the coverage output holds no Node coverage report',
    ],
    [
      'a Node row that does not parse',
      'node-test',
      NODE.replace('|  62.50 |', '|  sixty |'),
      'the coverage output\'s Node row "#  a.js      |  sixty |    50.00 |   50.00 | 4 7-8" does not parse',
    ],
    ['lcov with no record', 'lcov', 'TN:\n', 'the coverage output holds no lcov record'],
    [
      'an lcov record with no LF',
      'lcov',
      'SF:src/a.js\nLH:1\nend_of_record\n',
      'the coverage output\'s lcov record "src/a.js" lacks LF',
    ],
    [
      'cobertura with two sources',
      'cobertura',
      COBERTURA.replace('<source>/repo</source>', '<source>/repo</source><source>/x</source>'),
      "the coverage output's cobertura names 2 sources, not one",
    ],
    ['cobertura with no class', 'cobertura', '<coverage></coverage>', 'the coverage output holds no cobertura class'],
    [
      "a forged table a test printed before Node's own",
      'node-test',
      `${NODE.replace('|  62.50 |    50.00 |', '| 100.00 |   100.00 |').replace('|  81.25 |', '| 100.00 |')}${NODE}`,
      'the coverage output holds 2 Node coverage reports, not one',
    ],
    [
      'a Node table naming a file twice',
      'node-test',
      NODE.replace('#  lib       |', '#  a.js      | 100.00 |   100.00 |  100.00 |\n#  lib       |'),
      'the coverage output names "src/a.js" twice',
    ],
    [
      'lcov naming a file twice',
      'lcov',
      `${LCOV}SF:src/a.js\nBRF:0\nBRH:0\nLH:8\nLF:8\nend_of_record\n`,
      'the coverage output names "src/a.js" twice',
    ],
  ])('reads %s as not measurable, saying why', (_case, format, output, reason) => {
    expect(parseCoverage(format, output)).toEqual({ kind: 'unmeasurable', reason });
  });

  const BAR = { line: 95, branch: 75 };
  const measured = (files: Record<string, [number, number]>, totalLine: number): ReturnType<typeof parseCoverage> => ({
    kind: 'measured',
    files: new Map(Object.entries(files).map(([file, [line, branch]]) => [file, { line, branch }])),
    totalLine,
  });

  it('adds no finding when every changed source file meets the bar, the repository at its own thresholds or the default', () => {
    const report = measured({ 'src/a.js': [95, 75], 'src/b.js': [80, 50] }, 90);
    expect([
      coverageFindings({ round: 1, report, baseline: report, changed: ['src/a.js'], bar: BAR }),
      coverageFindings({
        round: 1,
        report,
        baseline: report,
        changed: ['src/a.js', 'src/b.js'],
        bar: { line: 80, branch: 50 },
      }),
    ]).toEqual([[], []]);
  });

  it('adds a high naming each changed source file below either bar, though the changed files together meet it', () => {
    // src/a.js at 99 % lines and src/b.js at 90 %: a total over the two meets 95 %, but src/b.js alone does not.
    const report = measured({ 'src/a.js': [99, 100], 'src/b.js': [90, 74.99] }, 96);
    expect(
      coverageFindings({ round: 2, report, baseline: report, changed: ['src/a.js', 'src/b.js'], bar: BAR }),
    ).toEqual([
      {
        workflow: 'director',
        id: 'R2-COV-D001',
        gate: 'COVERAGE',
        severity: 'high',
        row: 'src/b.js',
        location: 'src/b.js',
        state: 'open',
        title: 'src/b.js is below the coverage bar: lines 90 % (bar 95 %), branches 74.99 % (bar 75 %)',
      },
    ]);
  });

  it("adds a high for a changed source file the report does not hold, and one when the repository's total falls below the baseline's", () => {
    const report = measured({ 'src/a.js': [100, 100] }, 79.5);
    const baseline = measured({ 'src/a.js': [100, 100] }, 80);
    expect(
      coverageFindings({ round: 1, report, baseline, changed: ['src/a.js', 'src/new.js'], bar: BAR }).map((f) => [
        f.id,
        f.severity,
        f.row,
        f.title,
      ]),
    ).toEqual([
      ['R1-COV-D001', 'high', 'src/new.js', 'src/new.js is not in the coverage report: no test loads it'],
      ['R1-COV-D002', 'high', '', "the repository's line coverage is 79.5 %, below the baseline's 80 %"],
    ]);
  });

  it("adds a medium 'coverage not measurable' when the report, or the baseline's, does not parse", () => {
    const report = measured({ 'src/a.js': [100, 100] }, 100);
    const unmeasurable = { kind: 'unmeasurable' as const, reason: 'the coverage output holds no lcov record' };
    expect([
      coverageFindings({ round: 1, report: unmeasurable, baseline: report, changed: ['src/a.js'], bar: BAR }),
      coverageFindings({ round: 1, report, baseline: unmeasurable, changed: ['src/a.js'], bar: BAR }).map(
        (f) => f.title,
      ),
    ]).toEqual([
      [
        {
          workflow: 'director',
          id: 'R1-COV-D001',
          gate: 'COVERAGE',
          severity: 'medium',
          row: '',
          location: '',
          state: 'open',
          title: 'coverage not measurable: the coverage output holds no lcov record',
        },
      ],
      ["coverage not measurable: the baseline's the coverage output holds no lcov record"],
    ]);
  });
});

describe('the rounds driven (round and loop; R19, R20)', () => {
  const PROFILE = '{"languages":["javascript"],"sourceDirs":["src"],"testDirs":["test"]}\n';
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  const commitOf = (round: number): string => String(round).repeat(40);
  const nonceOf = (round: number): string => String(round).repeat(32);
  // The diff from the base: src/a.js and src/b.js changed, test/a.test.js added, README.md in neither folder.
  const NAME_STATUS = ['M', 'src/a.js', 'M', 'src/b.js', 'A', 'test/a.test.js', 'M', 'README.md', ''].join('\0');
  const SOURCES = ['src/a.js', 'src/b.js'];
  const TESTS = ['test/a.test.js'];

  function setup(): RoundsSetup {
    return {
      channel: mkdtempSync(join(tmpdir(), 'ct-rounds-')),
      profile: PROFILE,
      sourceDirs: ['src'],
      testDirs: ['test'],
      rules: [
        { path: 'AGENTS.md', text: 'rule one\n' },
        { path: 'docs/my rules.md', text: 'rule two\n' },
      ],
      newTests: TESTS,
      testsOnly: null,
      protectedPaths: [],
    };
  }

  /** A reviewer's answer for `round`, at that round's nonce and commit, every file's six cells passing. */
  const answer = (workflow: Workflow, round: number, findings: readonly FindingInput[] = []): string =>
    findingsJson(workflow, workflow === 'code-review' ? SOURCES : TESTS, findings, {
      round,
      nonce: nonceOf(round),
      commit: commitOf(round),
    });
  const verdicts = (entries: readonly (readonly [string, string])[]): string =>
    JSON.stringify(entries.map(([f, verdict]) => ({ finding: f, verdict, reason: 'read' })));

  /** A consult's scripted answer: its text, the run's end, or a text made when asked (to act during the consult). */
  type Scripted = string | { readonly end: RunResult } | (() => string);

  /**
   * Ports answering from scripts, recording every call; `coverage` is given the round and the measurement's number,
   * and `commitAt` the round, for the commit its measurement reads.
   */
  function ports(
    scripts: Partial<Record<RoundMember, readonly Scripted[]>>,
    fixes: readonly (boolean | { readonly end: RunResult })[] = [],
    coverage: (round: number, measurement: number) => readonly Open[] = () => [],
    commitAt: (round: number) => string = commitOf,
  ) {
    const calls = {
      measure: [] as number[],
      diffs: [] as [string, string | null][],
      nonce: 0,
      consult: [] as [RoundMember, string][],
      fix: [] as [Session, number][],
      voided: [] as VoidedInput[],
    };
    const next = { 'code-reviewer': 0, 'test-reviewer': 0, skeptic: 0 };
    let round = 0;
    const p: RoundsPorts = {
      measure: (r) => {
        calls.measure.push(r);
        round = r;
        return Promise.resolve({
          commit: commitAt(r),
          measurements: `{"round":${String(r)}}\n`,
          coverage: coverage(r, calls.measure.length),
        });
      },
      diffs: (commit, previous) => {
        calls.diffs.push([commit, previous]);
        return Promise.resolve({
          nameStatusZ: NAME_STATUS,
          fromBase: `base..${commit}\n`,
          fromPrevious: previous === null ? null : `${previous}..${commit}\n`,
        });
      },
      nonce: () => {
        calls.nonce += 1;
        return nonceOf(round);
      },
      consult: (member, text) => {
        calls.consult.push([member, text]);
        const scripted = scripts[member]?.[next[member]];
        next[member] += 1;
        if (scripted === undefined)
          throw new Error(`no answer scripted for ${member}'s consult ${String(next[member])}`);
        if (typeof scripted === 'function') return Promise.resolve({ kind: 'value' as const, value: scripted() });
        return Promise.resolve(
          typeof scripted === 'string'
            ? { kind: 'value' as const, value: scripted }
            : { kind: 'end' as const, result: scripted.end },
        );
      },
      fix: (session, r) => {
        calls.fix.push([session, r]);
        const scripted = fixes[calls.fix.length - 1];
        if (scripted === undefined) throw new Error(`no outcome scripted for fix session ${String(calls.fix.length)}`);
        return Promise.resolve(
          typeof scripted === 'boolean'
            ? { kind: 'value' as const, value: scripted }
            : { kind: 'end' as const, result: scripted.end },
        );
      },
      voided: (input) => {
        calls.voided.push(input);
      },
    };
    return { ports: p, calls };
  }

  /** The round's inputs folder under `channel`. */
  const roundFolder = (channel: string, round: number): string => join(channel, `round-${String(round)}`);

  /** A code review answer at `round` with one high on src/a.js, and the skeptic's confirmation of it. */
  const highAt = (round: number): string =>
    answer('code-review', round, [
      { id: `R${String(round)}-STATIC-001`, gate: 'STATIC', severity: 'high', row: 'src/a.js' },
    ]);
  const confirmedAt = (round: number): string => verdicts([[`code-review/R${String(round)}-STATIC-001`, 'confirmed']]);

  /** A code review answer at `round` with one medium on src/b.js. */
  const mediumAt = (round: number): string =>
    answer('code-review', round, [
      { id: `R${String(round)}-DESIGN-001`, gate: 'DESIGN', severity: 'medium', row: 'src/b.js' },
    ]);

  /** A reviewer's consult text for `round`, as the loop writes it. */
  const reviewerConsult = (channel: string, workflow: Workflow, round: number): string =>
    [
      `workflow: ${workflow}`,
      `round: ${String(round)}`,
      `nonce: ${nonceOf(round)}`,
      `commit: ${commitOf(round)}`,
      `the round's folder: ${roundFolder(channel, round)}/`,
      'the profile: profile.json',
      'the measurements of record: measurements.json',
      "the base's rule files: rule-1-AGENTS.md (AGENTS.md), rule-2-my_rules.md (docs/my rules.md)",
      'the diff from the base: diff-from-base.patch',
      `the list of files: files-${workflow}.json`,
      ...(round > 1 ? ['the diff from the previous round: diff-from-previous.patch'] : []),
      ...(workflow === 'unit-tests-review' ? ["the tester's new tests: test/a.test.js"] : []),
    ].join('\n');

  /** The skeptic's consult text: a round's findings or round 3's last check, with the keys it answers. */
  const skepticConsult = (channel: string, kind: 'findings' | 'last-check', round: number, keys: string): string =>
    [
      kind === 'findings'
        ? `a round's findings: round ${String(round)}`
        : `round 3's last check: round ${String(round)}`,
      `the round's folder: ${roundFolder(channel, round)}/`,
      "the reviews' answers: findings-code-review.json, findings-unit-tests-review.json",
      `the ids you answer: ${keys}`,
    ].join('\n');

  /** Every round's record but its digests and answer texts: the members who answered, in order, and the rest. */
  const logs = (outcome: Awaited<ReturnType<typeof runRounds>>): unknown[] =>
    outcome.rounds.map((r) => ({
      round: r.round,
      commit: r.commit,
      nonce: r.nonce,
      answered: r.answers.map(([member]) => member),
      settled: r.settled,
      fixes: r.fixes,
      remeasured: r.remeasured,
    }));

  it("round: writes the round's inputs read-only, the profile's copy among them, each file's sha256 recorded", async () => {
    const s = setup();
    const inputs = await writeRoundInputs(s, {
      round: 2,
      measurements: '{"m":1}\n',
      diffs: { nameStatusZ: NAME_STATUS, fromBase: 'base diff\n', fromPrevious: 'previous diff\n' },
      lists: { 'code-review': SOURCES, 'unit-tests-review': TESTS },
    });
    const folder = join(s.channel, 'round-2');
    const files: Record<string, string> = {
      'diff-from-base.patch': 'base diff\n',
      'diff-from-previous.patch': 'previous diff\n',
      'files-code-review.json': '["src/a.js","src/b.js"]\n',
      'files-unit-tests-review.json': '["test/a.test.js"]\n',
      'measurements.json': '{"m":1}\n',
      'profile.json': PROFILE,
      'rule-1-AGENTS.md': 'rule one\n',
      'rule-2-my_rules.md': 'rule two\n',
    };
    expect(inputs.folder).toBe(folder);
    expect(inputs.rules).toEqual([
      ['AGENTS.md', 'rule-1-AGENTS.md'],
      ['docs/my rules.md', 'rule-2-my_rules.md'],
    ]);
    expect(Object.fromEntries(readdirSync(folder).map((n) => [n, readFileSync(join(folder, n), 'utf8')]))).toEqual(
      files,
    );
    expect(readdirSync(folder).map((n) => statSync(join(folder, n)).mode & 0o777)).toEqual(Array(8).fill(0o444));
    expect(inputs.digests).toEqual(new Map(Object.entries(files).map(([n, text]) => [n, sha(text)])));
    expect(inputs.digests.get('profile.json')).toBe(sha(PROFILE));
  });

  it("round: refuses a round whose folder exists, so no round's inputs are written over", async () => {
    const s = setup();
    const content = {
      round: 1,
      measurements: '{}',
      diffs: { nameStatusZ: '', fromBase: '', fromPrevious: null },
      lists: { 'code-review': [], 'unit-tests-review': [] },
    };
    await writeRoundInputs(s, content);
    await expect(writeRoundInputs(s, content)).rejects.toMatchObject({ code: 'EEXIST' });
  });

  it('loop: converges in round 1 when both reviews pass with no finding, consulting no skeptic', async () => {
    const s = setup();
    const { ports: p, calls } = ports({
      'code-reviewer': [answer('code-review', 1)],
      'test-reviewer': [answer('unit-tests-review', 1)],
    });
    const outcome = await runRounds(s, p);
    expect(outcome.result).toEqual({ kind: 'converged', lows: 0 });
    expect(outcome.consults).toBe(2);
    expect(calls.diffs).toEqual([[commitOf(1), null]]);
    expect(calls.consult[0]).toEqual([
      'code-reviewer',
      [
        'workflow: code-review',
        'round: 1',
        `nonce: ${nonceOf(1)}`,
        `commit: ${commitOf(1)}`,
        `the round's folder: ${join(s.channel, 'round-1')}/`,
        'the profile: profile.json',
        'the measurements of record: measurements.json',
        "the base's rule files: rule-1-AGENTS.md (AGENTS.md), rule-2-my_rules.md (docs/my rules.md)",
        'the diff from the base: diff-from-base.patch',
        'the list of files: files-code-review.json',
      ].join('\n'),
    ]);
    expect(calls.consult.map(([m]) => m)).toEqual(['code-reviewer', 'test-reviewer']);
    expect(outcome.rounds.map((r) => [r.round, r.commit, r.nonce, r.fixes, r.settled?.passes])).toEqual([
      [1, commitOf(1), nonceOf(1), [], true],
    ]);
    expect(outcome.rounds[0]?.digests.get('profile.json')).toBe(sha(PROFILE));
  });

  it('round: re-asks a refused findings.json once with the reason, and a second refusal ends the run with round 1 INCOMPLETE', async () => {
    const wrong = findingsJson('code-review', SOURCES, [], { round: 1, nonce: 'f'.repeat(32), commit: commitOf(1) });
    const { ports: p, calls } = ports({ 'code-reviewer': [wrong, wrong] });
    const outcome = await runRounds(setup(), p);
    expect(outcome.result).toEqual({ kind: 'incomplete', round: 1 });
    expect(outcome.consults).toBe(2);
    expect(calls.consult[1]?.[1].split('\n').slice(-2)).toEqual([
      '',
      "Your previous answer was refused: the findings file's nonce is not the round's. Answer again.",
    ]);
    expect(outcome.rounds.map((r) => [r.round, r.answers.length, r.settled])).toEqual([[1, 2, null]]);
  });

  it("round: gives the skeptic every finding of the round, the reviews' accepted answers in the round's folder", async () => {
    const s = setup();
    const code = answer('code-review', 1, [{ id: 'R1-STATIC-001', gate: 'STATIC', severity: 'low', row: 'src/a.js' }]);
    const tests = answer('unit-tests-review', 1, [
      { id: 'R1-MOCKS-001', gate: 'MOCKS', severity: 'low', row: 'test/a.test.js' },
    ]);
    const { ports: p, calls } = ports({
      'code-reviewer': [code],
      'test-reviewer': [tests],
      skeptic: [
        verdicts([
          ['code-review/R1-STATIC-001', 'confirmed'],
          ['unit-tests-review/R1-MOCKS-001', 'refuted'],
        ]),
      ],
    });
    const outcome = await runRounds(s, p);
    expect(outcome.result).toEqual({ kind: 'converged', lows: 1 });
    expect(calls.consult[2]).toEqual([
      'skeptic',
      skepticConsult(s.channel, 'findings', 1, 'code-review/R1-STATIC-001, unit-tests-review/R1-MOCKS-001'),
    ]);
    const folder = join(s.channel, 'round-1');
    expect([
      readFileSync(join(folder, 'findings-code-review.json'), 'utf8'),
      readFileSync(join(folder, 'findings-unit-tests-review.json'), 'utf8'),
    ]).toEqual([code, tests]);
  });

  it('round: one id in both reviews is two findings, each judged by its own verdict', async () => {
    const s = setup();
    const shared = { id: 'R1-RELIABILITY-001', gate: 'RELIABILITY', severity: 'medium' };
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [answer('code-review', 1, [{ ...shared, row: 'src/a.js' }]), answer('code-review', 2)],
        'test-reviewer': [
          answer('unit-tests-review', 1, [{ ...shared, row: 'test/a.test.js' }]),
          answer('unit-tests-review', 2),
        ],
        skeptic: [
          verdicts([
            ['code-review/R1-RELIABILITY-001', 'confirmed'],
            ['unit-tests-review/R1-RELIABILITY-001', 'refuted'],
          ]),
        ],
      },
      [true],
    );
    const outcome = await runRounds(s, p);
    const kept = open('code-review', 'R1-RELIABILITY-001', 'RELIABILITY', 'medium', 'src/a.js');
    expect(calls.consult[2]?.[1]).toBe(
      skepticConsult(s.channel, 'findings', 1, 'code-review/R1-RELIABILITY-001, unit-tests-review/R1-RELIABILITY-001'),
    );
    expect([outcome.rounds[0]?.settled, calls.fix]).toEqual([
      { incomplete: false, passes: false, open: [kept], listed: [] },
      [[{ member: 'coder', file: 'src/a.js', findings: [kept] }, 1]],
    ]);
    expect(outcome.result).toEqual({ kind: 'converged', lows: 0 });
  });

  it("round: re-asks the skeptic once when its verdicts are refused, giving the reason, and settles on the re-ask's", async () => {
    const s = setup();
    const { ports: p, calls } = ports({
      'code-reviewer': [
        answer('code-review', 1, [{ id: 'R1-STATIC-001', gate: 'STATIC', severity: 'low', row: 'src/a.js' }]),
      ],
      'test-reviewer': [answer('unit-tests-review', 1)],
      skeptic: [verdicts([]), verdicts([['code-review/R1-STATIC-001', 'confirmed']])],
    });
    const outcome = await runRounds(s, p);
    expect([outcome.result, outcome.consults, calls.consult.map(([m]) => m)]).toEqual([
      { kind: 'converged', lows: 1 },
      4,
      ['code-reviewer', 'test-reviewer', 'skeptic', 'skeptic'],
    ]);
    expect(calls.consult[3]?.[1]).toBe(
      [
        skepticConsult(s.channel, 'findings', 1, 'code-review/R1-STATIC-001'),
        '',
        'Your previous answer was refused: the verdicts file gives no verdict for "code-review/R1-STATIC-001". Answer again.',
      ].join('\n'),
    );
    expect(logs(outcome)).toEqual([
      {
        round: 1,
        commit: commitOf(1),
        nonce: nonceOf(1),
        answered: ['code-reviewer', 'test-reviewer', 'skeptic', 'skeptic'],
        settled: { incomplete: false, passes: true, open: [], listed: [{ id: 'R1-STATIC-001', severity: 'low' }] },
        fixes: [],
        remeasured: null,
      },
    ]);
  });

  it('round: voids a consult during which an input changed, and the re-ask too while the inputs are not as the round recorded them: round 1 INCOMPLETE', async () => {
    const s = setup();
    const extra = (): string => {
      writeFileSync(join(s.channel, 'round-1', 'extra.txt'), 'planted\n');
      return answer('code-review', 1);
    };
    const { ports: p, calls } = ports({ 'code-reviewer': [extra, answer('code-review', 1)] });
    const outcome = await runRounds(s, p);
    expect([outcome.result, outcome.consults]).toEqual([{ kind: 'incomplete', round: 1 }, 2]);
    expect(calls.consult[1]).toEqual([
      'code-reviewer',
      [
        reviewerConsult(s.channel, 'code-review', 1),
        '',
        'Your previous answer was refused: the round\'s input "extra.txt" was added since the round recorded its inputs. Answer again.',
      ].join('\n'),
    ]);
    expect(logs(outcome)).toEqual([
      {
        round: 1,
        commit: commitOf(1),
        nonce: nonceOf(1),
        answered: ['code-reviewer', 'code-reviewer'],
        settled: null,
        fixes: [],
        remeasured: null,
      },
    ]);
  });

  // A30's diagnostic pass (2026-11-29): a tests-only answer skips R16's failing check, so the test reviewer is told
  // the tester's reason and judges it, as it judges `no new tests` (R18).
  it("round: tells the test reviewer a tests-only answer's reason beside the new tests", async () => {
    const s = { ...setup(), testsOnly: 'the task changes no source' };
    const { ports: p, calls } = ports({
      'code-reviewer': [answer('code-review', 1)],
      'test-reviewer': [answer('unit-tests-review', 1)],
    });
    expect((await runRounds(s, p)).result).toEqual({ kind: 'converged', lows: 0 });
    expect(
      calls.consult
        .find(([m]) => m === 'test-reviewer')?.[1]
        .split('\n')
        .at(-1),
    ).toBe("the tester's new tests: test/a.test.js (tests only: the task changes no source)");
  });

  it("loop: two files' findings get two sessions, highs first; the second, left red, is fix-failed; round 2 carries round 1's commit", async () => {
    const s = setup();
    const r1 = answer('code-review', 1, [
      { id: 'R1-DESIGN-001', gate: 'DESIGN', severity: 'medium', row: 'src/a.js' },
      { id: 'R1-SECURITY-001', gate: 'SECURITY', severity: 'high', row: 'src/b.js' },
    ]);
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [r1, answer('code-review', 2)],
        'test-reviewer': [answer('unit-tests-review', 1), answer('unit-tests-review', 2)],
        skeptic: [
          verdicts([
            ['code-review/R1-DESIGN-001', 'confirmed'],
            ['code-review/R1-SECURITY-001', 'confirmed'],
          ]),
        ],
      },
      [true, false],
    );
    const outcome = await runRounds(s, p);
    const security = open('code-review', 'R1-SECURITY-001', 'SECURITY', 'high', 'src/b.js');
    const design = open('code-review', 'R1-DESIGN-001', 'DESIGN', 'medium', 'src/a.js');
    expect(calls.fix).toEqual([
      [{ member: 'coder', file: 'src/b.js', findings: [security] }, 1],
      [{ member: 'coder', file: 'src/a.js', findings: [design] }, 1],
    ]);
    expect([calls.measure, calls.nonce]).toEqual([[1, 2], 2]);
    expect(calls.diffs).toEqual([
      [commitOf(1), null],
      [commitOf(2), commitOf(1)],
    ]);
    expect(calls.consult.slice(3)).toEqual([
      ['code-reviewer', reviewerConsult(s.channel, 'code-review', 2)],
      ['test-reviewer', reviewerConsult(s.channel, 'unit-tests-review', 2)],
    ]);
    // Round 2's review of both files reports nothing: the fixed high and the fix-failed medium both close.
    expect(outcome.result).toEqual({ kind: 'converged', lows: 0 });
    expect(logs(outcome)).toEqual([
      {
        round: 1,
        commit: commitOf(1),
        nonce: nonceOf(1),
        answered: ['code-reviewer', 'test-reviewer', 'skeptic'],
        settled: { incomplete: false, passes: false, open: [design, security], listed: [] },
        fixes: [true, false],
        remeasured: null,
      },
      {
        round: 2,
        commit: commitOf(2),
        nonce: nonceOf(2),
        answered: ['code-reviewer', 'test-reviewer'],
        settled: { incomplete: false, passes: true, open: [], listed: [] },
        fixes: [],
        remeasured: null,
      },
    ]);
  });

  it('loop: three failing rounds end at round 3, with no fourth; a high the last check calls not fixed stays open, and the run is not accepted', async () => {
    const s = setup();
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [highAt(1), highAt(2), highAt(3)],
        'test-reviewer': [1, 2, 3].map((r) => answer('unit-tests-review', r)),
        skeptic: [
          confirmedAt(1),
          confirmedAt(2),
          confirmedAt(3),
          verdicts([['code-review/R3-STATIC-001', 'not fixed']]),
        ],
      },
      [true, true, true],
    );
    const outcome = await runRounds(s, p);
    expect(outcome.result).toEqual({ kind: 'highs-open', highs: 1 });
    expect([calls.measure, calls.nonce]).toEqual([[1, 2, 3], 3]);
    expect(calls.diffs).toEqual([
      [commitOf(1), null],
      [commitOf(2), commitOf(1)],
      [commitOf(3), commitOf(2)],
    ]);
    expect(calls.consult.at(-1)).toEqual([
      'skeptic',
      skepticConsult(s.channel, 'last-check', 3, 'code-review/R3-STATIC-001'),
    ]);
    expect(outcome.consults).toBe(10);
    expect(outcome.rounds.map((r) => r.round)).toEqual([1, 2, 3]);
  });

  it("loop: round 3's high the last check calls fixed closes, and the run ends capped with the open medium and the listed low", async () => {
    const s = setup();
    const r3 = answer('code-review', 3, [
      { id: 'R3-STATIC-001', gate: 'STATIC', severity: 'high', row: 'src/a.js' },
      { id: 'R3-DESIGN-001', gate: 'DESIGN', severity: 'medium', row: 'src/b.js' },
      { id: 'R3-DOCS-001', gate: 'DOCS', severity: 'low', row: 'src/b.js' },
    ]);
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [mediumAt(1), mediumAt(2), r3],
        'test-reviewer': [1, 2, 3].map((r) => answer('unit-tests-review', r)),
        skeptic: [
          verdicts([['code-review/R1-DESIGN-001', 'confirmed']]),
          verdicts([['code-review/R2-DESIGN-001', 'confirmed']]),
          verdicts([
            ['code-review/R3-STATIC-001', 'confirmed'],
            ['code-review/R3-DESIGN-001', 'confirmed'],
            ['code-review/R3-DOCS-001', 'confirmed'],
          ]),
          verdicts([['code-review/R3-STATIC-001', 'fixed']]),
        ],
      },
      [true, true, true, false],
    );
    const outcome = await runRounds(s, p);
    const design = (round: number): Open =>
      open('code-review', `R${String(round)}-DESIGN-001`, 'DESIGN', 'medium', 'src/b.js');
    const statics = open('code-review', 'R3-STATIC-001', 'STATIC', 'high', 'src/a.js');
    expect([outcome.result, outcome.consults, calls.measure, calls.nonce]).toEqual([
      { kind: 'capped', mediums: 1, lows: 1 },
      10,
      [1, 2, 3],
      3,
    ]);
    expect(calls.fix).toEqual([
      [{ member: 'coder', file: 'src/b.js', findings: [design(1)] }, 1],
      [{ member: 'coder', file: 'src/b.js', findings: [design(2)] }, 2],
      [{ member: 'coder', file: 'src/a.js', findings: [statics] }, 3],
      [{ member: 'coder', file: 'src/b.js', findings: [design(3)] }, 3],
    ]);
    expect(calls.consult.at(-1)).toEqual([
      'skeptic',
      skepticConsult(s.channel, 'last-check', 3, 'code-review/R3-STATIC-001'),
    ]);
    const reviewed = ['code-reviewer', 'test-reviewer', 'skeptic'];
    expect(logs(outcome)).toEqual([
      {
        round: 1,
        commit: commitOf(1),
        nonce: nonceOf(1),
        answered: reviewed,
        settled: { incomplete: false, passes: false, open: [design(1)], listed: [] },
        fixes: [true],
        remeasured: null,
      },
      {
        round: 2,
        commit: commitOf(2),
        nonce: nonceOf(2),
        answered: reviewed,
        settled: { incomplete: false, passes: false, open: [design(2)], listed: [] },
        fixes: [true],
        remeasured: null,
      },
      {
        round: 3,
        commit: commitOf(3),
        nonce: nonceOf(3),
        answered: [...reviewed, 'skeptic'],
        settled: {
          incomplete: false,
          passes: false,
          open: [statics, design(3)],
          listed: [{ id: 'R3-DOCS-001', severity: 'low' }],
        },
        fixes: [true, false],
        remeasured: null,
      },
    ]);
  });

  // A30 unit 4 (2026-11-29): round 3 at round 2's commit, its delta empty, opened an unmarked high on unchanged code.
  it("loop: a round at the previous round's commit lists its reviews' unmarked high, and the run converges with it among the lows", async () => {
    const s = setup();
    const sameAsRound2 = (round: number): string => commitOf(Math.min(round, 2));
    const r3 = findingsJson(
      'code-review',
      SOURCES,
      [{ id: 'R3-DESIGN-001', gate: 'DESIGN', severity: 'high', row: 'src/a.js' }],
      { round: 3, nonce: nonceOf(3), commit: commitOf(2) },
    );
    const t3 = findingsJson('unit-tests-review', TESTS, [], { round: 3, nonce: nonceOf(3), commit: commitOf(2) });
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [mediumAt(1), mediumAt(2), r3],
        'test-reviewer': [answer('unit-tests-review', 1), answer('unit-tests-review', 2), t3],
        skeptic: [
          verdicts([['code-review/R1-DESIGN-001', 'confirmed']]),
          verdicts([['code-review/R2-DESIGN-001', 'confirmed']]),
          verdicts([['code-review/R3-DESIGN-001', 'confirmed']]),
        ],
      },
      [true, true],
      () => [],
      sameAsRound2,
    );
    const outcome = await runRounds(s, p);
    expect(calls.diffs).toEqual([
      [commitOf(1), null],
      [commitOf(2), commitOf(1)],
      [commitOf(2), commitOf(2)],
    ]);
    expect(outcome.rounds[2]?.settled).toEqual({
      incomplete: false,
      passes: true,
      open: [],
      listed: [{ id: 'R3-DESIGN-001', severity: 'high' }],
    });
    expect(outcome.result).toEqual({ kind: 'converged', lows: 1 });
  });

  it('loop: round 3 with no high open asks no last check, and ends capped with its mediums', async () => {
    const s = setup();
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [mediumAt(1), mediumAt(2), mediumAt(3)],
        'test-reviewer': [1, 2, 3].map((r) => answer('unit-tests-review', r)),
        skeptic: [1, 2, 3].map((r) => verdicts([[`code-review/R${String(r)}-DESIGN-001`, 'confirmed']])),
      },
      [true, true, true],
    );
    const outcome = await runRounds(s, p);
    expect([outcome.result, outcome.consults, calls.consult.at(-1)?.[0], calls.fix.length]).toEqual([
      { kind: 'capped', mediums: 1, lows: 0 },
      9,
      'skeptic',
      3,
    ]);
    expect(calls.consult.at(-1)?.[1]).toBe(skepticConsult(s.channel, 'findings', 3, 'code-review/R3-DESIGN-001'));
  });

  it("loop: a tests-only run lists its code review's mediums, gives them no fix session, and converges", async () => {
    const s = { ...setup(), testsOnly: 'the task changes no source' };
    const { ports: p, calls } = ports({
      'code-reviewer': [mediumAt(1)],
      'test-reviewer': [answer('unit-tests-review', 1)],
      skeptic: [verdicts([['code-review/R1-DESIGN-001', 'confirmed']])],
    });
    const outcome = await runRounds(s, p);
    expect([outcome.result, calls.fix.length]).toEqual([{ kind: 'converged', lows: 1 }, 0]);
  });

  it('loop: an INCOMPLETE last check ends the run with round 3 incomplete, never capped', async () => {
    const s = setup();
    const wrongWord = verdicts([['code-review/R3-STATIC-001', 'confirmed']]);
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [highAt(1), highAt(2), highAt(3)],
        'test-reviewer': [1, 2, 3].map((r) => answer('unit-tests-review', r)),
        skeptic: [confirmedAt(1), confirmedAt(2), confirmedAt(3), wrongWord, wrongWord],
      },
      [true, true, true],
    );
    const outcome = await runRounds(s, p);
    expect([outcome.result, outcome.consults]).toEqual([{ kind: 'incomplete', round: 3 }, 11]);
    expect(calls.consult.at(-1)?.[1]).toBe(
      [
        skepticConsult(s.channel, 'last-check', 3, 'code-review/R3-STATIC-001'),
        '',
        'Your previous answer was refused: the verdicts file\'s verdict on "code-review/R3-STATIC-001" is "confirmed", not fixed or not fixed. Answer again.',
      ].join('\n'),
    );
    expect(outcome.rounds[2]?.settled).toEqual({
      incomplete: false,
      passes: false,
      open: [open('code-review', 'R3-STATIC-001', 'STATIC', 'high', 'src/a.js')],
      listed: [],
    });
  });

  it("loop: the director's coverage high goes to the tester's session, and the skeptic is not asked about it", async () => {
    const coverage = (round: number): readonly Open[] =>
      round === 1 ? [{ ...open('director', 'R1-COV-D001', 'COVERAGE', 'high', 'src/a.js'), title: 'below' }] : [];
    const { ports: p, calls } = ports(
      {
        'code-reviewer': [answer('code-review', 1), answer('code-review', 2)],
        'test-reviewer': [answer('unit-tests-review', 1), answer('unit-tests-review', 2)],
      },
      [true],
      coverage,
    );
    const outcome = await runRounds(setup(), p);
    expect(calls.fix).toEqual([
      [
        {
          member: 'tester',
          file: 'src/a.js',
          findings: [{ ...open('director', 'R1-COV-D001', 'COVERAGE', 'high', 'src/a.js'), title: 'below' }],
        },
        1,
      ],
    ]);
    expect(calls.consult.map(([m]) => m)).toEqual(['code-reviewer', 'test-reviewer', 'code-reviewer', 'test-reviewer']);
    expect(outcome.result).toEqual({ kind: 'converged', lows: 0 });
  });

  describe("round 3's coverage high, the director's own: never put to the skeptic, closed only by its next measurement (R20)", () => {
    const below = (round: number): Open => ({
      ...open('director', `R${String(round)}-COV-D001`, 'COVERAGE', 'high', 'src/a.js'),
      title: 'below the bar',
    });
    const clean = (): Partial<Record<RoundMember, readonly Scripted[]>> => ({
      'code-reviewer': [1, 2, 3].map((r) => answer('code-review', r)),
      'test-reviewer': [1, 2, 3].map((r) => answer('unit-tests-review', r)),
    });

    it('ends capped when the measurement after round 3 sessions meets the bar', async () => {
      const { ports: p, calls } = ports(clean(), [true, true, true], (round, n) => (n <= 3 ? [below(round)] : []));
      const outcome = await runRounds(setup(), p);
      expect([outcome.result, outcome.consults, calls.measure, calls.nonce]).toEqual([
        { kind: 'capped', mediums: 0, lows: 0 },
        6,
        [1, 2, 3, 3],
        3,
      ]);
      expect(calls.consult.map(([m]) => m)).not.toContain('skeptic');
      expect(outcome.rounds[2]?.remeasured).toEqual({
        commit: commitOf(3),
        measurements: '{"round":3}\n',
        coverage: [],
      });
    });

    it('ends with the high open, not accepted, when that measurement still finds the file below the bar', async () => {
      const { ports: p, calls } = ports(clean(), [true, true, true], (round) => [below(round)]);
      const outcome = await runRounds(setup(), p);
      expect([outcome.result, outcome.consults, calls.measure]).toEqual([
        { kind: 'highs-open', highs: 1 },
        6,
        [1, 2, 3, 3],
      ]);
      expect(calls.consult.map(([m]) => m)).not.toContain('skeptic');
      expect(outcome.rounds[2]?.remeasured).toEqual({
        commit: commitOf(3),
        measurements: '{"round":3}\n',
        coverage: [below(3)],
      });
    });

    it("puts the review's high alone to the last check, beside the director's", async () => {
      const scripts = clean();
      const s = setup();
      const { ports: p, calls } = ports(
        {
          ...scripts,
          'code-reviewer': [
            answer('code-review', 1),
            answer('code-review', 2),
            answer('code-review', 3, [{ id: 'R3-STATIC-001', gate: 'STATIC', severity: 'high', row: 'src/b.js' }]),
          ],
          skeptic: [
            verdicts([['code-review/R3-STATIC-001', 'confirmed']]),
            verdicts([['code-review/R3-STATIC-001', 'fixed']]),
          ],
        },
        [true, true, true, true],
        (round, n) => (n <= 3 ? [below(round)] : []),
      );
      const outcome = await runRounds(s, p);
      expect([outcome.result, calls.consult.at(-1)]).toEqual([
        { kind: 'capped', mediums: 0, lows: 0 },
        ['skeptic', skepticConsult(s.channel, 'last-check', 3, 'code-review/R3-STATIC-001')],
      ]);
    });
  });

  it("loop: a port's end — a member's BLOCKED in a consult, or in a fix session — ends the run with its result, the round recorded", async () => {
    const blocked: RunResult = { kind: 'blocked', member: 'code-reviewer', reason: 'cannot read' };
    const first = ports({ 'code-reviewer': [{ end: blocked }] });
    const ended = await runRounds(setup(), first.ports);
    expect([ended.result, ended.consults, ended.rounds.map((r) => [r.round, r.settled])]).toEqual([
      blocked,
      1,
      [[1, null]],
    ]);
    const coder: RunResult = { kind: 'blocked', member: 'coder', reason: 'stuck' };
    const second = ports(
      {
        'code-reviewer': [
          answer('code-review', 1, [{ id: 'R1-STATIC-001', gate: 'STATIC', severity: 'high', row: 'src/a.js' }]),
        ],
        'test-reviewer': [answer('unit-tests-review', 1)],
        skeptic: [verdicts([['code-review/R1-STATIC-001', 'confirmed']])],
      },
      [{ end: coder }],
    );
    const fixEnded = await runRounds(setup(), second.ports);
    expect([fixEnded.result, fixEnded.rounds.map((r) => [r.round, r.settled?.open.length])]).toEqual([coder, [[1, 1]]]);
  });
});

// A20's coverage cases through the director's loop (R20, the owner's coding-team-node-coverage (a)): each of the three
// formats' own output, from the coverage command of record, at the bar and just below it, with the repository's own
// thresholds and with none (95 % of lines, 75 % of branches), and output no format reads, run through runDirector's
// rounds to the result. A file below the bar is a high naming it that no fix lifts, so round 3 ends with it open;
// output that does not parse is a medium no session is given, so the run is capped with it.
describe('the coverage bar through the loop (loop; R20, A20)', () => {
  /** src/a.js at `line` % of 20 lines and `branch` % of 4 branches, as `format` prints it; the only source file. */
  function output(format: string, line: number, branch: number): string {
    const hit = Math.round((line / 100) * 20);
    const taken = Math.round((branch / 100) * 4);
    if (format === 'lcov')
      return `TN:\nSF:/repo/src/a.js\nBRF:4\nBRH:${String(taken)}\nLH:${String(hit)}\nLF:20\nend_of_record\n`;
    if (format === 'cobertura') {
      const hits = (i: number): string => (i < hit ? '1' : '0');
      const lines = Array.from({ length: 20 }, (_, i) =>
        i === 0
          ? `<line number="1" hits="1" branch="true" condition-coverage="${String(branch)}% (${String(taken)}/4)"/>`
          : `<line number="${String(i + 1)}" hits="${hits(i)}"/>`,
      ).join('');
      return `<?xml version="1.0" ?>\n<coverage version="1"><sources><source>/repo</source></sources><packages><package name="src"><classes><class name="a" filename="src/a.js"><lines>${lines}</lines></class></classes></package></packages></coverage>\n`;
    }
    const pct = (n: number): string => n.toFixed(2).padStart(6);
    return [
      'ok 1 - sum',
      '# start of coverage report',
      '# ---------------------------------------------',
      '# file   | line % | branch % | funcs % | uncovered lines',
      '# ---------------------------------------------',
      '# src    |        |          |         |',
      `#  a.js  | ${pct(line)} |   ${pct(branch)} |  100.00 |`,
      '# ---------------------------------------------',
      `# all files | ${pct(line)} |   ${pct(branch)} |  100.00 |`,
      '# ---------------------------------------------',
      '# end of coverage report',
      '',
    ].join('\n');
  }

  const keyed = (text: string, key: string): string =>
    text
      .split('\n')
      .find((l) => l.startsWith(`${key}: `))
      ?.slice(key.length + 2) ?? '';

  /** One run of the director on a repository whose coverage command prints `printed` at every run. */
  async function run(coverage: Record<string, unknown>, printed: string) {
    const written = new Map<string, string>();
    let commits = 0;
    let copies = 0;
    const files = new Map<string, string>();
    const profile = {
      languages: ['javascript'],
      sourceDirs: ['src'],
      testDirs: ['test'],
      rules: [],
      frozen: ['package.json'],
      commands: {
        test: { argv: ['npm', 'test'], timeoutMs: 300_000, evidence: { path: 'package.json', line: 3 } },
        install: null,
        lint: null,
        typecheck: null,
        coverage: {
          argv: ['npm', 'run', 'coverage'],
          timeoutMs: 300_000,
          evidence: { path: 'package.json', line: 4 },
          ...coverage,
        },
      },
    };
    const file = (member: string, text: string) => {
      copies += 1;
      const copy = `/director/record/answers/${member}-${String(copies)}.json`;
      files.set(copy, text);
      return { kind: 'file' as const, form: 'X', copy, sha256: 's' };
    };
    let testRuns = 0;
    const ports: DirectorPorts = {
      progress: () => Promise.resolve(),
      sizeAllowance: () => Promise.resolve(true),
      copyIn: () => Promise.resolve({ ok: true, base: 'b'.repeat(40), branch: 'main' }),
      clone: () => Promise.resolve(),
      ask: (member, text) => {
        if (member === 'analyst') return Promise.resolve(file(member, JSON.stringify(profile)));
        if (member === 'tester') return Promise.resolve(file(member, '[]'));
        if (member === 'coder') return Promise.resolve({ kind: 'done' as const });
        if (member === 'code-reviewer' || member === 'test-reviewer') {
          const workflow = keyed(text, 'workflow') as Workflow;
          return Promise.resolve(
            file(
              member,
              findingsJson(workflow, workflow === 'code-review' ? ['src/a.js'] : [], [], {
                round: Number(keyed(text, 'round')),
                nonce: keyed(text, 'nonce'),
                commit: keyed(text, 'commit'),
              }),
            ),
          );
        }
        throw new Error(`the ${member} was asked: ${text}`);
      },
      read: (copy) => Promise.resolve(files.get(copy) ?? ''),
      evidence: () => '"test": "npm test", "coverage": "npm run coverage"',
      ruleFile: () => Promise.resolve(undefined),
      install: () => Promise.reject(new Error('no install')),
      installed: () => Promise.reject(new Error('no install')),
      snapshot: () => Promise.resolve(NO_SNAPSHOT),
      command: (command) => {
        if (command.key === 'test') testRuns += 1;
        return Promise.resolve({
          key: command.key,
          exit: 0,
          signal: null,
          boundHit: false,
          failed: false,
          overSize: false,
          output: command.key === 'coverage' ? printed : 'ok',
        });
      },
      session: () => {
        commits += 1;
        return Promise.resolve({
          kind: 'committed' as const,
          commit: `c${String(commits)}`,
          changed: ['test/a.test.js'],
        });
      },
      restore: () => Promise.resolve(),
      voided: () => {
        throw new Error('no consult is voided in this run');
      },
      head: () => Promise.resolve(commits === 0 ? 'b'.repeat(40) : `c${String(commits)}`),
      // The run changed src/a.js since the base.
      diffs: (_commit, previous) =>
        Promise.resolve({
          nameStatusZ: 'M\0src/a.js\0',
          fromBase: 'diff',
          fromPrevious: previous === null ? null : '',
        }),
      nonce: () => '0'.repeat(32),
      channel: mkdtempSync(join(tmpdir(), 'ct-coverage-')),
      write: (name, text) => {
        written.set(name, text);
        return Promise.resolve();
      },
      keepRound: (round, log) => {
        written.set(`rounds/${String(round)}/log.json`, log);
        return Promise.resolve();
      },
      bundle: () => Promise.resolve(commits > 0),
      commits: () => Promise.resolve([]),
      pack: () => Promise.resolve(),
      copyOut: () => Promise.resolve({ ok: true, outcome: { kind: 'nothing-to-deliver' }, record: '/runs/r/record' }),
      reply: () => Promise.resolve(),
    };
    await runDirector('Make sum([]) return 0.', ports);
    return { result: written.get('result.txt'), round1: written.get('rounds/1/log.json') ?? '', testRuns };
  }

  const OWN = { lineBar: 80, branchBar: 50 };
  const DEFAULT = { lineBar: null, branchBar: null };

  it.each(['lcov', 'cobertura', 'node-test'])(
    '%s output at the bar adds no finding and converges, with the repository’s own thresholds and with none',
    async (format) => {
      expect((await run({ format, ...DEFAULT }, output(format, 95, 75))).result).toBe('accepted: converged\n');
      expect((await run({ format, ...OWN }, output(format, 80, 50))).result).toBe('accepted: converged\n');
    },
  );

  it.each(['lcov', 'cobertura', 'node-test'])(
    '%s output below the bar is a high naming the file, open at round 3, with the repository’s own thresholds and with none',
    async (format) => {
      const under = await run({ format, ...DEFAULT }, output(format, 90, 75));
      expect(under.result).toBe('not accepted: 1 highs open at round 3\n');
      expect(under.round1).toContain(
        'src/a.js is below the coverage bar: lines 90 % (bar 95 %), branches 75 % (bar 75 %)',
      );
      // Its own bars: 75 % of lines is below its 80 %; branches at 50 % meet its 50 %.
      const own = await run({ format, ...OWN }, output(format, 75, 50));
      expect(own.result).toBe('not accepted: 1 highs open at round 3\n');
      expect(own.round1).toContain(
        'src/a.js is below the coverage bar: lines 75 % (bar 80 %), branches 50 % (bar 50 %)',
      );
      // The output that met the default bar does not meet a bar of the repository's own above it.
      const higher = await run({ format, lineBar: 100, branchBar: 75 }, output(format, 95, 75));
      expect(higher.round1).toContain(
        'src/a.js is below the coverage bar: lines 95 % (bar 100 %), branches 75 % (bar 75 %)',
      );
    },
  );

  it("reads a format it does not know as a medium 'coverage not measurable', which no session is given", async () => {
    const unknown = await run({ format: 'jacoco', ...DEFAULT }, output('lcov', 100, 100));
    expect(unknown.round1).toContain(
      'coverage not measurable: the profile names coverage format \\"jacoco\\", not lcov, cobertura or node-test',
    );
    expect(unknown.result).toBe('accepted: capped at round 3 with 1 mediums and 0 lows listed\n');
  });
});
