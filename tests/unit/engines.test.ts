// An engine file (docs/plans/archive/model-builds.md R1, R3, R4, R6): parseEngine over the two fixture engines of
// tests/fixtures/engines/ — an upstream release and a diff review — and each refusal naming the file and the key;
// the analysis prompt's nine headings; the harness's own engines/, read from the root alone whatever the environment
// says; and every run-time parser refusing a key or option named `engine`.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AgentRequestInvalid, parseChatRequest } from '../../src/daemon/agents/index.js';
import {
  ANALYSIS_HEADINGS,
  DefinitionError,
  Definitions,
  parseEngine,
  parseRecipe,
  parseTeam,
  TeamDefinitionError,
  type Engine,
} from '../../src/daemon/definitions/index.js';
import { loadCheckedPackRoots, loadPackRoots, packReader, withoutRefused } from '../../src/daemon/definitions/packs.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { parseConversationArgs } from '../../src/cli/commands.js';
import { ManifestInvalid, parseModuleManifest } from '../../src/shared/modules.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FIXTURE_RECIPE } from '../helpers/daemon-fakes.js';
import { staleEngines } from '../../tools/engines/verify-lib.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const FIXTURES = join(REPO_ROOT, 'tests', 'fixtures', 'engines');

/** A tree file by its path from the root, read from the fixtures (`engines/x` is `tests/fixtures/engines/x`). */
function fixtureFile(path: string): string | undefined {
  if (!path.startsWith('engines/')) return undefined;
  try {
    return readFileSync(join(FIXTURES, path.slice('engines/'.length)), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** The fixtures' reader, with some paths answered otherwise: a text, or undefined for a file that is not there. */
function reader(over: Readonly<Record<string, string | undefined>> = {}): (path: string) => string | undefined {
  return (path) => (Object.hasOwn(over, path) ? over[path] : fixtureFile(path));
}

type Raw = Record<string, unknown> & { analysis: Record<string, unknown>; license: Record<string, unknown> };

/** A fixture engine file's contents, fresh. */
function raw(id: 'fixture-release' | 'fixture-review'): Raw {
  return JSON.parse(readFileSync(join(FIXTURES, `${id}.json`), 'utf8')) as Raw;
}

const RELEASE_FILE = 'engines/fixture-release.json';
const REVIEW_FILE = 'engines/fixture-review.json';
const RELEASE_RECORD = 'engines/analyses/fixture-release.md';
const REVIEW_RECORD = 'engines/analyses/fixture-review.md';

/** What parseEngine threw for `contents`, as the fixture `file` with the reader given. */
function refusal(contents: unknown, file: string, read = reader()): unknown {
  try {
    parseEngine(contents, file, read);
  } catch (error) {
    return error;
  }
  throw new Error('expected parseEngine to refuse, and it accepted');
}

/** `error` is exactly a DefinitionError with this message. */
function expectRefused(error: unknown, message: string): void {
  expect(error).toBeInstanceOf(DefinitionError);
  expect((error as Error).constructor).toBe(DefinitionError);
  expect((error as Error).message).toBe(message);
}

const RELEASE_COMMIT = 'b1b770d90d94cad9e9ea5b993bdbc383a522fb28';
const REVIEW_COMMIT = 'b72050d03ae14bb3cb5138ecefab3f3f65157d31';
const LICENSE_SHA = '94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d';
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const PROMPT_SHA = createHash('sha256')
  .update(readFileSync(join(FIXTURES, 'analysis-prompt.md'), 'utf8'))
  .digest('hex');

describe('parseEngine: the schema (R1, A1)', () => {
  it('parses the two fixture engines, every field as written', () => {
    expect(parseEngine(raw('fixture-release'), RELEASE_FILE, reader())).toEqual({
      id: 'fixture-release',
      repo: 'ggml-org/llama.cpp',
      ref: 'refs/tags/v1.0.0',
      commit: RELEASE_COMMIT,
      cmake: ['-DGGML_METAL=ON', '-DGGML_NATIVE=ON'],
      license: {
        id: 'MIT',
        source: `https://github.com/ggml-org/llama.cpp/blob/${RELEASE_COMMIT}/LICENSE`,
        sha256: LICENSE_SHA,
        verified: '2026-11-25',
      },
      analysis: {
        basis: 'upstream-release',
        tag: 'v1.0.0',
        tagObject: 'a6d1a74dbebce3a16f4f2ceddbf38c21a08d8674',
        verified: '2026-11-25',
        record: RELEASE_RECORD,
      },
    } satisfies Engine);
    expect(parseEngine(raw('fixture-review'), REVIEW_FILE, reader())).toEqual({
      id: 'fixture-review',
      repo: 'someone/llama.cpp',
      ref: 'refs/pull/30817/head',
      commit: REVIEW_COMMIT,
      cmake: ['-DGGML_METAL=ON'],
      tools: ['quantize', 'convert'],
      license: {
        id: 'MIT',
        source: `https://github.com/someone/llama.cpp/blob/${REVIEW_COMMIT}/LICENSE`,
        sha256: LICENSE_SHA,
        verified: '2026-11-25',
      },
      analysis: {
        basis: 'diff-review',
        base: { tag: 'v0.7.0', commit: '620d2225cc436ab0b001e3200e590e3b286ef9ab' },
        diffSha256: 'd'.repeat(64),
        files: 3,
        record: REVIEW_RECORD,
        reviewed: '2026-11-25',
        verified: '2026-11-25',
        reviewer: { model: 'fixture-model', promptSha256: PROMPT_SHA },
        findings: { high: 0, medium: 0, low: 1 },
      },
    } satisfies Engine);
  });

  it.each<[string, (r: Raw) => void, string]>([
    ['an unknown key', (r) => (r['branch'] = 'main'), 'unknown field branch'],
    ['a missing commit', (r) => delete r['commit'], 'missing field commit'],
    [
      'a 39-character commit',
      (r) => (r['commit'] = RELEASE_COMMIT.slice(1)),
      `commit "${RELEASE_COMMIT.slice(1)}" does not match /^[0-9a-f]{40}$/`,
    ],
    [
      'an upper-case commit',
      (r) => (r['commit'] = RELEASE_COMMIT.toUpperCase()),
      `commit "${RELEASE_COMMIT.toUpperCase()}" does not match /^[0-9a-f]{40}$/`,
    ],
    [
      'a ref of v1.0.0',
      (r) => (r['ref'] = 'v1.0.0'),
      'ref "v1.0.0" does not match /^refs\\/(tags\\/[A-Za-z0-9._-]+|pull\\/\\d+\\/head|heads\\/[A-Za-z0-9._/-]+)$/',
    ],
    [
      'a cmake item -DGGML_RPC=ON',
      (r) => (r['cmake'] = ['-DGGML_METAL=ON', '-DGGML_RPC=ON']),
      'cmake[1] "-DGGML_RPC=ON" must be one of -DGGML_METAL, -DGGML_NATIVE, -DGGML_ACCELERATE, -DGGML_BLAS, -DGGML_LTO followed by =ON or =OFF',
    ],
    [
      'a cmake item given twice',
      (r) => (r['cmake'] = ['-DGGML_METAL=ON', '-DGGML_NATIVE=ON', '-DGGML_METAL=OFF']),
      'cmake[2] sets -DGGML_METAL a second time',
    ],
    [
      'a cmake item with no value',
      (r) => (r['cmake'] = ['-DGGML_METAL']),
      'cmake[0] "-DGGML_METAL" must be one of -DGGML_METAL, -DGGML_NATIVE, -DGGML_ACCELERATE, -DGGML_BLAS, -DGGML_LTO followed by =ON or =OFF',
    ],
    [
      'six cmake items',
      (r) => (r['cmake'] = Array.from({ length: 6 }, () => '-DGGML_METAL=ON')),
      'cmake must be a list of at most 5 items',
    ],
    [
      'a license.source at another commit',
      (r) => (r.license['source'] = `https://github.com/ggml-org/llama.cpp/blob/${REVIEW_COMMIT}/LICENSE`),
      `license.source "https://github.com/ggml-org/llama.cpp/blob/${REVIEW_COMMIT}/LICENSE" is not https://github.com/ggml-org/llama.cpp/blob/${RELEASE_COMMIT}/LICENSE, the LICENSE at the engine's commit`,
    ],
    [
      'a license.sha256 that is no sha256',
      (r) => (r.license['sha256'] = 'abc'),
      'license.sha256 "abc" does not match /^[0-9a-f]{64}$/',
    ],
    [
      'an id that is not the file name',
      (r) => (r['id'] = 'other'),
      'id "other" does not match its file name "fixture-release"',
    ],
    [
      'an id outside its pattern',
      (r) => (r['id'] = 'Llama'),
      'id "Llama" does not match /^[a-z0-9][a-z0-9._-]{0,63}$/',
    ],
    [
      'a repo that is no owner/name',
      (r) => (r['repo'] = 'llama.cpp'),
      'repo "llama.cpp" does not match /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\\/[A-Za-z0-9._-]{1,100}$/',
    ],
  ])('refuses %s, naming the file and the key', (_, change, problem) => {
    const r = raw('fixture-release');
    change(r);
    expectRefused(refusal(r, RELEASE_FILE), `${RELEASE_FILE}: ${problem}`);
  });
});

describe('parseEngine: tools (R1, R26, A28 in part)', () => {
  it('parses quantize and convert, either alone, and no tools at all', () => {
    for (const tools of [['quantize', 'convert'], ['quantize'], ['convert']]) {
      const r = raw('fixture-review');
      r['tools'] = tools;
      const record = fixtureFile(REVIEW_RECORD)?.replace('tools: quantize,convert', `tools: ${tools.join(',')}`);
      expect(parseEngine(r, REVIEW_FILE, reader({ [REVIEW_RECORD]: record })).tools).toEqual(tools);
    }
    expect('tools' in parseEngine(raw('fixture-release'), RELEASE_FILE, reader())).toBe(false);
  });

  it.each([[['quantize', 'quantize']], [['bench']], [[]], ['quantize']])('refuses tools %j, naming tools', (tools) => {
    const r = raw('fixture-review');
    r['tools'] = tools;
    expectRefused(
      refusal(r, REVIEW_FILE),
      `${REVIEW_FILE}: tools must list one or both of quantize and convert, neither twice`,
    );
  });
});

describe('parseEngine: the analysis (R4, A4)', () => {
  it.each<[string, 'fixture-release' | 'fixture-review', (r: Raw) => void, string]>([
    ['no analysis', 'fixture-release', (r) => Reflect.deleteProperty(r, 'analysis'), 'missing field analysis'],
    [
      'a basis that is neither kind',
      'fixture-release',
      (r) => (r.analysis['basis'] = 'trusted'),
      'analysis.basis must be "upstream-release" or "diff-review"',
    ],
    [
      'upstream-release on a repository other than ggml-org/llama.cpp',
      'fixture-release',
      (r) => {
        r['repo'] = 'someone/llama.cpp';
        r.license['source'] = `https://github.com/someone/llama.cpp/blob/${RELEASE_COMMIT}/LICENSE`;
      },
      'analysis.basis upstream-release needs repo ggml-org/llama.cpp, and the repo is someone/llama.cpp; any other repository can only be diff-review',
    ],
    [
      'upstream-release whose ref is refs/pull/30817/head',
      'fixture-release',
      (r) => (r['ref'] = 'refs/pull/30817/head'),
      'ref "refs/pull/30817/head" is not refs/tags/v1.0.0, the analysis.tag; an upstream-release is a release tag, anything else can only be diff-review',
    ],
    [
      'upstream-release whose ref names another tag than analysis.tag',
      'fixture-release',
      (r) => (r['ref'] = 'refs/tags/v0.7.0'),
      'ref "refs/tags/v0.7.0" is not refs/tags/v1.0.0, the analysis.tag; an upstream-release is a release tag, anything else can only be diff-review',
    ],
    [
      'an unknown analysis key',
      'fixture-release',
      (r) => (r.analysis['reviewer'] = {}),
      'unknown field analysis.reviewer',
    ],
    [
      'diff-review with medium: 1',
      'fixture-review',
      (r) => (r.analysis['findings'] = { high: 0, medium: 1, low: 0 }),
      'analysis.findings: 1 medium and 0 accepted by the owner in analysis.accepted; an engine is built only when the owner has accepted every medium by name (R4)',
    ],
    [
      'diff-review with high: 1',
      'fixture-review',
      (r) => (r.analysis['findings'] = { high: 1, medium: 0, low: 0 }),
      'analysis.findings: 1 high; an engine is built only with none (R4)',
    ],
    [
      'a record path that is not engines/analyses/<id>.md',
      'fixture-release',
      (r) => (r.analysis['record'] = 'engines/analyses/other.md'),
      'analysis.record "engines/analyses/other.md" is not engines/analyses/fixture-release.md',
    ],
    [
      "a reviewer.promptSha256 that is not the prompt file's",
      'fixture-review',
      (r) => (r.analysis['reviewer'] = { model: 'fixture-model', promptSha256: 'a'.repeat(64) }),
      `analysis.reviewer.promptSha256 ${'a'.repeat(64)} is not the sha256 of engines/analysis-prompt.md, ${PROMPT_SHA}`,
    ],
    [
      'a files count that is not a whole number',
      'fixture-review',
      (r) => (r.analysis['files'] = 2.5),
      'analysis.files must be a whole number',
    ],
  ])('refuses %s, naming the field', (_, id, change, problem) => {
    const r = raw(id);
    change(r);
    const file = id === 'fixture-release' ? RELEASE_FILE : REVIEW_FILE;
    expectRefused(refusal(r, file), `${file}: ${problem}`);
  });

  /** The fixture record of `record` with `from` replaced by `to`, as the reader answers it. */
  const edited = (record: string, from: string, to: string) =>
    reader({ [record]: fixtureFile(record)?.replace(from, to) });

  it.each<[string, 'fixture-release' | 'fixture-review', (path: string) => string | undefined, string]>([
    [
      'a record that does not exist',
      'fixture-release',
      reader({ [RELEASE_RECORD]: undefined }),
      `analysis.record ${RELEASE_RECORD} does not exist`,
    ],
    [
      'a record whose header names another commit',
      'fixture-release',
      edited(RELEASE_RECORD, `commit: ${RELEASE_COMMIT}`, `commit: ${REVIEW_COMMIT}`),
      `commit: analysis.record ${RELEASE_RECORD}'s header names commit ${REVIEW_COMMIT}, and the engine ${RELEASE_COMMIT}`,
    ],
    [
      'a record whose header names another tagObject',
      'fixture-release',
      edited(RELEASE_RECORD, 'tagObject: a6d1', 'tagObject: b6d1'),
      `analysis.tagObject: analysis.record ${RELEASE_RECORD}'s header names tagObject b6d1a74dbebce3a16f4f2ceddbf38c21a08d8674, and the engine a6d1a74dbebce3a16f4f2ceddbf38c21a08d8674`,
    ],
    [
      'a record that does not begin with its header block',
      'fixture-release',
      edited(RELEASE_RECORD, '```\nengine', 'A note.\n```\nengine'),
      `analysis.record ${RELEASE_RECORD} does not begin with its header block`,
    ],
    [
      'a record whose header lacks the diffSha256',
      'fixture-review',
      edited(REVIEW_RECORD, `diffSha256: ${'d'.repeat(64)}\n`, ''),
      `analysis.diffSha256: analysis.record ${REVIEW_RECORD}'s header names no diffSha256`,
    ],
    [
      'a record whose header names other tools',
      'fixture-review',
      edited(REVIEW_RECORD, 'tools: quantize,convert', 'tools: none'),
      `tools: analysis.record ${REVIEW_RECORD}'s header names tools none, and the engine quantize,convert`,
    ],
    [
      'a file table of 2 rows for files: 3',
      'fixture-review',
      edited(REVIEW_RECORD, '| docs/old.md | D | - |\n', ''),
      `analysis.files: analysis.record ${REVIEW_RECORD}'s ## Files table has 2 rows, and analysis.files is 3`,
    ],
    [
      'a record with no ## Files section',
      'fixture-review',
      edited(REVIEW_RECORD, '## Files\n', ''),
      `analysis.files: analysis.record ${REVIEW_RECORD}'s ## Files table has 0 rows, and analysis.files is 3`,
    ],
    [
      'a record missing its seventh heading',
      'fixture-review',
      edited(REVIEW_RECORD, '## Parsing of the model file\n', ''),
      `analysis.record ${REVIEW_RECORD} lacks the prompt's heading 7, "Parsing of the model file", in its place`,
    ],
    [
      'a record with two headings out of order',
      'fixture-review',
      (path) =>
        path === REVIEW_RECORD
          ? fixtureFile(path)
              ?.replace('## Network\n', '## SWAP\n')
              .replace('## Identity\n', '## Network\n')
              .replace('## SWAP\n', '## Identity\n')
          : fixtureFile(path),
      `analysis.record ${REVIEW_RECORD} lacks the prompt's heading 1, "Identity", in its place`,
    ],
    [
      'a record with nothing under a heading',
      'fixture-review',
      edited(REVIEW_RECORD, 'None.\n\n## Parsing', '\n## Parsing'),
      `analysis.record ${REVIEW_RECORD} has no text under the prompt's heading 6, "Binary and generated content"`,
    ],
    [
      'a record holding a heading twice',
      'fixture-review',
      edited(REVIEW_RECORD, '## Findings\n', '## Findings\n\nOnce.\n\n## Findings\n'),
      `analysis.record ${REVIEW_RECORD} holds one of the prompt's headings twice`,
    ],
    [
      'no analysis prompt in the tree',
      'fixture-review',
      reader({ 'engines/analysis-prompt.md': undefined }),
      'analysis.reviewer.promptSha256: engines/analysis-prompt.md does not exist',
    ],
    [
      'an analysis prompt changed since the review',
      'fixture-review',
      reader({ 'engines/analysis-prompt.md': `${fixtureFile('engines/analysis-prompt.md') ?? ''}\nOne more line.\n` }),
      `analysis.reviewer.promptSha256 ${PROMPT_SHA} is not the sha256 of engines/analysis-prompt.md, ${createHash(
        'sha256',
      )
        .update(`${fixtureFile('engines/analysis-prompt.md') ?? ''}\nOne more line.\n`)
        .digest('hex')}`,
    ],
  ])('refuses %s', (_, id, read, problem) => {
    const file = id === 'fixture-release' ? RELEASE_FILE : REVIEW_FILE;
    expectRefused(refusal(raw(id), file, read), `${file}: ${problem}`);
  });

  it('accepts an upstream release whose tag is not annotated: tagObject null, the header naming null', () => {
    const r = raw('fixture-release');
    r.analysis['tagObject'] = null;
    const read = edited(RELEASE_RECORD, 'tagObject: a6d1a74dbebce3a16f4f2ceddbf38c21a08d8674', 'tagObject: null');
    expect(parseEngine(r, RELEASE_FILE, read).analysis).toEqual({
      basis: 'upstream-release',
      tag: 'v1.0.0',
      tagObject: null,
      verified: '2026-11-25',
      record: RELEASE_RECORD,
    });
  });

  it('every committed engine parses', async () => {
    // Each one in engines/ is parsed as the daemon reads it; llama-cpp-1.0.0 is there from step 4, and
    // llama-cpp-deepseek41-draft from the owner's answer to model-builds-engine-b-mirror, its M1 accepted by name
    // in the owner's answer (a) to model-builds-engine-b-m1, 2026-11-28 (the plan's R4 and Answered 20).
    const engines = await new Definitions(REPO_ROOT).engines();
    expect([...engines.keys()].sort(byCodeUnit)).toEqual(['llama-cpp-1.0.0', 'llama-cpp-deepseek41-draft']);
    for (const [id, engine] of engines) expect(engine.id).toBe(id);
    expect(engines.get('llama-cpp-deepseek41-draft')?.analysis).toMatchObject({
      basis: 'diff-review',
      findings: { high: 0, medium: 1, low: 2 },
      accepted: [{ finding: 'M1', decision: 'model-builds-engine-b-m1', date: '2026-11-28' }],
    });
  });
});

describe("parseEngine: a medium the owner accepts by name (R4, the owner's answer to model-builds-engine-b-mirror)", () => {
  const ACCEPTED = { finding: 'M1', decision: 'model-builds-engine-b-mirror', date: '2026-11-27' };
  /** The sentence a record's ## Findings must hold for ACCEPTED. */
  const SAID = 'M1 accepted by the owner, 2026-11-27, record `model-builds-engine-b-mirror`.';
  /** The fixture review with one medium, `accepted` as given. */
  const withMedium = (accepted: unknown, medium = 1): Raw => {
    const r = raw('fixture-review');
    r.analysis['findings'] = { high: 0, medium, low: 1 };
    r.analysis['accepted'] = accepted;
    return r;
  };
  /** The fixture review record with `extra` at the end of its ## Findings, its last section. */
  const saying = (extra: string) => reader({ [REVIEW_RECORD]: `${fixtureFile(REVIEW_RECORD) ?? ''}\n${extra}\n` });

  it('parses a medium the owner accepted, named in the engine and in the record', () => {
    expect(parseEngine(withMedium([ACCEPTED]), REVIEW_FILE, saying(SAID)).analysis).toEqual({
      basis: 'diff-review',
      base: { tag: 'v0.7.0', commit: '620d2225cc436ab0b001e3200e590e3b286ef9ab' },
      diffSha256: 'd'.repeat(64),
      files: 3,
      record: REVIEW_RECORD,
      reviewed: '2026-11-25',
      verified: '2026-11-25',
      reviewer: { model: 'fixture-model', promptSha256: PROMPT_SHA },
      findings: { high: 0, medium: 1, low: 1 },
      accepted: [ACCEPTED],
    });
  });

  it.each<[string, Raw, string]>([
    [
      'a high, though accepted',
      (() => {
        const r = withMedium([ACCEPTED]);
        r.analysis['findings'] = { high: 1, medium: 1, low: 1 };
        return r;
      })(),
      'analysis.findings: 1 high; an engine is built only with none (R4)',
    ],
    [
      'two accepted for one medium',
      withMedium([ACCEPTED, { ...ACCEPTED, finding: 'M2' }]),
      'analysis.findings: 1 medium and 2 accepted by the owner in analysis.accepted; an engine is built only when the owner has accepted every medium by name (R4)',
    ],
    [
      'one accepted for no medium',
      withMedium([ACCEPTED], 0),
      'analysis.findings: 0 medium and 1 accepted by the owner in analysis.accepted; an engine is built only when the owner has accepted every medium by name (R4)',
    ],
    ['accepted that is not a list', withMedium(ACCEPTED), 'analysis.accepted must be a list'],
    [
      'an accepted item with an unknown key',
      withMedium([{ ...ACCEPTED, by: 'owner' }]),
      'unknown field analysis.accepted[0].by',
    ],
    [
      'an accepted finding that is not a medium id',
      withMedium([{ ...ACCEPTED, finding: 'H1' }]),
      'analysis.accepted[0].finding "H1" does not match /^M\\d+$/',
    ],
    [
      'an accepted decision that is not a record id',
      withMedium([{ ...ACCEPTED, decision: 'Model Builds' }]),
      'analysis.accepted[0].decision "Model Builds" does not match /^[a-z0-9][a-z0-9-]{0,99}$/',
    ],
    [
      'an accepted date that is not a date',
      withMedium([{ ...ACCEPTED, date: '27 Nov' }]),
      'analysis.accepted[0].date "27 Nov" does not match /^\\d{4}-\\d{2}-\\d{2}$/',
    ],
    [
      'the same finding accepted twice',
      (() => {
        const r = withMedium([ACCEPTED, ACCEPTED]);
        r.analysis['findings'] = { high: 0, medium: 2, low: 1 };
        return r;
      })(),
      'analysis.accepted[1]: M1 is accepted twice',
    ],
  ])('refuses %s, naming the field', (_, r, problem) => {
    expectRefused(refusal(r, REVIEW_FILE, saying(SAID)), `${REVIEW_FILE}: ${problem}`);
  });

  it("refuses an accepted medium the record's ## Findings does not say was accepted", () => {
    expectRefused(
      refusal(withMedium([ACCEPTED]), REVIEW_FILE),
      `${REVIEW_FILE}: analysis.accepted[0]: analysis.record ${REVIEW_RECORD}'s ## Findings does not say "${SAID}"`,
    );
  });

  it('refuses the sentence when it stands outside ## Findings', () => {
    const read = reader({
      [REVIEW_RECORD]: fixtureFile(REVIEW_RECORD)?.replace('## Network\n', `## Network\n\n${SAID}\n`),
    });
    expectRefused(
      refusal(withMedium([ACCEPTED]), REVIEW_FILE, read),
      `${REVIEW_FILE}: analysis.accepted[0]: analysis.record ${REVIEW_RECORD}'s ## Findings does not say "${SAID}"`,
    );
  });
});

describe('an engine verified within 90 days (R5, A6)', () => {
  /** Each committed engine's id and `analysis.verified`. */
  const committed = async (): Promise<{ id: string; verified: string }[]> =>
    [...(await new Definitions(REPO_ROOT).engines()).values()].map((engine) => ({
      id: engine.id,
      verified: engine.analysis.verified,
    }));
  /** The day `days` after `date`, `YYYY-MM-DD`. */
  const after = (date: string, days: number): string =>
    new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

  it('verified date: every committed engine was verified within 90 days of today', async () => {
    // Run tools/engines/verify.mts <id> --write when this fails: it re-checks the engine against upstream.
    const today = new Date().toISOString().slice(0, 10);
    expect(staleEngines(await committed(), today)).toEqual([]);
  });

  it("verified date: with the clock 91 days after an engine's verified it is named, and at 90 it is not", async () => {
    const engines = await committed();
    for (const engine of engines) {
      expect(staleEngines([engine], after(engine.verified, 90))).toEqual([]);
      expect(staleEngines([engine], after(engine.verified, 91))).toEqual([engine.id]);
    }
    expect(engines.length).toBeGreaterThan(0);
  });
});

describe('the analysis prompt and its records (R6, A7)', () => {
  /** The bold headings of a prompt's numbered list, in order. */
  const promptHeadings = (text: string): string[] =>
    [...text.matchAll(/^\d+\. \*\*(.+?)\*\*/gm)].map((m) => m[1] ?? '');

  it("engines/analysis-prompt.md holds the nine headings, in order, and so does the fixture's prompt", () => {
    expect(promptHeadings(readFileSync(join(REPO_ROOT, 'engines', 'analysis-prompt.md'), 'utf8'))).toEqual([
      ...ANALYSIS_HEADINGS,
    ]);
    expect(promptHeadings(fixtureFile('engines/analysis-prompt.md') ?? '')).toEqual([...ANALYSIS_HEADINGS]);
    expect(ANALYSIS_HEADINGS).toEqual([
      'Identity',
      'Network',
      'Files and processes',
      "The server's surface",
      'The build',
      'Binary and generated content',
      'Parsing of the model file',
      'Code asha never runs',
      'Findings',
    ]);
  });

  it('every diff-review record in engines/analyses/ holds its header block, a file table and the nine headings', async () => {
    // Parsing a diff-review engine checks its record whole (R4); none is committed until step 8e.
    const engines = await new Definitions(REPO_ROOT).engines();
    const reviews = [...engines.values()].filter((e) => e.analysis.basis === 'diff-review');
    for (const engine of reviews) expect(engine.analysis.record).toBe(`engines/analyses/${engine.id}.md`);
  });
});

const tempRoots: string[] = [];
afterEach(async () => {
  for (const dir of tempRoots.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A folder laid out as a root holding the fixture engine `id`, its record and the fixture prompt. */
async function engineRoot(id: 'fixture-release' | 'fixture-review'): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'asha-engines-'));
  tempRoots.push(root);
  await mkdir(join(root, 'engines', 'analyses'), { recursive: true });
  await writeFile(join(root, 'engines', `${id}.json`), JSON.stringify(raw(id)));
  await writeFile(join(root, 'engines', 'analyses', `${id}.md`), fixtureFile(`engines/analyses/${id}.md`) ?? '');
  await writeFile(join(root, 'engines', 'analysis-prompt.md'), fixtureFile('engines/analysis-prompt.md') ?? '');
  return root;
}

/** A TeamPack manifest's contents that parse: one container environment and one command. */
function packManifest(): Record<string, unknown> {
  return {
    id: 'pack_test',
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-10-25' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    files: {
      'team.json': 'a'.repeat(64),
      'python/csg/requirements.lock': 'b'.repeat(64),
      'python/csg/licences.json': 'c'.repeat(64),
    },
    python: [
      {
        id: 'csg',
        mode: 'container',
        python: '3.14',
        lock: 'python/csg/requirements.lock',
        licences: 'python/csg/licences.json',
        limits: { memoryGiB: 4, cpus: 2 },
      },
    ],
    commands: [
      {
        name: 'spec_write',
        description: 'Writes the spec.',
        classes: [],
        timeoutMs: 60_000,
        env: 'csg',
        prefix: ['python', '-I', '/opt/asha/spec.py'],
        arguments: { build: { type: 'path', mode: 'write', description: 'The build folder.' } },
      },
    ],
  };
}

describe('nothing at run time names an engine (R3, A3)', () => {
  it('parseRecipe and parseTeam refuse an engine key, in their unknown-key words', () => {
    expect(() => parseRecipe({ ...FIXTURE_RECIPE, engine: 'llama-cpp-1.0.0' }, 'recipes/greeter.json')).toThrow(
      new DefinitionError('recipes/greeter.json', 'unknown field engine'),
    );
    const team = {
      id: 'crew',
      description: 'A crew.',
      entry: 'lead',
      members: [{ name: 'lead', recipe: 'lead.json' }],
    };
    expect(() => parseTeam({ ...team, engine: 'x' }, 'teams/crew/team.json', 'crew')).toThrow(
      new TeamDefinitionError('teams/crew/team.json', null, 'unknown field engine'),
    );
    expect(() =>
      parseTeam(
        { ...team, members: [{ name: 'lead', recipe: 'lead.json', engine: 'x' }] },
        'teams/crew/team.json',
        'crew',
      ),
    ).toThrow(new TeamDefinitionError('teams/crew/team.json', 'lead', 'unknown field engine'));
  });

  it('the pack manifest refuses an engine key in the manifest, a command, and every argument type', () => {
    expect(parseModuleManifest(packManifest(), 'module.json').id).toBe('pack_test');
    expect(() => parseModuleManifest({ ...packManifest(), engine: 'x' }, 'module.json')).toThrow(
      new ManifestInvalid('pack_test', 'engine', 'unknown field'),
    );
    const withCommand = (change: (command: Record<string, unknown>) => void): Record<string, unknown> => {
      const m = packManifest();
      change((m['commands'] as Record<string, unknown>[])[0] ?? {});
      return m;
    };
    expect(() =>
      parseModuleManifest(
        withCommand((c) => (c['engine'] = 'x')),
        'module.json',
      ),
    ).toThrow(new ManifestInvalid('pack_test', 'commands[0].engine', 'unknown field'));
    const argumentsOfEveryType: Record<string, Record<string, unknown>> = {
      enum: { type: 'enum', values: ['a'], description: 'd' },
      integer: { type: 'integer', minimum: 0, maximum: 1, description: 'd' },
      string: { type: 'string', pattern: '^[a-z]+$', description: 'd' },
      remote: { type: 'remote', pattern: '^[a-z]+$', description: 'd' },
      path: { type: 'path', mode: 'read', description: 'd' },
      paths: { type: 'paths', mode: 'read', min: 1, max: 2, description: 'd' },
    };
    for (const [type, argument] of Object.entries(argumentsOfEveryType)) {
      const accepted = withCommand((c) => (c['arguments'] = { x: argument }));
      expect(() => parseModuleManifest(accepted, 'module.json'), type).not.toThrow();
      const refused = withCommand((c) => (c['arguments'] = { x: { ...argument, engine: 'llama-cpp-1.0.0' } }));
      expect(() => parseModuleManifest(refused, 'module.json'), type).toThrow(
        new ManifestInvalid('pack_test', 'commands[0].arguments.x.engine', 'unknown field'),
      );
    }
  });

  it('parseChatRequest refuses an engine field, in its unknown-field words', () => {
    expect(() =>
      parseChatRequest({ messages: [{ role: 'user', content: 'x' }], maxTokens: 1, engine: 'llama-cpp-1.0.0' }),
    ).toThrow(new AgentRequestInvalid('unknown chat field(s): engine'));
  });

  it('the command line refuses engine= and --engine, in its unrecognized-argument words', () => {
    expect(parseConversationArgs(['engine=llama-cpp-1.0.0', 'message=m'])).toBe(
      'unrecognized argument: engine=llama-cpp-1.0.0',
    );
    expect(parseConversationArgs(['--engine', 'llama-cpp-1.0.0', 'message=m'])).toBe('unrecognized argument: --engine');
  });

  it("a definitions load returns the engines of the root's engines/ alone, whatever ASHA_ENGINES_DIR, LLAMA_ARG_MODEL and ASHA_HOME say", async () => {
    const root = await engineRoot('fixture-release');
    const elsewhere = await engineRoot('fixture-review');
    const names = ['ASHA_ENGINES_DIR', 'LLAMA_ARG_MODEL', 'ASHA_HOME'] as const;
    const before = names.map((n) => process.env[n]);
    process.env['ASHA_ENGINES_DIR'] = join(elsewhere, 'engines');
    process.env['LLAMA_ARG_MODEL'] = join(elsewhere, 'engines', 'fixture-review.json');
    process.env['ASHA_HOME'] = elsewhere;
    try {
      const engines = await new Definitions(root).engines();
      expect([...engines.keys()]).toEqual(['fixture-release']);
      expect(engines.get('fixture-release')).toEqual(
        parseEngine(raw('fixture-release'), join(root, 'engines', 'fixture-release.json'), reader()),
      );
    } finally {
      names.forEach((n, i) => {
        const value = before[i];
        if (value === undefined) Reflect.deleteProperty(process.env, n);
        else process.env[n] = value;
      });
    }
  });

  it('a definitions load reads engines/ once, and refuses a file that does not parse, naming it', async () => {
    const root = await engineRoot('fixture-release');
    const definitions = new Definitions(root);
    const first = await definitions.engines();
    await rm(join(root, 'engines'), { recursive: true });
    expect(await definitions.engines()).toBe(first);
    const broken = await engineRoot('fixture-release');
    await writeFile(
      join(broken, 'engines', 'fixture-release.json'),
      JSON.stringify({ ...raw('fixture-release'), x: 1 }),
    );
    const error = await new Definitions(broken).engines().catch((e: unknown) => e);
    expectRefused(error, `${join(broken, 'engines', 'fixture-release.json')}: unknown field x`);
  });

  it('a root with no engines/ has no engines', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-engines-none-'));
    tempRoots.push(root);
    expect((await new Definitions(root).engines()).size).toBe(0);
  });
});

describe("a pack's own engine, when the pack is loaded (R26, R27, A29)", () => {
  type Pack = Record<string, unknown>;
  /** The pack engine: the fixture release as `tools-1.0.0`, with its quantiser. */
  const PACK_ENGINE = (): Raw => ({
    ...raw('fixture-release'),
    id: 'tools-1.0.0',
    tools: ['quantize'],
    analysis: { ...raw('fixture-release').analysis, record: 'engines/analyses/tools-1.0.0.md' },
  });
  const RECORD = fixtureFile(RELEASE_RECORD) ?? '';

  /** A pack `id` of one host environment and one command, whose engineTool argument names `engine`. */
  function manifest(id: string, engine: string, ships: readonly string[]): Pack {
    const files: Record<string, string> = {
      'team.json': 'a'.repeat(64),
      'python/quant/requirements.lock': 'b'.repeat(64),
      'python/quant/licences.json': 'c'.repeat(64),
      'python/quant/serve.py': 'd'.repeat(64),
      ...Object.fromEntries(
        ships.flatMap((e) => [
          [`engines/${e}.json`, 'e'.repeat(64)],
          [`engines/analyses/${e}.md`, 'f'.repeat(64)],
        ]),
      ),
    };
    return {
      id,
      kind: 'TeamPack',
      version: '0.1.0',
      licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-26' },
      hosts: [],
      secrets: [],
      cost: { model: 'local' },
      files,
      python: [
        {
          id: 'quant',
          mode: 'host',
          python: '3.14',
          lock: 'python/quant/requirements.lock',
          licences: 'python/quant/licences.json',
          memoryGiB: 4,
          serve: { entry: 'python/quant/serve.py' },
        },
      ],
      commands: [
        {
          name: 'quantise',
          description: 'Quantises.',
          classes: [],
          timeoutMs: 60_000,
          env: 'quant',
          prefix: [],
          arguments: {
            input: { type: 'path', mode: 'read', description: 'The model.' },
            quantizer: { type: 'engineTool', engine, tool: 'quantize', description: 'The quantiser.' },
          },
        },
      ],
    };
  }

  /** A root holding the harness's engines/ and the pack `id` in modules/, its engine files as given. */
  async function packRoot(packs: readonly { id: string; manifest: Pack; engines?: Record<string, unknown> }[]) {
    const root = await mkdtemp(join(tmpdir(), 'asha-pack-engines-'));
    tempRoots.push(root);
    await cp(join(REPO_ROOT, 'engines'), join(root, 'engines'), { recursive: true });
    for (const pack of packs) {
      const dir = join(root, 'modules', pack.id);
      await mkdir(join(dir, 'engines', 'analyses'), { recursive: true });
      // Each engine file and its record listed by its own sha256, as an install's manifest lists them.
      const files = { ...(pack.manifest['files'] as Record<string, string>) };
      for (const [id, contents] of Object.entries(pack.engines ?? {})) {
        for (const [path, text] of [
          [`engines/${id}.json`, JSON.stringify(contents)],
          [`engines/analyses/${id}.md`, RECORD],
        ] as const) {
          await writeFile(join(dir, path), text);
          if (path in files) files[path] = sha256(text);
        }
      }
      await writeFile(join(dir, 'module.json'), JSON.stringify({ ...pack.manifest, files }));
    }
    return root;
  }

  const trainer = (engine: Record<string, unknown> = PACK_ENGINE(), id = 'tools-1.0.0') => ({
    id: 'trainer',
    manifest: manifest('trainer', id, [id]),
    engines: { [id]: engine },
  });

  /** A checked load of `root`'s packs: the ids it kept, and the error of each pack it refused, by pack id. */
  async function checkedLoad(root: string): Promise<{ kept: string[]; refused: [unknown, unknown][] }> {
    const logger = new RecordingLogger();
    const load = await loadCheckedPackRoots(root, new Map(), logger);
    const kept = load.packs.map((p) => p.id);
    const refused = logger.entries
      .filter((e) => e.event === 'pack.engine_refused' && e.level === 'error')
      .map((e) => [e.fields['pack'], e.fields['error']] as [unknown, unknown]);
    expect(logger.entries.filter((e) => e.event !== 'pack.engine_refused')).toEqual([]);
    // What the load returns as refused is what it logged, error for error.
    expect([...load.refused]).toStrictEqual(refused);
    return { kept, refused };
  }

  /** The one refusal a checked load of `root` logged, its pack the one given; no pack kept but `kept`. */
  async function refusalOf(root: string, pack: string, kept: readonly string[] = []): Promise<unknown> {
    const load = await checkedLoad(root);
    expect([load.kept, load.refused.map(([p]) => p)]).toEqual([kept, [pack]]);
    return present(load.refused[0], 'the refusal')[1];
  }

  it("pack engine: packReader reads a pack's file, answers undefined for one that is not there, and throws any other error (R1-COVER-003)", async () => {
    const root = await packRoot([trainer()]);
    const read = packReader(join(root, 'modules', 'trainer'));
    expect([read('engines/tools-1.0.0.json'), read('engines/absent.json')]).toEqual([
      JSON.stringify(PACK_ENGINE()),
      undefined,
    ]);
    expect(
      (() => {
        try {
          return read('engines');
        } catch (error) {
          return (error as NodeJS.ErrnoException).code;
        }
      })(),
    ).toBe('EISDIR');
  });

  it('pack engine: an upstream release listing quantize, named by its engineTool argument, loads', async () => {
    const root = await packRoot([trainer()]);
    expect(await checkedLoad(root)).toEqual({ kept: ['trainer'], refused: [] });
  });

  it("pack engine: a pack naming an engine the harness no longer ships fails its own load alone, logged; the others load (R27; the short review's R1-RELIABILITY-001)", async () => {
    const gone = { id: 'gone', manifest: manifest('gone', 'llama-cpp-0.9.0', []) };
    const root = await packRoot([trainer(), gone]);
    const error = await refusalOf(root, 'gone', ['trainer']);
    expectRefused(
      error,
      `${join(root, 'modules', 'gone', 'module.json')}: commands[0].arguments.quantizer.engine: "llama-cpp-0.9.0" is neither an engine of this pack nor one the harness ships (model-builds R27)`,
    );
    // The unchecked read, which the licences' known items use, keeps both: an engine is no licence or notice.
    expect((await loadPackRoots(root, new Map())).map((p) => p.id)).toEqual(['gone', 'trainer']);
  });

  it("pack engine: an engine file or record whose bytes are no longer its manifest's sha256 is refused naming it, as the launch reads it again (R27; the second short review's R1-DESIGN-004)", async () => {
    for (const path of ['engines/tools-1.0.0.json', 'engines/analyses/tools-1.0.0.md']) {
      const root = await packRoot([trainer()]);
      const file = join(root, 'modules', 'trainer', path);
      // Edited after the install: one byte more.
      await writeFile(file, `${readFileSync(file, 'utf8')} `);
      expectRefused(
        await refusalOf(root, 'trainer'),
        `${file}: its sha256 ${sha256(readFileSync(file, 'utf8'))} is not the ${sha256(readFileSync(file, 'utf8').slice(0, -1))} the pack's manifest lists for it (model-builds R27)`,
      );
    }
  });

  it("pack engine: a refused pack's module is left out of the grantable modules, the others kept (the second short review's R1-RELIABILITY-001)", async () => {
    const root = await packRoot([trainer(), { id: 'gone', manifest: manifest('gone', 'llama-cpp-0.9.0', []) }]);
    const { refused } = await loadCheckedPackRoots(root, new Map(), new RecordingLogger());
    const modules = new Map([
      ['gone', 'g'],
      ['trainer', 't'],
      ['fixture_tool', 'f'],
    ]);
    expect([...withoutRefused(modules, refused)]).toEqual([
      ['trainer', 't'],
      ['fixture_tool', 'f'],
    ]);
    // The map given is left as it was: compose rebuilds its sources from it.
    expect([...modules.keys()]).toEqual(['gone', 'trainer', 'fixture_tool']);
  });

  it('pack engine: a diff-review basis, no quantize, or the id of an engine the harness ships is refused naming the file and the rule', async () => {
    const review = { ...raw('fixture-review'), id: 'tools-1.0.0' };
    const noTool: Raw = PACK_ENGINE();
    delete noTool['tools'];
    const harnessId = {
      ...PACK_ENGINE(),
      id: 'llama-cpp-1.0.0',
      analysis: { ...PACK_ENGINE().analysis, record: 'engines/analyses/llama-cpp-1.0.0.md' },
    };
    const cases = [
      [
        trainer(review),
        'tools-1.0.0',
        `analysis.basis must be "upstream-release": a diff-review engine can only be the harness's (model-builds R27)`,
      ],
      [
        trainer(noTool),
        'tools-1.0.0',
        `tools must list "quantize", whose version line checks a pack engine's build (model-builds R27)`,
      ],
      [
        trainer(harnessId, 'llama-cpp-1.0.0'),
        'llama-cpp-1.0.0',
        `id "llama-cpp-1.0.0" is an engine the harness ships; a pack's engine has an id of its own (model-builds R27)`,
      ],
    ] as const;
    const refusals = await Promise.all(cases.map(async ([pack]) => refusalOf(await packRoot([pack]), 'trainer')));
    refusals.forEach((error, i) => {
      const [, id, rule] = present(cases[i], 'the case');
      expect(error).toBeInstanceOf(DefinitionError);
      expect((error as DefinitionError).file).toMatch(
        new RegExp(`/modules/trainer/engines/${id.replaceAll('.', '\\.')}\\.json$`),
      );
      expect((error as DefinitionError).problem).toBe(rule);
    });
  });

  it('pack engine: an engine file no engineTool argument names is refused by the manifest, naming it', async () => {
    const pack = { ...trainer(), manifest: manifest('trainer', 'llama-cpp-1.0.0', ['tools-1.0.0']) };
    // A manifest that does not parse fails the start, as any broken manifest does: it is not the engine check's.
    const error = await loadCheckedPackRoots(await packRoot([pack]), new Map(), new RecordingLogger()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ManifestInvalid);
    expect((error as Error).message).toBe(
      'module trainer: files["engines/tools-1.0.0.json"]: is named by no engineTool argument of this pack (model-builds R27)',
    );
  });

  it("pack engine: an engineTool argument naming another pack's engine, or none at all, is refused naming it", async () => {
    const other = { id: 'other', manifest: manifest('other', 'tools-1.0.0', []) };
    const root = await packRoot([trainer(), other]);
    const error = await refusalOf(root, 'other', ['trainer']);
    expectRefused(
      error,
      `${join(root, 'modules', 'other', 'module.json')}: commands[0].arguments.quantizer.engine: "tools-1.0.0" is neither an engine of this pack nor one the harness ships (model-builds R27)`,
    );
  });

  it("tools: an engineTool argument naming the harness's engine that lists no quantize is refused naming it", async () => {
    const root = await packRoot([{ id: 'trainer', manifest: manifest('trainer', 'llama-cpp-1.0.0', []) }]);
    const error = await refusalOf(root, 'trainer');
    expectRefused(
      error,
      `${join(root, 'modules', 'trainer', 'module.json')}: commands[0].arguments.quantizer.tool: the engine llama-cpp-1.0.0 lists no tool quantize (model-builds R26)`,
    );
  });
});
