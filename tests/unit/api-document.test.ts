// The API document (docs/plans/chat.md, step 5; R6, R20, R21; A4): an application's own description of its REST API, in
// a small closed subset of OpenAPI 3.2. It comes from a container, so it is hostile input: every refusal names the
// place and the rule and never the value, depth and width are bounded (`nestedDeeperThan` walks a value with a stack of
// its own, 200,000 levels deep included), a GET that could match the daemon's own `/openapi.json` is refused (step 7,
// R34), and `__proto__`, `constructor` and the other names every object inherits are plain data.

import { describe, expect, it } from 'vitest';

import {
  ApiDocumentInvalid,
  breakingChanges,
  matchOperation,
  nestedDeeperThan,
  parametersProblem,
  parseApiDocument,
  problemOf,
  type ApiDocument,
  type ApiMethod,
  type ApiOperation,
  type ApiShape,
} from '../../src/shared/api-document.js';

type Json = { [key: string]: unknown };

// The rules, in the words the module gives them: a test that changed one of them would have to say so.
const MUST_BE_OBJECT = 'must be an object';
const NOT_IN_SUBSET = 'is not part of the subset';
const REF_RULE = 'a reference is not part of the subset; write the shape out';
const COMPONENTS_RULE = 'components are not part of the subset';
const REQUIRED = 'is required';
const TOO_BIG = 'holds more than 65536 bytes';
const NAME_RULE = 'must be a name of at most 64 letters, digits, _ or -, beginning with a letter or _';
const TYPE_RULE =
  'must be "object", "array", "string", "integer", "number", "boolean", or one of them first and "null" second';
const BODY_TYPE_RULE = 'must be "object" for a body';
const PARAMETER_TYPE_RULE = 'must be a string, an integer, a number, a boolean or an enum';
const ENUM_RULE = 'must be 1 to 64 distinct strings of 1 to 200 characters with no invisible character';
const NOT_A_STRING = 'must be a string';
const LISTED_VALUES = 'must be one of the listed values';
const SECRET = 'confidential-text-value';

// ---------------------------------------------------------------------------------------------------------------------
// Building documents

function obj(properties: Json, required: readonly string[] = []): Json {
  return { type: 'object', properties, ...(required.length === 0 ? {} : { required: [...required] }) };
}

function media(schema: Json): Json {
  return { content: { 'application/json': { schema } } };
}

function reply(schema: Json): Json {
  return { '200': { description: 'The answer.', ...media(schema) } };
}

function body(schema: Json): Json {
  return { required: true, ...media(schema) };
}

function operationOf(extra: Json = {}): Json {
  return {
    operationId: 'getThing',
    summary: 'Gets a thing.',
    responses: { '200': { description: 'Done.' } },
    ...extra,
  };
}

function documentOf(paths: Json, info: Json = {}): Json {
  return { openapi: '3.2.0', info: { title: 'Counter', version: '1.2.3', ...info }, paths };
}

function pathParameter(name: string, schema: Json = { type: 'string', minLength: 1, maxLength: 64 }): Json {
  return { name, in: 'path', required: true, schema };
}

function queryParameter(name: string, schema: Json, required = false): Json {
  return { name, in: 'query', required, schema };
}

const NAME: Json = { type: 'string', minLength: 1, maxLength: 40 };
const LABEL: Json = { type: 'string', enum: ['red', 'green', 'blue'] };
const COUNTER_SHAPE: Json = obj(
  {
    id: { type: 'string', minLength: 1, maxLength: 64 },
    name: NAME,
    count: { type: 'integer', minimum: 0 },
    note: { type: ['string', 'null'], maxLength: 200 },
    labels: { type: 'array', items: LABEL, maxItems: 8 },
  },
  ['id', 'name', 'count'],
);
const CHANGE_SHAPE: Json = obj(
  {
    kind: { type: 'string', enum: ['created', 'changed', 'deleted'] },
    id: { type: 'string', minLength: 1, maxLength: 64 },
    count: { type: 'integer' },
  },
  ['kind', 'id'],
);

/** The Counter's API: a literal route beside a parameter one, a query, a body of each method, and a stream. */
const COUNTER: Json = documentOf({
  '/counters': {
    get: operationOf({
      operationId: 'listCounters',
      parameters: [
        queryParameter('limit', { type: 'integer', minimum: 1, maximum: 50 }),
        queryParameter('kind', { type: 'string', enum: ['all', 'mine'] }),
        queryParameter('mine', { type: 'boolean' }),
      ],
      responses: reply(obj({ counters: { type: 'array', items: COUNTER_SHAPE, maxItems: 50 } }, ['counters'])),
    }),
    post: operationOf({
      operationId: 'createCounter',
      requestBody: body(obj({ name: NAME, labels: { type: 'array', items: LABEL, maxItems: 8 } }, ['name'])),
      responses: reply(COUNTER_SHAPE),
    }),
  },
  '/counters/stats': {
    get: operationOf({
      operationId: 'getStats',
      parameters: [
        queryParameter('since', { type: 'integer', minimum: 0 }, true),
        queryParameter('scale', { type: 'number', minimum: 0, maximum: 10 }),
      ],
      responses: reply(obj({ total: { type: 'integer' } }, ['total'])),
    }),
  },
  '/counters/{id}': {
    get: operationOf({
      operationId: 'getCounter',
      parameters: [pathParameter('id')],
      responses: reply(COUNTER_SHAPE),
    }),
    patch: operationOf({
      operationId: 'updateCounter',
      parameters: [pathParameter('id')],
      requestBody: body(obj({ name: NAME, count: { type: 'integer', minimum: 0, maximum: 1000 } })),
      responses: reply(COUNTER_SHAPE),
    }),
    delete: operationOf({
      operationId: 'deleteCounter',
      parameters: [pathParameter('id')],
      responses: reply(obj({ deleted: { type: 'boolean' } }, ['deleted'])),
    }),
  },
  '/changes': {
    get: operationOf({
      operationId: 'watchChanges',
      parameters: [queryParameter('after', { type: 'string', maxLength: 64 })],
      responses: {
        '200': { description: 'Each change.', content: { 'text/event-stream': { itemSchema: CHANGE_SHAPE } } },
      },
    }),
  },
});

/** A copy that shares nothing with `value`: `structuredClone` keeps two uses of one object one object. */
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function holder(doc: Json, keys: readonly string[]): Json {
  let at = doc;
  for (const key of keys) at = at[key] as Json;
  return at;
}

/** A copy of `doc` with the value at `keys` replaced. */
function put(doc: Json, keys: readonly string[], value: unknown): Json {
  const changed = copy(doc);
  const name = keys.at(-1);
  if (name === undefined) throw new Error('put names no key');
  holder(changed, keys.slice(0, -1))[name] = value;
  return changed;
}

/** A copy of `doc` without the value at `keys`. */
function drop(doc: Json, keys: readonly string[]): Json {
  const changed = copy(doc);
  const name = keys.at(-1);
  if (name === undefined) throw new Error('drop names no key');
  const parent: unknown = holder(changed, keys.slice(0, -1));
  if (Array.isArray(parent)) parent.splice(Number(name), 1);
  else Reflect.deleteProperty(parent as Json, name);
  return changed;
}

/** A copy of `doc` without the property `name` of the object shape at `schema`, which no longer requires it. */
function removeField(doc: Json, schema: readonly string[], name: string): Json {
  const required = (holder(doc, schema)['required'] as string[] | undefined) ?? [];
  return put(
    drop(doc, [...schema, 'properties', name]),
    [...schema, 'required'],
    required.filter((each) => each !== name),
  );
}

const CREATE = ['paths', '/counters', 'post'];
const LIST = ['paths', '/counters', 'get'];
const GET = ['paths', '/counters/{id}', 'get'];
const UPDATE = ['paths', '/counters/{id}', 'patch'];
const WATCH = ['paths', '/changes', 'get'];
const STATS = ['paths', '/counters/stats', 'get'];
const CREATE_SCHEMA = [...CREATE, 'requestBody', 'content', 'application/json', 'schema'];
const UPDATE_SCHEMA = [...UPDATE, 'requestBody', 'content', 'application/json', 'schema'];
const GET_SCHEMA = [...GET, 'responses', '200', 'content', 'application/json', 'schema'];
const LIST_SCHEMA = [...LIST, 'responses', '200', 'content', 'application/json', 'schema'];
const WATCH_ITEM = [...WATCH, 'responses', '200', 'content', 'text/event-stream', 'itemSchema'];

function sizeOf(raw: unknown): number {
  return Buffer.byteLength(JSON.stringify(raw));
}

/** The refusal `raw` gets. */
function refusal(raw: unknown): { readonly pointer: string; readonly rule: string; readonly message: string } {
  try {
    parseApiDocument(raw);
  } catch (error) {
    if (!(error instanceof ApiDocumentInvalid)) throw error;
    return { pointer: error.pointer, rule: error.rule, message: error.message };
  }
  throw new Error('the document was accepted');
}

function operation(doc: ApiDocument, id: string): ApiOperation {
  const found = doc.operations.find((each) => each.id === id);
  if (found === undefined) throw new Error(`the document has no operation ${id}`);
  return found;
}

/** The JSON of a text, so that `__proto__` is an own key as it is in a container's answer. */
function parsed(text: string): Json {
  return JSON.parse(text) as Json;
}

const ROUTES = parseApiDocument(COUNTER);

/** A valid document of exactly `bytes` bytes: the Counter's, with an operation whose answer holds enum padding. */
function padded(bytes: number): Json {
  const properties: Json = {};
  const build = (): Json =>
    put(COUNTER, ['paths', '/padding'], {
      get: operationOf({ operationId: 'padding', responses: reply(obj(properties)) }),
    });
  const chunk = (): Json => ({
    type: 'string',
    enum: Array.from({ length: 32 }, (_, i) => `${String(i).padStart(3, '0')}${'x'.repeat(197)}`),
  });
  const first = sizeOf(build());
  properties['p0'] = chunk();
  const cost = sizeOf(build()) - first;
  Reflect.deleteProperty(properties, 'p0');
  let count = 0;
  while (bytes - sizeOf(build()) >= cost + 400) properties[`p${String(count++)}`] = chunk();
  const values = ['aaa'];
  properties['last'] = { type: 'string', enum: values };
  let rest = bytes - sizeOf(build());
  while (rest > 3) {
    const length = Math.min(200, rest - 3);
    // Each value is distinct: its own number first, and as long as the room allows.
    values.push(
      length >= 4 ? `${String(values.length).padStart(3, '0')}${'b'.repeat(length - 3)}` : 'c'.repeat(length),
    );
    rest -= length + 3;
  }
  values[0] = 'a'.repeat(3 + rest);
  const doc = build();
  if (sizeOf(doc) !== bytes) throw new Error(`the padding made ${String(sizeOf(doc))} bytes, not ${String(bytes)}`);
  return doc;
}

// ---------------------------------------------------------------------------------------------------------------------

describe('parseApiDocument', () => {
  it('reads the Counter: its major, its operations in document order, and each carries its shapes (R21)', () => {
    expect(ROUTES.major).toBe(1);
    const methods: ApiMethod[] = ROUTES.operations.map((each) => each.method);
    expect(new Set(methods)).toEqual(new Set(['GET', 'POST', 'PATCH', 'DELETE']));
    expect(ROUTES.operations.map(({ id, method, path, stream }) => ({ id, method, path, stream }))).toEqual([
      { id: 'listCounters', method: 'GET', path: '/counters', stream: false },
      { id: 'createCounter', method: 'POST', path: '/counters', stream: false },
      { id: 'getStats', method: 'GET', path: '/counters/stats', stream: false },
      { id: 'getCounter', method: 'GET', path: '/counters/{id}', stream: false },
      { id: 'updateCounter', method: 'PATCH', path: '/counters/{id}', stream: false },
      { id: 'deleteCounter', method: 'DELETE', path: '/counters/{id}', stream: false },
      { id: 'watchChanges', method: 'GET', path: '/changes', stream: true },
    ]);
    expect(operation(ROUTES, 'listCounters').query).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        kind: { type: 'string', enum: ['all', 'mine'] },
        mine: { type: 'boolean' },
      },
    });
    expect(operation(ROUTES, 'getStats').query).toEqual({
      type: 'object',
      properties: { since: { type: 'integer', minimum: 0 }, scale: { type: 'number', minimum: 0, maximum: 10 } },
      required: ['since'],
    });
    expect(operation(ROUTES, 'getCounter').params).toEqual({
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, maxLength: 64 } },
      required: ['id'],
    });
    const created: ApiShape | undefined = operation(ROUTES, 'createCounter').input;
    expect(created).toEqual(obj({ name: NAME, labels: { type: 'array', items: LABEL, maxItems: 8 } }, ['name']));
    expect(operation(ROUTES, 'createCounter').output).toEqual(COUNTER_SHAPE);
    expect(operation(ROUTES, 'watchChanges').event).toEqual(CHANGE_SHAPE);
    expect(operation(ROUTES, 'watchChanges').output).toBeUndefined();
    expect(operation(ROUTES, 'deleteCounter').input).toBeUndefined();
    expect(operation(ROUTES, 'getCounter').query).toBeUndefined();
    expect(operation(ROUTES, 'listCounters').params).toBeUndefined();
    expect(operation(ROUTES, 'getCounter').event).toBeUndefined();
  });

  it('takes the major from info.version and keeps the document as data it holds itself', () => {
    expect(parseApiDocument(put(COUNTER, ['info', 'version'], '12.0.7')).major).toBe(12);
    expect(parseApiDocument(put(COUNTER, ['info', 'version'], '0.0.0')).major).toBe(0);
    expect(ROUTES.raw).toEqual(COUNTER);
  });

  it('is not changed by a later change to what it was given, and cannot itself be changed', () => {
    const given = copy(COUNTER);
    const doc = parseApiDocument(given);
    (given['info'] as Json)['version'] = '9.9.9';
    holder(given, [...CREATE_SCHEMA, 'properties', 'name'])['type'] = 'integer';
    expect(doc.raw).toEqual(COUNTER);
    expect(operation(doc, 'createCounter').input).toEqual(
      obj({ name: NAME, labels: { type: 'array', items: LABEL, maxItems: 8 } }, ['name']),
    );
    expect(Object.isFrozen(doc)).toBe(true);
    expect(Object.isFrozen(doc.operations)).toBe(true);
    expect(Object.isFrozen(doc.operations[0])).toBe(true);
    expect(Object.isFrozen(doc.raw)).toBe(true);
    expect(Object.isFrozen(operation(doc, 'createCounter').input)).toBe(true);
    expect(Object.isFrozen(operation(doc, 'listCounters').query)).toBe(true);
  });

  it('reads a nullable shape as a type with null second, and an object may be nullable', () => {
    const doc = parseApiDocument(
      put(COUNTER, GET_SCHEMA, obj({ owner: { type: ['object', 'null'], properties: { name: NAME } } })),
    );
    expect(problemOf(operation(doc, 'getCounter').output, { owner: null })).toBeUndefined();
    expect(problemOf(operation(doc, 'getCounter').output, { owner: { name: 'a' } })).toBeUndefined();
  });

  describe('refuses each construct, naming its place and the rule', () => {
    const MANY_SEGMENTS = `/${Array.from({ length: 9 }, () => 'a').join('/')}`;
    const cases: readonly (readonly [string, unknown, string, string])[] = [
      ['a document that is no object', [], '', MUST_BE_OBJECT],
      ['a document that is null', null, '', MUST_BE_OBJECT],
      ['another openapi version', put(COUNTER, ['openapi'], '3.1.0'), '/openapi', 'must be "3.2.0"'],
      ['no openapi', drop(COUNTER, ['openapi']), '/openapi', REQUIRED],
      ['no info', drop(COUNTER, ['info']), '/info', REQUIRED],
      ['no paths', drop(COUNTER, ['paths']), '/paths', REQUIRED],
      ['components', put(COUNTER, ['components'], {}), '/components', COMPONENTS_RULE],
      ['servers', put(COUNTER, ['servers'], []), '/servers', NOT_IN_SUBSET],
      ['security', put(COUNTER, ['security'], []), '/security', NOT_IN_SUBSET],
      ['webhooks', put(COUNTER, ['webhooks'], {}), '/webhooks', NOT_IN_SUBSET],
      ['info that is no object', put(COUNTER, ['info'], 'x'), '/info', MUST_BE_OBJECT],
      ['an info key', put(COUNTER, ['info', 'description'], 'x'), '/info/description', NOT_IN_SUBSET],
      ['no info.title', drop(COUNTER, ['info', 'title']), '/info/title', REQUIRED],
      [
        'an empty title',
        put(COUNTER, ['info', 'title'], ''),
        '/info/title',
        'must be 1 to 80 characters with no invisible character',
      ],
      [
        'a title of 81 characters',
        put(COUNTER, ['info', 'title'], 'x'.repeat(81)),
        '/info/title',
        'must be 1 to 80 characters with no invisible character',
      ],
      [
        'a title with a control character',
        put(COUNTER, ['info', 'title'], 'a\u001b[31mb'),
        '/info/title',
        'must be 1 to 80 characters with no invisible character',
      ],
      [
        'a version of two numbers',
        put(COUNTER, ['info', 'version'], '1.2'),
        '/info/version',
        'must be major.minor.patch',
      ],
      [
        'a version with a suffix',
        put(COUNTER, ['info', 'version'], '1.2.3-beta'),
        '/info/version',
        'must be major.minor.patch',
      ],
      [
        'a version with a leading zero',
        put(COUNTER, ['info', 'version'], '01.2.3'),
        '/info/version',
        'must be major.minor.patch',
      ],
      [
        'a version of letters',
        put(COUNTER, ['info', 'version'], '1.2.x'),
        '/info/version',
        'must be major.minor.patch',
      ],
      [
        'a version of ten digits',
        put(COUNTER, ['info', 'version'], '1234567890.0.0'),
        '/info/version',
        'must be major.minor.patch',
      ],
      [
        'a version that is no text',
        put(COUNTER, ['info', 'version'], 1.2),
        '/info/version',
        'must be major.minor.patch',
      ],
      ['paths that is no object', put(COUNTER, ['paths'], []), '/paths', MUST_BE_OBJECT],
      [
        'a path with no leading slash',
        documentOf({ counters: { get: operationOf() } }),
        '/paths/counters',
        'must begin with /',
      ],
      [
        'a path with an empty segment',
        documentOf({ '/a//b': { get: operationOf() } }),
        '/paths/~1a~1~1b',
        'has an empty segment',
      ],
      [
        'a path with a trailing slash',
        documentOf({ '/a/': { get: operationOf() } }),
        '/paths/~1a~1',
        'has an empty segment',
      ],
      ['the root path', documentOf({ '/': { get: operationOf() } }), '/paths/~1', 'has an empty segment'],
      ['a . segment', documentOf({ '/a/./b': { get: operationOf() } }), '/paths/~1a~1.~1b', 'has a dot segment'],
      ['a .. segment', documentOf({ '/a/../b': { get: operationOf() } }), '/paths/~1a~1..~1b', 'has a dot segment'],
      [
        'a parameter that does not fill its segment',
        documentOf({ '/a/x{id}': { get: operationOf() } }),
        '/paths/~1a~1x{id}',
        'has a parameter that does not fill a whole segment',
      ],
      [
        'a parameter with text after it',
        documentOf({ '/a/{id}x': { get: operationOf() } }),
        '/paths/~1a~1{id}x',
        'has a parameter that does not fill a whole segment',
      ],
      [
        'a parameter with no name',
        documentOf({ '/a/{}': { get: operationOf() } }),
        '/paths/~1a~1{}',
        'has a parameter that does not fill a whole segment',
      ],
      [
        'a parameter never closed',
        documentOf({ '/a/{id': { get: operationOf() } }),
        '/paths/~1a~1{id',
        'has a parameter that does not fill a whole segment',
      ],
      [
        'a parameter named with a space',
        documentOf({ '/a/{a b}': { get: operationOf() } }),
        '/paths/~1a~1{a b}',
        'has a parameter that does not fill a whole segment',
      ],
      [
        'a path that names a parameter twice',
        documentOf({
          '/a/{id}/b/{id}': { get: operationOf({ parameters: [pathParameter('id')] }) },
        }),
        '/paths/~1a~1{id}~1b~1{id}',
        'names a parameter twice',
      ],
      [
        'a percent escape in a path',
        documentOf({ '/a/%41': { get: operationOf() } }),
        '/paths/~1a~1%41',
        'has a character a path segment may not hold',
      ],
      [
        'a space in a path',
        documentOf({ '/a/b c': { get: operationOf() } }),
        '/paths/~1a~1b c',
        'has a character a path segment may not hold',
      ],
      [
        'a letter that is not ASCII in a path',
        documentOf({ '/café': { get: operationOf() } }),
        '/paths/~1café',
        'has a character a path segment may not hold',
      ],
      [
        'a query in a path',
        documentOf({ '/a?x=1': { get: operationOf() } }),
        '/paths/~1a?x=1',
        'has a character a path segment may not hold',
      ],
      [
        'a path of nine segments',
        documentOf({ [MANY_SEGMENTS]: { get: operationOf() } }),
        `/paths/${MANY_SEGMENTS.replaceAll('/', '~1')}`,
        'has more than 8 segments',
      ],
      [
        'a path of 201 characters',
        documentOf({ [`/${'a'.repeat(200)}`]: { get: operationOf() } }),
        `/paths/~1${'a'.repeat(199)}...`,
        'is longer than 200 characters',
      ],
      [
        'a segment of 65 characters',
        documentOf({ [`/${'a'.repeat(65)}`]: { get: operationOf() } }),
        `/paths/~1${'a'.repeat(65)}`,
        'has a segment of more than 64 characters',
      ],
      [
        'the path of the document itself',
        documentOf({ '/openapi.json': { get: operationOf() } }),
        '/paths/~1openapi.json',
        'is reserved for the document itself',
      ],
      [
        'a GET of one parameter segment, which could match the path of the document itself (R34)',
        documentOf({ '/{x}': { get: operationOf({ parameters: [pathParameter('x')] }) } }),
        '/paths/~1{x}/get',
        'could match /openapi.json, which the daemon answers itself',
      ],
      [
        'a GET of one parameter segment among other methods (R34)',
        documentOf({
          '/{name}': {
            post: operationOf({ operationId: 'makeThing', parameters: [pathParameter('name')] }),
            get: operationOf({ parameters: [pathParameter('name')] }),
          },
        }),
        '/paths/~1{name}/get',
        'could match /openapi.json, which the daemon answers itself',
      ],
      ['a path item that is no object', documentOf({ '/a': [] }), '/paths/~1a', MUST_BE_OBJECT],
      ['put', documentOf({ '/a': { put: operationOf() } }), '/paths/~1a/put', 'is not one of get, post, patch, delete'],
      [
        'head',
        documentOf({ '/a': { head: operationOf() } }),
        '/paths/~1a/head',
        'is not one of get, post, patch, delete',
      ],
      [
        'a path-level parameters list',
        documentOf({ '/a': { get: operationOf(), parameters: [] } }),
        '/paths/~1a/parameters',
        'is not one of get, post, patch, delete',
      ],
      ['a $ref beside the methods', documentOf({ '/a': { $ref: '#/components/x' } }), '/paths/~1a/$ref', REF_RULE],
      ['an operation that is no object', documentOf({ '/a': { get: 'x' } }), '/paths/~1a/get', MUST_BE_OBJECT],
      ['an operation key', put(COUNTER, [...LIST, 'tags'], ['x']), '/paths/~1counters/get/tags', NOT_IN_SUBSET],
      ['callbacks', put(COUNTER, [...LIST, 'callbacks'], {}), '/paths/~1counters/get/callbacks', NOT_IN_SUBSET],
      ['no operationId', drop(COUNTER, [...LIST, 'operationId']), '/paths/~1counters/get/operationId', REQUIRED],
      [
        'an operationId that begins with a digit',
        put(COUNTER, [...LIST, 'operationId'], '1list'),
        '/paths/~1counters/get/operationId',
        NAME_RULE,
      ],
      [
        'an operationId with a space',
        put(COUNTER, [...LIST, 'operationId'], 'list counters'),
        '/paths/~1counters/get/operationId',
        NAME_RULE,
      ],
      [
        'an operationId of 65 characters',
        put(COUNTER, [...LIST, 'operationId'], 'a'.repeat(65)),
        '/paths/~1counters/get/operationId',
        NAME_RULE,
      ],
      [
        'the reserved operationId openapi',
        put(COUNTER, [...LIST, 'operationId'], 'openapi'),
        '/paths/~1counters/get/operationId',
        'is reserved for the document itself',
      ],
      [
        'an operationId used twice',
        put(COUNTER, [...CREATE, 'operationId'], 'listCounters'),
        '/paths/~1counters/post/operationId',
        'is already used by /paths/~1counters/get',
      ],
      ['no summary', drop(COUNTER, [...LIST, 'summary']), '/paths/~1counters/get/summary', REQUIRED],
      [
        'an empty summary',
        put(COUNTER, [...LIST, 'summary'], ''),
        '/paths/~1counters/get/summary',
        'must be 1 to 200 characters with no invisible character',
      ],
      ['no responses', drop(COUNTER, [...LIST, 'responses']), '/paths/~1counters/get/responses', REQUIRED],
      [
        'a body on a GET',
        put(COUNTER, [...LIST, 'requestBody'], body(obj({}))),
        '/paths/~1counters/get/requestBody',
        'is only allowed on POST and PATCH',
      ],
      [
        'a body on a DELETE',
        put(COUNTER, ['paths', '/counters/{id}', 'delete', 'requestBody'], body(obj({}))),
        '/paths/~1counters~1{id}/delete/requestBody',
        'is only allowed on POST and PATCH',
      ],
      [
        'a body not marked required',
        put(COUNTER, [...CREATE, 'requestBody', 'required'], false),
        '/paths/~1counters/post/requestBody/required',
        'must be true',
      ],
      [
        'a body with no required',
        drop(COUNTER, [...CREATE, 'requestBody', 'required']),
        '/paths/~1counters/post/requestBody/required',
        REQUIRED,
      ],
      [
        'a body key',
        put(COUNTER, [...CREATE, 'requestBody', 'description'], 'x'),
        '/paths/~1counters/post/requestBody/description',
        NOT_IN_SUBSET,
      ],
      [
        'a body with no content',
        drop(COUNTER, [...CREATE, 'requestBody', 'content']),
        '/paths/~1counters/post/requestBody/content',
        REQUIRED,
      ],
      [
        'a body of two media types',
        put(COUNTER, [...CREATE, 'requestBody', 'content', 'application/xml'], { schema: obj({}) }),
        '/paths/~1counters/post/requestBody/content',
        'must hold exactly one media type',
      ],
      [
        'a body of no media type',
        put(COUNTER, [...CREATE, 'requestBody', 'content'], {}),
        '/paths/~1counters/post/requestBody/content',
        'must hold exactly one media type',
      ],
      [
        'a body that is text',
        put(COUNTER, [...CREATE, 'requestBody', 'content'], { 'text/plain': { schema: obj({}) } }),
        '/paths/~1counters/post/requestBody/content/text~1plain',
        'must be application/json',
      ],
      [
        'a body that is an event stream',
        put(COUNTER, [...CREATE, 'requestBody', 'content'], { 'text/event-stream': { itemSchema: obj({}) } }),
        '/paths/~1counters/post/requestBody/content/text~1event-stream',
        'must be application/json',
      ],
      [
        'a media key',
        put(COUNTER, [...CREATE, 'requestBody', 'content', 'application/json', 'example'], {}),
        '/paths/~1counters/post/requestBody/content/application~1json/example',
        NOT_IN_SUBSET,
      ],
      [
        'a body with no schema',
        put(COUNTER, [...CREATE, 'requestBody', 'content', 'application/json'], {}),
        '/paths/~1counters/post/requestBody/content/application~1json/schema',
        REQUIRED,
      ],
      [
        'a $ref as a body shape',
        put(COUNTER, CREATE_SCHEMA, { $ref: '#/components/schemas/Counter' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/$ref',
        REF_RULE,
      ],
      [
        'a body that is not an object',
        put(COUNTER, CREATE_SCHEMA, { type: 'string' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/type',
        BODY_TYPE_RULE,
      ],
      [
        'a body that is an array',
        put(COUNTER, CREATE_SCHEMA, { type: 'array', items: { type: 'string' } }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/type',
        BODY_TYPE_RULE,
      ],
      [
        'a body that may be null',
        put(COUNTER, CREATE_SCHEMA, { type: ['object', 'null'], properties: {} }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/type',
        BODY_TYPE_RULE,
      ],
      [
        'an answer that is not an object',
        put(COUNTER, GET_SCHEMA, { type: 'integer' }),
        '/paths/~1counters~1{id}/get/responses/200/content/application~1json/schema/type',
        BODY_TYPE_RULE,
      ],
      [
        'a responses that is no object',
        put(COUNTER, [...LIST, 'responses'], []),
        '/paths/~1counters/get/responses',
        MUST_BE_OBJECT,
      ],
      [
        'a 404 response',
        put(COUNTER, [...LIST, 'responses', '404'], { description: 'Missing.' }),
        '/paths/~1counters/get/responses/404',
        NOT_IN_SUBSET,
      ],
      [
        'a default response',
        put(COUNTER, [...LIST, 'responses', 'default'], { description: 'Else.' }),
        '/paths/~1counters/get/responses/default',
        NOT_IN_SUBSET,
      ],
      [
        'a 201 instead of the 200',
        put(COUNTER, [...CREATE, 'responses'], { '201': { description: 'Made.' } }),
        '/paths/~1counters/post/responses/201',
        NOT_IN_SUBSET,
      ],
      [
        'responses with no 200',
        put(COUNTER, [...CREATE, 'responses'], {}),
        '/paths/~1counters/post/responses/200',
        REQUIRED,
      ],
      [
        'a response with no description',
        drop(COUNTER, [...LIST, 'responses', '200', 'description']),
        '/paths/~1counters/get/responses/200/description',
        REQUIRED,
      ],
      [
        'a response key',
        put(COUNTER, [...LIST, 'responses', '200', 'headers'], {}),
        '/paths/~1counters/get/responses/200/headers',
        NOT_IN_SUBSET,
      ],
      [
        'a response of two media types',
        put(COUNTER, [...LIST, 'responses', '200', 'content', 'text/event-stream'], { itemSchema: obj({}) }),
        '/paths/~1counters/get/responses/200/content',
        'must hold exactly one media type',
      ],
      [
        'a response of a media type outside the two',
        put(COUNTER, [...LIST, 'responses', '200', 'content'], { 'text/html': { schema: obj({}) } }),
        '/paths/~1counters/get/responses/200/content/text~1html',
        'must be application/json or text/event-stream',
      ],
      [
        'a stream with a schema instead of an itemSchema',
        put(COUNTER, [...WATCH, 'responses', '200', 'content', 'text/event-stream'], { schema: CHANGE_SHAPE }),
        '/paths/~1changes/get/responses/200/content/text~1event-stream/schema',
        NOT_IN_SUBSET,
      ],
      [
        'a stream with no itemSchema',
        put(COUNTER, [...WATCH, 'responses', '200', 'content', 'text/event-stream'], {}),
        '/paths/~1changes/get/responses/200/content/text~1event-stream/itemSchema',
        REQUIRED,
      ],
      [
        'an itemSchema on JSON',
        put(COUNTER, [...LIST, 'responses', '200', 'content', 'application/json'], { itemSchema: obj({}) }),
        '/paths/~1counters/get/responses/200/content/application~1json/itemSchema',
        NOT_IN_SUBSET,
      ],
      [
        'a stream on a POST',
        put(COUNTER, [...CREATE, 'responses'], {
          '200': { description: 'Each.', content: { 'text/event-stream': { itemSchema: CHANGE_SHAPE } } },
        }),
        '/paths/~1counters/post/responses/200/content/text~1event-stream',
        'a stream must be a GET',
      ],
      [
        'an event that is not an object',
        put(COUNTER, WATCH_ITEM, { type: 'string' }),
        '/paths/~1changes/get/responses/200/content/text~1event-stream/itemSchema/type',
        BODY_TYPE_RULE,
      ],
      [
        'parameters that is no array',
        put(COUNTER, [...LIST, 'parameters'], {}),
        '/paths/~1counters/get/parameters',
        'must be an array',
      ],
      [
        'seventeen parameters',
        put(
          COUNTER,
          [...LIST, 'parameters'],
          Array.from({ length: 17 }, (_, i) => queryParameter(`q${String(i)}`, { type: 'string' })),
        ),
        '/paths/~1counters/get/parameters',
        'holds more than 16 parameters',
      ],
      [
        'a parameter that is no object',
        put(COUNTER, [...LIST, 'parameters'], ['x']),
        '/paths/~1counters/get/parameters/0',
        MUST_BE_OBJECT,
      ],
      [
        'a parameter key',
        put(COUNTER, [...LIST, 'parameters', '0', 'description'], 'x'),
        '/paths/~1counters/get/parameters/0/description',
        NOT_IN_SUBSET,
      ],
      [
        'a parameter with a style',
        put(COUNTER, [...LIST, 'parameters', '0', 'style'], 'form'),
        '/paths/~1counters/get/parameters/0/style',
        NOT_IN_SUBSET,
      ],
      [
        'a parameter with no name',
        drop(COUNTER, [...LIST, 'parameters', '0', 'name']),
        '/paths/~1counters/get/parameters/0/name',
        REQUIRED,
      ],
      [
        'a parameter named with a space',
        put(COUNTER, [...LIST, 'parameters', '0', 'name'], 'a b'),
        '/paths/~1counters/get/parameters/0/name',
        NAME_RULE,
      ],
      [
        'a header parameter',
        put(COUNTER, [...LIST, 'parameters', '0', 'in'], 'header'),
        '/paths/~1counters/get/parameters/0/in',
        'must be "path" or "query"',
      ],
      [
        'a parameter with no in',
        drop(COUNTER, [...LIST, 'parameters', '0', 'in']),
        '/paths/~1counters/get/parameters/0/in',
        REQUIRED,
      ],
      [
        'a parameter with no required',
        drop(COUNTER, [...LIST, 'parameters', '0', 'required']),
        '/paths/~1counters/get/parameters/0/required',
        REQUIRED,
      ],
      [
        'a parameter whose required is a word',
        put(COUNTER, [...LIST, 'parameters', '0', 'required'], 'yes'),
        '/paths/~1counters/get/parameters/0/required',
        'must be true or false',
      ],
      [
        'a path parameter that is not required',
        put(COUNTER, [...GET, 'parameters', '0', 'required'], false),
        '/paths/~1counters~1{id}/get/parameters/0/required',
        'must be true',
      ],
      [
        'a parameter with no schema',
        drop(COUNTER, [...LIST, 'parameters', '0', 'schema']),
        '/paths/~1counters/get/parameters/0/schema',
        REQUIRED,
      ],
      [
        'a query parameter that is an array',
        put(COUNTER, [...LIST, 'parameters', '0', 'schema'], { type: 'array', items: { type: 'string' } }),
        '/paths/~1counters/get/parameters/0/schema/type',
        PARAMETER_TYPE_RULE,
      ],
      [
        'a query parameter that is an object',
        put(COUNTER, [...LIST, 'parameters', '0', 'schema'], obj({})),
        '/paths/~1counters/get/parameters/0/schema/type',
        PARAMETER_TYPE_RULE,
      ],
      [
        'a query parameter that may be null',
        put(COUNTER, [...LIST, 'parameters', '0', 'schema'], { type: ['string', 'null'] }),
        '/paths/~1counters/get/parameters/0/schema/type',
        PARAMETER_TYPE_RULE,
      ],
      [
        'a parameter declared twice',
        put(COUNTER, [...LIST, 'parameters', '2'], queryParameter('limit', { type: 'integer' })),
        '/paths/~1counters/get/parameters/2',
        'is declared twice',
      ],
      [
        'a path parameter the path does not hold',
        put(COUNTER, [...LIST, 'parameters', '3'], pathParameter('id')),
        '/paths/~1counters/get/parameters/3',
        'is not a parameter of the path',
      ],
      [
        'a path parameter left undeclared',
        drop(COUNTER, [...GET, 'parameters']),
        '/paths/~1counters~1{id}/get/parameters',
        'does not declare every parameter of the path',
      ],
      [
        'a path parameter declared as a query',
        put(COUNTER, [...GET, 'parameters', '0', 'in'], 'query'),
        '/paths/~1counters~1{id}/get/parameters',
        'does not declare every parameter of the path',
      ],
      [
        'a shape that is no object',
        put(COUNTER, CREATE_SCHEMA, []),
        '/paths/~1counters/post/requestBody/content/application~1json/schema',
        MUST_BE_OBJECT,
      ],
      [
        'a shape with no type',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { maxLength: 4 }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/type',
        REQUIRED,
      ],
      [
        'a type of null alone',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'null' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/type',
        TYPE_RULE,
      ],
      [
        'a type outside the subset',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'float' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/type',
        TYPE_RULE,
      ],
      [
        'null first',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: ['null', 'string'] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/type',
        TYPE_RULE,
      ],
      [
        'three types',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: ['string', 'integer', 'null'] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/type',
        TYPE_RULE,
      ],
      [
        'two types and no null',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: ['string', 'integer'] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/type',
        TYPE_RULE,
      ],
      [
        'a 3.0 nullable',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', nullable: true }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/nullable',
        NOT_IN_SUBSET,
      ],
      [
        'a pattern',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', pattern: '^a' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/pattern',
        NOT_IN_SUBSET,
      ],
      [
        'a format',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', format: 'uuid' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/format',
        NOT_IN_SUBSET,
      ],
      [
        'additionalProperties',
        put(COUNTER, CREATE_SCHEMA, { ...obj({}), additionalProperties: true }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/additionalProperties',
        NOT_IN_SUBSET,
      ],
      [
        'oneOf',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { oneOf: [{ type: 'string' }] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/oneOf',
        NOT_IN_SUBSET,
      ],
      [
        'a default',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', default: 'x' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/default',
        NOT_IN_SUBSET,
      ],
      [
        'a description on a shape',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', description: 'x' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/description',
        NOT_IN_SUBSET,
      ],
      [
        'a $ref in a property',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { $ref: '#/components/schemas/Name' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/$ref',
        REF_RULE,
      ],
      [
        'minLength on a number',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'integer', minLength: 1 }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/minLength',
        NOT_IN_SUBSET,
      ],
      [
        'minimum on a string',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', minimum: 1 }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/minimum',
        NOT_IN_SUBSET,
      ],
      [
        'items on a string',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', items: { type: 'string' } }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/items',
        NOT_IN_SUBSET,
      ],
      [
        'properties on an array',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'labels'], { type: 'array', items: LABEL, properties: {} }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/labels/properties',
        NOT_IN_SUBSET,
      ],
      [
        'an array with no items',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'labels'], { type: 'array' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/labels/items',
        REQUIRED,
      ],
      [
        'an object with no properties',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'object' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/properties',
        REQUIRED,
      ],
      [
        'a negative maxLength',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name', 'maxLength'], -1),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/maxLength',
        'must be a whole number from 0 to 65536',
      ],
      [
        'a fractional minLength',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name', 'minLength'], 1.5),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/minLength',
        'must be a whole number from 0 to 65536',
      ],
      [
        'a maxLength over 65536',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name', 'maxLength'], 65_537),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/maxLength',
        'must be a whole number from 0 to 65536',
      ],
      [
        'a maxLength that is text',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name', 'maxLength'], '40'),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/maxLength',
        'must be a whole number from 0 to 65536',
      ],
      [
        'a maxLength below minLength',
        put(
          put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name', 'minLength'], 5),
          [...CREATE_SCHEMA, 'properties', 'name', 'maxLength'],
          4,
        ),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/maxLength',
        'must not be below minLength',
      ],
      [
        'a maxItems below minItems',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'labels'], {
          type: 'array',
          items: LABEL,
          minItems: 3,
          maxItems: 2,
        }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/labels/maxItems',
        'must not be below minItems',
      ],
      [
        'a minItems that is not whole',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'labels'], { type: 'array', items: LABEL, minItems: 0.5 }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/labels/minItems',
        'must be a whole number from 0 to 65536',
      ],
      [
        'a fractional minimum on an integer',
        put(COUNTER, [...UPDATE_SCHEMA, 'properties', 'count', 'minimum'], 0.5),
        '/paths/~1counters~1{id}/patch/requestBody/content/application~1json/schema/properties/count/minimum',
        'must be a safe integer',
      ],
      [
        'a maximum beyond the safe integers',
        put(COUNTER, [...UPDATE_SCHEMA, 'properties', 'count', 'maximum'], 2 ** 53),
        '/paths/~1counters~1{id}/patch/requestBody/content/application~1json/schema/properties/count/maximum',
        'must be a safe integer',
      ],
      [
        'a minimum that is text',
        put(COUNTER, [...UPDATE_SCHEMA, 'properties', 'count', 'minimum'], '0'),
        '/paths/~1counters~1{id}/patch/requestBody/content/application~1json/schema/properties/count/minimum',
        'must be a safe integer',
      ],
      [
        'a maximum below the minimum',
        put(
          put(COUNTER, [...UPDATE_SCHEMA, 'properties', 'count', 'minimum'], 10),
          [...UPDATE_SCHEMA, 'properties', 'count', 'maximum'],
          9,
        ),
        '/paths/~1counters~1{id}/patch/requestBody/content/application~1json/schema/properties/count/maximum',
        'must not be below minimum',
      ],
      [
        'a maximum on a number that is text',
        put(COUNTER, [...STATS, 'parameters', '1', 'schema', 'maximum'], 'ten'),
        '/paths/~1counters~1stats/get/parameters/1/schema/maximum',
        'must be a finite number',
      ],
      [
        'an empty enum',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: [] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum of numbers',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: [1, 2] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum that names a value twice',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: ['a', 'a'] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum of 65 values',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], {
          type: 'string',
          enum: Array.from({ length: 65 }, (_, i) => `v${String(i)}`),
        }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum value of 201 characters',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: ['x'.repeat(201)] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum value that is empty',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: [''] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum value with an invisible character',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: ['a\u202eb'] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum that is no list',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: 'red' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        ENUM_RULE,
      ],
      [
        'an enum on an integer',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'integer', enum: ['1'] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        NOT_IN_SUBSET,
      ],
      [
        'an enum that may be null',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: ['string', 'null'], enum: ['a'] }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/enum',
        'is only for a string that is not nullable',
      ],
      [
        'an enum with a length limit',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: ['a'], maxLength: 4 }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/name/maxLength',
        NOT_IN_SUBSET,
      ],
      [
        'properties that is no object',
        put(COUNTER, [...CREATE_SCHEMA, 'properties'], []),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties',
        MUST_BE_OBJECT,
      ],
      [
        'a property named with a space',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'a b'], { type: 'string' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/a b',
        NAME_RULE,
      ],
      [
        'a property named with a digit first',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', '1a'], { type: 'string' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/1a',
        NAME_RULE,
      ],
      [
        'a property named with a dot',
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'a.b'], { type: 'string' }),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties/a.b',
        NAME_RULE,
      ],
      [
        'sixty-five properties',
        put(
          COUNTER,
          CREATE_SCHEMA,
          obj(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`p${String(i)}`, { type: 'string' }]))),
        ),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/properties',
        'holds more than 64 properties',
      ],
      [
        'a required that is no list',
        put(COUNTER, [...CREATE_SCHEMA, 'required'], 'name'),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/required',
        'must be an array',
      ],
      [
        'a required name the object does not hold',
        put(COUNTER, [...CREATE_SCHEMA, 'required'], ['name', 'nope']),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/required/1',
        'must name a property of the object',
      ],
      [
        'a required name that is no text',
        put(COUNTER, [...CREATE_SCHEMA, 'required'], [1]),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/required/0',
        'must name a property of the object',
      ],
      [
        'a required name listed twice',
        put(COUNTER, [...CREATE_SCHEMA, 'required'], ['name', 'name']),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/required/1',
        'is listed twice',
      ],
      [
        'a required name that only every object inherits',
        put(COUNTER, [...CREATE_SCHEMA, 'required'], ['name', 'constructor']),
        '/paths/~1counters/post/requestBody/content/application~1json/schema/required/1',
        'must name a property of the object',
      ],
    ];

    it.each(cases)('%s', (_label, raw, pointer, rule) => {
      const found = refusal(raw);
      expect({ pointer: found.pointer, rule: found.rule }).toEqual({ pointer, rule });
      expect(found.message).toBe(`${pointer === '' ? '/' : pointer}: ${rule}`);
    });
  });

  it("keeps every other path of one segment or of a parameter: only a GET that could be /openapi.json is the daemon's (R34)", () => {
    const pass = documentOf({
      '/{x}': { post: operationOf({ operationId: 'postAny', parameters: [pathParameter('x')] }) },
      '/{y}/stats/all': { get: operationOf({ operationId: 'getStats', parameters: [pathParameter('y')] }) },
      '/things/{z}': { get: operationOf({ operationId: 'getThing', parameters: [pathParameter('z')] }) },
      '/openapi': { get: operationOf({ operationId: 'getOpenapi' }) },
      '/openapi.json.bak': { get: operationOf({ operationId: 'getBackup' }) },
    });
    expect(parseApiDocument(pass).operations.map((each) => each.id)).toEqual([
      'postAny',
      'getStats',
      'getThing',
      'getOpenapi',
      'getBackup',
    ]);
  });

  describe('refuses two operations that could match the same request with the same method', () => {
    const route = (path: string, id: string, method = 'get'): Json => ({
      [path]: {
        [method]: operationOf({
          operationId: id,
          parameters: [...path.matchAll(/\{(\w+)\}/g)].map((each) => pathParameter(each[1] ?? '')),
        }),
      },
    });
    const together = (...routes: Json[]): Json => documentOf(Object.assign({}, ...routes) as Json);

    it('a parameter route and a literal route do not conflict: the literal wins', () => {
      expect(() => parseApiDocument(together(route('/a/{id}', 'one'), route('/a/b', 'two')))).not.toThrow();
      expect(() => parseApiDocument(together(route('/a/b', 'two'), route('/a/{id}', 'one')))).not.toThrow();
    });

    it('two routes of different methods or different lengths do not conflict', () => {
      expect(() => parseApiDocument(together(route('/a/{id}', 'one'), route('/a/{id}', 'two', 'patch')))).not.toThrow();
      expect(() => parseApiDocument(together(route('/a/{id}', 'one'), route('/a/{id}/b', 'two')))).not.toThrow();
      expect(() => parseApiDocument(together(route('/a/b', 'one'), route('/a/c', 'two')))).not.toThrow();
    });

    it('the same path with parameters of other names is a conflict, at the later route', () => {
      expect(refusal(together(route('/a/{id}', 'one'), route('/a/{key}', 'two')))).toMatchObject({
        pointer: '/paths/~1a~1{key}/get',
        rule: 'can match the same request as /paths/~1a~1{id}/get',
      });
    });

    it('neither more specific than the other is a conflict: /a/{x}/c and /a/b/{y}', () => {
      expect(refusal(together(route('/a/{x}/c', 'one'), route('/a/b/{y}', 'two')))).toMatchObject({
        pointer: '/paths/~1a~1b~1{y}/get',
        rule: 'can match the same request as /paths/~1a~1{x}~1c/get',
      });
      expect(refusal(together(route('/a/b/{y}', 'two'), route('/a/{x}/c', 'one')))).toMatchObject({
        pointer: '/paths/~1a~1{x}~1c/get',
        rule: 'can match the same request as /paths/~1a~1b~1{y}/get',
      });
    });

    it('three routes, one pair of them in conflict', () => {
      expect(
        refusal(together(route('/a/{x}/{y}', 'one'), route('/a/b/{y}', 'two'), route('/a/{x}/c', 'three'))),
      ).toMatchObject({ pointer: '/paths/~1a~1{x}~1c/get' });
    });
  });

  describe('bounds', () => {
    const operations = (count: number): Json =>
      documentOf(
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `/p${String(i)}`,
            { get: operationOf({ operationId: `op${String(i)}` }) },
          ]),
        ),
      );

    it('64 operations pass and 65 do not, the 65th named', () => {
      expect(parseApiDocument(operations(64)).operations).toHaveLength(64);
      expect(refusal(operations(65))).toEqual({
        pointer: '/paths/~1p64/get',
        rule: 'is operation 65; at most 64 are allowed',
        message: '/paths/~1p64/get: is operation 65; at most 64 are allowed',
      });
    });

    it('counts every method of a path', () => {
      const paths: Json = {};
      for (let i = 0; i < 17; i++)
        paths[`/p${String(i)}`] = Object.fromEntries(
          ['get', 'post', 'patch', 'delete'].map((method) => [
            method,
            operationOf({ operationId: `${method}${String(i)}` }),
          ]),
        );
      expect(refusal(documentOf(paths)).pointer).toBe('/paths/~1p16/get');
    });

    it('65,536 bytes pass and 65,537 do not', () => {
      const pass = padded(65_536);
      const fail = padded(65_537);
      expect(sizeOf(pass)).toBe(65_536);
      expect(sizeOf(fail)).toBe(65_537);
      expect(parseApiDocument(pass).operations).toHaveLength(8);
      expect(refusal(fail)).toEqual({ pointer: '', rule: TOO_BIG, message: `/: ${TOO_BIG}` });
    });

    it('counts bytes, not characters', () => {
      // Four enums of 32 values of 198 euro signs: a document of under 65,536 characters, over 65,536 bytes.
      const euros = (): Json => ({
        type: 'string',
        enum: Array.from({ length: 32 }, (_, n) => `${String(n).padStart(2, '0')}${'\u20ac'.repeat(198)}`),
      });
      const wide = put(COUNTER, ['paths', '/padding'], {
        get: operationOf({
          operationId: 'padding',
          responses: reply(obj(Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`p${String(i)}`, euros()])))),
        }),
      });
      expect(JSON.stringify(wide).length).toBeLessThan(65_536);
      expect(sizeOf(wide)).toBeGreaterThan(65_536);
      expect(refusal(wide)).toMatchObject({ pointer: '', rule: TOO_BIG });
    });

    it('allows 8 levels of shape and names the 9th', () => {
      const nested = (levels: number): Json => (levels === 1 ? { type: 'string' } : obj({ a: nested(levels - 1) }));
      // The body's own object is the first level.
      expect(() => parseApiDocument(put(COUNTER, CREATE_SCHEMA, nested(8)))).not.toThrow();
      const found = refusal(put(COUNTER, CREATE_SCHEMA, nested(9)));
      expect(found.rule).toBe('is nested deeper than 8 levels');
      expect(found.pointer).toBe(
        `/paths/~1counters/post/requestBody/content/application~1json/schema${'/properties/a'.repeat(8)}`,
      );
    });

    it('allows 8 levels of arrays and names the 9th', () => {
      const nested = (levels: number): Json =>
        levels === 1 ? { type: 'string' } : { type: 'array', items: nested(levels - 1) };
      const body8 = (levels: number): Json => obj({ rows: nested(levels) });
      // the object is level 1, so 7 more.
      expect(() => parseApiDocument(put(COUNTER, CREATE_SCHEMA, body8(7)))).not.toThrow();
      const found = refusal(put(COUNTER, CREATE_SCHEMA, body8(8)));
      expect(found.rule).toBe('is nested deeper than 8 levels');
      expect(found.pointer.endsWith(`/properties/rows${'/items'.repeat(7)}`)).toBe(true);
    });
  });

  describe('hostile input', () => {
    it('refuses a document that holds itself, without overflowing the stack', () => {
      const raw = copy(COUNTER);
      (raw['info'] as Json)['self'] = raw;
      const found = refusal(raw);
      expect(found.rule).toBe('is nested deeper than 32 levels');
      expect(found.pointer).toBe(`${'/info/self'.repeat(16)}/openapi`);
    });

    it('refuses 100,000 levels of array, without overflowing the stack', () => {
      let deep: unknown = [];
      for (let i = 0; i < 100_000; i++) deep = [deep];
      expect(refusal(put(COUNTER, ['info', 'x'], deep)).rule).toBe('is nested deeper than 32 levels');
    });

    it('refuses 100,000 levels of object, without overflowing the stack', () => {
      let deep: Json = {};
      for (let i = 0; i < 100_000; i++) deep = { a: deep };
      expect(refusal(deep).rule).toBe('is nested deeper than 32 levels');
    });

    it('refuses a document of 200,000 keys by its size, having read no more than it takes to know', () => {
      const wide = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${String(i)}`, 0]));
      expect(refusal(wide)).toMatchObject({ pointer: '', rule: TOO_BIG });
    });

    it('refuses an array that claims a length it does not hold, without walking it', () => {
      const sparse = new Array<unknown>(4_000_000_000);
      expect(refusal(put(COUNTER, ['info', 'x'], sparse))).toMatchObject({ pointer: '', rule: TOO_BIG });
    });

    it('refuses a string longer than the whole document at once', () => {
      expect(refusal(put(COUNTER, ['info', 'title'], 'x'.repeat(5_000_000)))).toMatchObject({
        pointer: '',
        rule: TOO_BIG,
      });
    });

    it.each([
      ['undefined', undefined],
      ['a function', () => 1],
      ['a symbol', Symbol('x')],
      ['a bigint', 10n],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['a Date', new Date(0)],
      ['a Map', new Map()],
      [
        'a class instance',
        new (class Thing {
          readonly x = 1;
        })(),
      ],
    ])('refuses %s as no JSON data, naming where', (_label, value) => {
      expect(refusal(put(COUNTER, ['info', 'x'], value))).toEqual({
        pointer: '/info/x',
        rule: 'is not JSON data',
        message: '/info/x: is not JSON data',
      });
    });

    it('refuses an array with a hole as no JSON data', () => {
      const holey = new Array<unknown>(3);
      holey[0] = 1;
      holey[2] = 3;
      expect(refusal(put(COUNTER, ['info', 'x'], holey)).pointer).toBe('/info/x/1');
    });

    it('refuses a getter as no JSON data, and never calls it', () => {
      let calls = 0;
      const sly: Json = {};
      Object.defineProperty(sly, 'x', {
        enumerable: true,
        get: () => {
          calls++;
          return 1;
        },
      });
      expect(refusal(put(COUNTER, ['info'], { title: 'T', version: '1.0.0', sly }))).toEqual({
        pointer: '/info/sly/x',
        rule: 'is not JSON data',
        message: '/info/sly/x: is not JSON data',
      });
      expect(calls).toBe(0);
    });

    it('refuses an array whose item is a getter, and a proxy, as no JSON data', () => {
      const items: unknown[] = [1];
      Object.defineProperty(items, 1, { enumerable: true, get: () => 2 });
      expect(refusal(put(COUNTER, ['info', 'x'], items)).pointer).toBe('/info/x/1');
      expect(refusal(put(COUNTER, ['info', 'x'], new Proxy({}, {}))).pointer).toBe('/info/x');
      expect(refusal(put(COUNTER, ['info', 'x'], new Proxy([], {}))).pointer).toBe('/info/x');
    });

    it('never repeats a value: not a wrong openapi, version, title, enum value or shape type', () => {
      const raws = [
        put(COUNTER, ['openapi'], SECRET),
        put(COUNTER, ['info', 'version'], SECRET),
        put(COUNTER, ['info', 'title'], `${SECRET}\u001b`),
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'string', enum: [SECRET, SECRET] }),
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name'], { type: SECRET }),
        put(COUNTER, [...LIST, 'operationId'], SECRET.repeat(5)),
        put(COUNTER, [...LIST, 'summary'], `${SECRET}\u200b`),
        put(COUNTER, [...LIST, 'parameters', '0', 'in'], SECRET),
        put(COUNTER, [...LIST, 'parameters', '0', 'name'], SECRET.repeat(5)),
        put(COUNTER, [...CREATE_SCHEMA, 'required'], [SECRET]),
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name', 'maxLength'], SECRET),
        put(COUNTER, [...CREATE_SCHEMA, 'properties', 'name', 'minLength'], SECRET),
      ];
      for (const raw of raws) expect(refusal(raw).message).not.toContain(SECRET);
    });

    it('names a hostile key with every escape written out and cut at 200 characters', () => {
      expect(refusal(put(COUNTER, ['a\u001b[31m\u202e\nx'], 1))).toEqual({
        pointer: '/a\\u001b[31m\\u202e\\u000ax',
        rule: NOT_IN_SUBSET,
        message: '/a\\u001b[31m\\u202e\\u000ax: is not part of the subset',
      });
      const long = refusal(put(COUNTER, [SECRET.repeat(20)], 1));
      expect(long.pointer).toBe(`/${SECRET.repeat(10).slice(0, 200)}...`);
      expect(long.message.length).toBeLessThan(300);
      expect(refusal(put(COUNTER, ['a/b~c'], 1)).pointer).toBe('/a~1b~0c');
    });

    it('cuts a key between code points, never through a pair', () => {
      const key = `${'a'.repeat(199)}\u{1f600}\u{1f600}`;
      const found = refusal(put(COUNTER, [key], 1));
      expect(found.pointer).toBe(`/${'a'.repeat(199)}...`);
    });

    it('shows the whole of every valid name and path: a place is never cut short for valid input', () => {
      const long = (last: string): string => `/${'a'.repeat(64)}/${'b'.repeat(64)}/${'c'.repeat(64)}/${last}`;
      expect(long('x')).toHaveLength(197);
      const at = (last: string): ReturnType<typeof refusal> =>
        refusal(put(COUNTER, ['paths', long(last)], { get: operationOf({ operationId: 'not a name' }) }));
      const x = at('x');
      expect(x.pointer).toBe(`/paths/${long('x').replaceAll('/', '~1')}/get/operationId`);
      expect(x.rule).toBe(NAME_RULE);
      expect(at('y').pointer).not.toBe(x.pointer);
      const name = 'p'.repeat(64);
      const raw = put(COUNTER, [...CREATE_SCHEMA, 'properties', name], { type: 'string', maxLength: 0.5 });
      expect(refusal(raw).pointer).toBe(
        `/paths/~1counters/post/requestBody/content/application~1json/schema/properties/${name}/maxLength`,
      );
    });

    it('bounds the whole place at 1,024 characters, cutting between characters and never inside an escape', () => {
      const key = '\u202e'.repeat(48);
      const nest = (levels: number): Json => (levels === 0 ? {} : { [key]: nest(levels - 1) });
      const found = refusal(nest(33));
      expect(found.rule).toBe('is nested deeper than 32 levels');
      // Whole escapes of six characters, and the dots: the next one would not have fitted.
      expect(found.pointer.length).toBeLessThanOrEqual(1_024);
      expect(found.pointer.length).toBeGreaterThan(1_024 - 7);
      expect(found.pointer.endsWith('...')).toBe(true);
      // Every character of the place that is not a slash or the dots is a whole escape.
      const body = found.pointer.slice(0, -3).replaceAll('/', '').replaceAll('\\u202e', '');
      expect(body).toBe('');
      expect(found.message).toBe(`${found.pointer}: ${found.rule}`);
      // A place of 1,024 characters or fewer is whole.
      expect(refusal(put(COUNTER, [...LIST, 'summary'], 5)).pointer.length).toBeLessThan(1_024);
    });

    it('writes a lone surrogate out as an escape, and leaves a pair alone', () => {
      expect(refusal(put(COUNTER, ['a\ud800b'], 1)).pointer).toBe('/a\\ud800b');
      expect(refusal(put(COUNTER, ['\udc00'], 1)).pointer).toBe('/\\udc00');
      expect(refusal(put(COUNTER, ['a\u{1f600}b'], 1)).pointer).toBe('/a\u{1f600}b');
      for (const key of ['\ud800', 'x\udfff', `${'a'.repeat(199)}\ud83d`]) {
        const found = refusal(put(COUNTER, [key], 1));
        expect(found.message.isWellFormed()).toBe(true);
      }
    });

    it('never calls a toJSON, of an array or an object: it sizes the document from its own walk', () => {
      let calls = 0;
      const recurse = function (this: { toJSON(): unknown }): unknown {
        calls++;
        return this.toJSON();
      };
      const labels = ['red', 'green', 'blue'];
      Object.defineProperty(labels, 'toJSON', { value: recurse });
      const name = { type: 'string', maxLength: 5 };
      Object.defineProperty(name, 'toJSON', { value: recurse });
      // Built in place: `put` copies through JSON.stringify, which is the call this test keeps away from the module.
      const raw = copy(COUNTER);
      holder(raw, [...CREATE_SCHEMA, 'properties', 'labels', 'items'])['enum'] = labels;
      holder(raw, [...CREATE_SCHEMA, 'properties'])['name'] = name;
      const doc = parseApiDocument(raw);
      expect(calls).toBe(0);
      const input = operation(doc, 'createCounter').input as { properties: Json };
      expect(input.properties['name']).toEqual({ type: 'string', maxLength: 5 });
      expect(Object.hasOwn(input.properties['name'] as object, 'toJSON')).toBe(false);
    });

    it('reads __proto__, constructor and the other inherited names as data', () => {
      const raw = parsed(
        JSON.stringify(
          documentOf({
            '/things/{constructor}': {
              post: operationOf({
                operationId: 'toString',
                parameters: [pathParameter('constructor')],
                requestBody: body(obj({ x: { type: 'string' } })),
                responses: reply(obj({ valueOf: { type: 'string' } }, ['valueOf'])),
              }),
            },
          }),
        ).replace('"x":{"type":"string"}', '"__proto__":{"type":"string"},"constructor":{"type":"integer"}'),
      );
      const doc = parseApiDocument(raw);
      const thing = operation(doc, 'toString');
      expect(Object.keys((thing.input as { properties: Json }).properties)).toEqual(['__proto__', 'constructor']);
      expect(Object.keys((thing.params as { properties: Json }).properties)).toEqual(['constructor']);
      expect(problemOf(thing.input, parsed('{"__proto__":"a","constructor":1}'))).toBeUndefined();
      expect(problemOf(thing.input, parsed('{"__proto__":1}'))).toBe('/__proto__: must be a string');
      expect(problemOf(thing.input, parsed('{"constructor":"a"}'))).toBe('/constructor: must be an integer');
      expect(problemOf(thing.input, {})).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('nestedDeeperThan', () => {
  const nested = (levels: number, leaf: unknown = 0, as: 'array' | 'object' = 'object'): unknown => {
    let value = leaf;
    for (let i = 0; i < levels; i++) value = as === 'array' ? [value] : { a: value };
    return value;
  };

  it('counts the containers along a path: 32 are no deeper than 32, and 33 are, objects and arrays alike', () => {
    expect(nestedDeeperThan(nested(32), 32)).toBe(false);
    expect(nestedDeeperThan(nested(33), 32)).toBe(true);
    expect(nestedDeeperThan(nested(32, 0, 'array'), 32)).toBe(false);
    expect(nestedDeeperThan(nested(33, 0, 'array'), 32)).toBe(true);
    expect(nestedDeeperThan(nested(1), 1)).toBe(false);
    expect(nestedDeeperThan(nested(2), 1)).toBe(true);
  });

  it('finds the deep branch of a wide value, wherever it is', () => {
    const wide = { a: 1, b: [1, 2, { c: nested(40) }], d: 'x', e: null };
    expect(nestedDeeperThan(wide, 32)).toBe(true);
    expect(nestedDeeperThan({ ...wide, b: [nested(20), nested(20)] }, 32)).toBe(false);
  });

  it('is false for what holds no container, and an empty one is one level', () => {
    for (const value of [undefined, null, 0, 'text', true]) expect(nestedDeeperThan(value, 0)).toBe(false);
    expect(nestedDeeperThan([], 0)).toBe(true);
    expect(nestedDeeperThan({}, 0)).toBe(true);
    expect(nestedDeeperThan([], 1)).toBe(false);
    expect(nestedDeeperThan({}, 1)).toBe(false);
  });

  it('answers for a value nested 200,000 deep at once, with no stack of the call to overflow', () => {
    expect(nestedDeeperThan(nested(200_000), 32)).toBe(true);
    expect(nestedDeeperThan(nested(200_000, 0, 'array'), 32)).toBe(true);
    // The check is what makes JSON.stringify of such a value safe to ask of the rest.
    expect(() => JSON.stringify(nested(200_000))).toThrow(RangeError);
  });
});

describe('matchOperation', () => {
  const match = (method: string, path: string): ReturnType<typeof matchOperation> =>
    matchOperation(ROUTES, method, path);

  it('finds a literal route, a parameter route, and answers the parameters it filled', () => {
    expect(match('GET', '/counters')?.operation.id).toBe('listCounters');
    expect(match('POST', '/counters')?.operation.id).toBe('createCounter');
    expect(match('GET', '/changes')?.operation.id).toBe('watchChanges');
    const found = match('PATCH', '/counters/abc-123');
    expect(found?.operation.id).toBe('updateCounter');
    expect(found?.params).toEqual({ id: 'abc-123' });
    expect(match('GET', '/counters')?.params).toEqual({});
  });

  it('a literal segment wins over a parameter, in either order of the document', () => {
    expect(match('GET', '/counters/stats')?.operation.id).toBe('getStats');
    expect(match('GET', '/counters/stats')?.params).toEqual({});
    expect(match('GET', '/counters/statistics')?.operation.id).toBe('getCounter');
    const reversed = parseApiDocument({
      ...COUNTER,
      paths: Object.fromEntries(Object.entries(COUNTER['paths'] as Json).reverse()),
    });
    expect(matchOperation(reversed, 'GET', '/counters/stats')?.operation.id).toBe('getStats');
    expect(matchOperation(reversed, 'GET', '/counters/x')?.operation.id).toBe('getCounter');
  });

  it('a more specific route wins over a less specific one that has more literals elsewhere', () => {
    const doc = parseApiDocument(
      documentOf({
        '/a/{x}/{y}': {
          get: operationOf({ operationId: 'two', parameters: [pathParameter('x'), pathParameter('y')] }),
        },
        '/a/b/{y}': { get: operationOf({ operationId: 'one', parameters: [pathParameter('y')] }) },
        '/a/b/c': { get: operationOf({ operationId: 'zero' }) },
      }),
    );
    expect(matchOperation(doc, 'GET', '/a/b/c')?.operation.id).toBe('zero');
    expect(matchOperation(doc, 'GET', '/a/b/d')).toMatchObject({ operation: { id: 'one' }, params: { y: 'd' } });
    expect(matchOperation(doc, 'GET', '/a/z/d')).toMatchObject({
      operation: { id: 'two' },
      params: { x: 'z', y: 'd' },
    });
  });

  it('matches by the exact method and answers nothing for another', () => {
    expect(match('DELETE', '/counters')).toBeUndefined();
    expect(match('GET', '/changes/x')).toBeUndefined();
    expect(match('get', '/counters')).toBeUndefined();
    expect(match('HEAD', '/counters')).toBeUndefined();
    expect(match('OPTIONS', '/counters')).toBeUndefined();
    expect(match('PUT', '/counters/a')).toBeUndefined();
    expect(match('', '/counters')).toBeUndefined();
    expect(match('constructor', '/counters')).toBeUndefined();
  });

  it('decodes a parameter once: a percent escape is its UTF-8 bytes, and %25 is a percent', () => {
    expect(match('GET', '/counters/a%20b')?.params).toEqual({ id: 'a b' });
    expect(match('GET', '/counters/caf%C3%A9')?.params).toEqual({ id: 'café' });
    expect(match('GET', '/counters/caf%c3%a9')?.params).toEqual({ id: 'café' });
    expect(match('GET', '/counters/%F0%9F%98%80')?.params).toEqual({ id: '\u{1f600}' });
    expect(match('GET', '/counters/a%252Fb')?.params).toEqual({ id: 'a%2Fb' });
    expect(match('GET', '/counters/a%25')?.params).toEqual({ id: 'a%' });
    expect(match('GET', "/counters/a:@!$&'()*+,;=-._~")?.params).toEqual({ id: "a:@!$&'()*+,;=-._~" });
  });

  it('decodes a literal segment too: %63ounters is counters', () => {
    expect(match('GET', '/%63ounters')?.operation.id).toBe('listCounters');
    expect(match('GET', '/counters/%73tats')?.operation.id).toBe('getStats');
  });

  it.each([
    ['.. in a parameter', '/counters/..'],
    ['. in a parameter', '/counters/.'],
    ['an encoded .. in a parameter', '/counters/%2e%2e'],
    ['an encoded .. in capitals', '/counters/%2E%2E'],
    ['a half-encoded ..', '/counters/.%2e'],
    ['a half-encoded ..', '/counters/%2e.'],
    ['an encoded .', '/counters/%2e'],
    ['.. in a literal position', '/counters/../counters'],
    ['.. before a route', '/../counters'],
    ['. before a route', '/./counters'],
    ['an encoded slash', '/counters/a%2Fb'],
    ['an encoded slash in lower case', '/counters/a%2fb'],
    ['an encoded slash alone', '/counters/%2F'],
    ['an encoded slash in a literal position', '/counters%2Fstats'],
    ['an empty segment between', '/counters//stats'],
    ['an empty segment at the end', '/counters/'],
    ['an empty segment at the start', '//counters'],
    ['an empty last parameter', '/counters/a/'],
    ['the root', '/'],
    ['nothing', ''],
    ['no leading slash', 'counters'],
    ['a malformed escape at the end', '/counters/a%'],
    ['a malformed escape of one digit', '/counters/a%4'],
    ['a malformed escape of non-digits', '/counters/a%zz'],
    ['a malformed escape of one non-digit', '/counters/a%4z'],
    ['bytes that are no UTF-8', '/counters/%ff'],
    ['a truncated UTF-8 sequence', '/counters/%C3'],
    ['an overlong UTF-8 sequence', '/counters/%C0%AF'],
    ['a surrogate in UTF-8', '/counters/%ED%A0%80'],
    ['a NUL', '/counters/a%00b'],
    ['a newline', '/counters/a%0Ab'],
    ['an escape character', '/counters/a%1Bb'],
    ['a DEL', '/counters/a%7Fb'],
    ['a C1 control', '/counters/a%C2%85b'],
    ['a direction override', '/counters/a%E2%80%AEb'],
    ['a byte order mark', '/counters/%EF%BB%BFa'],
    ['a zero-width space', '/counters/a%E2%80%8Bb'],
    ['a no-break space', '/counters/a%C2%A0b'],
    ['a line separator', '/counters/a%E2%80%A8b'],
    ['a variation selector', '/counters/a%EF%B8%8Fb'],
    ['a raw newline', '/counters/a\nb'],
    ['a raw space', '/counters/a b'],
    ['a raw query', '/counters/a?x=1'],
    ['a raw fragment', '/counters/a#x'],
    ['a raw backslash', '/counters/a\\b'],
    ['a raw letter that is not ASCII', '/counters/café'],
    ['a path of 1,025 characters', `/counters/${'a'.repeat(1_015)}`],
    ['nine segments', '/counters/a/b/c/d/e/f/g/h'],
  ])('matches nothing for %s', (_label, path) => {
    expect(match('GET', path)).toBeUndefined();
    expect(match('PATCH', path)).toBeUndefined();
    expect(match('DELETE', path)).toBeUndefined();
  });

  it('a 1,024-character path still matches', () => {
    expect(match('GET', `/counters/${'a'.repeat(1_014)}`)?.params).toEqual({ id: 'a'.repeat(1_014) });
  });

  it('answers the parameters as plain data: __proto__ and constructor as names, and as values', () => {
    const doc = parseApiDocument(
      parsed(
        '{"openapi":"3.2.0","info":{"title":"T","version":"1.0.0"},"paths":{"/things/{__proto__}/{constructor}":' +
          '{"get":{"operationId":"toString","summary":"S","parameters":[' +
          '{"name":"__proto__","in":"path","required":true,"schema":{"type":"string"}},' +
          '{"name":"constructor","in":"path","required":true,"schema":{"type":"string"}}],' +
          '"responses":{"200":{"description":"D"}}}}}}',
      ),
    );
    const found = matchOperation(doc, 'GET', '/things/__proto__/constructor');
    expect(found).toBeDefined();
    const params = found?.params ?? {};
    expect(Object.keys(params)).toEqual(['__proto__', 'constructor']);
    expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(params, '__proto__')?.value).toBe('__proto__');
    expect(Object.getOwnPropertyDescriptor(params, 'constructor')?.value).toBe('constructor');
  });

  it('finds no route for a request of an inherited name', () => {
    for (const path of ['/constructor', '/__proto__', '/toString', '/hasOwnProperty', '/counters/constructor/x'])
      expect(match('GET', path)).toBeUndefined();
    expect(match('GET', '/counters/constructor')?.params).toEqual({ id: 'constructor' });
    expect(match('GET', '/counters/__proto__')?.params).toEqual({ id: '__proto__' });
  });

  it('answers nothing for a document it was not built from, rather than guess between equals', () => {
    const twin: ApiOperation = { id: 'a', method: 'GET', path: '/x/{id}', stream: false };
    const other: ApiOperation = { id: 'b', method: 'GET', path: '/x/{key}', stream: false };
    expect(matchOperation({ major: 1, operations: [twin, other], raw: {} }, 'GET', '/x/1')).toBeUndefined();
    const broken: ApiOperation = { id: 'c', method: 'GET', path: '/x//{id}', stream: false };
    expect(matchOperation({ major: 1, operations: [broken], raw: {} }, 'GET', '/x/1')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('problemOf', () => {
  const GOOD = { id: 'c1', name: 'Clicks', count: 3 };

  it('accepts a value that fits, and names no problem', () => {
    expect(problemOf(COUNTER_SHAPE, GOOD)).toBeUndefined();
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, note: null, labels: ['red', 'blue'] })).toBeUndefined();
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, note: 'x' })).toBeUndefined();
  });

  it('names the place and the rule: /name: must be a string', () => {
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: 5 })).toBe('/name: must be a string');
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: null })).toBe('/name: must be a string');
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: ['a'] })).toBe('/name: must be a string');
  });

  it('names the whole value as /', () => {
    expect(problemOf(COUNTER_SHAPE, 'x')).toBe('/: must be an object');
    expect(problemOf(COUNTER_SHAPE, null)).toBe('/: must be an object');
    expect(problemOf(COUNTER_SHAPE, [])).toBe('/: must be an object');
    expect(problemOf(COUNTER_SHAPE, undefined)).toBe('/: must be an object');
    expect(problemOf({ type: 'string' }, 5)).toBe('/: must be a string');
    expect(problemOf({ type: 'string' }, 'x')).toBeUndefined();
  });

  it.each([
    ['a Map', new Map()],
    ['a Date', new Date(0)],
    ['a function', () => 1],
    ['a symbol', Symbol('x')],
    ['a bigint', 10n],
    [
      'a class instance',
      new (class Thing {
        readonly x = 1;
      })(),
    ],
  ])('is no object: %s', (_label, value) => {
    expect(problemOf(COUNTER_SHAPE, value)).toBe('/: must be an object');
    expect(problemOf({ type: 'string' }, value)).toBe('/: must be a string');
  });

  it('takes an object with no prototype for an object', () => {
    expect(problemOf(COUNTER_SHAPE, Object.assign(Object.create(null) as Json, GOOD))).toBeUndefined();
  });

  it('names an integer that is not one: a fraction, text, NaN, Infinity, null, a number beyond the safe integers', () => {
    for (const value of [1.5, '1', Number.NaN, Number.POSITIVE_INFINITY, null, 2 ** 53, true, [1]])
      expect(problemOf(COUNTER_SHAPE, { ...GOOD, count: value })).toBe('/count: must be an integer');
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, count: 2 ** 53 - 1 })).toBeUndefined();
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, count: 0 })).toBeUndefined();
  });

  it('a number is finite, a fraction is one', () => {
    const shape = obj({ x: { type: 'number' } });
    expect(problemOf(shape, { x: 1.5 })).toBeUndefined();
    expect(problemOf(shape, { x: -1e300 })).toBeUndefined();
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '1', null])
      expect(problemOf(shape, { x: value })).toBe('/x: must be a number');
  });

  it('a boolean is true or false', () => {
    const shape = obj({ x: { type: 'boolean' } });
    expect(problemOf(shape, { x: false })).toBeUndefined();
    for (const value of [0, 1, 'true', null]) expect(problemOf(shape, { x: value })).toBe('/x: must be a boolean');
  });

  it('holds a number to its minimum and maximum, each end allowed', () => {
    const shape = obj({ n: { type: 'integer', minimum: 2, maximum: 5 } });
    expect(problemOf(shape, { n: 2 })).toBeUndefined();
    expect(problemOf(shape, { n: 5 })).toBeUndefined();
    expect(problemOf(shape, { n: 1 })).toBe('/n: must be at least 2');
    expect(problemOf(shape, { n: 6 })).toBe('/n: must be at most 5');
    expect(problemOf(obj({ n: { type: 'number', minimum: 0.5 } }), { n: 0.25 })).toBe('/n: must be at least 0.5');
  });

  it('holds a string to its length in code points, each end allowed', () => {
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: '' })).toBe('/name: must be at least 1 characters long');
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: 'x'.repeat(40) })).toBeUndefined();
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: 'x'.repeat(41) })).toBe(
      '/name: must be at most 40 characters long',
    );
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: '\u{1f600}'.repeat(40) })).toBeUndefined();
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: '\u{1f600}'.repeat(41) })).toBe(
      '/name: must be at most 40 characters long',
    );
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, name: '\ud800'.repeat(41) })).toBe(
      '/name: must be at most 40 characters long',
    );
  });

  it('allows null only where the type says so, and says so', () => {
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, note: 5 })).toBe('/note: must be a string or null');
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, note: 'x'.repeat(201) })).toBe(
      '/note: must be at most 200 characters long',
    );
    expect(problemOf({ type: ['integer', 'null'] }, 'x')).toBe('/: must be an integer or null');
    expect(problemOf({ type: ['integer', 'null'] }, null)).toBeUndefined();
    expect(problemOf({ type: ['array', 'null'], items: { type: 'string' } }, 'x')).toBe('/: must be an array or null');
    expect(problemOf({ type: ['object', 'null'], properties: {} }, 1)).toBe('/: must be an object or null');
    expect(problemOf({ type: ['boolean', 'null'] }, 1)).toBe('/: must be a boolean or null');
    expect(problemOf({ type: ['number', 'null'] }, 'x')).toBe('/: must be a number or null');
  });

  it('holds a string to an enum, and does not list the values', () => {
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, labels: ['red'] })).toBeUndefined();
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, labels: ['red', 'pink'] })).toBe(`/labels/1: ${LISTED_VALUES}`);
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, labels: ['RED'] })).toBe(`/labels/0: ${LISTED_VALUES}`);
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, labels: [1] })).toBe(`/labels/0: ${NOT_A_STRING}`);
    expect(problemOf(LABEL, 'constructor')).toBe(`/: ${LISTED_VALUES}`);
    expect(problemOf(LABEL, 'red')).toBeUndefined();
  });

  it('holds an array to its length before it reads an item, and each item to its shape', () => {
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, labels: Array.from({ length: 9 }, () => 'red') })).toBe(
      '/labels: must have at most 8 items',
    );
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, labels: 'red' })).toBe('/labels: must be an array');
    expect(problemOf({ type: 'array', items: { type: 'string' }, minItems: 2 }, ['a'])).toBe(
      '/: must have at least 2 items',
    );
    expect(problemOf({ type: 'array', items: { type: 'string' }, minItems: 2 }, ['a', 'b'])).toBeUndefined();
    expect(
      problemOf(obj({ rows: { type: 'array', items: COUNTER_SHAPE } }), { rows: [GOOD, { ...GOOD, count: 'x' }] }),
    ).toBe('/rows/1/count: must be an integer');
  });

  it('does not read one item of an array that is over its length', () => {
    const touched: string[] = [];
    const watched = new Proxy(new Array<unknown>(1_000_000).fill('red'), {
      get(target, property, receiver): unknown {
        if (typeof property === 'string' && property !== 'length') touched.push(property);
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, labels: watched })).toBe('/labels: must have at most 8 items');
    expect(touched).toEqual([]);
  });

  it('names an unknown field first, then a missing one, then the first property that does not fit', () => {
    expect(problemOf(COUNTER_SHAPE, { ...GOOD, extra: 1 })).toBe('/extra: unknown field');
    expect(problemOf(COUNTER_SHAPE, { name: 5, extra: 1 })).toBe('/extra: unknown field');
    expect(problemOf(COUNTER_SHAPE, { name: 5 })).toBe('/id: is required');
    expect(problemOf(COUNTER_SHAPE, { id: 'c', count: 'x', name: 5 })).toBe('/name: must be a string');
    expect(problemOf(COUNTER_SHAPE, {})).toBe('/id: is required');
    expect(problemOf(obj({ a: { type: 'string' } }, ['a']), { a: undefined })).toBe('/a: must be a string');
  });

  it('names the nested place, an unknown field inside an array of objects included', () => {
    const shape = obj({ counters: { type: 'array', items: COUNTER_SHAPE } }, ['counters']);
    expect(problemOf(shape, { counters: [GOOD, { ...GOOD, bogus: true }] })).toBe('/counters/1/bogus: unknown field');
    expect(problemOf(shape, { counters: [GOOD, { id: 'x' }] })).toBe('/counters/1/name: is required');
  });

  it('escapes a key in the place, as a JSON pointer does', () => {
    expect(problemOf(obj({}), parsed('{"a/b":1}'))).toBe('/a~1b: unknown field');
    expect(problemOf(obj({}), parsed('{"a~b":1}'))).toBe('/a~0b: unknown field');
    expect(problemOf(obj({}), parsed('{"":1}'))).toBe('/: unknown field');
  });

  it('writes a hostile key out as visible escapes and cuts it, as the document does', () => {
    expect(problemOf(obj({}), parsed('{"a\\u001b[31m\\nforged: line":1}'))).toBe(
      '/a\\u001b[31m\\u000aforged: line: unknown field',
    );
    const long = problemOf(obj({}), parsed(`{"${'k'.repeat(100_000)}":1}`));
    expect(long).toBe(`/${'k'.repeat(200)}...: unknown field`);
    expect(problemOf(obj({}), parsed(`{"${'k'.repeat(200)}":1}`))).toBe(`/${'k'.repeat(200)}: unknown field`);
  });

  it('shows a key of the value whole up to the longest valid name and path, then cuts it', () => {
    expect(problemOf(obj({}), parsed(`{"${'k'.repeat(64)}":1}`))).toBe(`/${'k'.repeat(64)}: unknown field`);
    expect(problemOf(obj({}), parsed(`{"${'k'.repeat(201)}":1}`))).toBe(`/${'k'.repeat(200)}...: unknown field`);
  });

  it('writes a lone surrogate of a key out as an escape', () => {
    expect(problemOf(obj({}), parsed('{"a\\ud800b":1}'))).toBe('/a\\ud800b: unknown field');
    expect(problemOf(obj({}), parsed('{"\\udc00":1}'))).toBe('/\\udc00: unknown field');
    expect(problemOf(obj({}), parsed('{"\\ud83d\\ude00":1}'))).toBe('/\u{1f600}: unknown field');
  });

  it('never repeats the value, whatever the rule', () => {
    const shape = obj(
      {
        s: { type: 'string', minLength: 40, maxLength: 80 },
        t: { type: 'string', maxLength: 5 },
        e: { type: 'string', enum: ['a', 'b'] },
        i: { type: 'integer', maximum: 5 },
        a: { type: 'array', items: { type: 'integer' }, maxItems: 1 },
        o: obj({ k: { type: 'string' } }),
        n: { type: ['string', 'null'] },
      },
      [],
    );
    const values: unknown[] = [
      { s: SECRET },
      { t: SECRET },
      { e: SECRET },
      { i: SECRET },
      { a: [SECRET] },
      { o: SECRET },
      { o: { k: 1, [SECRET]: 1 } },
      { n: [SECRET] },
      { a: [1, 2, SECRET] },
      SECRET,
    ];
    for (const value of values) {
      const problem = problemOf(shape, value) ?? '';
      expect(problem).not.toBe('');
      // The one place a value's own text appears is a key's, named as the place of an unknown field.
      expect(problem.replace(`/${SECRET}: unknown field`, '')).not.toContain(SECRET);
    }
    expect(problemOf(shape, { i: 1e21 })).toBe('/i: must be an integer');
    expect(problemOf(shape, { i: 12345 })).toBe('/i: must be at most 5');
  });

  it('is not led astray by names every object inherits', () => {
    const shape = obj({ constructor: { type: 'string' }, valueOf: { type: 'integer' } }, ['constructor']);
    expect(problemOf(shape, {})).toBe('/constructor: is required');
    expect(problemOf(shape, { constructor: 'a' })).toBeUndefined();
    expect(problemOf(shape, parsed('{"constructor":"a","toString":1}'))).toBe('/toString: unknown field');
    expect(problemOf(shape, parsed('{"constructor":"a","__proto__":{}}'))).toBe('/__proto__: unknown field');
    expect(problemOf(obj({ a: { type: 'string' } }), parsed('{"__proto__":{"a":"x"}}'))).toBe(
      '/__proto__: unknown field',
    );
    expect(problemOf(obj({}), parsed('{"hasOwnProperty":1}'))).toBe('/hasOwnProperty: unknown field');
  });

  it('names a body nested 40 deep where it first leaves the shape, not 40 levels down', () => {
    const deep = (levels: number): Json => (levels === 0 ? {} : { a: deep(levels - 1) });
    expect(problemOf(COUNTER_SHAPE, deep(40))).toBe('/a: unknown field');
    expect(problemOf(obj({ a: { type: 'string' } }), deep(40))).toBe('/a: must be a string');
    const eight = (levels: number): Json => (levels === 1 ? { type: 'string' } : obj({ a: eight(levels - 1) }));
    expect(problemOf(eight(8), deep(40))).toBe(`/${Array.from({ length: 7 }, () => 'a').join('/')}: must be a string`);
  });

  it('names a value nested 100,000 deep without overflowing the stack', () => {
    let nested: unknown = 1;
    for (let i = 0; i < 100_000; i++) nested = [nested];
    expect(problemOf({ type: 'array', items: { type: 'integer' } }, nested)).toBe('/0: must be an integer');
    let object: unknown = 1;
    for (let i = 0; i < 100_000; i++) object = { a: object };
    expect(problemOf(obj({ a: { type: 'integer' } }), object)).toBe('/a: must be an integer');
  });

  it('names an object of 100,000 keys by its first unknown one', () => {
    const wide = Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => [`k${String(i)}`, i]));
    expect(problemOf(obj({ k0: { type: 'integer' } }), wide)).toBe('/k1: unknown field');
  });

  it('refuses a shape outside the subset, by throwing ApiDocumentInvalid, never by guessing', () => {
    const refused = (schema: unknown): ApiDocumentInvalid | undefined => {
      try {
        problemOf(schema, 'x');
      } catch (error) {
        if (error instanceof ApiDocumentInvalid) return error;
        throw error;
      }
      return undefined;
    };
    expect(refused({ type: 'string', pattern: '^a' })?.message).toBe(`/pattern: ${NOT_IN_SUBSET}`);
    expect(refused({ $ref: '#/x' })?.message).toBe(`/$ref: ${REF_RULE}`);
    expect(refused({ type: 'float' })?.message).toBe(`/type: ${TYPE_RULE}`);
    expect(refused('string')?.message).toBe(`/: ${MUST_BE_OBJECT}`);
    expect(refused(undefined)?.message).toBe(`/: ${MUST_BE_OBJECT}`);
  });

  it('refuses a shape that holds itself, without overflowing the stack', () => {
    const shape: Json = { type: 'object', properties: {} };
    (shape['properties'] as Json)['self'] = shape;
    expect(() => problemOf(shape, {})).toThrow(ApiDocumentInvalid);
    expect(() => problemOf(shape, {})).toThrow('is nested deeper than 8 levels');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('parametersProblem', () => {
  const problem = (
    id: string,
    params: Record<string, string>,
    query: Record<string, string> = {},
  ): string | undefined => parametersProblem(operation(ROUTES, id), params, query);

  it('accepts what fits, each value converted from its text first', () => {
    expect(problem('getCounter', { id: 'abc' })).toBeUndefined();
    expect(problem('listCounters', {}, {})).toBeUndefined();
    expect(problem('listCounters', {}, { limit: '10', kind: 'mine', mine: 'true' })).toBeUndefined();
    expect(problem('getStats', {}, { since: '0', scale: '2.5' })).toBeUndefined();
    expect(problem('getStats', {}, { since: '12', scale: '1e1' })).toBeUndefined();
    expect(problem('getStats', {}, { since: '-0' })).toBe('/query/since: must be an integer');
  });

  it('names a value that does not convert, as a place and a rule, never the text', () => {
    expect(problem('listCounters', {}, { limit: 'ten' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '1.5' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: ' 5' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '5 ' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '+5' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '05' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '0x10' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '1e2' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '9007199254740993' })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: '1'.repeat(400) })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { limit: SECRET })).toBe('/query/limit: must be an integer');
    expect(problem('listCounters', {}, { mine: 'yes' })).toBe('/query/mine: must be a boolean');
    expect(problem('listCounters', {}, { mine: 'TRUE' })).toBe('/query/mine: must be a boolean');
    expect(problem('listCounters', {}, { mine: '1' })).toBe('/query/mine: must be a boolean');
    expect(problem('getStats', {}, { since: '1', scale: 'Infinity' })).toBe('/query/scale: must be a number');
    expect(problem('getStats', {}, { since: '1', scale: 'NaN' })).toBe('/query/scale: must be a number');
    expect(problem('getStats', {}, { since: '1', scale: '.5' })).toBe('/query/scale: must be a number');
    expect(problem('getStats', {}, { since: '1', scale: '1.' })).toBe('/query/scale: must be a number');
    expect(problem('getStats', {}, { since: '1', scale: '1e' })).toBe('/query/scale: must be a number');
    expect(problem('getStats', {}, { since: '1', scale: '0x1' })).toBe('/query/scale: must be a number');
    expect(problem('getStats', {}, { since: '1', scale: '1e999' })).toBe('/query/scale: must be a number');
  });

  it('holds a converted value to its shape', () => {
    expect(problem('listCounters', {}, { limit: '0' })).toBe('/query/limit: must be at least 1');
    expect(problem('listCounters', {}, { limit: '51' })).toBe('/query/limit: must be at most 50');
    expect(problem('listCounters', {}, { kind: 'other' })).toBe(`/query/kind: ${LISTED_VALUES}`);
    expect(problem('getStats', {}, { since: '1', scale: '11' })).toBe('/query/scale: must be at most 10');
    expect(problem('getCounter', { id: '' })).toBe('/params/id: must be at least 1 characters long');
    expect(problem('getCounter', { id: 'x'.repeat(65) })).toBe('/params/id: must be at most 64 characters long');
  });

  it('names a missing required value and a field the operation does not take', () => {
    expect(problem('getStats', {}, {})).toBe('/query/since: is required');
    expect(problem('getCounter', {})).toBe('/params/id: is required');
    expect(problem('getCounter', { id: 'a', other: 'b' })).toBe('/params/other: unknown field');
    expect(problem('getCounter', { id: 'a' }, { q: '1' })).toBe('/query/q: unknown field');
    expect(problem('listCounters', {}, { nope: '1' })).toBe('/query/nope: unknown field');
    expect(problem('listCounters', { id: 'a' }, {})).toBe('/params/id: unknown field');
    expect(problem('createCounter', {}, { x: '1' })).toBe('/query/x: unknown field');
  });

  it('is not led astray by names every object inherits', () => {
    expect(problem('listCounters', {}, parsed('{"__proto__":"x"}') as Record<string, string>)).toBe(
      '/query/__proto__: unknown field',
    );
    expect(problem('listCounters', {}, parsed('{"constructor":"x"}') as Record<string, string>)).toBe(
      '/query/constructor: unknown field',
    );
    expect(problem('getCounter', {})).toBe('/params/id: is required');
  });

  it('names a value that is no text as one that does not convert', () => {
    expect(problem('listCounters', {}, { limit: 5 as unknown as string })).toBe('/query/limit: must be an integer');
    expect(problem('getCounter', { id: 5 as unknown as string })).toBe('/params/id: must be a string');
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('breakingChanges', () => {
  /** The findings of changing the Counter by `edit`, the released document being the Counter. */
  const found = (edit: (doc: Json) => Json): readonly string[] =>
    breakingChanges(ROUTES, parseApiDocument(edit(copy(COUNTER))));
  const OP = '/paths/~1counters~1{id}/get';
  const CREATE_AT = '/paths/~1counters/post/requestBody/content/application~1json/schema';
  const UPDATE_AT = '/paths/~1counters~1{id}/patch/requestBody/content/application~1json/schema';
  const GET_AT = `${OP}/responses/200/content/application~1json/schema`;
  const EVENT_AT = '/paths/~1changes/get/responses/200/content/text~1event-stream/itemSchema';

  it('finds nothing in a document compared with itself, or with a copy that differs in what is no contract', () => {
    expect(breakingChanges(ROUTES, ROUTES)).toEqual([]);
    expect(found((d) => d)).toEqual([]);
    expect(found((d) => put(d, ['info', 'title'], 'Another title'))).toEqual([]);
    expect(found((d) => put(d, [...LIST, 'summary'], 'Another summary.'))).toEqual([]);
    expect(found((d) => put(d, [...LIST, 'responses', '200', 'description'], 'Another.'))).toEqual([]);
  });

  it('a removed operation is reported at its place in the released document', () => {
    expect(found((d) => drop(d, ['paths', '/counters/{id}', 'delete']))).toEqual([
      '/paths/~1counters~1{id}/delete: the operation was removed',
    ]);
    expect(found((d) => drop(d, ['paths', '/changes']))).toEqual(['/paths/~1changes/get: the operation was removed']);
  });

  it('a removed output field is reported', () => {
    expect(found((d) => removeField(d, GET_SCHEMA, 'count'))).toEqual([
      `${GET_AT}/properties/count: an output field was removed`,
    ]);
  });

  it('a new required input field is reported at its place in the new document', () => {
    expect(
      found((d) =>
        put(
          put(d, [...CREATE_SCHEMA, 'properties', 'color'], { type: 'string' }),
          [...CREATE_SCHEMA, 'required'],
          ['name', 'color'],
        ),
      ),
    ).toEqual([`${CREATE_AT}/properties/color: a new required input field`]);
  });

  it('a stream event that loses a field is reported, as is one that gains a required one not', () => {
    expect(found((d) => removeField(d, WATCH_ITEM, 'count'))).toEqual([
      `${EVENT_AT}/properties/count: an output field was removed`,
    ]);
    expect(found((d) => put(d, [...WATCH_ITEM, 'properties', 'at'], { type: 'string' }))).toEqual([]);
  });

  it('an optional input added is not reported, nor an output field, an operation, a looser input or a stricter output', () => {
    expect(found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'color'], { type: 'string' }))).toEqual([]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'color'], { type: 'string' }))).toEqual([]);
    expect(found((d) => put(d, ['paths', '/other'], { get: operationOf({ operationId: 'other' }) }))).toEqual([]);
    // An input that was required and is not, a limit loosened on input, an enum value added to input.
    expect(found((d) => drop(d, [...CREATE_SCHEMA, 'required']))).toEqual([]);
    expect(found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'name', 'maxLength'], 80))).toEqual([]);
    expect(found((d) => drop(d, [...CREATE_SCHEMA, 'properties', 'name', 'minLength']))).toEqual([]);
    expect(
      found((d) =>
        put(d, [...CREATE_SCHEMA, 'properties', 'labels', 'items', 'enum'], ['red', 'green', 'blue', 'pink']),
      ),
    ).toEqual([]);
    // A limit tightened on output, an enum value removed from output.
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'name', 'maxLength'], 20))).toEqual([]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'labels', 'items', 'enum'], ['red']))).toEqual([]);
    // A nullable input, a non-nullable output.
    expect(found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'name', 'type'], ['string', 'null']))).toEqual([]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'note', 'type'], 'string'))).toEqual([]);
    // A new optional query parameter.
    expect(
      found((d) => put(d, [...LIST, 'parameters', '3'], queryParameter('after', { type: 'string', maxLength: 10 }))),
    ).toEqual([]);
  });

  it('an input field removed is reported: a client that sends it would be refused', () => {
    expect(found((d) => drop(d, [...CREATE_SCHEMA, 'properties', 'labels']))).toEqual([
      `${CREATE_AT}/properties/labels: an input field was removed`,
    ]);
  });

  it('an input field that becomes required, and an output field that becomes optional, are reported', () => {
    expect(found((d) => put(d, [...UPDATE_SCHEMA, 'required'], ['name']))).toEqual([
      `${UPDATE_AT}/properties/name: the input field became required`,
    ]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'required'], ['id', 'count']))).toEqual([
      `${GET_AT}/properties/name: the output field became optional`,
    ]);
  });

  it('a type that changes is reported, in an input, an output, an item and a stream event', () => {
    expect(found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'name'], { type: 'integer' }))).toEqual([
      `${CREATE_AT}/properties/name/type: the type changed`,
    ]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'count'], { type: 'string' }))).toEqual([
      `${GET_AT}/properties/count/type: the type changed`,
    ]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'count'], { type: 'number' }))).toEqual([
      `${GET_AT}/properties/count/type: the type changed`,
    ]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'labels', 'items'], { type: 'integer' }))).toEqual([
      `${GET_AT}/properties/labels/items/type: the type changed`,
    ]);
    expect(found((d) => put(d, [...WATCH_ITEM, 'properties', 'count'], { type: 'string' }))).toEqual([
      `${EVENT_AT}/properties/count/type: the type changed`,
    ]);
    expect(
      found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'labels'], { type: 'object', properties: {} })),
    ).toEqual([`${CREATE_AT}/properties/labels/type: the type changed`]);
  });

  it('null: an input that no longer takes it, and an output that may now be it', () => {
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'name', 'type'], ['string', 'null']))).toEqual([
      `${GET_AT}/properties/name/type: the output may now be null`,
    ]);
    const nullable = (d: Json): Json => put(d, [...CREATE_SCHEMA, 'properties', 'name', 'type'], ['string', 'null']);
    const released = parseApiDocument(nullable(COUNTER));
    expect(breakingChanges(released, ROUTES)).toEqual([
      `${CREATE_AT}/properties/name/type: the input no longer accepts null`,
    ]);
  });

  it('a limit on input that gets tighter is reported, each of the six, and a new one', () => {
    const tighter = (keys: readonly string[], value: number): readonly string[] => found((d) => put(d, keys, value));
    expect(tighter([...CREATE_SCHEMA, 'properties', 'name', 'maxLength'], 20)).toEqual([
      `${CREATE_AT}/properties/name/maxLength: the limit on input is tighter`,
    ]);
    expect(tighter([...CREATE_SCHEMA, 'properties', 'name', 'minLength'], 3)).toEqual([
      `${CREATE_AT}/properties/name/minLength: the limit on input is tighter`,
    ]);
    expect(tighter([...CREATE_SCHEMA, 'properties', 'labels', 'maxItems'], 4)).toEqual([
      `${CREATE_AT}/properties/labels/maxItems: the limit on input is tighter`,
    ]);
    expect(tighter([...CREATE_SCHEMA, 'properties', 'labels', 'minItems'], 1)).toEqual([
      `${CREATE_AT}/properties/labels/minItems: the limit on input is tighter`,
    ]);
    expect(tighter([...UPDATE_SCHEMA, 'properties', 'count', 'maximum'], 500)).toEqual([
      `${UPDATE_AT}/properties/count/maximum: the limit on input is tighter`,
    ]);
    expect(tighter([...UPDATE_SCHEMA, 'properties', 'count', 'minimum'], 1)).toEqual([
      `${UPDATE_AT}/properties/count/minimum: the limit on input is tighter`,
    ]);
    expect(found((d) => put(d, [...UPDATE_SCHEMA, 'properties', 'name', 'maxLength'], 10))).toEqual([
      `${UPDATE_AT}/properties/name/maxLength: the limit on input is tighter`,
    ]);
  });

  it('a limit on output that gets looser is reported, and a limit that goes', () => {
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'name', 'maxLength'], 80))).toEqual([
      `${GET_AT}/properties/name/maxLength: the limit on output is looser`,
    ]);
    expect(found((d) => put(d, [...GET_SCHEMA, 'properties', 'name', 'minLength'], 0))).toEqual([
      `${GET_AT}/properties/name/minLength: the limit on output is looser`,
    ]);
    expect(found((d) => drop(d, [...GET_SCHEMA, 'properties', 'name', 'maxLength']))).toEqual([
      `${GET_AT}/properties/name/maxLength: the limit on output is looser`,
    ]);
    expect(found((d) => put(d, [...LIST_SCHEMA, 'properties', 'counters', 'maxItems'], 100))).toEqual([
      '/paths/~1counters/get/responses/200/content/application~1json/schema/properties/counters/maxItems: the limit on output is looser',
    ]);
  });

  it('an enum value removed from input is reported at its place in the released document, one added to output too', () => {
    expect(found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'labels', 'items', 'enum'], ['red', 'blue']))).toEqual([
      `${CREATE_AT}/properties/labels/items/enum/1: an input enum value was removed`,
    ]);
    expect(found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'labels', 'items', 'enum'], ['blue']))).toEqual([
      `${CREATE_AT}/properties/labels/items/enum/0: an input enum value was removed`,
      `${CREATE_AT}/properties/labels/items/enum/1: an input enum value was removed`,
    ]);
    expect(
      found((d) => put(d, [...GET_SCHEMA, 'properties', 'labels', 'items', 'enum'], ['red', 'green', 'blue', 'pink'])),
    ).toEqual([`${GET_AT}/properties/labels/items/enum/3: an output enum value was added`]);
    expect(
      found((d) => put(d, [...WATCH_ITEM, 'properties', 'kind', 'enum'], ['created', 'changed', 'deleted', 'moved'])),
    ).toEqual([`${EVENT_AT}/properties/kind/enum/3: an output enum value was added`]);
  });

  it('a changed enum that is reordered is no change', () => {
    expect(
      found((d) => put(d, [...CREATE_SCHEMA, 'properties', 'labels', 'items', 'enum'], ['blue', 'red', 'green'])),
    ).toEqual([]);
  });

  it('a removed or changed query parameter is reported, a new required one, and one that becomes required', () => {
    expect(found((d) => drop(d, [...LIST, 'parameters', '0']))).toEqual([
      '/paths/~1counters/get/parameters/0: the query parameter was removed',
    ]);
    expect(found((d) => put(d, [...LIST, 'parameters', '0', 'schema'], { type: 'string' }))).toEqual([
      '/paths/~1counters/get/parameters/0/schema/type: the type changed',
    ]);
    expect(found((d) => put(d, [...LIST, 'parameters', '0', 'schema', 'maximum'], 10))).toEqual([
      '/paths/~1counters/get/parameters/0/schema/maximum: the limit on input is tighter',
    ]);
    expect(found((d) => put(d, [...LIST, 'parameters', '1', 'schema', 'enum'], ['all']))).toEqual([
      '/paths/~1counters/get/parameters/1/schema/enum/1: an input enum value was removed',
    ]);
    expect(
      found((d) => put(d, [...LIST, 'parameters', '3'], queryParameter('page', { type: 'integer' }, true))),
    ).toEqual(['/paths/~1counters/get/parameters/3: a new required query parameter']);
    expect(found((d) => put(d, [...LIST, 'parameters', '0', 'required'], true))).toEqual([
      '/paths/~1counters/get/parameters/0/required: the query parameter became required',
    ]);
    expect(found((d) => put(d, [...STATS, 'parameters', '0', 'required'], false))).toEqual([]);
  });

  it('a query parameter that moves in the list is the same parameter', () => {
    expect(
      found((d) => put(d, [...LIST, 'parameters'], [...(holder(d, LIST)['parameters'] as Json[])].reverse())),
    ).toEqual([]);
  });

  it('a changed path parameter is reported, a renamed one is not', () => {
    expect(found((d) => put(d, [...GET, 'parameters', '0', 'schema', 'maxLength'], 10))).toEqual([
      `${OP}/parameters/0/schema/maxLength: the limit on input is tighter`,
    ]);
    expect(found((d) => put(d, [...GET, 'parameters', '0', 'schema'], { type: 'integer' }))).toEqual([
      `${OP}/parameters/0/schema/type: the type changed`,
    ]);
    const renamed = (d: Json): Json => {
      const paths = d['paths'] as Json;
      const item = paths['/counters/{id}'] as Json;
      Reflect.deleteProperty(paths, '/counters/{id}');
      for (const method of ['get', 'patch', 'delete']) {
        const op = item[method] as Json;
        op['parameters'] = [pathParameter('counterId')];
      }
      paths['/counters/{counterId}'] = item;
      return d;
    };
    expect(found(renamed)).toEqual([]);
  });

  it('names two operations whose long paths differ only at the end by two different lines', () => {
    const conversation = (last: string): string => `/conversations/{conversationId}/messages/{messageId}/${last}`;
    const added = (id: string): Json => ({
      get: operationOf({ operationId: id, parameters: [pathParameter('conversationId'), pathParameter('messageId')] }),
    });
    const both = parseApiDocument(
      put(
        put(COUNTER, ['paths', conversation('reactions')], added('listReactions')),
        ['paths', conversation('count')],
        added('countReactions'),
      ),
    );
    expect(breakingChanges(both, ROUTES)).toEqual([
      '/paths/~1conversations~1{conversationId}~1messages~1{messageId}~1reactions/get: the operation was removed',
      '/paths/~1conversations~1{conversationId}~1messages~1{messageId}~1count/get: the operation was removed',
    ]);
    // And at the longest a path can be: 197 characters, the last two differing only in their final one.
    const long = (last: string): string => `/${'a'.repeat(64)}/${'b'.repeat(64)}/${'c'.repeat(64)}/${last}`;
    const longBoth = parseApiDocument(
      put(put(COUNTER, ['paths', long('x')], { get: operationOf({ operationId: 'one' }) }), ['paths', long('y')], {
        get: operationOf({ operationId: 'two' }),
      }),
    );
    expect(breakingChanges(longBoth, ROUTES)).toEqual([
      `/paths/${long('x').replaceAll('/', '~1')}/get: the operation was removed`,
      `/paths/${long('y').replaceAll('/', '~1')}/get: the operation was removed`,
    ]);
  });

  it('shows a property of the longest valid name whole', () => {
    const name = 'n'.repeat(64);
    const withField = (type: string): ApiDocument =>
      parseApiDocument(put(COUNTER, [...GET_SCHEMA, 'properties', name], { type }));
    expect(breakingChanges(withField('string'), ROUTES)).toEqual([
      `${GET_AT}/properties/${name}: an output field was removed`,
    ]);
    expect(
      breakingChanges(
        withField('string'),
        parseApiDocument(put(COUNTER, [...GET_SCHEMA, 'properties', name], { type: 'integer' })),
      ),
    ).toEqual([`${GET_AT}/properties/${name}/type: the type changed`]);
  });

  it('an input that widens from integer to number is no break, and one that narrows is; the output is the reverse', () => {
    const count = [...UPDATE_SCHEMA, 'properties', 'count'];
    const inputNumber = parseApiDocument(put(COUNTER, count, { type: 'number', minimum: 0, maximum: 1000 }));
    expect(breakingChanges(ROUTES, inputNumber)).toEqual([]);
    expect(breakingChanges(inputNumber, ROUTES)).toEqual([`${UPDATE_AT}/properties/count/type: the type changed`]);
    const outputNumber = parseApiDocument(put(COUNTER, [...GET_SCHEMA, 'properties', 'count'], { type: 'number' }));
    expect(breakingChanges(ROUTES, outputNumber)).toEqual([`${GET_AT}/properties/count/type: the type changed`]);
    expect(breakingChanges(outputNumber, ROUTES)).toEqual([]);
    // A tighter limit beside the widening is still reported.
    const tighter = parseApiDocument(put(COUNTER, count, { type: 'number', minimum: 0, maximum: 10 }));
    expect(breakingChanges(ROUTES, tighter)).toEqual([
      `${UPDATE_AT}/properties/count/maximum: the limit on input is tighter`,
    ]);
    // Nothing else is a widening: a string is not a number, and an integer is not a boolean.
    expect(breakingChanges(ROUTES, parseApiDocument(put(COUNTER, count, { type: 'string' })))).toEqual([
      `${UPDATE_AT}/properties/count/type: the type changed`,
    ]);
  });

  describe('an enum replaced by a length limit, and the reverse', () => {
    const labels = (at: readonly string[], items: Json): ApiDocument =>
      parseApiDocument(put(COUNTER, [...at, 'properties', 'labels', 'items'], items));
    const ITEMS = [...CREATE_SCHEMA];

    it('on input is tighter only when a listed value breaks the limit', () => {
      const labelsAt = `${CREATE_AT}/properties/labels/items`;
      // red, green and blue are 3, 5 and 4 characters.
      expect(breakingChanges(ROUTES, labels(ITEMS, { type: 'string', maxLength: 5 }))).toEqual([]);
      expect(breakingChanges(ROUTES, labels(ITEMS, { type: 'string', minLength: 3, maxLength: 5 }))).toEqual([]);
      expect(breakingChanges(ROUTES, labels(ITEMS, { type: 'string' }))).toEqual([]);
      expect(breakingChanges(ROUTES, labels(ITEMS, { type: 'string', maxLength: 4 }))).toEqual([
        `${labelsAt}/maxLength: the limit on input is tighter`,
      ]);
      expect(breakingChanges(ROUTES, labels(ITEMS, { type: 'string', minLength: 4 }))).toEqual([
        `${labelsAt}/minLength: the limit on input is tighter`,
      ]);
      expect(breakingChanges(ROUTES, labels(ITEMS, { type: 'string', minLength: 4, maxLength: 4 }))).toEqual([
        `${labelsAt}/minLength: the limit on input is tighter`,
        `${labelsAt}/maxLength: the limit on input is tighter`,
      ]);
    });

    it('on input, a limit replaced by an enum is tighter', () => {
      expect(breakingChanges(labels(ITEMS, { type: 'string', maxLength: 10 }), ROUTES)).toEqual([
        `${CREATE_AT}/properties/labels/items/enum: the limit on input is tighter`,
      ]);
      expect(breakingChanges(labels(ITEMS, { type: 'string' }), ROUTES)).toEqual([
        `${CREATE_AT}/properties/labels/items/enum: the limit on input is tighter`,
      ]);
    });

    it('on output, an enum replaced by a limit is looser, and a limit replaced by an enum is not unless a value is outside it', () => {
      const out = [...GET_SCHEMA];
      const labelsAt = `${GET_AT}/properties/labels/items`;
      expect(breakingChanges(ROUTES, labels(out, { type: 'string', maxLength: 5 }))).toEqual([
        `${labelsAt}/enum: the limit on output is looser`,
      ]);
      expect(breakingChanges(ROUTES, labels(out, { type: 'string' }))).toEqual([
        `${labelsAt}/enum: the limit on output is looser`,
      ]);
      expect(breakingChanges(labels(out, { type: 'string', maxLength: 5 }), ROUTES)).toEqual([]);
      expect(breakingChanges(labels(out, { type: 'string' }), ROUTES)).toEqual([]);
      expect(breakingChanges(labels(out, { type: 'string', maxLength: 4 }), ROUTES)).toEqual([
        `${labelsAt}/enum/1: an output enum value was added`,
      ]);
      expect(breakingChanges(labels(out, { type: 'string', minLength: 4 }), ROUTES)).toEqual([
        `${labelsAt}/enum/0: an output enum value was added`,
      ]);
    });
  });

  it('a changed operationId is reported, as is an operation that becomes a stream or stops being one', () => {
    expect(found((d) => put(d, [...GET, 'operationId'], 'fetchCounter'))).toEqual([
      `${OP}/operationId: the operationId changed`,
    ]);
    expect(
      found((d) =>
        put(d, [...WATCH, 'responses', '200'], { description: 'One.', ...media(obj({ at: { type: 'string' } })) }),
      ),
    ).toEqual(['/paths/~1changes/get/responses/200/content: the answer changes between a stream and a single reply']);
    expect(
      found((d) =>
        put(d, [...GET, 'responses', '200'], {
          description: 'Each.',
          content: { 'text/event-stream': { itemSchema: obj({ id: { type: 'string' } }) } },
        }),
      ),
    ).toEqual([`${OP}/responses/200/content: the answer changes between a stream and a single reply`]);
  });

  it('a body that is added, one that goes, and an answer that loses its body, are reported', () => {
    expect(found((d) => drop(d, [...CREATE, 'requestBody']))).toEqual([
      '/paths/~1counters/post/requestBody: the operation no longer takes a body',
    ]);
    expect(found((d) => drop(d, [...UPDATE, 'requestBody']))).toEqual([
      '/paths/~1counters~1{id}/patch/requestBody: the operation no longer takes a body',
    ]);
    expect(found((d) => put(d, [...GET, 'responses', '200'], { description: 'Nothing.' }))).toEqual([
      `${OP}/responses/200/content: the answer no longer has a body`,
    ]);
    // A body that an operation did not take and now requires: the old client sends none.
    const before = parseApiDocument(drop(COUNTER, [...CREATE, 'requestBody']));
    expect(breakingChanges(before, ROUTES)).toEqual([
      '/paths/~1counters/post/requestBody: the operation now requires a body',
    ]);
  });

  it('every change is reported, in the order of the released document', () => {
    const many = found((d) =>
      drop(put(removeField(d, GET_SCHEMA, 'count'), [...CREATE_SCHEMA, 'properties', 'name', 'maxLength'], 20), [
        'paths',
        '/changes',
      ]),
    );
    expect(many).toEqual([
      `${CREATE_AT}/properties/name/maxLength: the limit on input is tighter`,
      `${GET_AT}/properties/count: an output field was removed`,
      '/paths/~1changes/get: the operation was removed',
    ]);
  });

  it('finds a change inside an object of an object of an array', () => {
    const nested = (extra: Json): Json =>
      documentOf({
        '/x': {
          get: operationOf({
            operationId: 'x',
            responses: reply(
              obj({ rows: { type: 'array', items: obj({ cell: obj({ value: { type: 'integer' }, ...extra }) }) } }),
            ),
          }),
        },
      });
    const base = parseApiDocument(nested({ unit: { type: 'string' } }));
    expect(breakingChanges(base, parseApiDocument(nested({})))).toEqual([
      '/paths/~1x/get/responses/200/content/application~1json/schema/properties/rows/items/properties/cell/properties/unit: an output field was removed',
    ]);
  });

  it('compares a property named __proto__ or constructor as any other', () => {
    const withNames = (names: readonly string[]): ApiDocument =>
      parseApiDocument(
        parsed(
          JSON.stringify(
            documentOf({
              '/x': {
                get: operationOf({
                  operationId: 'x',
                  responses: reply(obj(Object.fromEntries(names.map((name) => [name, { type: 'string' }])))),
                }),
              },
            }),
          ).replace('"__proto_x__"', '"__proto__"'),
        ),
      );
    const before = withNames(['__proto_x__', 'constructor']);
    expect(breakingChanges(before, withNames(['constructor']))).toEqual([
      '/paths/~1x/get/responses/200/content/application~1json/schema/properties/__proto__: an output field was removed',
    ]);
    expect(breakingChanges(before, withNames(['__proto_x__']))).toEqual([
      '/paths/~1x/get/responses/200/content/application~1json/schema/properties/constructor: an output field was removed',
    ]);
    expect(breakingChanges(before, before)).toEqual([]);
  });

  it('reports a removed operation by the released document and a change by the new one', () => {
    const released = parseApiDocument(
      documentOf({ '/a/{x}': { get: operationOf({ operationId: 'a', parameters: [pathParameter('x')] }) } }),
    );
    const next = parseApiDocument(
      documentOf({
        '/a/{y}': {
          get: operationOf({
            operationId: 'a',
            parameters: [pathParameter('y', { type: 'integer' })],
          }),
        },
      }),
    );
    expect(breakingChanges(released, next)).toEqual(['/paths/~1a~1{y}/get/parameters/0/schema/type: the type changed']);
  });
});
