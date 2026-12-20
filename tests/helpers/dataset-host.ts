// The twin's dataset host (docs/plans/archive/model-training-team.md A31, R20; D307 in docs/plans/debt.md): one table,
// `DATASET_HOSTS`, answered two ways — by the one-process runner's fake (tests/helpers/model-training-twin-run.ts
// `twinDatasets`), and, for the agent suite, by a server on the loopback that answers the requests the real
// DatasetStager makes (src/daemon/datasets/index.ts): the search (`GET /api/datasets?search=…`), a repository's revision
// (`GET /api/datasets/<repo>`), its listing at that revision (`GET /api/datasets/<repo>/tree/<revision>?recursive=true`),
// and each file (`GET /datasets/<repo>/resolve/<revision>/<path>`). Every other request is a 404, which the stager
// answers `upstream_error` naming the GET. Each file is listed in large-file storage with its sha256, as the stager
// verifies it; its git blob id is the sha256's first 40 characters, which the stager does not check (Answered 40's
// blob-id check is unbuilt; D309). Nothing here proves the real host's own behaviour: its redirects of a large file's
// resolve, or its listing's shape for a file outside large-file storage.
//
// The agent suite's test daemon (tests/agents/disk-reading-daemon.ts) learns the host from `<home>/dataset-host.json`,
// written by the suite (`writeDatasetHost`), read once at its start (`datasetHostOf`): absent, production's host
// stands. Only a loopback origin, `http://127.0.0.1:<port>`, is written or read, so the file can never point a daemon
// at another machine.

import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

/** A repository the host stages: its revision and its files (path to text), or one the host answers 404 for. */
type HostStage =
  { readonly revision: string; readonly files: Readonly<Record<string, string>> } | { readonly missing: true };

/** One repository a search answers, as a search answers it (src/daemon/datasets `FoundDataset`). */
interface HostFound {
  readonly id: string;
  readonly licences: readonly string[];
  readonly size: number | null;
  readonly downloads: number;
}

/** A case's dataset host (R20; Answered 29, 44): each search's answer by its query, each stage by its repository. */
export interface DatasetHost {
  readonly searches: Readonly<Record<string, readonly HostFound[]>>;
  readonly stages: Readonly<Record<string, HostStage>>;
}

/**
 * The dataset hosts of the cases that allow public datasets (A31's `preparation`): three searches, two repositories
 * staged with a licence file, one the host answers 404 for and one staged with no licence file.
 */
export const DATASET_HOSTS: Readonly<Record<string, DatasetHost>> = {
  preparation: {
    searches: {
      'function calling': [
        { id: 'acme/calls', licences: ['cc-by-4.0'], size: 4_096, downloads: 1_200 },
        { id: 'acme/forum', licences: ['cc-by-4.0'], size: 8_192, downloads: 300 },
      ],
      'tool use': [{ id: 'acme/gone', licences: ['mit'], size: null, downloads: 12 }],
      'api calls': [],
    },
    stages: {
      'acme/calls': {
        revision: 'a1'.repeat(20),
        files: {
          LICENSE:
            'Creative Commons Attribution 4.0 International\nYou are free to share and adapt the material for any purpose, even commercially.\n',
          'calls.jsonl': '{"question": "What is the weather in city 1?", "call": "weather"}\n',
        },
      },
      'acme/forum': {
        revision: 'b2'.repeat(20),
        files: {
          LICENSE:
            'Forum Posts Licence\nYou may use the posts to evaluate a model in research that is not commercial.\n',
          'posts.jsonl': '{"question": "Which tool finds a forum post?", "call": "search"}\n',
        },
      },
      'acme/gone': { missing: true },
      'acme/bare': {
        revision: 'c3'.repeat(20),
        files: { 'calls.jsonl': '{"question": "What is the time?", "call": "clock"}\n' },
      },
    },
  },
};

/** The stager's refusal of a stage whose repository the host answers 404 for, on the host at `base`. */
export const missingDetail = (base: string, repo: string): string =>
  `GET ${base}/api/datasets/${repo} answered HTTP 404`;

/** The file in the suite's home the test daemon reads its dataset host from. */
export const DATASET_HOST_FILE = 'dataset-host.json';

/**
 * A loopback origin with a port: `http://127.0.0.1:43123` is one; `http://127.0.0.1:43123/` and `http://localhost:1` are
 * not. Tester:
 * https://regex101.com/?regex=%5Ehttp%3A%5C%2F%5C%2F127%5C.0%5C.0%5C.1%3A%5B1-9%5D%5Cd%7B0%2C4%7D%24&testString=http%3A%2F%2F127.0.0.1%3A43123%0Ahttp%3A%2F%2F127.0.0.1%3A43123%2F%0Ahttp%3A%2F%2Flocalhost%3A1
 */
const LOOPBACK_ORIGIN = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/;

/** The characters of a git blob id (a sha1's hex), which the host lists as `oid`. */
const GIT_OID_CHARS = 40;
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Why `value` is not the file's one key, a loopback origin: undefined when it is. */
function hostProblem(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'is not a JSON object';
  const keys = Object.keys(value);
  if (keys.join(',') !== 'url') return `holds ${JSON.stringify(keys)}, not exactly url`;
  const { url } = value as { url: unknown };
  if (typeof url !== 'string' || !LOOPBACK_ORIGIN.test(url))
    return `names ${JSON.stringify(url)}, not http://127.0.0.1:<port>`;
  return undefined;
}

/**
 * The dataset host `home`'s file names, or undefined when there is no file. A file that is not `{"url": <a loopback
 * origin>}` throws naming its path and the problem, so a mistyped file never passes as production's host (PRINCIPLES §9).
 */
export function datasetHostOf(home: string): string | undefined {
  const path = join(home, DATASET_HOST_FILE);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not JSON`);
  }
  const problem = hostProblem(value);
  if (problem !== undefined) throw new Error(`${path} ${problem}`);
  return (value as { url: string }).url;
}

/** Names `url` as the dataset host of `home`'s next daemon, written whole (temp, then rename); a host off the loopback is refused. */
export function writeDatasetHost(home: string, url: string): void {
  if (!LOOPBACK_ORIGIN.test(url))
    throw new Error(`the dataset host ${JSON.stringify(url)} is not http://127.0.0.1:<port>`);
  const path = join(home, DATASET_HOST_FILE);
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ url })}\n`);
  renameSync(temp, path);
}

/** A dataset host served on the loopback: its origin, every request's URL in order, and its close. */
export interface ServedDatasetHost {
  /** `http://127.0.0.1:<the port the OS chose>`. */
  readonly url: string;
  /** Each request's whole URL, origin and all, in the order it came. */
  readonly asked: readonly string[];
  readonly close: () => Promise<void>;
}

/** A repository's id from two path parts, each decoded. */
const repoOf = (owner: string, name: string): string => `${decodeURIComponent(owner)}/${decodeURIComponent(name)}`;

/** The body of a 200 answer to one request (JSON, or a file's text); null for a 404. */
type Answer = { readonly json: unknown } | { readonly text: string } | null;

/** The repository `owner/name` the host stages, or undefined for one it has not or answers 404 for. */
function stagedOf(host: DatasetHost, owner: string, name: string) {
  const stage = host.stages[repoOf(owner, name)];
  return stage === undefined || 'missing' in stage ? undefined : stage;
}

/** GET /api/datasets?search=<query>&…: the table's repositories, as the host's search answers them. */
function searchAnswer(host: DatasetHost, url: URL): Answer {
  const query = url.searchParams.get('search');
  const found = query === null ? undefined : host.searches[query];
  if (found === undefined) return null;
  return {
    json: found.map((f) => ({
      id: f.id,
      downloads: f.downloads,
      tags: f.licences.map((l) => `license:${l}`),
      ...(f.size === null ? {} : { mainSize: f.size }),
    })),
  };
}

/** GET /api/datasets/<owner>/<name> (its revision) and …/tree/<revision>?recursive=true (its listing). */
function repositoryAnswer(host: DatasetHost, url: URL, [owner, name, ...rest]: readonly string[]): Answer {
  if (owner === undefined || name === undefined) return null;
  const stage = stagedOf(host, owner, name);
  if (stage === undefined) return null;
  if (rest.length === 0) return { json: { id: repoOf(owner, name), sha: stage.revision } };
  const [tree, revision, ...more] = rest;
  if (tree !== 'tree' || revision !== stage.revision || more.length > 0) return null;
  if (url.searchParams.get('recursive') !== 'true') return null;
  return {
    json: Object.entries(stage.files).map(([path, text]) => {
      const digest = sha256(text);
      const size = Buffer.byteLength(text);
      return { type: 'file', path, size, oid: digest.slice(0, GIT_OID_CHARS), lfs: { oid: digest, size } };
    }),
  };
}

/** GET /datasets/<owner>/<name>/resolve/<revision>/<path>: the file's text. */
function resolveAnswer(host: DatasetHost, [owner, name, resolve, revision, ...path]: readonly string[]): Answer {
  if (owner === undefined || name === undefined || resolve !== 'resolve') return null;
  const stage = stagedOf(host, owner, name);
  if (stage === undefined || revision !== stage.revision) return null;
  const text = stage.files[path.map(decodeURIComponent).join('/')];
  return text === undefined ? null : { text };
}

/** What `host` answers a GET of `url`: null for a 404. */
function answerOf(host: DatasetHost, url: URL): Answer {
  if (url.pathname === '/api/datasets') return searchAnswer(host, url);
  const [first, second, ...rest] = url.pathname.split('/').slice(1);
  if (first === 'api' && second === 'datasets') return repositoryAnswer(host, url, rest);
  if (first === 'datasets' && second !== undefined) return resolveAnswer(host, [second, ...rest]);
  return null;
}

/**
 * Serves `host` on 127.0.0.1 at a port the OS chooses, answering the stager's GETs from its table; anything else is a
 * 404, and a method but GET a 405. Resolves once it listens.
 */
export async function serveDatasetHost(host: DatasetHost): Promise<ServedDatasetHost> {
  const asked: string[] = [];
  let origin = '';
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', origin);
    asked.push(url.href);
    if (request.method !== 'GET') {
      response.writeHead(HTTP_METHOD_NOT_ALLOWED).end();
      return;
    }
    const answer = answerOf(host, url);
    if (answer === null) response.writeHead(HTTP_NOT_FOUND, { 'content-type': 'text/plain' }).end('not found');
    else if ('json' in answer)
      response.writeHead(HTTP_OK, { 'content-type': 'application/json' }).end(JSON.stringify(answer.json));
    else response.writeHead(HTTP_OK, { 'content-type': 'application/octet-stream' }).end(answer.text);
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolveListen();
    });
  });
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    url: origin,
    asked,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.closeAllConnections();
        server.close((error) => {
          if (error === undefined) resolveClose();
          else reject(error);
        });
      }),
  };
}
