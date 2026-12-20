// `npm run api:check` (docs/plans/chat.md, step 6; R6, R24, R27): each image that exports `api` from `src/api.ts` is checked
// against the document committed beside it and against the last released one, and `--record` copies each checked
// document to the one a release holds the image to, writing nothing for any image when one fails. The command runs as the gate runs it,
// under `node --experimental-strip-types` in a child process, on fixture folders laid out as the tree is (an `images/`
// folder whose sources import the SDK as `../../../src/agent-sdk/api.js`), so that what is proven is also that
// `src/agent-sdk/api.ts` and what it imports load without a compiler.

import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'tools', 'apps', 'api-check.mts');
const NODE_FLAGS = [
  '--experimental-strip-types',
  '--disable-warning=ExperimentalWarning',
  '--import',
  join(REPO, 'tools', 'demos', 'register.mjs'),
];

const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** An empty tree with the repo's `src` linked in, so that an image's `../../../src/agent-sdk/api.js` finds the SDK. */
function newTree(): string {
  const root = mkdtempSync(join(tmpdir(), 'asha-api-check-'));
  made.push(root);
  symlinkSync(join(REPO, 'src'), join(root, 'src'));
  mkdirSync(join(root, 'images'));
  return root;
}

const COUNTER = `{ type: 'object', properties: { id: { type: 'string', maxLength: 40 }, value: { type: 'integer' } }, required: ['id', 'value'] }`;
const ONLY_ID = `{ type: 'object', properties: { id: { type: 'string', maxLength: 40 } }, required: ['id'] }`;

/** An image's `src/api.ts`: the routes are source text, `{ id, method, path, ..., output }` each. */
function apiSource(version: string, routes: readonly string[]): string {
  return `import { serveApi } from '../../../src/agent-sdk/api.js';

export const api = serveApi({ title: 'Counters', version: '${version}', routes: [${routes.join(', ')}] });
`;
}

function route(over: { id?: string; path?: string; output?: string; input?: string; summary?: string } = {}): string {
  const { id = 'readCounter', path = '/counters/{id}', output = COUNTER, input, summary = 'Read a counter' } = over;
  const method = input === undefined ? 'GET' : 'POST';
  return `{ id: '${id}', method: '${method}', path: '${path}', summary: '${summary}', ${
    input === undefined ? '' : `input: ${input}, `
  }output: ${output}, handle: () => Promise.resolve({ status: 200, body: { id: 'a', value: 1 } }) }`;
}

const READ = route();
const LIST = route({ id: 'listCounters', path: '/counters', output: ONLY_ID, summary: 'List the counters' });

function addImage(root: string, name: string, source: string, files: Readonly<Record<string, string>> = {}): void {
  mkdirSync(join(root, 'images', name, 'src'), { recursive: true });
  writeFileSync(join(root, 'images', name, 'src', 'api.ts'), source);
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, 'images', name, file), text);
}

interface Outcome {
  readonly code: number;
  readonly out: string[];
}

async function apiCheck(root: string, ...args: string[]): Promise<Outcome> {
  try {
    const { stdout } = await run(process.execPath, [...NODE_FLAGS, SCRIPT, '--root', root, ...args], {
      encoding: 'utf8',
    });
    return { code: 0, out: stdout.split('\n').filter((line) => line !== '') };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: failed.code ?? -1,
      out: `${failed.stdout ?? ''}${failed.stderr ?? ''}`.split('\n').filter((line) => line !== ''),
    };
  }
}

/** The document an image's source builds, as the check writes it: what `--write` leaves in `openapi.json`. */
async function written(root: string, name: string): Promise<string> {
  await apiCheck(root, '--write');
  return readFileSync(join(root, 'images', name, 'openapi.json'), 'utf8');
}

describe('api:check', () => {
  it('finds no image with an API in a tree whose images have none, and passes', async () => {
    const root = newTree();
    mkdirSync(join(root, 'images', 'plain', 'src'), { recursive: true });
    writeFileSync(join(root, 'images', 'plain', 'src', 'main.ts'), 'export {};\n');
    expect(await apiCheck(root)).toEqual({ code: 0, out: ['api:check: no image has an API'] });
    expect(await apiCheck(newTree())).toEqual({ code: 0, out: ['api:check: no image has an API'] });
  });

  it('writes images/<name>/openapi.json from the code with --write, and then passes, the image never having been released', async () => {
    const root = newTree();
    addImage(root, 'counter', apiSource('1.0.0', [READ, LIST]));
    expect(await apiCheck(root)).toEqual({
      code: 1,
      out: [
        'images/counter/openapi.json is missing: run `npm run api:check -- --write` and commit the file',
        'images/counter has never been released, so there is no released document to hold it to',
        'api:check: 1 image(s) with an API, 1 problem(s)',
      ],
    });
    expect(await apiCheck(root, '--write')).toEqual({
      code: 0,
      out: [
        'images/counter/openapi.json written',
        'images/counter has never been released, so there is no released document to hold it to',
        'api:check: 1 image(s) with an API, 0 problem(s)',
      ],
    });
    const document = JSON.parse(readFileSync(join(root, 'images', 'counter', 'openapi.json'), 'utf8')) as {
      openapi: string;
      info: unknown;
      paths: Record<string, unknown>;
    };
    expect(document.openapi).toBe('3.2.0');
    expect(document.info).toEqual({ title: 'Counters', version: '1.0.0' });
    expect(Object.keys(document.paths)).toEqual(['/counters/{id}', '/counters']);
    expect(await apiCheck(root)).toEqual({
      code: 0,
      out: [
        'images/counter has never been released, so there is no released document to hold it to',
        'api:check: 1 image(s) with an API, 0 problem(s)',
      ],
    });
  });

  it('fails when the committed document is not the one the code builds, however small the difference', async () => {
    const root = newTree();
    addImage(root, 'counter', apiSource('1.0.0', [READ]));
    const committed = JSON.parse(await written(root, 'counter')) as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    // The summary of an operation changed in the code since the committed copy was written.
    addImage(root, 'counter', apiSource('1.0.0', [route({ summary: 'Read one counter' })]));
    expect(await apiCheck(root)).toEqual({
      code: 1,
      out: [
        'images/counter/openapi.json is not the document images/counter/src/api.ts builds: run `npm run api:check -- --write` and commit the file',
        'images/counter has never been released, so there is no released document to hold it to',
        'api:check: 1 image(s) with an API, 1 problem(s)',
      ],
    });
    expect(committed.paths['/counters/{id}']?.['get']?.['summary']).toBe('Read a counter');
  });

  it('does not mind the committed copy`s key order or white space: it is compared as data', async () => {
    const root = newTree();
    addImage(root, 'counter', apiSource('1.0.0', [READ]));
    const text = await written(root, 'counter');
    const reordered = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(reordered);
      if (typeof value !== 'object' || value === null) return value;
      return Object.fromEntries(
        Object.entries(value)
          .reverse()
          .map(([key, each]) => [key, reordered(each)]),
      );
    };
    writeFileSync(join(root, 'images', 'counter', 'openapi.json'), JSON.stringify(reordered(JSON.parse(text))));
    expect((await apiCheck(root)).code).toBe(0);
  });

  describe('against the last released document (R6: "without a higher major")', () => {
    /** An image whose released document is what `released` builds, and whose code and committed copy are `current`. */
    async function released(
      releasedRoutes: readonly string[],
      currentVersion: string,
      currentRoutes: readonly string[],
    ) {
      const root = newTree();
      addImage(root, 'counter', apiSource('1.0.0', releasedRoutes));
      const releasedText = await written(root, 'counter');
      writeFileSync(join(root, 'images', 'counter', 'openapi.released.json'), releasedText);
      addImage(root, 'counter', apiSource(currentVersion, currentRoutes));
      await apiCheck(root, '--write');
      return apiCheck(root);
    }

    it('passes for a document that is the released one, and for one that only adds', async () => {
      const same = await released([READ], '1.0.0', [READ]);
      expect(same).toEqual({
        code: 0,
        out: [
          'images/counter: holds to the released document of major 1',
          'api:check: 1 image(s) with an API, 0 problem(s)',
        ],
      });
      // A new operation, and a new optional field of an answer, are not breaking: the minor version moves.
      const added = await released([READ], '1.1.0', [
        route({
          output: `{ type: 'object', properties: { id: { type: 'string', maxLength: 40 }, value: { type: 'integer' }, note: { type: 'string', maxLength: 40 } }, required: ['id', 'value'] }`,
        }),
        LIST,
      ]);
      expect(added.code).toBe(0);
    });

    const MAKE_NAME = `{ type: 'object', properties: { name: { type: 'string', maxLength: 40 } } }`;
    it.each([
      { what: 'an operation removed', previous: [READ], current: [LIST], why: 'the operation was removed' },
      {
        what: 'a field of an answer removed',
        previous: [READ],
        current: [route({ output: ONLY_ID })],
        why: 'field was removed',
      },
      {
        what: 'a new required input',
        previous: [route({ id: 'makeCounter', path: '/counters', input: MAKE_NAME })],
        current: [
          route({
            id: 'makeCounter',
            path: '/counters',
            input: `{ type: 'object', properties: { name: { type: 'string', maxLength: 40 } }, required: ['name'] }`,
          }),
        ],
        why: 'the input field became required',
      },
    ])('fails for $what, while the major is the same', async ({ previous, current, why }) => {
      const outcome = await released(previous, '1.2.0', current);
      expect(outcome.code).toBe(1);
      const line = outcome.out.find((each) => each.startsWith('images/counter: breaks')) ?? '';
      expect(line).toContain('breaks the released document without a higher major (still 1): ');
      expect(line).toContain(why);
      expect(outcome.out.at(-1)).toBe('api:check: 1 image(s) with an API, 1 problem(s)');
    });

    it('passes for the same breaking change under a higher major', async () => {
      const outcome = await released([READ], '2.0.0', [LIST]);
      expect(outcome).toEqual({
        code: 0,
        out: [
          'images/counter: holds to the released document of major 1',
          'api:check: 1 image(s) with an API, 0 problem(s)',
        ],
      });
    });

    it('fails when the major went down', async () => {
      const root = newTree();
      addImage(root, 'counter', apiSource('2.0.0', [READ]));
      writeFileSync(join(root, 'images', 'counter', 'openapi.released.json'), await written(root, 'counter'));
      addImage(root, 'counter', apiSource('1.0.0', [READ]));
      await apiCheck(root, '--write');
      expect((await apiCheck(root)).out).toContain('images/counter: the major version went down, from 2 to 1');
    });

    it('fails, naming the file and the place, for a released document that is no document of the subset', async () => {
      const root = newTree();
      addImage(root, 'counter', apiSource('1.0.0', [READ]));
      await apiCheck(root, '--write');
      writeFileSync(join(root, 'images', 'counter', 'openapi.released.json'), JSON.stringify({ openapi: '3.0.0' }));
      const outcome = await apiCheck(root);
      expect(outcome.code).toBe(1);
      expect(outcome.out).toContain('images/counter/openapi.released.json: /info: is required');
    });
  });

  it('fails an image whose src/api.ts exports no api, or whose routes the document rules refuse, naming the file and, for a refusal, the place', async () => {
    const root = newTree();
    addImage(root, 'bare', 'export const nothing = 1;\n');
    addImage(root, 'refused', apiSource('1.0.0', [READ, route({ id: 'readCounter', path: '/other' })]));
    const outcome = await apiCheck(root);
    expect(outcome).toEqual({
      code: 1,
      out: [
        'images/bare/src/api.ts: it does not export `api`, the result of serveApi',
        'images/refused/src/api.ts: /paths/~1other/get/operationId: is already used by /paths/~1counters~1{id}/get',
        'api:check: 2 image(s) with an API, 2 problem(s)',
      ],
    });
  });

  it('checks every image, in name order, and reports a failing one without stopping at it', async () => {
    const root = newTree();
    addImage(root, 'zed', apiSource('1.0.0', [LIST]));
    addImage(root, 'alpha', apiSource('1.0.0', [READ]));
    await apiCheck(root, '--write');
    writeFileSync(join(root, 'images', 'alpha', 'openapi.json'), '{}');
    const outcome = await apiCheck(root);
    expect(outcome.code).toBe(1);
    expect(outcome.out.filter((line) => line.includes('images/')).map((line) => line.split(' ')[0])).toEqual([
      'images/alpha/openapi.json',
      'images/alpha',
      'images/zed',
    ]);
    expect(outcome.out.at(-1)).toBe('api:check: 2 image(s) with an API, 1 problem(s)');
  });

  describe('an image whose src/api.ts is gone while its document stays', () => {
    const gone = async (files: readonly string[]) => {
      const root = newTree();
      addImage(root, 'counter', apiSource('1.0.0', [READ]));
      await apiCheck(root, '--write');
      await apiCheck(root, '--record');
      rmSync(join(root, 'images', 'counter', 'src', 'api.ts'));
      for (const file of ['openapi.json', 'openapi.released.json'])
        if (!files.includes(file)) rmSync(join(root, 'images', 'counter', file));
      return root;
    };

    it.each([
      {
        what: 'its document and its record',
        files: ['openapi.json', 'openapi.released.json'],
        named: 'images/counter/openapi.json and images/counter/openapi.released.json',
        verb: 'are',
        them: 'them',
      },
      {
        what: 'its document alone',
        files: ['openapi.json'],
        named: 'images/counter/openapi.json',
        verb: 'is',
        them: 'it',
      },
      {
        what: 'its record alone',
        files: ['openapi.released.json'],
        named: 'images/counter/openapi.released.json',
        verb: 'is',
        them: 'it',
      },
    ])('fails, naming the image and what to do, when $what stay', async ({ files, named, verb, them }) => {
      const root = await gone(files);
      expect(await apiCheck(root)).toEqual({
        code: 1,
        out: [
          `images/counter/src/api.ts is missing, but ${named} ${verb} committed: restore src/api.ts, or, to remove the API on purpose, delete ${them} and commit the deletion`,
          'api:check: 1 image(s) with an API, 1 problem(s)',
        ],
      });
    });

    it('is no image with an API once its documents are deleted too', async () => {
      const root = await gone([]);
      expect(await apiCheck(root)).toEqual({ code: 0, out: ['api:check: no image has an API'] });
    });

    it('records nothing for any image while one is in that state', async () => {
      const root = await gone(['openapi.json', 'openapi.released.json']);
      addImage(root, 'other', apiSource('1.0.0', [LIST]));
      await apiCheck(root, '--write');
      const outcome = await apiCheck(root, '--record');
      expect(outcome.code).toBe(1);
      expect(outcome.out.at(-1)).toBe('api:check: 2 image(s) with an API, 1 problem(s), nothing recorded');
      expect(existsSync(join(root, 'images', 'other', 'openapi.released.json'))).toBe(false);
    });
  });

  it('still compares a test-only image`s committed document with its code (R28 skips them in the release alone)', async () => {
    const root = newTree();
    addImage(root, 'suite-fixture', apiSource('1.0.0', [READ]));
    expect((await apiCheck(root)).out[0]).toBe(
      'images/suite-fixture/openapi.json is missing: run `npm run api:check -- --write` and commit the file',
    );
  });

  describe('--record (R27): the checked document of each image kept as the one a release holds it to', () => {
    const released = (root: string, name: string): string => join(root, 'images', name, 'openapi.released.json');
    const exists = (file: string): boolean => existsSync(file);

    /** A tree of images, each with its `openapi.json` written from the code. */
    async function written_(images: Readonly<Record<string, readonly string[]>>, version = '1.0.0'): Promise<string> {
      const root = newTree();
      for (const [name, routes] of Object.entries(images)) addImage(root, name, apiSource(version, routes));
      await apiCheck(root, '--write');
      return root;
    }

    it('copies each image`s openapi.json to openapi.released.json, says what it wrote, and the check then holds to it', async () => {
      const root = await written_({ counter: [READ, LIST] });
      expect(await apiCheck(root, '--record')).toEqual({
        code: 0,
        out: [
          'images/counter has never been released, so there is no released document to hold it to',
          'images/counter/openapi.released.json recorded (version 1.0.0)',
          'api:check: 1 image(s) with an API, 0 problem(s), 1 recorded',
        ],
      });
      expect(readFileSync(released(root, 'counter'), 'utf8')).toBe(
        readFileSync(join(root, 'images', 'counter', 'openapi.json'), 'utf8'),
      );
      expect(await apiCheck(root)).toEqual({
        code: 0,
        out: [
          'images/counter: holds to the released document of major 1',
          'api:check: 1 image(s) with an API, 0 problem(s)',
        ],
      });
    });

    it('says a document already recorded is, and leaves its file as it is', async () => {
      const root = await written_({ counter: [READ] });
      await apiCheck(root, '--record');
      const before = statSync(released(root, 'counter')).mtimeMs;
      expect(await apiCheck(root, '--record')).toEqual({
        code: 0,
        out: [
          'images/counter: holds to the released document of major 1',
          'images/counter/openapi.released.json already holds this document',
          'api:check: 1 image(s) with an API, 0 problem(s), 0 recorded',
        ],
      });
      expect(statSync(released(root, 'counter')).mtimeMs).toBe(before);
    });

    it('records a document that only adds to the recorded one, replacing it', async () => {
      const root = await written_({ counter: [READ] });
      await apiCheck(root, '--record');
      addImage(root, 'counter', apiSource('1.1.0', [READ, LIST]));
      await apiCheck(root, '--write');
      expect(await apiCheck(root, '--record')).toEqual({
        code: 0,
        out: [
          'images/counter: holds to the released document of major 1',
          'images/counter/openapi.released.json recorded (version 1.1.0)',
          'api:check: 1 image(s) with an API, 0 problem(s), 1 recorded',
        ],
      });
      expect(JSON.parse(readFileSync(released(root, 'counter'), 'utf8'))).toMatchObject({
        info: { version: '1.1.0' },
      });
    });

    it('refuses an image with no openapi.json, writing nothing', async () => {
      const root = newTree();
      addImage(root, 'counter', apiSource('1.0.0', [READ]));
      expect(await apiCheck(root, '--record')).toEqual({
        code: 1,
        out: [
          'images/counter/openapi.json is missing: run `npm run api:check -- --write` and commit the file',
          'images/counter has never been released, so there is no released document to hold it to',
          'api:check: 1 image(s) with an API, 1 problem(s), nothing recorded',
        ],
      });
      expect(exists(released(root, 'counter'))).toBe(false);
    });

    it('refuses an openapi.json that differs from the code, writing nothing', async () => {
      const root = await written_({ counter: [READ] });
      addImage(root, 'counter', apiSource('1.0.0', [route({ summary: 'Read one counter' })]));
      expect(await apiCheck(root, '--record')).toEqual({
        code: 1,
        out: [
          'images/counter/openapi.json is not the document images/counter/src/api.ts builds: run `npm run api:check -- --write` and commit the file',
          'images/counter has never been released, so there is no released document to hold it to',
          'api:check: 1 image(s) with an API, 1 problem(s), nothing recorded',
        ],
      });
      expect(exists(released(root, 'counter'))).toBe(false);
    });

    it('refuses a document that breaks the recorded one without a higher major, leaving the recorded one as it was', async () => {
      const root = await written_({ counter: [READ] });
      await apiCheck(root, '--record');
      const recorded = readFileSync(released(root, 'counter'), 'utf8');
      addImage(root, 'counter', apiSource('1.2.0', [LIST]));
      await apiCheck(root, '--write');
      const outcome = await apiCheck(root, '--record');
      expect(outcome.code).toBe(1);
      expect(outcome.out.find((line) => line.startsWith('images/counter: breaks'))).toContain(
        'breaks the released document without a higher major (still 1): ',
      );
      expect(outcome.out.at(-1)).toBe('api:check: 1 image(s) with an API, 1 problem(s), nothing recorded');
      expect(readFileSync(released(root, 'counter'), 'utf8')).toBe(recorded);
    });

    it('records the same breaking change under a higher major, replacing the recorded document', async () => {
      const root = await written_({ counter: [READ] });
      await apiCheck(root, '--record');
      addImage(root, 'counter', apiSource('2.0.0', [LIST]));
      await apiCheck(root, '--write');
      expect(await apiCheck(root, '--record')).toEqual({
        code: 0,
        out: [
          'images/counter: holds to the released document of major 1',
          'images/counter/openapi.released.json recorded (version 2.0.0)',
          'api:check: 1 image(s) with an API, 0 problem(s), 1 recorded',
        ],
      });
      expect(readFileSync(released(root, 'counter'), 'utf8')).toBe(
        readFileSync(join(root, 'images', 'counter', 'openapi.json'), 'utf8'),
      );
    });

    it('writes nothing for any image when the second fails: the first, which would have passed, is not recorded either', async () => {
      const root = await written_({ alpha: [READ], zed: [LIST] });
      // zed's committed copy is no longer what its code builds.
      addImage(root, 'zed', apiSource('1.0.0', [route({ id: 'listCounters', path: '/counters', output: ONLY_ID })]));
      const outcome = await apiCheck(root, '--record');
      expect(outcome).toEqual({
        code: 1,
        out: [
          'images/alpha has never been released, so there is no released document to hold it to',
          'images/zed/openapi.json is not the document images/zed/src/api.ts builds: run `npm run api:check -- --write` and commit the file',
          'images/zed has never been released, so there is no released document to hold it to',
          'api:check: 2 image(s) with an API, 1 problem(s), nothing recorded',
        ],
      });
      expect([exists(released(root, 'alpha')), exists(released(root, 'zed'))]).toEqual([false, false]);
    });

    it('records every image when all pass, in name order', async () => {
      const root = await written_({ zed: [LIST], alpha: [READ] });
      const outcome = await apiCheck(root, '--record');
      expect(outcome.code).toBe(0);
      expect(outcome.out.filter((line) => line.endsWith(')') && line.includes('recorded ('))).toEqual([
        'images/alpha/openapi.released.json recorded (version 1.0.0)',
        'images/zed/openapi.released.json recorded (version 1.0.0)',
      ]);
      expect(outcome.out.at(-1)).toBe('api:check: 2 image(s) with an API, 0 problem(s), 2 recorded');
    });

    it('finds nothing to record in a tree whose images have no API', async () => {
      expect(await apiCheck(newTree(), '--record')).toEqual({ code: 0, out: ['api:check: no image has an API'] });
    });

    it('refuses --record together with --write, which would write the committed copy it is to check', async () => {
      const root = await written_({ counter: [READ] });
      const outcome = await apiCheck(root, '--record', '--write');
      expect(outcome.code).not.toBe(0);
      expect(outcome.out.join('\n')).toContain('--record and --write cannot be given together');
      expect(exists(released(root, 'counter'))).toBe(false);
    });
  });

  it('is run by `npm run api:check`, as the gate runs it, and passes on this repository`s own images', async () => {
    const { scripts } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(scripts['api:check']).toBe(
      'node --experimental-strip-types --disable-warning=ExperimentalWarning --import ./tools/demos/register.mjs tools/apps/api-check.mts',
    );
    const { stdout } = await run(process.execPath, [...NODE_FLAGS, SCRIPT], { encoding: 'utf8', cwd: REPO });
    expect(stdout.split('\n').at(-2)).toMatch(
      /^api:check: (no image has an API|\d+ image\(s\) with an API, 0 problem\(s\))$/u,
    );
  });
});
