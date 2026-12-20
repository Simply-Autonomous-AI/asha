// A public dataset (docs/plans/archive/model-training-team.md R20, R20a; A18): its licence, decided by rule from two members'
// readings (the director's half), and the daemon's stage against a fake dataset host — its repository-id rule
// (Answered 36), its measure check (Answered 30), its file and size refusals before any download, the verification of
// each file against the host's listing, the promotion by one rename and the refusal of a second (Answered 29).

import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { licenceDecision } from '../../images/model-training-director/src/datasets.js';
import {
  type DatasetCaller,
  DatasetStager,
  REPO_RULE,
  SEARCH_TIMEOUT_MS,
  STAGE_MAX_BYTES,
  datasetEntryId,
  repoIdBreaksRule,
} from '../../src/daemon/datasets/index.js';
import { checkDatasets, DefinitionError, parseRecipe } from '../../src/daemon/definitions/index.js';
import { present } from '../../src/shared/assert-present.js';
import { Routes } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { serverHarness, type ServerHarness } from '../helpers/server-harness.js';

const TEXT = 'MIT License\n\nPermission is hereby granted, free of charge, to any person obtaining a copy …';
const CLAUSE = 'Permission is hereby granted, free of charge';
const READ = `LICENCE mit PERMITS evaluation "${CLAUSE}"`;
const ACCEPTED = ['apache-2.0', 'mit', 'cc-by-4.0'];
const PERMISSIVE = ['apache-2.0', 'mit'];

describe('model training: a dataset licence (A18)', () => {
  it('uses a dataset when both readings agree, the clause is in the text and the identifier is listed', () => {
    expect(licenceDecision(READ, 'CONFIRM mit', TEXT, ACCEPTED, 'evaluation-only', PERMISSIVE)).toEqual({
      use: true,
      licence: 'mit',
      clause: CLAUSE,
    });
  });

  it.each([
    [
      'the analyst rejects',
      READ,
      'REJECT the clause is about copies, not use',
      TEXT,
      ACCEPTED,
      'the analyst rejected the reading',
    ],
    [
      'the eval-builder says unclear',
      'LICENCE unclear',
      'CONFIRM mit',
      TEXT,
      ACCEPTED,
      'the eval-builder found the licence unclear',
    ],
    ['the analyst says unclear', READ, 'LICENCE unclear', TEXT, ACCEPTED, 'the analyst found the licence unclear'],
    [
      'the two read other licences',
      READ,
      'CONFIRM apache-2.0',
      TEXT,
      ACCEPTED,
      'the analyst read apache-2.0, the eval-builder mit',
    ],
    [
      'the clause is not in the text',
      READ,
      'CONFIRM mit',
      'MIT License\n\nAll rights reserved.',
      ACCEPTED,
      'the quoted clause is not in the licence text',
    ],
    ['the identifier is not listed', READ, 'CONFIRM mit', TEXT, ['apache-2.0'], 'mit is not in data.publicLicences'],
  ])('leaves it out, with its reason, when %s', (_why, reading, check, text, accepted, reason) => {
    expect(licenceDecision(reading, check, text, accepted, 'evaluation-only', PERMISSIVE)).toEqual({
      use: false,
      reason,
    });
  });

  it('refuses a training dataset whose identifier is not in licences/permissive.json', () => {
    const read = `LICENCE cc-by-4.0 PERMITS evaluation "${CLAUSE}"`;
    expect(licenceDecision(read, 'CONFIRM cc-by-4.0', TEXT, ACCEPTED, 'training', PERMISSIVE)).toEqual({
      use: false,
      reason: "cc-by-4.0 is not in licences/permissive.json, as a training dataset's must be",
    });
    expect(licenceDecision(read, 'CONFIRM cc-by-4.0', TEXT, ACCEPTED, 'evaluation-only', PERMISSIVE).use).toBe(true);
  });
});

// The harness half of R20: the recipe key `datasets: true` grants a scripted member the two dataset routes; it is only
// `true`, and only for a recipe whose image says `"scripted": true` (model-training-team R20, A18).
describe('a recipe’s datasets key (model-training-team R20, A18)', () => {
  const recipe = {
    id: 'director',
    image: 'model-training-director',
    description: 'd',
    prompt: 'p',
    model: 'qwen3-8b-q4_k_m',
    startupTimeoutMs: 1,
    messageTimeoutMs: 1,
    chat: {},
    tools: [],
  };

  it('parses `datasets: true` and leaves it absent when the recipe names none', () => {
    expect(parseRecipe({ ...recipe, datasets: true }, 'recipes/director.json').datasets).toBe(true);
    expect('datasets' in parseRecipe(recipe, 'recipes/director.json')).toBe(false);
  });

  it('refuses any value but true, naming the field', () => {
    for (const value of [false, 'true', 1, {}])
      expect(() => parseRecipe({ ...recipe, datasets: value }, 'recipes/director.json')).toThrow(
        new DefinitionError('recipes/director.json', `datasets must be true when given, not ${JSON.stringify(value)}`),
      );
  });

  it('is accepted for a scripted image and refused for any other, naming the image', () => {
    const scripted = { name: 'model-training-director', manifest: { scripted: true as const } };
    const model = { name: 'agent', manifest: {} };
    expect(() => {
      checkDatasets({ recipe: { datasets: true }, recipeFile: 'recipes/director.json', image: scripted });
    }).not.toThrow();
    expect(() => {
      checkDatasets({ recipe: {}, recipeFile: 'recipes/curator.json', image: model });
    }).not.toThrow();
    expect(() => {
      checkDatasets({ recipe: { datasets: true }, recipeFile: 'recipes/curator.json', image: model });
    }).toThrow(
      new DefinitionError(
        'recipes/curator.json',
        'datasets is only for a recipe whose image says "scripted": true; image "agent" does not: no model is offered the dataset routes (docs/plans/archive/model-training-team.md R20)',
      ),
    );
  });
});

const BASE = 'https://hub.example';
const REVISION = `0123456789ab${'c'.repeat(28)}`;
const ENTRY = 'acme--calls@0123456789ab';
/** A caller of the search and the routes; a stage's caller is its stager's, holding that stager's data folder. */
const CALLER: DatasetCaller = {
  granted: true,
  team: 'model_training',
  measures: ['function-calling'],
  dataFolder: '/data/model_training',
};
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const ROWS = '{"q": 1}\n{"q": 2}\n';
const LICENCE = 'MIT License\n';

/** A listing entry kept in large-file storage, its sha256 the listing's. */
const lfsFile = (path: string, text: string, size = Buffer.byteLength(text)) => ({
  type: 'file',
  oid: 'f'.repeat(40),
  size,
  path,
  lfs: { oid: sha(text), size, pointerSize: 130 },
});

/** A fake dataset host: its info, listing and files; each URL asked recorded. */
function host(
  options: {
    readonly listing?: unknown[];
    readonly files?: Record<string, string>;
    readonly pages?: Record<string, { readonly body: unknown[]; readonly next?: string }>;
    /** Answers a URL before anything else when it gives a response. */
    readonly respond?: (url: string) => Promise<Response> | undefined;
  } = {},
) {
  const asked: string[] = [];
  const listing = options.listing ?? [
    { type: 'file', oid: 'e'.repeat(40), size: 12, path: '.gitattributes' },
    { type: 'directory', oid: 'd'.repeat(40), size: 0, path: 'data' },
    lfsFile('data/train.jsonl', ROWS),
    lfsFile('LICENSE', LICENCE),
  ];
  const files = options.files ?? { 'data/train.jsonl': ROWS, LICENSE: LICENCE };
  const fake = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    const signal = init?.signal;
    const custom = options.respond?.(url);
    if (custom !== undefined) return custom;
    if (
      url === `${BASE}/api/datasets/acme/calls` ||
      (url.startsWith(`${BASE}/api/datasets/a/`) && !url.includes('/tree/'))
    )
      return Promise.resolve(Response.json({ id: 'acme/calls', sha: REVISION }));
    const page = options.pages?.[url];
    if (page !== undefined)
      return Promise.resolve(
        Response.json(page.body, page.next === undefined ? {} : { headers: { link: `<${page.next}>; rel="next"` } }),
      );
    if (url.startsWith(`${BASE}/api/datasets/`) && url.includes(`/tree/${REVISION}?recursive=true`))
      return Promise.resolve(Response.json(listing));
    const prefix = `${BASE}/datasets/acme/calls/resolve/${REVISION}/`;
    if (url.startsWith(prefix)) {
      const text = files[decodeURIComponent(url.slice(prefix.length))];
      if (text !== undefined) return Promise.resolve(new Response(text));
    }
    if (url === `${BASE}/hang`)
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
  return { asked, fetch: fake };
}

const folders: string[] = [];
afterEach(async () => {
  for (const f of folders.splice(0)) await rm(f, { recursive: true, force: true });
});

async function stager(
  h: { readonly fetch: typeof fetch },
  options: { readonly timeoutMs?: number; readonly searchTimeoutMs?: number; readonly none?: true } = {},
) {
  const dataFolder = await mkdtemp(join(tmpdir(), 'asha-datasets-'));
  folders.push(dataFolder);
  const logger = new RecordingLogger();
  let n = 0;
  const s = new DatasetStager({
    baseUrl: BASE,
    fetch: h.fetch,
    logger,
    timeoutMs: options.timeoutMs ?? 60_000,
    searchTimeoutMs: options.searchTimeoutMs ?? 60_000,
    unique: () => {
      n += 1;
      return String(n);
    },
  });
  // The folder the caller's launch holds (R21): none for a caller whose team holds none.
  const caller: DatasetCaller = { ...CALLER, dataFolder: options.none === true ? undefined : dataFolder };
  return { s, caller, dataFolder, logger, datasets: join(dataFolder, 'run', 'datasets') };
}

const API_ONLY = [`${BASE}/api/datasets/acme/calls`, `${BASE}/api/datasets/acme/calls/tree/${REVISION}?recursive=true`];
/** Every request of a stage of the default listing that reaches its last download. */
const DOWNLOADED = [
  ...API_ONLY,
  `${BASE}/datasets/acme/calls/resolve/${REVISION}/LICENSE`,
  `${BASE}/datasets/acme/calls/resolve/${REVISION}/data/train.jsonl`,
];

describe('the dataset stage (model-training-team R20, A18)', () => {
  it('promotes acme/calls at 0123456789ab… to run/datasets/acme--calls@0123456789ab/ and answers its files', async () => {
    const h = host();
    const { s, caller, datasets, logger } = await stager(h);
    const answer = await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' });
    const files = [
      { path: 'LICENSE', size: 12, sha256: sha(LICENCE) },
      { path: 'data/train.jsonl', size: 18, sha256: sha(ROWS) },
    ];
    expect(answer).toEqual({ ok: true, entry: ENTRY, repo: 'acme/calls', revision: REVISION, files });
    expect(await readdir(datasets)).toEqual([ENTRY]);
    expect(await readFile(join(datasets, ENTRY, 'files', 'data', 'train.jsonl'), 'utf8')).toBe(ROWS);
    expect(JSON.parse(await readFile(join(datasets, ENTRY, 'entry.json'), 'utf8'))).toEqual({
      repo: 'acme/calls',
      revision: REVISION,
      files,
    });
    // .gitattributes is git's own and is never fetched; a folder entry is no file.
    expect(h.asked).toEqual(DOWNLOADED);
    expect(logger.entries).toEqual([{ level: 'info', event: 'dataset.staged', fields: { entry: ENTRY, files: 2 } }]);
  });

  it('a second stage of that revision is refused naming the entry, the first left as it was and no staging folder', async () => {
    const h = host();
    const { s, caller, datasets } = await stager(h);
    await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' });
    const before = h.asked.length;
    const answer = await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' });
    // Refused once the revision is known, before its listing or any file is asked for.
    expect(h.asked.slice(before)).toEqual([`${BASE}/api/datasets/acme/calls`]);
    expect(answer).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: `dataset ${ENTRY} is staged already`,
    });
    expect(await readdir(datasets)).toEqual([ENTRY]);
    expect(await readFile(join(datasets, ENTRY, 'files', 'LICENSE'), 'utf8')).toBe(LICENCE);
  });

  it("a measure not in the pack's adapt-dataset enum is refused naming it, and the host is asked nothing", async () => {
    const h = host();
    const { s, caller, logger } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'defects' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'measure',
      detail: `measure defects is not one the pack's adapt_dataset command adapts (["function-calling"])`,
    });
    expect(h.asked).toEqual([]);
    expect(logger.entries).toEqual([
      {
        level: 'warn',
        event: 'dataset.stage_refused',
        fields: {
          field: 'measure',
          detail: `measure defects is not one the pack's adapt_dataset command adapts (["function-calling"])`,
        },
      },
    ]);
  });

  it.each([
    ['one part only', 'calls'],
    ['three parts', 'acme/calls/extra'],
    ['a part of 97 characters', `acme/${'a'.repeat(97)}`],
    ['an empty part', 'acme/'],
    ['a part beginning with -', 'acme/-calls'],
    ['a part ending with -', 'acme/calls-'],
    ['a part beginning with .', '.acme/calls'],
    ['a part ending with .', 'acme/calls.'],
    ['a --', 'acme/ca--lls'],
    ['a ..', 'ac..me/calls'],
    ['an ending .git', 'acme/calls.git'],
    ['a character outside the rule', 'acme/cal ls'],
  ])('a repo with %s is refused naming the rule, the host asked nothing', async (_, repo) => {
    const h = host();
    const { s, caller } = await stager(h);
    expect(await s.stage(caller, { repo, measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: REPO_RULE,
    });
    expect(h.asked).toEqual([]);
  });

  it('a/ and 96 characters is accepted by the rule and asked of the host; the entry id joins its parts by --', async () => {
    const repo = `a/${'b'.repeat(96)}`;
    expect(repoIdBreaksRule(repo)).toBe(false);
    expect(repoIdBreaksRule('a_/_b.c-d')).toBe(false);
    expect(datasetEntryId(repo, REVISION)).toBe(`a--${'b'.repeat(96)}@0123456789ab`);
    const h = host();
    const { s, caller } = await stager(h);
    // The fake host knows a/… by its info and listing alone and holds none of its files: its first download fails.
    expect(await s.stage(caller, { repo, measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${BASE}/datasets/${repo}/resolve/${REVISION}/LICENSE answered HTTP 404`,
    });
    expect(h.asked).toEqual([
      `${BASE}/api/datasets/${repo}`,
      `${BASE}/api/datasets/${repo}/tree/${REVISION}?recursive=true`,
      `${BASE}/datasets/${repo}/resolve/${REVISION}/LICENSE`,
    ]);
  });

  it('a listing holding a .py file is refused naming it before any download', async () => {
    const h = host({ listing: [lfsFile('data/train.jsonl', ROWS), lfsFile('calls.py', 'import os\n')] });
    const { s, caller, datasets } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: 'calls.py is not a plain data file (.parquet, .jsonl, .json, .csv, .txt, .md) or the licence file',
    });
    expect(h.asked).toEqual(API_ONLY);
    expect(await readdir(datasets)).toEqual([]);
  });

  it('a listing of 1 GiB and 1 byte is refused before any download; 1 GiB whole is not refused for its size', async () => {
    const over = host({ listing: [lfsFile('a.parquet', 'x', STAGE_MAX_BYTES - 1), lfsFile('b.parquet', 'y', 2)] });
    const s1 = await stager(over);
    expect(await s1.s.stage(s1.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: `the dataset holds ${String(STAGE_MAX_BYTES + 1)} bytes, over a call's read set of ${String(STAGE_MAX_BYTES)}`,
    });
    expect(over.asked).toEqual(API_ONLY);
    const at = host({ listing: [lfsFile('a.parquet', 'x', STAGE_MAX_BYTES - 1), lfsFile('b.parquet', 'y', 1)] });
    const s2 = await stager(at);
    const answer = await s2.s.stage(s2.caller, { repo: 'acme/calls', measure: 'function-calling' });
    // Past the size check: its download is asked (and fails here, the fake holding no such file).
    expect(answer).toMatchObject({ ok: false, reason: 'upstream_error' });
    expect(at.asked).toHaveLength(3);
  });

  it('a listing of 10,001 files is refused naming the bound', async () => {
    const listing = Array.from({ length: 10_001 }, (_, i) => lfsFile(`rows/${String(i)}.jsonl`, ROWS));
    const h = host({ listing });
    const { s, caller } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: "the dataset holds 10001 files, over a call's read set of 10000",
    });
    expect(h.asked).toEqual(API_ONLY);
  });

  it('a file whose bytes differ from the listing fails the stage, nothing promoted and no staging folder left', async () => {
    const h = host({ files: { 'data/train.jsonl': '{"q": 9}\n{"q": 2}\n', LICENSE: LICENCE } });
    const { s, caller, datasets, logger } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'digest_mismatch',
      detail: `data/train.jsonl does not match the host's listing at ${REVISION}`,
    });
    expect(await readdir(datasets)).toEqual([]);
    expect(h.asked).toEqual(DOWNLOADED);
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'dataset.stage_failed',
        fields: {
          reason: 'digest_mismatch',
          error: new Error(`data/train.jsonl does not match the host's listing at ${REVISION}`),
        },
      },
    ]);
  });

  it('a file longer than the listing says fails the stage as a mismatch', async () => {
    const h = host({ files: { 'data/train.jsonl': `${ROWS}more`, LICENSE: LICENCE } });
    const { s, caller, datasets } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'digest_mismatch',
      detail: `data/train.jsonl is more bytes than the host's listing at ${REVISION}`,
    });
    expect(await readdir(datasets)).toEqual([]);
    expect(h.asked).toEqual(DOWNLOADED);
  });

  it('a file shorter than the listing says fails the stage as a mismatch', async () => {
    const h = host({ files: { 'data/train.jsonl': '{"q": 1}\n', LICENSE: LICENCE } });
    const { s, caller, datasets } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'digest_mismatch',
      detail: `data/train.jsonl is fewer bytes than the host's listing at ${REVISION}`,
    });
    expect(await readdir(datasets)).toEqual([]);
    expect(h.asked).toEqual(DOWNLOADED);
  });

  it('a file the listing gives no sha256 for is refused naming it before any download', async () => {
    const h = host({
      listing: [lfsFile('data/train.jsonl', ROWS), { type: 'file', oid: 'a'.repeat(40), size: 9, path: 'README.md' }],
    });
    const { s, caller } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail:
        "README.md has no sha256 in the host's listing (it is not in large-file storage), so it cannot be verified",
    });
    expect(h.asked).toEqual(API_ONLY);
  });

  it("a listing's pages are followed by their Link; a next page on another host is refused", async () => {
    const first = `${BASE}/api/datasets/acme/calls/tree/${REVISION}?recursive=true`;
    const second = `${BASE}/api/datasets/acme/calls/tree/${REVISION}?recursive=true&cursor=2`;
    const h = host({
      pages: {
        [first]: { body: [lfsFile('data/train.jsonl', ROWS)], next: second },
        [second]: { body: [lfsFile('LICENSE', LICENCE)] },
      },
    });
    const { s, caller } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toMatchObject({
      ok: true,
      files: [{ path: 'LICENSE' }, { path: 'data/train.jsonl' }],
    });
    const away = host({ pages: { [first]: { body: [], next: 'https://elsewhere.example/page' } } });
    const s2 = await stager(away);
    expect(await s2.s.stage(s2.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `the host's next page https://elsewhere.example/page is not on ${BASE}`,
    });
  });

  it("a listed path that is not plain is refused as the host's fault, nothing downloaded", async () => {
    const h = host({ listing: [lfsFile('../escape.jsonl', ROWS)] });
    const { s, caller } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `the host listed a path that is not plain: "../escape.jsonl"`,
    });
    expect(h.asked).toEqual(API_ONLY);
  });

  it('a caller whose recipe does not say datasets: true, as a model member, is refused naming the caller', async () => {
    const h = host();
    const { s, caller } = await stager(h);
    expect(await s.stage({ ...caller, granted: false }, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'caller',
      detail: 'the dataset routes are granted to a scripted member whose recipe says datasets: true',
    });
    expect(h.asked).toEqual([]);
  });

  it('a caller whose launch holds no data folder is refused naming --set-data-folder, the host asked nothing', async () => {
    const h = host();
    const { s, caller } = await stager(h, { none: true });
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'caller',
      detail:
        'team model_training\'s launch holds no data folder: a stage writes only into the one its team\'s launch holds, a team that says "dataFolder": true, its folder set with asha --set-data-folder team=model_training path=<path>',
    });
    expect(h.asked).toEqual([]);
  });

  it('a body with another field, or a repo that is no string, is refused naming the field', async () => {
    const { s, caller } = await stager(host());
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling', revision: 'x' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'revision',
      detail: 'revision is not a field of a stage request',
    });
    expect(await s.stage(caller, { repo: 7, measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: 'repo must be a string',
    });
  });

  it('a host answering another status is upstream_error; a stage past its bound is timeout', async () => {
    const missing = host();
    const { s, caller } = await stager(missing);
    expect(await s.stage(caller, { repo: 'acme/other', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${BASE}/api/datasets/acme/other answered HTTP 404`,
    });
    const hanging = host();
    let reached!: () => void;
    const hung = new Promise<void>((resolve) => (reached = resolve));
    const slow: typeof fetch = (input, init) => {
      if (typeof input !== 'string' || !input.includes('/tree/')) return hanging.fetch(input, init);
      reached();
      return hanging.fetch(`${BASE}/hang`, init);
    };
    const t = await stager({ ...hanging, fetch: slow }, { timeoutMs: 50 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const answer = t.s.stage(t.caller, { repo: 'acme/calls', measure: 'function-calling' }).finally(() => {
        settled = true;
      });
      await hung;
      await vi.advanceTimersByTimeAsync(49);
      expect([settled, hanging.asked]).toEqual([false, [...API_ONLY.slice(0, 1), `${BASE}/hang`]]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await answer).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'the stage took longer than its bound of 50 ms',
      });
    } finally {
      vi.useRealTimers();
    }
    expect(t.logger.entries).toEqual([
      {
        level: 'error',
        event: 'dataset.stage_failed',
        fields: { reason: 'timeout', error: new Error('the stage took longer than its bound of 50 ms') },
      },
    ]);
  });

  it('a second stage whose folder another stage promoted while it downloaded is refused staged already, its staging removed', async () => {
    let datasets = '';
    const h = host({
      respond: (url) => {
        if (!url.endsWith('/data/train.jsonl')) return undefined;
        // The other stage's promotion, between this stage's check and its own rename.
        mkdirSync(join(datasets, ENTRY, 'files'), { recursive: true });
        writeFileSync(join(datasets, ENTRY, 'entry.json'), '{}\n');
        return Promise.resolve(new Response(ROWS));
      },
    });
    const t = await stager(h);
    datasets = t.datasets;
    expect(await t.s.stage(t.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: `dataset ${ENTRY} is staged already`,
    });
    expect(await readdir(datasets)).toEqual([ENTRY]);
    expect(await readFile(join(datasets, ENTRY, 'entry.json'), 'utf8')).toBe('{}\n');
  });

  it('a run/ or run/datasets that is a link is refused naming the caller, before the listing', async () => {
    for (const linked of ['run', join('run', 'datasets')]) {
      const h = host();
      const t = await stager(h);
      const elsewhere = await mkdtemp(join(tmpdir(), 'asha-elsewhere-'));
      folders.push(elsewhere);
      mkdirSync(join(t.dataFolder, 'run'), { recursive: true });
      if (linked === 'run') rmSync(join(t.dataFolder, 'run'), { recursive: true });
      symlinkSync(elsewhere, join(t.dataFolder, linked));
      expect(await t.s.stage(t.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
        ok: false,
        reason: 'invalid_arguments',
        field: 'caller',
        detail: `${join(t.dataFolder, linked)} is not a folder (a link?): the stage writes nowhere but the data folder`,
      });
      expect(h.asked).toEqual(API_ONLY.slice(0, 1));
      expect(await readdir(elsewhere)).toEqual([]);
    }
  });

  it('a request the network refuses is upstream_error naming it, for the revision and for a file', async () => {
    const info = host({
      respond: (url) => (url.endsWith('/acme/calls') ? Promise.reject(new Error('refused')) : undefined),
    });
    const a = await stager(info);
    expect(await a.s.stage(a.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${BASE}/api/datasets/acme/calls failed: refused`,
    });
    const file = host({
      respond: (url) => (url.endsWith('/LICENSE') ? Promise.reject(new Error('reset')) : undefined),
    });
    const b = await stager(file);
    expect(await b.s.stage(b.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${BASE}/datasets/acme/calls/resolve/${REVISION}/LICENSE failed: reset`,
    });
    expect(await readdir(b.datasets)).toEqual([]);
  });

  it('a body that fails mid-read is upstream_error naming the file, nothing promoted and no staging left', async () => {
    const failing = (): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"q": 1}\n'));
            controller.error(new TypeError('terminated'));
          },
        }),
      );
    const h = host({ respond: (url) => (url.endsWith('/data/train.jsonl') ? Promise.resolve(failing()) : undefined) });
    const { s, caller, datasets } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${BASE}/datasets/acme/calls/resolve/${REVISION}/data/train.jsonl failed while its body was read: terminated`,
    });
    expect(await readdir(datasets)).toEqual([]);
  });

  it("a file's write that fails while its body is still coming ends the stage with the disk's error, within its bound, nothing left", async () => {
    let datasets = '';
    let cancelled = false;
    // A body that never ends of itself: only the pipeline's end, on the write's failure, can settle the stage.
    const endless = (): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"q": 1}\n'));
          },
          pull: () => new Promise<void>(() => undefined),
          cancel: () => {
            cancelled = true;
          },
        }),
      );
    const h = host({
      respond: (url) => {
        if (!url.endsWith('/data/train.jsonl')) return undefined;
        // The file the write opens (flags wx) is there already: its open fails EEXIST, the disk's error.
        const target = join(datasets, `.staging-${ENTRY}-1`, 'files', 'data', 'train.jsonl');
        mkdirSync(join(target, '..'), { recursive: true });
        writeFileSync(target, '');
        return Promise.resolve(endless());
      },
    });
    const t = await stager(h, { timeoutMs: 2_000 });
    datasets = t.datasets;
    const error = await t.s
      .stage(t.caller, { repo: 'acme/calls', measure: 'function-calling' })
      .catch((e: unknown) => e);
    expect([(error as NodeJS.ErrnoException).code, (error as NodeJS.ErrnoException).syscall]).toEqual([
      'EEXIST',
      'open',
    ]);
    expect([cancelled, h.asked, await readdir(datasets), t.logger.entries]).toEqual([true, DOWNLOADED, [], []]);
  });

  it.each([
    [
      'two paths that differ only by case',
      [lfsFile('data/A.jsonl', ROWS), lfsFile('data/a.jsonl', ROWS)],
      'data/A.jsonl and data/a.jsonl',
    ],
    [
      'a file that is also a folder',
      [lfsFile('Rows.json', ROWS), lfsFile('rows.json/a.jsonl', ROWS)],
      'Rows.json and rows.json/a.jsonl',
    ],
  ])('a listing holding %s is upstream_error before any download', async (_, listing, pair) => {
    const h = host({ listing });
    const { s, caller, datasets } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `the host listed paths that cannot both be files of one folder: ${pair}`,
    });
    expect(h.asked).toEqual(API_ONLY);
    expect(await readdir(datasets)).toEqual([]);
  });

  it('a revision that is no 40-character hex, and an info body that is not JSON, are upstream_error', async () => {
    const bad = host({
      respond: (url) => (url.endsWith('/acme/calls') ? Promise.resolve(Response.json({ sha: 'main' })) : undefined),
    });
    const a = await stager(bad);
    expect(await a.s.stage(a.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: 'the host gave no 40-character revision for acme/calls',
    });
    const text = host({
      respond: (url) => (url.endsWith('/acme/calls') ? Promise.resolve(new Response('<html>')) : undefined),
    });
    const b = await stager(text);
    expect(await b.s.stage(b.caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${BASE}/api/datasets/acme/calls answered a body that is not JSON`,
    });
    expect([bad.asked, text.asked]).toEqual([API_ONLY.slice(0, 1), API_ONLY.slice(0, 1)]);
  });

  it('a listing past 10,001 files while paging is refused before its next page is asked', async () => {
    const first = `${BASE}/api/datasets/acme/calls/tree/${REVISION}?recursive=true`;
    const listing = Array.from({ length: 10_002 }, (_, i) => lfsFile(`rows/${String(i)}.jsonl`, ROWS));
    const h = host({ pages: { [first]: { body: listing, next: `${BASE}/page-2` } } });
    const { s, caller } = await stager(h);
    expect(await s.stage(caller, { repo: 'acme/calls', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'repo',
      detail: "acme/calls holds more than 10000 files, a call's read set",
    });
    expect(h.asked).toEqual(API_ONLY);
  });
});

const SEARCH_URL = `${BASE}/api/datasets?search=tool+calls&limit=10&expand%5B%5D=downloads&expand%5B%5D=tags&expand%5B%5D=mainSize`;

/** One entry of the host's search answer, as the host gives it (read 2026-11-26 at huggingface.co/api/datasets). */
const found = (n: number, tags: readonly string[] = [`license:mit`, 'format:json']) => ({
  _id: `id${String(n)}`,
  id: `acme/set-${String(n)}`,
  trendingScore: 0,
  downloads: 100 + n,
  mainSize: 1000 * n,
  tags,
});

/** A fake host whose search answers `body` (or hangs), each URL asked recorded. */
function searchHost(body: unknown, options: { readonly status?: number; readonly hang?: true } = {}) {
  const asked: string[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const fake = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    asked.push(input instanceof Request ? input.url : String(input));
    signals.push(init?.signal);
    if (options.hang === true)
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        });
      });
    return Promise.resolve(Response.json(body, { status: options.status ?? 200 }));
  };
  return { asked, signals, fetch: fake };
}

describe('the dataset search (model-training-team R20, A18)', () => {
  it('answers at most 10 repositories — id, licences, size and downloads — from one request', async () => {
    const h = searchHost([
      ...Array.from({ length: 9 }, (_, i) => found(i + 1)),
      found(10, ['license:odc-by', 'license:cc-by-4.0', 'size_categories:1K<n<10K']),
    ]);
    const { s, logger } = await stager(h);
    const answer = await s.search(CALLER, { query: 'tool calls' });
    expect(answer).toEqual({
      ok: true,
      results: [
        ...Array.from({ length: 9 }, (_, i) => ({
          id: `acme/set-${String(i + 1)}`,
          licences: ['mit'],
          size: 1000 * (i + 1),
          downloads: 101 + i,
        })),
        { id: 'acme/set-10', licences: ['odc-by', 'cc-by-4.0'], size: 10_000, downloads: 110 },
      ],
    });
    expect(h.asked).toEqual([SEARCH_URL]);
    expect(logger.entries.filter((e) => e.event === 'dataset.searched')).toEqual([
      expect.objectContaining({ level: 'info', fields: { query: 'tool calls', results: 10 } }),
    ]);
  });

  it('an entry with no licence tag answers no licences, and one with no mainSize a size of null', async () => {
    const unsized: Partial<ReturnType<typeof found>> = found(2);
    delete unsized.mainSize;
    const h = searchHost([found(1, ['format:json']), unsized]);
    const { s } = await stager(h);
    expect(await s.search(CALLER, { query: 'tool calls' })).toEqual({
      ok: true,
      results: [
        { id: 'acme/set-1', licences: [], size: 1000, downloads: 101 },
        { id: 'acme/set-2', licences: ['mit'], size: null, downloads: 102 },
      ],
    });
  });

  it('a host answering 11 repositories fails upstream_error: never cut to 10', async () => {
    const h = searchHost(Array.from({ length: 11 }, (_, i) => found(i + 1)));
    const { s, logger } = await stager(h);
    expect(await s.search(CALLER, { query: 'tool calls' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: 'the host answered 11 repositories to a search asking at most 10',
    });
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'dataset.search_failed',
        fields: {
          reason: 'upstream_error',
          error: new Error('the host answered 11 repositories to a search asking at most 10'),
        },
      },
    ]);
  });

  it.each([
    ['not a list', { id: 'acme/set-1' }, "the host's search answer is not a list"],
    [
      'an entry with no id',
      [{ downloads: 1, tags: [] }],
      'the host answered a repository with no id: {"downloads":1,"tags":[]}',
    ],
    [
      'downloads that are not a whole number',
      [{ id: 'acme/x', downloads: 1.5, tags: [] }],
      'the host answered acme/x with no downloads count',
    ],
    [
      'tags that are not a list',
      [{ id: 'acme/x', downloads: 1, tags: 'mit' }],
      'the host answered acme/x with no tags',
    ],
    [
      'a mainSize that is not a whole number',
      [{ id: 'acme/x', downloads: 1, tags: [], mainSize: -1 }],
      'the host answered acme/x with a size that is not a byte count',
    ],
  ])('a host answer that is %s fails upstream_error naming it', async (_, body, detail) => {
    const { s, logger } = await stager(searchHost(body));
    expect(await s.search(CALLER, { query: 'tool calls' })).toEqual({ ok: false, reason: 'upstream_error', detail });
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'dataset.search_failed',
        fields: { reason: 'upstream_error', error: new Error(detail) },
      },
    ]);
  });

  it('a host answering HTTP 503 fails upstream_error naming the request', async () => {
    const { s, logger } = await stager(searchHost({ error: 'down' }, { status: 503 }));
    expect(await s.search(CALLER, { query: 'tool calls' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${SEARCH_URL} answered HTTP 503`,
    });
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'dataset.search_failed',
        fields: { reason: 'upstream_error', error: new Error(`GET ${SEARCH_URL} answered HTTP 503`) },
      },
    ]);
  });

  it.each([
    ['a body that is not an object', [], 'body', 'the body must be an object {query}'],
    ['a field beside query', { query: 'x', limit: 5 }, 'limit', 'limit is not a field of a search request'],
    [
      'a query that is not a string',
      { query: 5 },
      'query',
      'query must be a string of 1 to 256 characters, not white space alone',
    ],
    ['an empty query', { query: '' }, 'query', 'query must be a string of 1 to 256 characters, not white space alone'],
    [
      'a query of white space',
      { query: ' \t' },
      'query',
      'query must be a string of 1 to 256 characters, not white space alone',
    ],
    [
      'a query of 257 characters',
      { query: 'q'.repeat(257) },
      'query',
      'query must be a string of 1 to 256 characters, not white space alone',
    ],
  ])('%s is refused invalid_arguments naming its field, the host asked nothing', async (_, body, field, detail) => {
    const h = searchHost([]);
    const { s, logger } = await stager(h);
    expect(await s.search(CALLER, body)).toEqual({ ok: false, reason: 'invalid_arguments', field, detail });
    expect(h.asked).toEqual([]);
    expect(logger.entries.filter((e) => e.event === 'dataset.search_refused')).toEqual([
      expect.objectContaining({ level: 'warn', fields: { field, detail } }),
    ]);
  });

  it('a query of 256 characters is asked', async () => {
    const h = searchHost([]);
    const { s } = await stager(h);
    expect(await s.search(CALLER, { query: 'q'.repeat(256) })).toEqual({ ok: true, results: [] });
    expect(h.asked).toHaveLength(1);
  });

  it('a caller whose recipe does not say datasets: true, as a model member, is refused naming the caller', async () => {
    const h = searchHost([]);
    const { s } = await stager(h);
    expect(await s.search({ ...CALLER, granted: false }, { query: 'tool calls' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      field: 'caller',
      detail: 'the dataset routes are granted to a scripted member whose recipe says datasets: true',
    });
    expect(h.asked).toEqual([]);
  });

  it('a search past its bound is answered timeout and its request abandoned', async () => {
    const h = searchHost([], { hang: true });
    const { s, logger } = await stager(h, { searchTimeoutMs: 50 });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const answer = s.search(CALLER, { query: 'tool calls' }).finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(49);
      expect([settled, h.asked, h.signals.map((signal) => signal?.aborted)]).toEqual([false, [SEARCH_URL], [false]]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await answer).toEqual({
        ok: false,
        reason: 'timeout',
        detail: 'the search took longer than its bound of 50 ms',
      });
      expect(h.signals.map((signal) => signal?.aborted)).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'dataset.search_failed',
        fields: { reason: 'timeout', error: new Error('the search took longer than its bound of 50 ms') },
      },
    ]);
  });

  it("is bounded at 30,000 ms, the plan's touch-points' figure", () => {
    expect(SEARCH_TIMEOUT_MS).toBe(30_000);
  });
});

describe('POST /agent/v1/datasets/stage (R20)', () => {
  const TOKEN = 'agent-token';
  let server: ServerHarness | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  async function routed() {
    const asked: unknown[][] = [];
    server = await serverHarness(
      {
        isAgentToken: (token) => token === TOKEN,
        datasetCaller: (token) => {
          asked.push(['caller', token]);
          return Promise.resolve(CALLER);
        },
      },
      {
        datasets: {
          stage: (caller, body) => {
            asked.push(['stage', caller, body]);
            return Promise.resolve({ ok: false, reason: 'timeout', detail: 'past its bound' });
          },
          search: () => {
            throw new Error('not a search');
          },
        },
      },
    );
    const send = (raw: string, token = TOKEN) =>
      fetch(`${present(server, 'server').base}${Routes.agentDatasetsStage}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: raw,
      });
    return { asked, send };
  }

  it("hands the body and the token's caller to the stage and answers its answer as JSON 200", async () => {
    const { asked, send } = await routed();
    const body = { repo: 'acme/calls', measure: 'function-calling' };
    const response = await send(JSON.stringify(body));
    expect([response.status, await response.json()]).toEqual([
      200,
      { ok: false, reason: 'timeout', detail: 'past its bound' },
    ]);
    expect(asked).toEqual([
      ['caller', TOKEN],
      ['stage', CALLER, body],
    ]);
  });

  it('a body that is not JSON is a 400 and an unknown token a 401, the stage not asked', async () => {
    const { asked, send } = await routed();
    const bad = await send('{');
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'body is not valid JSON', reason: 'bad_request' }]);
    expect((await send('{}', 'not-a-token')).status).toBe(401);
    expect(asked).toEqual([]);
  });
});

describe('POST /agent/v1/datasets/search (R20)', () => {
  const TOKEN = 'agent-token';
  let server: ServerHarness | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("hands the body and the token's caller to the search and answers its answer as JSON 200; 400 and 401 ask it nothing", async () => {
    const asked: unknown[][] = [];
    server = await serverHarness(
      {
        isAgentToken: (token) => token === TOKEN,
        datasetCaller: (token) => {
          asked.push(['caller', token]);
          return Promise.resolve(CALLER);
        },
      },
      {
        datasets: {
          stage: () => {
            throw new Error('not a stage');
          },
          search: (caller, body) => {
            asked.push(['search', caller, body]);
            return Promise.resolve({ ok: true, results: [] });
          },
        },
      },
    );
    const send = (raw: string, token = TOKEN) =>
      fetch(`${present(server, 'server').base}${Routes.agentDatasetsSearch}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: raw,
      });
    const response = await send(JSON.stringify({ query: 'tool calls' }));
    expect([response.status, await response.json()]).toEqual([200, { ok: true, results: [] }]);
    expect(asked).toEqual([
      ['caller', TOKEN],
      ['search', CALLER, { query: 'tool calls' }],
    ]);
    const bad = await send('{');
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'body is not valid JSON', reason: 'bad_request' }]);
    expect((await send('{}', 'not-a-token')).status).toBe(401);
    expect(asked).toHaveLength(2);
  });
});
