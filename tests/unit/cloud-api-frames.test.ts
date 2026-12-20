// An application's own API on the console's session (docs/plans/chat.md, design 5.9, 5.11; the Part 2 list S1 with the
// review's S-c, S-d, S-e, S-f, S-h): the four frames `api_req` and `api_cancel` from the tab, `api_res` and `api_end`
// from the host, read and checked in `src/daemon/cloud/api-frames.ts`. The readers decide from bytes and types alone and
// throw nothing, for the frames come from a web page; the builders hold what the host writes to the same form and throw
// on a defect. Every limit of S1 is a case at it and a case one over it, in the vectors the website's tests read too
// (tests/fixtures/cloud/relay-channel-vectors.json: apiLimits, apiBoundaries, apiValid, apiInvalid).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  API_LIMITS,
  apiEndBody,
  apiEndOk,
  apiEventProblem,
  apiResBody,
  apiResOk,
  readApiCancel,
  readApiRequest,
  type ApiEndInput,
  type ApiEvent,
  type ApiFailure,
  type ApiMethod,
  type ApiResInput,
} from '../../src/daemon/cloud/api-frames.js';
import { paddedSize } from '../../src/daemon/cloud/relay-crypto.js';
import { FRAME_KINDS, readTabFrame, writeHostFrame } from '../../src/daemon/cloud/relay-frames.js';
import { byCodeUnit } from '../../src/shared/order.js';

type Fields = Record<string, unknown>;

interface Boundary {
  readonly name: string;
  readonly ok: boolean;
  readonly frame: Fields;
}

interface Limits {
  readonly id: number;
  readonly target: number;
  readonly body: number;
  readonly after: number;
  readonly text: number;
  readonly parts: number;
  readonly events: number;
  readonly event: number;
  readonly eventsTotal: number;
  readonly message: number;
  readonly retryAfterMs: number;
  readonly bodyDepth: number;
  readonly dataDepth: number;
  readonly part: number;
  readonly count: number;
}

interface Vectors {
  readonly apiLimits: Limits;
  readonly apiBoundaries: readonly Boundary[];
  readonly apiValid: readonly Fields[];
  readonly apiInvalid: readonly Fields[];
}

const VECTORS = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'cloud', 'relay-channel-vectors.json'), 'utf8'),
) as Vectors;
const LIMIT = VECTORS.apiLimits;

/** The figures these cases use besides the limits, each named once. */
const NAME_CHARS = 160;
const DEEP_LEVELS = 19_000;
const WIDE_KEYS = 6_000;
const MANY_KEYS = 1_700;
const KEY_DIGITS = 5;
const SHORT_VALUE = 'vvvvvv';
const NOT_UTF8 = Buffer.from('7bfffe7d', 'hex');
const TWO_BYTE_CHAR = 'é';
const PAIR = '😀';
const PARTS_OF_TWO = 2;
const PARTS_OF_THREE = 3;
const ONE_AND_A_HALF_SECONDS = 1_500.5;
const ONE_AND_A_HALF = 1.5;
const PART_COUNT = 4;
const PART_TEXT_BYTES = 16_384;
const ANSWER_BYTES = 65_536;
const EVENT_ID_OVER = 129;
const EVENT_ID_LIMIT = 128;
const TYPE_LIMIT = 40;
const TYPE_OVER = 41;
const CODE_LIMIT = 40;
const CODE_OVER = 41;
const TWO_COUNT = 2;
const TWO_SECONDS = 2_000;
const FAILURE_MESSAGE_MAX = LIMIT.message;
const APPLICATION_EVENT = 16_384;
/** `{"pad":"` and `"}` round the padding of the application's own event. */
const PAD_WRAPPER_BYTES = 10;
const WRAPPER_ALLOWED = 1_024;
const PAGE_BYTES = 5_000;
/** The first code point that is no control character. */
const LOWEST_PRINTABLE = 0x20;
const PROBLEM_LENGTH = 300;
/** The longest a number JSON writes can be below 60,000: 17 significant digits behind `0.00000`, 24 characters. */
const LONGEST_WAIT = 0.000_006_213_916_981_248_594_4;
/** The longest `api_end` the builders take, in bytes, as the comment of `API_END_BYTES` and the document say. */
const WORST_API_END = 1_407;
const API_END_WAS = 1_024;
const API_END_BYTES = 1_536;
const STATUS_CONTINUE = 100;
const STATUS_OK = 200;
const STATUS_CREATED = 201;
const STATUS_NO_CONTENT = 204;
const STATUS_NOT_MODIFIED = 304;
const STATUS_NOT_FOUND = 404;
const STATUS_SERVER_ERROR = 500;
const STATUS_LAST = 599;
const STATUS_BELOW = 99;
const STATUS_ABOVE = 600;
const STATUS_FRACTIONAL = 200.5;
const STATUS = {
  continue: STATUS_CONTINUE,
  noContent: STATUS_NO_CONTENT,
  notModified: STATUS_NOT_MODIFIED,
  notFound: STATUS_NOT_FOUND,
  serverError: STATUS_SERVER_ERROR,
  last: STATUS_LAST,
  below: STATUS_BELOW,
  above: STATUS_ABOVE,
  fractional: STATUS_FRACTIONAL,
  created: STATUS_CREATED,
  ok: STATUS_OK,
};

// In the vectors, "@c*n" in a string is the character c repeated n times: matches "@a*3" in "x@a*3y"; rejects "@a" and "@*3".
// https://regex101.com/?flavor=javascript&regex=%40(.)%5C*(%5Cd%2B)&flags=gsu&testString=x%40a*3y%0A%40a%0A%40*3
const REPEATED = /@(.)\*(\d+)/gsu;

function expand(value: unknown): unknown {
  if (typeof value === 'string')
    return value.replace(REPEATED, (_whole, char: string, times: string) => char.repeat(Number(times)));
  if (Array.isArray(value)) return value.map(expand);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, expand(each)]));
  return value;
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
const plain = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');
const readTab = (value: unknown): ReturnType<typeof readTabFrame> => readTabFrame(plain(value));
/** A copy of `value` without the key `key`. */
const without = (value: Fields, key: string): Fields =>
  Object.fromEntries(Object.entries(value).filter(([each]) => each !== key));
const nameOf = (value: unknown): string => JSON.stringify(value).slice(0, NAME_CHARS);
const fieldsOf = (value: Fields): Fields => without(value, 'k');
const registered = (kind: string): number => {
  const found = FRAME_KINDS.find((each) => each.kind === kind);
  if (found === undefined) throw new Error(`${kind} is not registered`);
  return found.maxBytes;
};

/** Whether this side takes a vector: a tab frame read as the host reads it, a host frame checked as it is written. */
function accepted(value: Fields): boolean {
  if (value['k'] === 'api_res') return apiResOk(value);
  if (value['k'] === 'api_end') return apiEndOk(value);
  return readTab(value).ok;
}

/** The levels of containers one path of `value` holds, the root the first. */
function levels(value: unknown): number {
  if (typeof value !== 'object' || value === null) return 0;
  const children: unknown[] = Array.isArray(value) ? value : Object.values(value);
  return 1 + Math.max(0, ...children.map(levels));
}

/** `depth` arrays, one in the other, round a 1. */
const nested = (depth: number): unknown => Array.from({ length: depth }).reduce<unknown>((value) => [value], 1);

/** What each limit of S1 measures in a boundary's frame. */
const MEASURE: Readonly<Record<string, (frame: Fields) => number>> = {
  id: (frame) => String(frame['id']).length,
  target: (frame) => String(frame['target']).length,
  body: (frame) => bytes(frame['body']),
  after: (frame) => String(frame['after']).length,
  text: (frame) => Buffer.byteLength(String(frame['text']), 'utf8'),
  parts: (frame) => Number(frame['parts']),
  events: (frame) => (frame['events'] as unknown[]).length,
  event: (frame) => Math.max(...(frame['events'] as unknown[]).map(bytes)),
  eventsTotal: (frame) => bytes(frame['events']),
  message: (frame) => Buffer.byteLength((frame['failure'] as { message: string }).message, 'utf8'),
  retryAfterMs: (frame) => (frame['failure'] as { retryAfterMs: number }).retryAfterMs,
  bodyDepth: (frame) => levels(frame['body']),
  dataDepth: (frame) => levels((frame['events'] as { data: unknown }[])[0]?.data),
  part: (frame) => Number(frame['part']),
  count: (frame) => Number(frame['count']),
};

describe("the limits of S1, each a case at it and a case one over it (the vectors' apiLimits and apiBoundaries)", () => {
  it('are the vectors’ apiLimits, which the website’s tests hold its own readers to', () => {
    expect(API_LIMITS).toEqual(LIMIT);
    expect(Object.keys(MEASURE).sort(byCodeUnit)).toEqual(Object.keys(LIMIT).sort(byCodeUnit));
  });

  it('has, for every limit, a case at it that is taken and one over it that is refused', () => {
    const names = new Set(VECTORS.apiBoundaries.map((each) => each.name));
    Object.keys(LIMIT).forEach((limit) => {
      expect(names.has(`${limit} at`), `${limit} at`).toBe(true);
      expect(names.has(`${limit} over`), `${limit} over`).toBe(true);
    });
  });

  it.each(VECTORS.apiBoundaries.map((each) => [each.name, each] as const))(
    '%s: measures exactly its limit (or one over) and is decided accordingly',
    (name, boundary) => {
      const [limit, ...rest] = name.split(' ') as [keyof Limits, ...string[]];
      const measure = MEASURE[limit] as (frame: Fields) => number;
      const frame = expand(boundary.frame) as Fields;
      expect(boundary.ok).toBe(rest.at(-1) === 'at');
      // A case of another measure (a text in two-byte characters) is at the limit, or one character over it.
      if (boundary.ok) expect(measure(frame)).toBe(LIMIT[limit]);
      else if (rest.length === 1) expect(measure(frame)).toBe(LIMIT[limit] + 1);
      else expect(measure(frame) - LIMIT[limit]).toBe(Buffer.byteLength(TWO_BYTE_CHAR));
      expect(accepted(frame)).toBe(boundary.ok);
    },
  );

  it.each([
    ['api_req', { k: 'api_req', id: 'r1', method: 'GET', target: '/v1/health' }],
    ['api_cancel', { k: 'api_cancel', id: 'r1' }],
  ])('%s: a frame of exactly its size is read, one byte over is too-large', (kind, frame) => {
    const size = registered(kind);
    const padded = (to: number): Buffer => {
      const text = JSON.stringify(frame);
      return Buffer.from(text + ' '.repeat(to - Buffer.byteLength(text)));
    };
    expect(readTabFrame(padded(size)).ok).toBe(true);
    expect(readTabFrame(padded(size + 1))).toEqual({ ok: false, why: 'too-large' });
  });

  it.each(['api_req', 'api_cancel'])('%s: an id at its limit is read and one over it is malformed', (kind) => {
    const frame = (id: string): Fields =>
      kind === 'api_req' ? { k: kind, id, method: 'GET', target: '/v1/health' } : { k: kind, id };
    expect(readTab(frame('a'.repeat(LIMIT.id))).ok).toBe(true);
    expect(readTab(frame('a'.repeat(LIMIT.id + 1)))).toEqual({ ok: false, why: 'malformed' });
  });

  it.each([
    ['api_res', { id: 'a'.repeat(LIMIT.id), part: 0, parts: 1, status: STATUS.ok, text: '' }, apiResOk],
    ['api_end', { id: 'a'.repeat(LIMIT.id), count: 0 }, apiEndOk],
  ] as const)('%s: an id at its limit is taken and one over it is not', (kind, body, check) => {
    expect(check({ k: kind, ...body })).toBe(true);
    expect(check({ k: kind, ...body, id: 'a'.repeat(LIMIT.id + 1) })).toBe(false);
  });
});

describe('the shared vectors, as the host reads and writes them', () => {
  it.each(VECTORS.apiValid.map((each) => [nameOf(each), each] as const))('takes %s', (_name, value) => {
    expect(accepted(value)).toBe(true);
  });

  it.each(VECTORS.apiInvalid.map((each) => [nameOf(each), each] as const))('refuses %s', (_name, value) => {
    expect(accepted(value)).toBe(false);
  });

  it('writes each valid host frame as the builders make it, and each builder throws on each invalid one', () => {
    const hostOf = (list: readonly Fields[], kind: string): Fields[] => list.filter((each) => each['k'] === kind);
    hostOf(VECTORS.apiValid, 'api_res').forEach((each) => {
      expect(apiResBody(fieldsOf(each) as unknown as ApiResInput)).toEqual(fieldsOf(each));
    });
    hostOf(VECTORS.apiValid, 'api_end').forEach((each) => {
      expect(apiEndBody(fieldsOf(each) as unknown as ApiEndInput)).toEqual(fieldsOf(each));
    });
    expect(hostOf(VECTORS.apiInvalid, 'api_res').length).toBeGreaterThan(1);
    hostOf(VECTORS.apiInvalid, 'api_res').forEach((each) => {
      expect(() => apiResBody(fieldsOf(each) as unknown as ApiResInput), JSON.stringify(each)).toThrow(
        'an api_res body is not of its form',
      );
    });
    expect(hostOf(VECTORS.apiInvalid, 'api_end').length).toBeGreaterThan(1);
    hostOf(VECTORS.apiInvalid, 'api_end').forEach((each) => {
      expect(() => apiEndBody(fieldsOf(each) as unknown as ApiEndInput), JSON.stringify(each)).toThrow(
        'an api_end body is not of its form',
      );
    });
  });
});

describe('reading an api_req (S1)', () => {
  const GOOD = { k: 'api_req', id: 'r1', method: 'POST', target: '/v1/apps/notes/api/notes?x=1', body: { a: 1 } };

  it('reads each field into the request, and nothing else', () => {
    expect(readApiRequest(GOOD)).toEqual({
      id: 'r1',
      method: 'POST',
      target: '/v1/apps/notes/api/notes?x=1',
      body: { a: 1 },
    });
    expect(readApiRequest({ k: 'api_req', id: 'r1', method: 'GET', target: '/v1/channel', after: 'p.1' })).toEqual({
      id: 'r1',
      method: 'GET',
      target: '/v1/channel',
      after: 'p.1',
    });
    expect(readApiRequest({ k: 'api_req', id: 'r1', method: 'DELETE', target: '/v1/apps/notes/api/n1' })).toEqual({
      id: 'r1',
      method: 'DELETE',
      target: '/v1/apps/notes/api/n1',
    });
  });

  it('takes the four methods and no other', () => {
    const methods: readonly ApiMethod[] = ['GET', 'POST', 'PATCH', 'DELETE'];
    methods.forEach((method) => {
      expect(readApiRequest({ k: 'api_req', id: 'r1', method, target: '/v1/health' })?.method).toBe(method);
    });
    ['PUT', 'get', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT', '__proto__', 'constructor', '', ' GET'].forEach((method) => {
      expect(readApiRequest({ k: 'api_req', id: 'r1', method, target: '/v1/health' }), method).toBeUndefined();
    });
  });

  it('takes a body with POST and PATCH only, an after with GET only, and each only of its form', () => {
    const at = (method: string, extra: Fields): unknown =>
      readApiRequest({ k: 'api_req', id: 'r1', method, target: '/v1/health', ...extra });
    expect([at('POST', { body: {} }), at('PATCH', { body: {} })].map((each) => each !== undefined)).toEqual([
      true,
      true,
    ]);
    expect([at('GET', { body: {} }), at('DELETE', { body: {} })]).toEqual([undefined, undefined]);
    expect(at('GET', { after: 'p' })).toBeDefined();
    expect([at('POST', { after: 'p' }), at('PATCH', { after: 'p' }), at('DELETE', { after: 'p' })]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    [[], null, 'x', 1, true].forEach((body) => {
      expect(at('POST', { body }), JSON.stringify(body)).toBeUndefined();
    });
  });

  it('takes a target of printable ASCII beginning /v1/, whatever follows', () => {
    const at = (target: unknown): unknown => readApiRequest({ k: 'api_req', id: 'r1', method: 'GET', target });
    expect(['/v1/', '/v1/a b', '/v1/a?b=c&d=%20#e', '/v1/~'].map((each) => at(each) !== undefined)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    [
      '',
      '/',
      '/v1',
      '/v10/x',
      '/V1/x',
      'v1/x',
      ' /v1/x',
      '/v1/\u007f',
      '/v1/\u0080',
      `/v1/${TWO_BYTE_CHAR}`,
      '/v1/\r\n',
      null,
      1,
    ].forEach((target) => {
      expect(at(target), String(target)).toBeUndefined();
    });
  });

  it('refuses a key it does not know, a missing one and a wrong kind, and a field of the wrong type', () => {
    expect(readApiRequest({ ...GOOD, more: 1 })).toBeUndefined();
    expect(readApiRequest({ ...GOOD, k: 'api_cancel' })).toBeUndefined();
    ['k', 'id', 'method', 'target'].forEach((key) => {
      expect(readApiRequest(without(GOOD, key)), key).toBeUndefined();
    });
    [1, null, [], {}, true].forEach((id) => {
      expect(readApiRequest({ ...GOOD, id })).toBeUndefined();
    });
  });
});

describe('reading an api_cancel (S1)', () => {
  it('reads its id, and refuses any other key, a missing id and a bad one', () => {
    expect(readApiCancel({ k: 'api_cancel', id: 'r1' })).toEqual({ id: 'r1' });
    expect(readApiCancel({ k: 'api_cancel', id: 'r1', why: 'x' })).toBeUndefined();
    expect(readApiCancel({ k: 'api_cancel' })).toBeUndefined();
    expect(readApiCancel({ k: 'api_cancel', id: 'r-1' })).toBeUndefined();
    expect(readApiCancel({ k: 'api_req', id: 'r1' })).toBeUndefined();
  });
});

describe('what a hostile page may send: the reader decides from bytes and types alone and throws nothing', () => {
  const head = '{"k":"api_req","id":"r1","method":"POST","target":"/v1/apps/notes/api/n"';
  const readBytes = (text: string | Buffer): ReturnType<typeof readTabFrame> => readTabFrame(Buffer.from(text));
  const malformed = { ok: false, why: 'malformed' };
  const frameBytes = registered('api_req');

  it('drops a body nested 19,000 deep as malformed: a JSON.stringify of it would overflow the stack', () => {
    const deep = `${head},"body":{"a":${'['.repeat(DEEP_LEVELS)}${']'.repeat(DEEP_LEVELS)}}}`;
    expect(Buffer.byteLength(deep)).toBeLessThan(frameBytes);
    expect(() => JSON.stringify(JSON.parse(deep))).toThrow(RangeError);
    expect(readBytes(deep)).toEqual(malformed);
  });

  it('drops a frame over its size as too-large before it reads a byte of it, whatever it holds', () => {
    const huge = `${head},"body":{"a":"${'x'.repeat(frameBytes)}"}}`;
    expect(readBytes(huge)).toEqual({ ok: false, why: 'too-large' });
    const manyKeys = Array.from({ length: WIDE_KEYS }, (_, n) => `"k${String(n)}":1`).join(',');
    const wide = `${head},"body":{${manyKeys}}}`;
    expect(Buffer.byteLength(wide)).toBeGreaterThan(frameBytes);
    expect(readBytes(wide)).toEqual({ ok: false, why: 'too-large' });
  });

  it('drops a wide body whose keys fit the frame but not the body’s own limit in bytes', () => {
    const keys = Array.from(
      { length: MANY_KEYS },
      (_, n) => `"key${String(n).padStart(KEY_DIGITS, '0')}":"${SHORT_VALUE}"`,
    );
    const wide = `${head},"body":{${keys.join(',')}}}`;
    expect(Buffer.byteLength(wide)).toBeLessThan(frameBytes);
    expect(Buffer.byteLength(`{${keys.join(',')}}`)).toBeGreaterThan(LIMIT.body);
    expect(readBytes(wide)).toEqual(malformed);
  });

  it('drops bytes that are not UTF-8, JSON that is not an object, and a number JSON.stringify would turn into null', () => {
    expect(readBytes(NOT_UTF8)).toEqual(malformed);
    expect(readBytes(`{"k":"api_req","id":"r1","method":"GET","target":"/v1/h${TWO_BYTE_CHAR}"}`)).toEqual(malformed);
    expect(readBytes('[]')).toEqual(malformed);
    expect(readBytes('not json')).toEqual(malformed);
    expect(readBytes(`${head},"body":{"n":1e999}}`)).toEqual(malformed);
    expect(readBytes(`${head},"body":{"n":-1e999}}`)).toEqual(malformed);
    expect(readBytes(`${head},"body":{"n":1e300}}`).ok).toBe(true);
  });

  it('drops a string that is not well-formed, a lone surrogate, in a body’s value or key, and takes a pair', () => {
    expect(readBytes(`${head},"body":{"a":"\\ud800"}}`)).toEqual(malformed);
    expect(readBytes(`${head},"body":{"a":["x",{"b":"\\udc00"}]}}`)).toEqual(malformed);
    expect(readBytes(`${head},"body":{"\\ud83d":1}}`)).toEqual(malformed);
    expect(readBytes(`${head},"body":{"a":"\\ud83d\\ude00"}}`).ok).toBe(true);
    expect(readBytes(`${head},"body":{"a":"\\ude00\\ud83d"}}`)).toEqual(malformed);
  });

  it('treats a prototype key at the top of the frame as an extra key, and inside a body as data that changes nothing', () => {
    ['__proto__', 'constructor', 'prototype', 'toString'].forEach((key) => {
      expect(readBytes(`{"k":"api_req","id":"r1","method":"GET","target":"/v1/h","${key}":{}}`), key).toEqual(
        malformed,
      );
      expect(readBytes(`{"k":"api_cancel","id":"r1","${key}":{}}`), key).toEqual(malformed);
    });
    const read = readBytes(`${head},"body":{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}}`);
    if (!read.ok || read.frame.kind !== 'api_req') throw new Error('the request did not read');
    const { body } = read.frame.request;
    if (body === undefined) throw new Error('no body');
    expect(Object.getPrototypeOf(body)).toBe(Object.prototype);
    expect(Object.hasOwn(body, '__proto__')).toBe(true);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    expect(Object.keys(Object.prototype)).toEqual([]);
    expect(JSON.stringify(body)).toBe('{"__proto__":{"polluted":true},"constructor":{"prototype":{"x":1}}}');
  });

  it('names a kind that is an Object.prototype property unknown, never reading it as a registered one', () => {
    ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'].forEach((k) => {
      expect(readTab({ k, id: 'r1' }), k).toEqual({ ok: false, why: 'unknown-kind' });
    });
  });

  it('refuses values that JSON cannot hold, whatever their type, and throws on none', () => {
    const at = (body: unknown): unknown =>
      readApiRequest({ k: 'api_req', id: 'r1', method: 'POST', target: '/v1/x', body });
    class Made {
      a = 1;
    }
    const holey: unknown[] = [];
    holey[2] = 1;
    const refused: unknown[] = [
      { f: () => 1 },
      { n: BigInt(1) },
      { d: new Date(0) },
      { s: Symbol('x') },
      { u: undefined },
      { n: Number.NaN },
      { n: Number.POSITIVE_INFINITY },
      { a: holey },
      { m: new Map() },
      new Made(),
      Object.create({ inherited: 1 }),
    ];
    refused.forEach((body, n) => {
      expect(() => at(body), String(n)).not.toThrow();
      expect(at(body), String(n)).toBeUndefined();
    });
    expect(at(Object.create(null))).toEqual({ id: 'r1', method: 'POST', target: '/v1/x', body: {} });
  });
});

describe('writing an api_res (S1, S-c, S-d, S-e)', () => {
  const answer = (extra: Fields = {}): ApiResInput => ({
    id: 'r1',
    part: 0,
    parts: 1,
    status: STATUS.ok,
    text: 'x',
    ...extra,
  });
  const stream = (extra: Fields = {}): ApiResInput => ({
    id: 'r1',
    part: 0,
    status: STATUS.ok,
    events: [],
    ...extra,
  });
  const refused = 'an api_res body is not of its form';

  it('builds an answer’s part and a stream’s part, each with exactly its fields', () => {
    expect(apiResBody(answer({ part: 0, parts: PARTS_OF_TWO, status: STATUS.notFound, text: 'a' }))).toEqual({
      id: 'r1',
      part: 0,
      parts: PARTS_OF_TWO,
      status: STATUS.notFound,
      text: 'a',
    });
    expect(apiResBody(answer({ part: 1, parts: PARTS_OF_TWO, status: undefined }))).toEqual({
      id: 'r1',
      part: 1,
      parts: PARTS_OF_TWO,
      text: 'x',
    });
    const events: readonly ApiEvent[] = [
      { id: 'p.4', type: 'event', data: { n: 1 } },
      { type: 'end', data: null },
    ];
    expect(apiResBody(stream({ part: PARTS_OF_THREE, status: undefined, events }))).toEqual({
      id: 'r1',
      part: PARTS_OF_THREE,
      events,
    });
  });

  it('has exactly one of text and events, and parts only with text', () => {
    expect(() => apiResBody(answer({ events: [] }))).toThrow(refused);
    expect(() => apiResBody({ id: 'r1', part: 0, parts: 1, status: STATUS.ok } as unknown as ApiResInput)).toThrow(
      refused,
    );
    expect(() => apiResBody(stream({ parts: 1 }))).toThrow(refused);
    expect(() => apiResBody(stream({ text: 'x' }))).toThrow(refused);
  });

  it('puts status on part 0 alone, and requires it there: any status of 100 to 599 in an answer, 200 in a stream', () => {
    expect(() => apiResBody(answer({ part: 1, parts: PARTS_OF_TWO, status: STATUS.ok }))).toThrow(refused);
    expect(() => apiResBody(answer({ status: undefined }))).toThrow(refused);
    [STATUS.below, STATUS.above, STATUS.fractional, '200', null].forEach((status) => {
      expect(() => apiResBody(answer({ status })), String(status)).toThrow(refused);
    });
    [STATUS.continue, STATUS.noContent, STATUS.notModified, STATUS.notFound, STATUS.serverError, STATUS.last].forEach(
      (status) => {
        expect(apiResBody(answer({ status }))['status']).toBe(status);
      },
    );
    expect(() => apiResBody(stream({ status: STATUS.created }))).toThrow(refused);
    expect(() => apiResBody(stream({ status: undefined }))).toThrow(refused);
    expect(() => apiResBody(stream({ part: 1, status: STATUS.ok }))).toThrow(refused);
  });

  it('takes a text that is well-formed and at most the limit in bytes of UTF-8, cut on a character', () => {
    const wholeChars = LIMIT.text / Buffer.byteLength(TWO_BYTE_CHAR);
    expect(apiResBody(answer({ text: TWO_BYTE_CHAR.repeat(wholeChars) }))['text']).toBe(
      TWO_BYTE_CHAR.repeat(wholeChars),
    );
    expect(() => apiResBody(answer({ text: `${TWO_BYTE_CHAR.repeat(wholeChars)}a` }))).toThrow(refused);
    expect(apiResBody(answer({ text: PAIR }))['text']).toBe(PAIR);
    expect(() => apiResBody(answer({ text: PAIR.slice(0, 1) }))).toThrow(refused);
    expect(() => apiResBody(answer({ text: PAIR.slice(1) }))).toThrow(refused);
  });

  it('joins at most four parts of 16,384 bytes into an answer of at most 65,536', () => {
    expect([LIMIT.parts, LIMIT.text, LIMIT.parts * LIMIT.text]).toEqual([PART_COUNT, PART_TEXT_BYTES, ANSWER_BYTES]);
    Array.from({ length: LIMIT.parts }, (_, part) => part).forEach((part) => {
      expect(apiResBody(answer({ part, parts: LIMIT.parts, status: part === 0 ? STATUS.ok : undefined }))['part']).toBe(
        part,
      );
    });
    expect(() => apiResBody(answer({ part: LIMIT.parts, parts: LIMIT.parts }))).toThrow(refused);
    expect(() => apiResBody(answer({ parts: LIMIT.parts + 1 }))).toThrow(refused);
    expect(() => apiResBody(answer({ parts: 0 }))).toThrow(refused);
  });

  it('takes an event of the one form {id?, type, data}, and refuses every other form of one', () => {
    const one = (event: unknown): ApiResInput => stream({ events: [event] });
    [
      { type: 'a' },
      { data: 1 },
      { type: 'a', data: 1, at: 'p' },
      { type: 'a', data: 1, id: '' },
      { type: 'a', data: 1, id: 'x'.repeat(EVENT_ID_OVER) },
      { type: 'a', data: 1, id: `caf${TWO_BYTE_CHAR}` },
      { type: 'A', data: 1 },
      { type: '', data: 1 },
      { type: 'a'.repeat(TYPE_OVER), data: 1 },
      { type: 'a b', data: 1 },
      { type: 1, data: 1 },
      { type: 'a', data: undefined },
      { type: 'a', data: () => 1 },
      { type: 'a', data: '\ud800' },
      [],
      null,
      'a',
    ].forEach((event) => {
      expect(() => apiResBody(one(event)), JSON.stringify(event)).toThrow(refused);
    });
    const widest = { id: 'x'.repeat(EVENT_ID_LIMIT), type: 'a'.repeat(TYPE_LIMIT), data: [null, 1, 'a', {}] };
    expect(apiResBody(one(widest))['events']).toEqual([widest]);
  });

  it('frames an application’s own event of its largest size, in the daemon’s data line with the longest position (I3)', () => {
    // The daemon writes `data: {"type":"event","at":<position>,"event":<the application's event>}` and the SDK takes an
    // event of 16,384 serialised bytes: the wrapper is S-c's `data`, and the frame's `id` repeats the position.
    const position = 'p'.repeat(EVENT_ID_LIMIT);
    const application = { pad: 'x'.repeat(APPLICATION_EVENT - PAD_WRAPPER_BYTES) };
    expect(bytes(application)).toBe(APPLICATION_EVENT);
    const event = { id: position, type: 'event', data: { type: 'event', at: position, event: application } };
    expect(bytes(event) - APPLICATION_EVENT).toBeLessThan(WRAPPER_ALLOWED);
    expect(bytes(event)).toBeLessThanOrEqual(LIMIT.event);
    expect(apiResBody(stream({ events: [event] }))['events']).toEqual([event]);
    const written = writeHostFrame({ kind: 'api_res', body: apiResBody(stream({ events: [event] })) });
    expect(written.length).toBeLessThanOrEqual(registered('api_res'));
  });

  it('says which event it refuses and why, and names the type it refuses (I4)', () => {
    const one = (event: unknown): ApiResInput => stream({ events: [event] });
    expect(apiEventProblem({ type: 'event', data: { n: 1 } })).toBeUndefined();
    expect(apiEventProblem({ id: 'p.1', type: 'a', data: null })).toBeUndefined();
    const badType = apiEventProblem({ type: 'Bad-Type', data: 1 });
    expect(badType).toContain('"Bad-Type"');
    expect(badType).toContain('lower-case');
    expect(() => apiResBody(one({ type: 'Bad-Type', data: 1 }))).toThrow(`${refused}: ${String(badType)}`);
    // The sentence is short whatever the type is, and holds no raw control character or lone surrogate.
    const long = apiEventProblem({ type: `${'a'.repeat(PAGE_BYTES)}-`, data: 1 }) ?? '';
    expect(long.length).toBeLessThan(PROBLEM_LENGTH);
    const odd = apiEventProblem({ type: `a\u0001\ud800`, data: 1 }) ?? '';
    expect(
      Array.from({ length: odd.length }, (_, at) => odd.charCodeAt(at)).some((unit) => unit < LOWEST_PRINTABLE),
    ).toBe(false);
    expect(odd.isWellFormed()).toBe(true);
    expect(apiEventProblem({ type: 7, data: 1 })).toContain('type');
    expect(apiEventProblem({ id: '', type: 'a', data: 1 })).toContain('id');
    expect(apiEventProblem({ type: 'a', data: 1, extra: 1 })).toContain('{id?, type, data}');
    expect(apiEventProblem('a')).toContain('{id?, type, data}');
    expect(apiEventProblem({ type: 'event', data: nested(LIMIT.dataDepth + 1) })).toContain('event');
    expect(apiEventProblem({ type: 'event', data: nested(LIMIT.dataDepth + 1) })).toContain(String(LIMIT.dataDepth));
    expect(apiEventProblem({ type: 'event', data: 'x'.repeat(LIMIT.event) })).toContain('serialised bytes');
    expect(apiEventProblem({ type: 'event', data: Number.POSITIVE_INFINITY })).toContain('JSON');
    // A frame refused for another reason says no more than it did.
    expect(() => apiResBody(stream({ part: -1 }))).toThrow(new RegExp(`^${refused}$`, 'u'));
  });

  it('takes data nested at most 32 levels, and never overflows the stack on one deeper', () => {
    expect(apiResBody(stream({ events: [{ type: 'a', data: nested(LIMIT.bodyDepth) }] }))['events']).toHaveLength(1);
    expect(() => apiResBody(stream({ events: [{ type: 'a', data: nested(LIMIT.bodyDepth + 1) }] }))).toThrow(refused);
    expect(() => apiResBody(stream({ events: [{ type: 'a', data: nested(DEEP_LEVELS) }] }))).toThrow(refused);
  });

  it('is written by writeHostFrame within the kind’s size, and a frame it does not take throws there too', () => {
    const body = apiResBody(answer({ text: '\u0001'.repeat(LIMIT.text) }));
    const written = writeHostFrame({ kind: 'api_res', body });
    expect(written.length).toBeLessThanOrEqual(registered('api_res'));
    expect(JSON.parse(written.toString('utf8'))).toEqual({ k: 'api_res', ...body });
    expect(() => writeHostFrame({ kind: 'api_res', body: { id: 'r1', part: 0 } })).toThrow(
      'a api_res frame is not of its form',
    );
  });
});

describe('writing an api_end (S1, S-f)', () => {
  const refused = 'an api_end body is not of its form';
  const failure: ApiFailure = { code: 'busy', message: 'm', retryable: true };

  it('builds the end with the count of the call’s api_res frames, and a failure where it has one', () => {
    expect(apiEndBody({ id: 'r1', count: PARTS_OF_THREE })).toEqual({ id: 'r1', count: PARTS_OF_THREE });
    expect(apiEndBody({ id: 'r1', count: 0, failure })).toEqual({ id: 'r1', count: 0, failure });
    expect(apiEndBody({ id: 'r1', count: 0, failure: { ...failure, retryAfterMs: TWO_SECONDS } })).toEqual({
      id: 'r1',
      count: 0,
      failure: { ...failure, retryAfterMs: TWO_SECONDS },
    });
  });

  it('requires the count, a whole number from 0, and refuses any other key', () => {
    expect(() => apiEndBody({ id: 'r1' } as unknown as ApiEndInput)).toThrow(refused);
    [-1, ONE_AND_A_HALF, '1', null, Number.NaN, LIMIT.count + 1].forEach((count) => {
      expect(() => apiEndBody({ id: 'r1', count } as unknown as ApiEndInput), String(count)).toThrow(refused);
    });
    expect(() => apiEndBody({ id: 'r1', count: 1, more: 1 } as unknown as ApiEndInput)).toThrow(refused);
  });

  it('takes a failure of design 5.11’s form: a code, a message of at most 200 bytes, retryable, a wait of 0 to 60,000 ms', () => {
    ['busy', 'a', 'a_b2_', 'a'.repeat(CODE_LIMIT)].forEach((code) => {
      expect(apiEndBody({ id: 'r1', count: 0, failure: { ...failure, code } }).failure).toMatchObject({ code });
    });
    ['Busy', '1a', '', 'a-b', 'a b', 'a'.repeat(CODE_OVER), '__proto__', `caf${TWO_BYTE_CHAR}`].forEach((code) => {
      expect(() => apiEndBody({ id: 'r1', count: 0, failure: { ...failure, code } }), code).toThrow(refused);
    });
    const wholeChars = FAILURE_MESSAGE_MAX / Buffer.byteLength(TWO_BYTE_CHAR);
    const message = TWO_BYTE_CHAR.repeat(wholeChars);
    expect(apiEndBody({ id: 'r1', count: 0, failure: { ...failure, message } })).toBeDefined();
    expect(() => apiEndBody({ id: 'r1', count: 0, failure: { ...failure, message: `${message}a` } })).toThrow(refused);
    [0, ONE_AND_A_HALF_SECONDS, LIMIT.retryAfterMs].forEach((retryAfterMs) => {
      expect(apiEndBody({ id: 'r1', count: 0, failure: { ...failure, retryAfterMs } })).toBeDefined();
    });
    [-1, LIMIT.retryAfterMs + 1, Number.NaN, Number.POSITIVE_INFINITY].forEach((retryAfterMs) => {
      expect(
        () => apiEndBody({ id: 'r1', count: 0, failure: { ...failure, retryAfterMs } }),
        String(retryAfterMs),
      ).toThrow(refused);
    });
  });

  it('is written by writeHostFrame, the worst case it takes too: 200 control characters of a message, JSON’s 6 bytes each (I1)', () => {
    const body = apiEndBody({
      id: 'r1',
      count: TWO_COUNT,
      failure: { ...failure, message: 'x'.repeat(FAILURE_MESSAGE_MAX) },
    });
    expect(writeHostFrame({ kind: 'api_end', body }).length).toBeLessThanOrEqual(registered('api_end'));
    // Every field at its longest: a 32-character id, the largest count, a 40-character code, the message of control
    // characters, `false` and a wait written with the most digits.
    const worst = apiEndBody({
      id: 'a'.repeat(LIMIT.id),
      count: LIMIT.count,
      failure: {
        code: 'a'.repeat(CODE_LIMIT),
        message: '\u0001'.repeat(FAILURE_MESSAGE_MAX),
        retryable: false,
        retryAfterMs: LONGEST_WAIT,
      },
    });
    const written = writeHostFrame({ kind: 'api_end', body: worst });
    expect(written.length).toBeGreaterThan(API_END_WAS);
    // The figure the source and the document name for this frame.
    expect(written).toHaveLength(WORST_API_END);
    expect(written.length).toBeLessThanOrEqual(registered('api_end'));
    expect(JSON.parse(written.toString('utf8'))).toEqual({ k: 'api_end', ...worst });
    // The registered size grew from 1,024 to 1,536 and no sealed byte changed: both pad to the same step.
    expect(registered('api_end')).toBe(API_END_BYTES);
    expect(paddedSize(registered('api_end'))).toBe(paddedSize(API_END_WAS));
    expect(() => writeHostFrame({ kind: 'api_end', body: { id: 'r1' } })).toThrow('a api_end frame is not of its form');
  });
});

describe('the document names the figures of the frames (the review of T3, N1)', () => {
  /** AppSync's event, 240 KiB: the relay's own limit on one sealed message (`relay-frames.ts`, `registryProblems`). */
  const APPSYNC_EVENT = 245_760;
  const grouped = (value: number): string => value.toLocaleString('en-US');
  const section = ((): string => {
    const text = readFileSync(join(import.meta.dirname, '..', '..', 'docs', 'architecture', 'cloud-relay.md'), 'utf8');
    const start = text.indexOf("## An application's own API {#api}");
    return text.slice(start, text.indexOf('\n## ', start + 1));
  })();

  it('says each size the code holds: api_end, an event, the longest api_end, and a request body', () => {
    expect(section).toContain(`at most ${grouped(registered('api_end'))} bytes`);
    expect(section).toContain(`${grouped(LIMIT.event)} serialised bytes`);
    expect(section).toContain(`the frame is ${grouped(WORST_API_END)}`);
    expect(section).toContain(`at most ${grouped(registered('api_req'))} bytes`);
    expect(section).toContain(`at most ${grouped(LIMIT.body)} serialised bytes`);
  });

  it('tells the two limits apart: a message is at most AppSync’s 245,760 bytes sealed, and 32,768 is a request’s body alone', () => {
    expect(section).toContain(`a message is at most ${grouped(APPSYNC_EVENT)} bytes sealed`);
    expect(section).toContain(`${grouped(LIMIT.body)} is the body of a request alone`);
  });
});
