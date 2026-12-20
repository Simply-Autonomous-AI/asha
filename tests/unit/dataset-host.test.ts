// The agent suite's dataset host (tests/helpers/dataset-host.ts; docs/plans/archive/model-training-team.md A31, D307): a
// loopback server answering the requests the real DatasetStager makes — the search, the repository's revision, the tree
// listing and each file's resolve — from the twin's table (DATASET_HOSTS), so the suite's `preparation` case stages
// through the daemon's own routes with no network. Each test runs the real stager against a host it serves; the
// one-process runner's fake (`twinDatasets`) is seen to answer as the stager over the host does; and the file in the
// suite's home the test daemon learns the host from is read and refused as it says.

import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DatasetStager, type DatasetCaller } from '../../src/daemon/datasets/index.js';
import {
  DATASET_HOST_FILE,
  DATASET_HOSTS,
  datasetHostOf,
  serveDatasetHost,
  writeDatasetHost,
  type ServedDatasetHost,
} from '../helpers/dataset-host.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { twinDatasets } from '../helpers/model-training-twin-run.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const PREPARATION = DATASET_HOSTS['preparation'];
if (PREPARATION === undefined) throw new Error('DATASET_HOSTS has no preparation');
const CALLS_LICENCE =
  'Creative Commons Attribution 4.0 International\nYou are free to share and adapt the material for any purpose, even commercially.\n';
const CALLS_ROWS = '{"question": "What is the weather in city 1?", "call": "weather"}\n';
const BARE_ROWS = '{"question": "What is the time?", "call": "clock"}\n';
const CALLS_REVISION = 'a1'.repeat(20);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The preparation host served, a data folder, and the real stager on that host. */
async function staged() {
  const host = await serveDatasetHost(PREPARATION ?? { searches: {}, stages: {} });
  cleanups.push(() => host.close());
  const dataFolder = await mkdtemp(join(tmpdir(), 'asha-dataset-host-'));
  cleanups.push(() => rm(dataFolder, { recursive: true, force: true }));
  let n = 0;
  const stager = new DatasetStager({
    baseUrl: host.url,
    fetch,
    logger: new RecordingLogger(),
    timeoutMs: 10_000,
    searchTimeoutMs: 10_000,
    unique: () => {
      n += 1;
      return String(n);
    },
  });
  const caller: DatasetCaller = {
    granted: true,
    team: 'suite_model_training',
    measures: ['function-calling'],
    dataFolder,
  };
  return { host, stager, caller, dataFolder };
}

/** The host's path and query of each request, in order (`asked`), the origin left out. */
const pathsOf = (host: ServedDatasetHost): string[] => host.asked.map((url) => url.slice(host.url.length));

describe('the dataset host on the loopback, asked by the real DatasetStager (A31, D307)', () => {
  it('serves on 127.0.0.1 at a port the OS chose', async () => {
    const { host } = await staged();
    const { hostname, port, protocol } = new URL(host.url);
    expect([protocol, hostname, Number(port) > 0, host.url]).toEqual([
      'http:',
      '127.0.0.1',
      true,
      `http://127.0.0.1:${port}`,
    ]);
  });

  it("answers a search from the table: each repository's id, licences, size and downloads, as the stager reads them", async () => {
    const { host, stager, caller } = await staged();
    expect(await stager.search(caller, { query: 'function calling' })).toEqual({
      ok: true,
      results: [
        { id: 'acme/calls', licences: ['cc-by-4.0'], size: 4_096, downloads: 1_200 },
        { id: 'acme/forum', licences: ['cc-by-4.0'], size: 8_192, downloads: 300 },
      ],
    });
    expect(await stager.search(caller, { query: 'tool use' })).toEqual({
      ok: true,
      results: [{ id: 'acme/gone', licences: ['mit'], size: null, downloads: 12 }],
    });
    expect(await stager.search(caller, { query: 'api calls' })).toEqual({ ok: true, results: [] });
    expect(pathsOf(host)).toEqual(
      ['function+calling', 'tool+use', 'api+calls'].map(
        (q) => `/api/datasets?search=${q}&limit=10&expand%5B%5D=downloads&expand%5B%5D=tags&expand%5B%5D=mainSize`,
      ),
    );
  });

  it('answers 404 to a search the table has not, which the stager answers upstream_error naming the GET', async () => {
    const { host, stager, caller } = await staged();
    const query = 'search=nothing+here&limit=10&expand%5B%5D=downloads&expand%5B%5D=tags&expand%5B%5D=mainSize';
    expect(await stager.search(caller, { query: 'nothing here' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${host.url}/api/datasets?${query} answered HTTP 404`,
    });
  });

  it('stages acme/calls at its revision: the revision, the listing with each sha256, then each file, verified', async () => {
    const { host, stager, caller, dataFolder } = await staged();
    const answer = await stager.stage(caller, { repo: 'acme/calls', measure: 'function-calling' });
    const entry = 'acme--calls@a1a1a1a1a1a1';
    expect(answer).toEqual({
      ok: true,
      entry,
      repo: 'acme/calls',
      revision: CALLS_REVISION,
      files: [
        { path: 'LICENSE', size: Buffer.byteLength(CALLS_LICENCE), sha256: sha(CALLS_LICENCE) },
        { path: 'calls.jsonl', size: Buffer.byteLength(CALLS_ROWS), sha256: sha(CALLS_ROWS) },
      ],
    });
    expect(pathsOf(host)).toEqual([
      '/api/datasets/acme/calls',
      `/api/datasets/acme/calls/tree/${CALLS_REVISION}?recursive=true`,
      `/datasets/acme/calls/resolve/${CALLS_REVISION}/LICENSE`,
      `/datasets/acme/calls/resolve/${CALLS_REVISION}/calls.jsonl`,
    ]);
    const files = join(dataFolder, 'run', 'datasets', entry, 'files');
    expect([
      await readFile(join(files, 'LICENSE'), 'utf8'),
      await readFile(join(files, 'calls.jsonl'), 'utf8'),
    ]).toEqual([CALLS_LICENCE, CALLS_ROWS]);
  });

  it('stages acme/bare, which holds no licence file, with its one file', async () => {
    const { stager, caller } = await staged();
    expect(await stager.stage(caller, { repo: 'acme/bare', measure: 'function-calling' })).toEqual({
      ok: true,
      entry: 'acme--bare@c3c3c3c3c3c3',
      repo: 'acme/bare',
      revision: 'c3'.repeat(20),
      files: [{ path: 'calls.jsonl', size: Buffer.byteLength(BARE_ROWS), sha256: sha(BARE_ROWS) }],
    });
  });

  it("answers 404 for acme/gone's revision, which the stager answers upstream_error naming the GET and the host's port", async () => {
    const { host, stager, caller } = await staged();
    expect(await stager.stage(caller, { repo: 'acme/gone', measure: 'function-calling' })).toEqual({
      ok: false,
      reason: 'upstream_error',
      detail: `GET ${host.url}/api/datasets/acme/gone answered HTTP 404`,
    });
    expect(pathsOf(host)).toEqual(['/api/datasets/acme/gone']);
  });

  it('answers 404 to a listing or a file at another revision, and to a path it has not', async () => {
    const { host } = await staged();
    const status = async (path: string): Promise<number> => (await fetch(`${host.url}${path}`)).status;
    expect([
      await status(`/api/datasets/acme/calls/tree/${'f0'.repeat(20)}?recursive=true`),
      await status(`/datasets/acme/calls/resolve/${'f0'.repeat(20)}/LICENSE`),
      await status(`/datasets/acme/calls/resolve/${CALLS_REVISION}/missing.jsonl`),
      await status('/api/models/acme/calls'),
      await status('/api/datasets/acme/unknown'),
    ]).toEqual([404, 404, 404, 404, 404]);
  });

  it('the one-process fake (twinDatasets) answers every search and stage of preparation as the stager over the host does', async () => {
    const { host, stager, caller } = await staged();
    const jobRoot = await mkdtemp(join(tmpdir(), 'asha-twin-datasets-'));
    cleanups.push(() => rm(jobRoot, { recursive: true, force: true }));
    const fake = twinDatasets('preparation', jobRoot, [], host.url);
    for (const query of Object.keys(PREPARATION.searches))
      expect(await fake.search(query)).toEqual(await stager.search(caller, { query }));
    for (const repo of Object.keys(PREPARATION.stages))
      expect(await fake.stage({ repo, measure: 'function-calling' })).toEqual(
        await stager.stage(caller, { repo, measure: 'function-calling' }),
      );
  });
});

describe("the dataset host's file in the suite's home (the test daemon's datasetHost)", () => {
  async function home(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'asha-dataset-host-home-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
  }

  it('is no host when the file is absent, and the url written when it is there', async () => {
    const dir = await home();
    expect(datasetHostOf(dir)).toBeUndefined();
    writeDatasetHost(dir, 'http://127.0.0.1:43123');
    expect(await readFile(join(dir, DATASET_HOST_FILE), 'utf8')).toBe('{"url":"http://127.0.0.1:43123"}\n');
    expect(datasetHostOf(dir)).toBe('http://127.0.0.1:43123');
  });

  it.each([
    ['not JSON', '{', 'is not JSON'],
    ['another key', '{"host":"http://127.0.0.1:1"}', 'holds ["host"], not exactly url'],
    [
      'a host off the loopback',
      '{"url":"https://huggingface.co"}',
      'names "https://huggingface.co", not http://127.0.0.1:<port>',
    ],
    [
      'a trailing slash',
      '{"url":"http://127.0.0.1:43123/"}',
      'names "http://127.0.0.1:43123/", not http://127.0.0.1:<port>',
    ],
  ])('refuses %s, naming the file', async (_why, text, problem) => {
    const dir = await home();
    await writeFile(join(dir, DATASET_HOST_FILE), text);
    expect(() => datasetHostOf(dir)).toThrow(new Error(`${join(dir, DATASET_HOST_FILE)} ${problem}`));
  });

  it('refuses to write a host off the loopback', async () => {
    const dir = await home();
    expect(() => {
      writeDatasetHost(dir, 'https://huggingface.co');
    }).toThrow('the dataset host "https://huggingface.co" is not http://127.0.0.1:<port>');
  });
});
