// An application's API document (docs/plans/chat.md, design 5.3 and 5.4; R6, R20, R21): the description a container
// gives of its own REST API, in a small closed subset of OpenAPI 3.2. This module parses it, matches a request to one
// of its operations, checks a value against one of its shapes, and says what a newer document breaks of an older one.
// The daemon (step 7) and the agent SDK (step 6) both use it, so both mean the same by a valid document and a valid call.
//
// The document comes from a container, so it is hostile input, and so is a body a page sends. Nothing here repeats a
// value: a refusal names a place (a JSON pointer) and a rule, because its text goes into answers and logs. Depth is
// bounded, width is bounded by the document's own size, no regular expression can backtrack, and a name every object
// inherits (`__proto__`, `constructor`, `toString`) is only ever an own key, read with `Object.hasOwn`.
//
// The subset is exactly this, and anything else is refused by its pointer (no `$ref`, no `components`, no extra key):
//
//   document   { openapi: "3.2.0", info: { title, version: "major.minor.patch" }, paths }
//   paths      { "<path>": { get?, post?, patch?, delete? } }; a path begins with / and has at most 8 segments, each a
//              literal of letters, digits and . _ ~ - (never . or ..) or a whole-segment parameter {name}
//   operation  { operationId, summary, parameters?, requestBody? (POST, PATCH), responses: { "200": response } }
//   parameter  { name, in: "path" | "query", required, schema }, its shape a string, integer, number, boolean or enum
//   body       { required: true, content: { "application/json": { schema } } }, its shape an object
//   response   { description, content?: { "application/json": { schema } } or, on a GET, { "text/event-stream":
//              { itemSchema } } }, a stream's event shape being its itemSchema
//   shape      { type, ... }: object (properties, required), array (items, minItems, maxItems), string (minLength,
//              maxLength, or enum), integer and number (minimum, maximum), boolean; a nullable shape is
//              type: [<type>, "null"]
//
// An object is always closed: an unknown field is a problem, in an input and in an output, so the document and the code
// cannot drift.
//
// What each function is for (docs/plans/chat.md, ruling R22). `problemOf` refuses unknown fields, so it checks input, in
// the daemon and in the agent SDK, and output in the SDK only; no page and no host checks an answer with it. This module
// stays a Node module: a page reads the document, it never parses it. `parametersProblem` is `problemOf` for the path
// and the query, which are text on the wire.

import { types } from 'node:util';

import { present } from './assert-present.js';
import { hasInvisible, visible } from './visible.js';

/** The four methods an operation may have, as the wire writes them. */
export type ApiMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/** A shape of the subset, as the document wrote it: `{ type: 'string', maxLength: 40 }`. Checked by every parse. */
export type ApiShape = { readonly [key: string]: unknown };

/**
 * One operation of a document, with every shape a later step needs, so that nothing reads `raw` again (R21). A
 * shape an operation does not have is absent. All of it is frozen.
 */
export interface ApiOperation {
  readonly id: string;
  readonly method: ApiMethod;
  /** As the document writes it: `/counters/{id}`. */
  readonly path: string;
  /** It answers `text/event-stream`: its `event` shape is each event's, and it has no `output`. */
  readonly stream: boolean;
  /** The path parameters, in the order of the path, an object shape whose every property is required. */
  readonly params?: ApiShape;
  /** The query parameters, in the order they are declared, an object shape. */
  readonly query?: ApiShape;
  /** The request body, an object shape. */
  readonly input?: ApiShape;
  /** The answer's body, an object shape. */
  readonly output?: ApiShape;
  /** A stream's event, an object shape. */
  readonly event?: ApiShape;
}

/** A checked document: the major of its `info.version`, its operations in document order, and the data itself, frozen. */
export interface ApiDocument {
  readonly major: number;
  readonly operations: readonly ApiOperation[];
  readonly raw: unknown;
}

/** A document, or a shape, is not in the subset: `pointer` is where (RFC 6901, `''` for the whole), `rule` what it breaks. */
export class ApiDocumentInvalid extends Error {
  // Declared, not parameter properties: `node --experimental-strip-types` loads this module (tools/apps/api-check.mts,
  // step 6), and it cannot strip a parameter property.
  readonly pointer: string;
  readonly rule: string;

  constructor(pointer: string, rule: string) {
    super(`${pointer === '' ? '/' : pointer}: ${rule}`);
    this.name = 'ApiDocumentInvalid';
    this.pointer = pointer;
    this.rule = rule;
  }
}

// The limits (design 5.3 and 5.9).
const MAX_BYTES = 65_536;
const MAX_OPERATIONS = 64;
/**
 * The most containers one path of a value of an application's API holds (a document, a body, an answer): a shape of 8
 * levels is at most 24 deep, and no valid value is nested deeper than its shape.
 */
export const MAX_VALUE_DEPTH = 32;
/** The document's own nesting, which no valid document nears. */
const MAX_DOCUMENT_DEPTH = MAX_VALUE_DEPTH;
const MAX_SHAPE_DEPTH = 8;
const MAX_PROPERTIES = 64;
const MAX_ENUM_VALUES = 64;
const MAX_ENUM_VALUE_LENGTH = 200;
const MAX_LIMIT = 65_536;
const MAX_NAME = 64;
const MAX_PARAMETERS = 16;
const MAX_PATH = 200;
const MAX_SEGMENTS = 8;
const MAX_SEGMENT = 64;
const MAX_TITLE = 80;
const MAX_TEXT = 200;
/** The longest request path that can match anything, whatever its escapes: every operation's is at most 200. */
const MAX_REQUEST_PATH = 1024;
/** The longest text a parameter's value converts from: an integer's 16 digits are the longest that are safe. */
const MAX_WIRE_NUMBER = 32;
const MAX_WIRE_INTEGER = 16;
const MAX_VERSION_PART = 9;
/**
 * How much of a name a place shows: the longest a valid one is, a path of {@link MAX_PATH}, so that a place of a valid
 * document is never cut short (two long paths that differ only at the end are two places). A name past it fails its own rule.
 */
const SEGMENT_SHOWN = MAX_PATH;
/** The most a whole place shows: a document is hostile, and a place goes into answers and logs. A valid place is far shorter. */
const MAX_PLACE = 1_024;
const ELLIPSIS = '...';

const SUPPORTED_OPENAPI = '3.2.0';
const RESERVED = 'is reserved for the document itself';
const JSON_MEDIA = 'application/json';
const STREAM_MEDIA = 'text/event-stream';
/** The reserved operation the daemon asks a container for the document with (design 5.3). */
const DOCUMENT_OPERATION = 'openapi';
/** The path the daemon serves the document at (design 5.3). */
const DOCUMENT_PATH = '/openapi.json';
/** What a GET path that could be {@link DOCUMENT_PATH} breaks (R34): the daemon answers that request itself, whatever the document says. */
const COULD_BE_DOCUMENT = `could match ${DOCUMENT_PATH}, which the daemon answers itself`;

const MUST_BE_OBJECT = 'must be an object';
const NOT_IN_SUBSET = 'is not part of the subset';
const REQUIRED = 'is required';
const NOT_JSON = 'is not JSON data';
const TOO_BIG = `holds more than ${String(MAX_BYTES)} bytes`;
const NAME_RULE = `must be a name of at most ${String(MAX_NAME)} letters, digits, _ or -, beginning with a letter or _`;
const TYPE_RULE =
  'must be "object", "array", "string", "integer", "number", "boolean", or one of them first and "null" second';
const PARAMETER_TYPE_RULE = 'must be a string, an integer, a number, a boolean or an enum';
const BODY_TYPE_RULE = 'must be "object" for a body';
const ENUM_RULE = `must be 1 to ${String(MAX_ENUM_VALUES)} distinct strings of 1 to ${String(MAX_ENUM_VALUE_LENGTH)} characters with no invisible character`;
const LIMIT_RULE = `must be a whole number from 0 to ${String(MAX_LIMIT)}`;
const LISTED_VALUES = 'must be one of the listed values';
const METHODS_RULE = 'is not one of get, post, patch, delete';

type Obj = { readonly [key: string]: unknown };
type Path = readonly string[];

// ---------------------------------------------------------------------------------------------------------------------
// Places

/** The first `units` UTF-16 units of `text`, never ending inside a surrogate pair. */
function cutAt(text: string, units: number): string {
  const high = text.charCodeAt(units - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? units - 1 : units);
}

/** A character of a name as a place shows it: `~` and `/` as a pointer writes them, an invisible one or a lone surrogate as its escape. */
function shownOf(character: string): string {
  if (character === '~') return '~0';
  if (character === '/') return '~1';
  const code = character.charCodeAt(0);
  const lone = character.length === 1 && code >= 0xd800 && code <= 0xdfff;
  return lone ? `\\u${code.toString(16)}` : visible(character);
}

/** A name of the data, as pieces of a place: each character as it is shown, the name cut past {@link SEGMENT_SHOWN} and so marked. */
function piecesOf(name: string): readonly string[] {
  const cut = name.length > SEGMENT_SHOWN ? cutAt(name, SEGMENT_SHOWN) : name;
  const pieces = Array.from(cut, shownOf);
  return cut.length < name.length ? [...pieces, ELLIPSIS] : pieces;
}

/** A name of the data, as a place shows it. */
function escapeSegment(name: string): string {
  return piecesOf(name).join('');
}

/**
 * RFC 6901: `''` for the whole, else `/` before each name. Whole up to {@link MAX_PLACE} characters; past them it is cut
 * between two characters (never inside an escape) and ends in `...`, so a place is bounded however deep and wide the data.
 */
function pointerOf(path: Path): string {
  const pieces = path.flatMap((name) => ['/', ...piecesOf(name)]);
  if (pieces.reduce((sum, piece) => sum + piece.length, 0) <= MAX_PLACE) return pieces.join('');
  let kept = '';
  for (const piece of pieces) {
    if (kept.length + piece.length > MAX_PLACE - ELLIPSIS.length) break;
    kept += piece;
  }
  return `${kept}${ELLIPSIS}`;
}

/** A place as a problem's text shows it: the whole value is `/`. */
function placeOf(path: Path): string {
  return path.length === 0 ? '/' : pointerOf(path);
}

function fail(path: Path, rule: string): never {
  throw new ApiDocumentInvalid(pointerOf(path), rule);
}

// ---------------------------------------------------------------------------------------------------------------------
// The data: bounded, plain JSON

function isPlain(value: unknown): value is Obj {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function own(o: Obj, key: string): unknown {
  return Object.hasOwn(o, key) ? o[key] : undefined;
}

/** Where the copy of a value goes once it is made. */
type Slot = (copy: unknown) => void;

interface Visit {
  readonly value: unknown;
  readonly path: Path;
  readonly into: Slot;
}

/**
 * A private copy of `raw`, once it is known to be bounded plain JSON data: no depth past {@link MAX_DOCUMENT_DEPTH} (a cycle is a
 * depth), no value that is not JSON, nothing over {@link MAX_BYTES}. It is walked with a stack of its own, and the copy is
 * made by the walk itself, from the own data each value holds: no getter is called and no `toJSON`, so what the walk saw is
 * what is sized, and nothing is stringified, or recursed into, before the document is known to be small and shallow. The
 * copy is plain objects and arrays of mine, so `__proto__` is an own key in it as it was in `raw`.
 */
function copyOf(raw: unknown): unknown {
  let copy: unknown;
  const pending: Visit[] = [
    {
      value: raw,
      path: [],
      into: (made) => {
        copy = made;
      },
    },
  ];
  let weight = 0;
  for (let visit = pending.pop(); visit !== undefined; visit = pending.pop()) {
    if (visit.path.length > MAX_DOCUMENT_DEPTH)
      fail(visit.path, `is nested deeper than ${String(MAX_DOCUMENT_DEPTH)} levels`);
    weight += weightOf(visit);
    if (weight > MAX_BYTES) fail([], TOO_BIG);
    // The last pushed is the first popped: the document is walked in its own order, so that a refusal names the first place.
    for (const child of childrenOf(visit).toReversed()) pending.push(child);
  }
  if (Buffer.byteLength(JSON.stringify(copy), 'utf8') > MAX_BYTES) fail([], TOO_BIG);
  return copy;
}

/**
 * Whether some path through `value` holds more than `max` containers (arrays and objects; a scalar holds none, and the
 * root counts as the first level). It is the look a value from outside takes before anything recursive does — a
 * `JSON.stringify` overflows the stack at a few thousand levels, and `JSON.parse` of 65,536 bytes can make 30,000 — so it
 * walks with a stack of its own, and stops at the first container that is too deep. `value` is plain data, as
 * `JSON.parse` makes it.
 */
export function nestedDeeperThan(value: unknown, max: number): boolean {
  const pending: { readonly value: unknown; readonly level: number }[] = [{ value, level: 0 }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    if (typeof next.value !== 'object' || next.value === null) continue;
    const level = next.level + 1;
    if (level > max) return true;
    for (const child of Array.isArray(next.value) ? (next.value as unknown[]) : Object.values(next.value))
      pending.push({ value: child, level });
  }
  return false;
}

/** The least a value takes of the document's text, its children aside; a value that is not JSON data is refused. */
function weightOf({ value, path }: Visit): number {
  if (types.isProxy(value)) return fail(path, NOT_JSON);
  if (typeof value === 'string') return value.length + 2;
  if (Array.isArray(value)) return value.length + 1;
  if (isPlain(value)) return 1 + Object.keys(value).reduce((sum, key) => sum + key.length + 3, 0);
  return isScalar(value) ? 1 : fail(path, NOT_JSON);
}

/**
 * What a value holds, each with its place and where its copy goes; a scalar is copied at once, and a container's copy is
 * made empty and filled as its children are copied. An item is read as the data it is: a getter is never called, and a
 * hole or a getter is `undefined`, which {@link weightOf} refuses as no JSON data.
 */
function childrenOf({ value, path, into }: Visit): readonly Visit[] {
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    into(items);
    return Array.from({ length: value.length }, (_, i) => ({
      value: dataAt(value, String(i)),
      path: [...path, String(i)],
      into: (made) => {
        items[i] = made;
      },
    }));
  }
  if (isPlain(value)) {
    const fields: Record<string, unknown> = {};
    into(fields);
    return Object.keys(value).map((key) => ({
      value: dataAt(value, key),
      path: [...path, key],
      into: (made) => {
        Object.defineProperty(fields, key, { value: made, enumerable: true, writable: true, configurable: true });
      },
    }));
  }
  into(value);
  return [];
}

/** The own data property `key` of `holder`; `undefined` when it is a hole or an accessor. */
function dataAt(holder: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(holder, key);
  return descriptor !== undefined && 'value' in descriptor ? (descriptor.value as unknown) : undefined;
}

function isScalar(value: unknown): boolean {
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

/** `value` and everything in it frozen. The data is already checked shallow. */
function freezeDeep<T>(value: T): T {
  freezeData(value);
  return value;
}

function freezeData(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  Object.values(value).forEach(freezeData);
  Object.freeze(value);
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading the subset

function objectAt(node: unknown, path: Path): Obj {
  if (!isPlain(node)) fail(path, MUST_BE_OBJECT);
  return node;
}

/** The rule for a key the subset has no place for: a reference and a component say what to do instead. */
function unknownKeyRule(key: string, fallback: string): string {
  if (key === '$ref') return 'a reference is not part of the subset; write the shape out';
  if (key === 'components') return 'components are not part of the subset';
  return fallback;
}

/** `node` as an object whose keys are among `allowed` and which holds every key of `required`, each refusal at its key. */
function closedObject(
  node: unknown,
  path: Path,
  allowed: readonly string[],
  required: readonly string[],
  fallback: string = NOT_IN_SUBSET,
): Obj {
  const o = objectAt(node, path);
  for (const key of Object.keys(o)) if (!allowed.includes(key)) fail([...path, key], unknownKeyRule(key, fallback));
  for (const key of required) if (!Object.hasOwn(o, key)) fail([...path, key], REQUIRED);
  return o;
}

/** Text of 1 to `max` characters with no invisible character, at `key` of `o`. */
function textAt(o: Obj, key: string, path: Path, max: number): string {
  const value = own(o, key);
  if (typeof value !== 'string' || value === '' || value.length > max || hasInvisible(value))
    fail([...path, key], `must be 1 to ${String(max)} characters with no invisible character`);
  return value;
}

function isLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** A name: at most {@link MAX_NAME} letters, digits, `_` and `-`, beginning with a letter or `_`. */
function isName(text: string): boolean {
  if (text.length === 0 || text.length > MAX_NAME) return false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const fits = isLetter(code) || code === 0x5f || (i > 0 && (isDigit(code) || code === 0x2d));
    if (!fits) return false;
  }
  return true;
}

/** A whole number written with no leading zero, of at most {@link MAX_VERSION_PART} digits; or undefined. */
function versionPart(text: string): number | undefined {
  if (text.length === 0 || text.length > MAX_VERSION_PART) return undefined;
  for (let i = 0; i < text.length; i++) if (!isDigit(text.charCodeAt(i))) return undefined;
  return text.length > 1 && text.startsWith('0') ? undefined : Number(text);
}

/** The major of `major.minor.patch`, or undefined. */
function majorOf(version: unknown): number | undefined {
  if (typeof version !== 'string') return undefined;
  const parts = version.split('.').map(versionPart);
  return parts.length === 3 && parts.every((part) => part !== undefined) ? parts[0] : undefined;
}

type BaseType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean';
const BASE_TYPES: readonly string[] = ['object', 'array', 'string', 'integer', 'number', 'boolean'];

function isBaseType(text: unknown): text is BaseType {
  return typeof text === 'string' && BASE_TYPES.includes(text);
}

interface Kind {
  readonly base: BaseType;
  readonly nullable: boolean;
}

/** A shape's `type`: one of the six, or one of them with `"null"` second; or undefined. */
function kindOfType(type: unknown): Kind | undefined {
  if (isBaseType(type)) return { base: type, nullable: false };
  if (Array.isArray(type) && type.length === 2 && type[1] === 'null' && isBaseType(type[0]))
    return { base: type[0], nullable: true };
  return undefined;
}

/** The kind of a shape that has been checked. */
function kindOf(shape: Obj): Kind {
  return present(kindOfType(shape['type']), 'the type of a checked shape');
}

/** The keys a shape of each type may hold, `type` among them. */
const SHAPE_KEYS: Readonly<Record<BaseType, readonly string[]>> = {
  object: ['type', 'properties', 'required'],
  array: ['type', 'items', 'minItems', 'maxItems'],
  string: ['type', 'enum', 'minLength', 'maxLength'],
  integer: ['type', 'minimum', 'maximum'],
  number: ['type', 'minimum', 'maximum'],
  boolean: ['type'],
};
const ALL_SHAPE_KEYS: readonly string[] = [
  'type',
  'properties',
  'required',
  'items',
  'minItems',
  'maxItems',
  'enum',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
];

type Context = 'body' | 'parameter';

/** A whole number from 0 to {@link MAX_LIMIT} at `key` of `o`, or undefined when the key is not there. */
function limitAt(o: Obj, key: string, path: Path): number | undefined {
  if (!Object.hasOwn(o, key)) return undefined;
  const value = o[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_LIMIT)
    fail([...path, key], LIMIT_RULE);
  return value;
}

/** A minimum and a maximum at `minKey` and `maxKey` of `o`, each a whole number in range, the maximum not below the minimum. */
function limitsAt(o: Obj, path: Path, minKey: string, maxKey: string): void {
  const min = limitAt(o, minKey, path);
  const max = limitAt(o, maxKey, path);
  if (min !== undefined && max !== undefined && max < min) fail([...path, maxKey], `must not be below ${minKey}`);
}

/** `minimum` and `maximum` of an integer or number shape, the maximum not below the minimum. */
function boundsAt(o: Obj, path: Path, base: 'integer' | 'number'): void {
  const [rule, accepts] =
    base === 'integer'
      ? (['must be a safe integer', Number.isSafeInteger] as const)
      : (['must be a finite number', Number.isFinite] as const);
  const read = (key: string): number | undefined => {
    if (!Object.hasOwn(o, key)) return undefined;
    const value = o[key];
    if (typeof value !== 'number' || !accepts(value)) fail([...path, key], rule);
    return value;
  };
  const min = read('minimum');
  const max = read('maximum');
  if (min !== undefined && max !== undefined && max < min) fail([...path, 'maximum'], 'must not be below minimum');
}

/** A string shape's `enum`: 1 to 64 distinct strings, not on a nullable shape, and with no length limit beside it. */
function enumAt(o: Obj, path: Path, kind: Kind): void {
  const where = [...path, 'enum'];
  if (kind.nullable) fail(where, 'is only for a string that is not nullable');
  for (const key of ['minLength', 'maxLength']) if (Object.hasOwn(o, key)) fail([...path, key], NOT_IN_SUBSET);
  const values = o['enum'];
  if (
    !Array.isArray(values) ||
    values.length === 0 ||
    values.length > MAX_ENUM_VALUES ||
    !values.every(isEnumValue) ||
    new Set(values).size !== values.length
  )
    fail(where, ENUM_RULE);
}

function isEnumValue(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ENUM_VALUE_LENGTH && !hasInvisible(value);
}

/** An object shape's `properties` (each a shape) and `required` (distinct names of the properties). */
function propertiesAt(o: Obj, path: Path, depth: number): void {
  const where = [...path, 'properties'];
  if (!Object.hasOwn(o, 'properties')) fail(where, REQUIRED);
  const properties = objectAt(o['properties'], where);
  const names = Object.keys(properties);
  if (names.length > MAX_PROPERTIES) fail(where, `holds more than ${String(MAX_PROPERTIES)} properties`);
  for (const name of names) {
    if (!isName(name)) fail([...where, name], NAME_RULE);
    shapeAt(properties[name], [...where, name], depth + 1, 'body');
  }
  if (!Object.hasOwn(o, 'required')) return;
  const listed = o['required'];
  const listedAt = [...path, 'required'];
  if (!Array.isArray(listed)) fail(listedAt, 'must be an array');
  const seen = new Set<unknown>();
  listed.forEach((name: unknown, i) => {
    if (typeof name !== 'string' || !Object.hasOwn(properties, name))
      fail([...listedAt, String(i)], 'must name a property of the object');
    if (seen.has(name)) fail([...listedAt, String(i)], 'is listed twice');
    seen.add(name);
  });
}

/** Whether a parameter may have this kind: a string, an integer, a number or a boolean, not nullable. */
function isWireKind(kind: Kind): boolean {
  return !kind.nullable && kind.base !== 'object' && kind.base !== 'array';
}

/**
 * Checks `node` is a shape of the subset, at `path`, `depth` levels down (the first is 1), or throws naming where. In a
 * `parameter` context it is a string, integer, number, boolean or enum, and not nullable.
 */
function shapeAt(node: unknown, path: Path, depth: number, context: Context): void {
  if (depth > MAX_SHAPE_DEPTH) fail(path, `is nested deeper than ${String(MAX_SHAPE_DEPTH)} levels`);
  const o = objectAt(node, path);
  const kind = shapeKind(o, path, context);
  switch (kind.base) {
    case 'object':
      propertiesAt(o, path, depth);
      return;
    case 'array':
      if (!Object.hasOwn(o, 'items')) fail([...path, 'items'], REQUIRED);
      shapeAt(o['items'], [...path, 'items'], depth + 1, 'body');
      limitsAt(o, path, 'minItems', 'maxItems');
      return;
    case 'string':
      if (Object.hasOwn(o, 'enum')) enumAt(o, path, kind);
      else limitsAt(o, path, 'minLength', 'maxLength');
      return;
    case 'integer':
    case 'number':
      boundsAt(o, path, kind.base);
      return;
    case 'boolean':
      return;
  }
}

/** The kind of the shape `o`, once its keys are known to be the subset's, and its type's own. */
function shapeKind(o: Obj, path: Path, context: Context): Kind {
  for (const key of Object.keys(o))
    if (!ALL_SHAPE_KEYS.includes(key)) fail([...path, key], unknownKeyRule(key, NOT_IN_SUBSET));
  if (!Object.hasOwn(o, 'type')) fail([...path, 'type'], REQUIRED);
  const kind = kindOfType(o['type']);
  if (kind === undefined) fail([...path, 'type'], TYPE_RULE);
  if (context === 'parameter' && !isWireKind(kind)) fail([...path, 'type'], PARAMETER_TYPE_RULE);
  for (const key of Object.keys(o)) if (!SHAPE_KEYS[kind.base].includes(key)) fail([...path, key], NOT_IN_SUBSET);
  return kind;
}

/** A body's or an event's shape: a shape that is an object and not nullable. */
function bodyShapeAt(node: unknown, path: Path): ApiShape {
  shapeAt(node, path, 1, 'body');
  const shape = objectAt(node, path);
  if (shape['type'] !== 'object') fail([...path, 'type'], BODY_TYPE_RULE);
  return shape;
}

// ---------------------------------------------------------------------------------------------------------------------
// Paths

interface Segment {
  readonly kind: 'literal' | 'param';
  readonly text: string;
}

const LITERAL_PUNCTUATION = '._~-';

function isLiteral(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!isLetter(code) && !isDigit(code) && !LITERAL_PUNCTUATION.includes(text.charAt(i))) return false;
  }
  return true;
}

/** The rule a segment of a path template breaks, or undefined. */
function segmentRule(text: string): string | undefined {
  if (text === '') return 'has an empty segment';
  if (text === '.' || text === '..') return 'has a dot segment';
  if (text.length > MAX_SEGMENT) return `has a segment of more than ${String(MAX_SEGMENT)} characters`;
  if (isParameter(text) || isLiteral(text)) return undefined;
  return text.includes('{') || text.includes('}')
    ? 'has a parameter that does not fill a whole segment'
    : 'has a character a path segment may not hold';
}

/** A whole-segment parameter: `{name}`. */
function isParameter(text: string): boolean {
  return text.startsWith('{') && text.endsWith('}') && isName(text.slice(1, -1));
}

/** The segments of a path template that {@link templateRule} accepted. */
function templateOf(path: string): readonly Segment[] {
  return path
    .slice(1)
    .split('/')
    .map((text): Segment =>
      isParameter(text) ? { kind: 'param', text: text.slice(1, -1) } : { kind: 'literal', text },
    );
}

/** The rule a path template breaks, or undefined. */
function templateRule(path: string): string | undefined {
  if (path.length > MAX_PATH) return `is longer than ${String(MAX_PATH)} characters`;
  if (!path.startsWith('/')) return 'must begin with /';
  const texts = path.slice(1).split('/');
  if (texts.length > MAX_SEGMENTS) return `has more than ${String(MAX_SEGMENTS)} segments`;
  const broken = texts.map(segmentRule).find((rule) => rule !== undefined);
  if (broken !== undefined) return broken;
  const names = templateOf(path)
    .filter((each) => each.kind === 'param')
    .map((each) => each.text);
  return new Set(names).size === names.length ? undefined : 'names a parameter twice';
}

/**
 * Whether one request could match both templates and neither is more specific than the other: at every segment they
 * agree or one is a parameter, and either the first has a literal where the second has a parameter and the second has
 * one where the first has, or neither has. When exactly one has the extra literals, it wins (a literal over a parameter).
 */
function conflict(a: readonly Segment[], b: readonly Segment[]): boolean {
  if (a.length !== b.length) return false;
  let aMore = false;
  let bMore = false;
  for (const [i, x] of a.entries()) {
    const y = present(b[i], 'a segment of the second template');
    if (x.kind === 'literal' && y.kind === 'literal') {
      if (x.text !== y.text) return false;
    } else if (x.kind === 'literal') aMore = true;
    else if (y.kind === 'literal') bMore = true;
  }
  return aMore === bMore;
}

// ---------------------------------------------------------------------------------------------------------------------
// Operations

const METHOD_OF: Readonly<Record<string, ApiMethod>> = { get: 'GET', post: 'POST', patch: 'PATCH', delete: 'DELETE' };

interface ParsedParameter {
  readonly index: number;
  readonly name: string;
  readonly where: 'path' | 'query';
  readonly required: boolean;
  readonly schema: ApiShape;
}

function parameterAt(node: unknown, path: Path, index: number): ParsedParameter {
  const where = [...path, String(index)];
  const o = closedObject(node, where, ['name', 'in', 'required', 'schema'], ['name', 'in', 'required', 'schema']);
  const name = o['name'];
  if (typeof name !== 'string' || !isName(name)) fail([...where, 'name'], NAME_RULE);
  const place = o['in'];
  if (place !== 'path' && place !== 'query') fail([...where, 'in'], 'must be "path" or "query"');
  const required = o['required'];
  if (typeof required !== 'boolean') fail([...where, 'required'], 'must be true or false');
  if (place === 'path' && !required) fail([...where, 'required'], 'must be true');
  shapeAt(o['schema'], [...where, 'schema'], 1, 'parameter');
  return { index, name, where: place, required, schema: objectAt(o['schema'], [...where, 'schema']) };
}

function parametersAt(node: unknown, path: Path): readonly ParsedParameter[] {
  if (!Array.isArray(node)) fail(path, 'must be an array');
  if (node.length > MAX_PARAMETERS) fail(path, `holds more than ${String(MAX_PARAMETERS)} parameters`);
  const seen = new Set<string>();
  return node.map((each: unknown, i) => {
    const parameter = parameterAt(each, path, i);
    const key = `${parameter.where} ${parameter.name}`;
    if (seen.has(key)) fail([...path, String(i)], 'is declared twice');
    seen.add(key);
    return parameter;
  });
}

/** The path parameters declared are the path's, and the path's are all declared. */
function checkPathParameters(parameters: readonly ParsedParameter[], template: readonly Segment[], path: Path): void {
  const named = template.filter((each) => each.kind === 'param').map((each) => each.text);
  const declared = parameters.filter((each) => each.where === 'path');
  for (const parameter of declared)
    if (!named.includes(parameter.name)) fail([...path, String(parameter.index)], 'is not a parameter of the path');
  if (!named.every((name) => declared.some((each) => each.name === name)))
    fail(path, 'does not declare every parameter of the path');
}

/** An object shape of `entries`, each `[name, shape]`, all required or those of `required`. */
function objectShape(entries: readonly (readonly [string, ApiShape])[], required: readonly string[]): ApiShape {
  return freezeDeep({
    type: 'object',
    properties: Object.fromEntries(entries),
    ...(required.length === 0 ? {} : { required: [...required] }),
  });
}

/** The `content` of a body or an answer: exactly one of `allowed`, and its shape at `schema` (`itemSchema` for a stream). */
function contentAt(
  node: unknown,
  path: Path,
  allowed: readonly string[],
  rule: string,
  method: ApiMethod,
): { readonly type: string; readonly shape: ApiShape } {
  const content = objectAt(node, path);
  const types = Object.keys(content);
  if (types.length !== 1) fail(path, 'must hold exactly one media type');
  const type = present(types[0], 'the media type');
  if (!allowed.includes(type)) fail([...path, type], rule);
  if (type === STREAM_MEDIA && method !== 'GET') fail([...path, type], 'a stream must be a GET');
  const key = type === STREAM_MEDIA ? 'itemSchema' : 'schema';
  const media = closedObject(content[type], [...path, type], [key], [key]);
  return { type, shape: bodyShapeAt(media[key], [...path, type, key]) };
}

function requestBodyAt(node: unknown, path: Path, method: ApiMethod): ApiShape {
  if (method !== 'POST' && method !== 'PATCH') fail(path, 'is only allowed on POST and PATCH');
  const o = closedObject(node, path, ['required', 'content'], ['required', 'content']);
  if (o['required'] !== true) fail([...path, 'required'], 'must be true');
  return contentAt(o['content'], [...path, 'content'], [JSON_MEDIA], `must be ${JSON_MEDIA}`, method).shape;
}

interface Answer {
  readonly stream: boolean;
  readonly shape?: ApiShape;
}

function responsesAt(node: unknown, path: Path, method: ApiMethod): Answer {
  const responses = closedObject(node, path, ['200'], ['200']);
  const where = [...path, '200'];
  const ok = closedObject(responses['200'], where, ['description', 'content'], ['description']);
  textAt(ok, 'description', where, MAX_TEXT);
  if (!Object.hasOwn(ok, 'content')) return { stream: false };
  const { type, shape } = contentAt(
    ok['content'],
    [...where, 'content'],
    [JSON_MEDIA, STREAM_MEDIA],
    `must be ${JSON_MEDIA} or ${STREAM_MEDIA}`,
    method,
  );
  return { stream: type === STREAM_MEDIA, shape };
}

interface Site {
  /** The path as the document writes it. */
  readonly template: string;
  readonly path: Path;
  readonly method: ApiMethod;
  readonly segments: readonly Segment[];
}

/** One operation, checked: its id against the ids seen, its parameters against `segments`, its shapes in the subset. */
function operationAt(node: unknown, site: Site, ids: Map<string, Path>): ApiOperation {
  const { path, method, segments } = site;
  const keys = ['operationId', 'summary', 'parameters', 'requestBody', 'responses'];
  const o = closedObject(node, path, keys, ['operationId', 'summary', 'responses']);
  const id = o['operationId'];
  if (typeof id !== 'string' || !isName(id)) fail([...path, 'operationId'], NAME_RULE);
  if (id === DOCUMENT_OPERATION) fail([...path, 'operationId'], RESERVED);
  const first = ids.get(id);
  if (first !== undefined) fail([...path, 'operationId'], `is already used by ${pointerOf(first)}`);
  ids.set(id, path);
  textAt(o, 'summary', path, MAX_TEXT);
  const parametersPath = [...path, 'parameters'];
  const parameters = Object.hasOwn(o, 'parameters') ? parametersAt(o['parameters'], parametersPath) : [];
  checkPathParameters(parameters, segments, parametersPath);
  const input = Object.hasOwn(o, 'requestBody')
    ? requestBodyAt(o['requestBody'], [...path, 'requestBody'], method)
    : undefined;
  const answer = responsesAt(o['responses'], [...path, 'responses'], method);
  const names = segments.filter((each) => each.kind === 'param').map((each) => each.text);
  const params =
    names.length === 0
      ? undefined
      : objectShape(
          names.map((name) => [name, shapeOfParameter(parameters, 'path', name)]),
          names,
        );
  const queries = parameters.filter((each) => each.where === 'query');
  const query =
    queries.length === 0
      ? undefined
      : objectShape(
          queries.map((each) => [each.name, each.schema]),
          queries.filter((each) => each.required).map((each) => each.name),
        );
  return {
    id,
    method,
    path: site.template,
    stream: answer.stream,
    ...(params === undefined ? {} : { params }),
    ...(query === undefined ? {} : { query }),
    ...(input === undefined ? {} : { input }),
    ...(answer.shape === undefined || answer.stream ? {} : { output: answer.shape }),
    ...(answer.shape !== undefined && answer.stream ? { event: answer.shape } : {}),
  };
}

function shapeOfParameter(parameters: readonly ParsedParameter[], where: 'path' | 'query', name: string): ApiShape {
  return present(
    parameters.find((each) => each.where === where && each.name === name),
    `the ${where} parameter ${name}`,
  ).schema;
}

/**
 * What keeps `site` from being the next operation of the document, or undefined: a GET that could be a request for
 * {@link DOCUMENT_PATH} (a path of one segment, which is a parameter; R34), an operation past the 64 allowed, or a
 * request it shares, with its method, with an operation of `earlier`.
 */
function siteProblem(site: Site, earlier: readonly Site[]): string | undefined {
  const { method, segments } = site;
  if (method === 'GET' && segments.length === 1 && segments[0]?.kind === 'param') return COULD_BE_DOCUMENT;
  if (earlier.length >= MAX_OPERATIONS)
    return `is operation ${String(earlier.length + 1)}; at most ${String(MAX_OPERATIONS)} are allowed`;
  const clash = earlier.find((each) => each.method === method && conflict(each.segments, segments));
  return clash === undefined ? undefined : `can match the same request as ${pointerOf(clash.path)}`;
}

/** The paths of the document, each method of each one an operation, in document order. */
function pathsAt(node: unknown, path: Path): ApiOperation[] {
  const paths = objectAt(node, path);
  const operations: ApiOperation[] = [];
  const sites: Site[] = [];
  const ids = new Map<string, Path>();
  for (const key of Object.keys(paths)) {
    const where = [...path, key];
    const rule = templateRule(key);
    if (rule !== undefined) fail(where, rule);
    const segments = templateOf(key);
    if (key === DOCUMENT_PATH) fail(where, RESERVED);
    const item = closedObject(paths[key], where, Object.keys(METHOD_OF), [], METHODS_RULE);
    for (const word of Object.keys(item)) {
      const method = present(METHOD_OF[word], 'a method of the subset');
      const site: Site = { template: key, path: [...where, word], method, segments };
      const problem = siteProblem(site, sites);
      if (problem !== undefined) fail(site.path, problem);
      operations.push(operationAt(item[word], site, ids));
      sites.push(site);
    }
  }
  return operations;
}

/**
 * Checks `raw` is a document of the subset and gives it as data of its own: bounded (65,536 bytes, 32 levels, 64
 * operations), closed, with each operation's shapes at hand. Nothing in it is shared with `raw` and all of it is frozen.
 * Throws {@link ApiDocumentInvalid} naming the place and the rule, never the value.
 */
export function parseApiDocument(raw: unknown): ApiDocument {
  const data = copyOf(raw);
  const doc = closedObject(data, [], ['openapi', 'info', 'paths'], ['openapi', 'info', 'paths']);
  if (doc['openapi'] !== SUPPORTED_OPENAPI) fail(['openapi'], `must be "${SUPPORTED_OPENAPI}"`);
  const info = closedObject(doc['info'], ['info'], ['title', 'version'], ['title', 'version']);
  textAt(info, 'title', ['info'], MAX_TITLE);
  const major = majorOf(info['version']);
  if (major === undefined) fail(['info', 'version'], 'must be major.minor.patch');
  const operations = pathsAt(doc['paths'], ['paths']);
  return freezeDeep({ major, operations, raw: data });
}

// ---------------------------------------------------------------------------------------------------------------------
// Matching a request

/** A character a path segment may hold as it is: RFC 3986's unreserved and sub-delimiters, `:` and `@`. */
const SEGMENT_PUNCTUATION = "-._~!$&'()*+,;=:@";
const PERCENT = 0x25;

function hexValue(code: number): number {
  if (isDigit(code)) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Bytes as UTF-8 text, or undefined when they are not UTF-8: a request's bytes are data, and a bad one is no match. */
function utf8Of(bytes: readonly number[]): string | undefined {
  try {
    return UTF8.decode(Uint8Array.from(bytes));
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

/**
 * One segment of a request path, decoded once. It is undefined for an empty segment, a character a segment may not hold
 * raw, a malformed `%` escape, bytes that are not UTF-8, a decoded `.` or `..` (however it was written), a decoded `/`
 * or a decoded character the module's own rule calls invisible (`hasInvisible`: a control, a direction override such as
 * U+202E, a byte order mark, a zero-width or no-break space, a line separator), so that a value that reads as another
 * text matches nothing.
 */
function decodeSegment(segment: string): string | undefined {
  if (segment === '') return undefined;
  const bytes: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    const code = segment.charCodeAt(i);
    if (code === PERCENT) {
      const high = hexValue(segment.charCodeAt(i + 1));
      const low = hexValue(segment.charCodeAt(i + 2));
      if (high < 0 || low < 0) return undefined;
      bytes.push(high * 16 + low);
      i += 2;
    } else if (isLetter(code) || isDigit(code) || SEGMENT_PUNCTUATION.includes(segment.charAt(i))) bytes.push(code);
    else return undefined;
  }
  const text = utf8Of(bytes);
  if (text === undefined || text === '.' || text === '..' || text.includes('/') || hasInvisible(text)) return undefined;
  return text;
}

/** The decoded segments of a request path, or undefined when it is not one a document could name. */
function decodeRequest(path: string): readonly string[] | undefined {
  if (path.length > MAX_REQUEST_PATH || !path.startsWith('/')) return undefined;
  const raw = path.slice(1).split('/');
  if (raw.length > MAX_SEGMENTS) return undefined;
  const decoded = raw.map(decodeSegment);
  return decoded.every((each) => each !== undefined) ? decoded : undefined;
}

interface Fit {
  readonly operation: ApiOperation;
  readonly literals: number;
  readonly params: readonly (readonly [string, string])[];
}

function fit(operation: ApiOperation, requested: readonly string[]): Fit | undefined {
  if (templateRule(operation.path) !== undefined) return undefined;
  const template = templateOf(operation.path);
  if (template.length !== requested.length) return undefined;
  const params: (readonly [string, string])[] = [];
  let literals = 0;
  for (const [i, segment] of template.entries()) {
    const text = present(requested[i], 'a segment of the request');
    if (segment.kind === 'param') params.push([segment.text, text]);
    else if (segment.text === text) literals++;
    else return undefined;
  }
  return { operation, literals, params };
}

/**
 * The operation of `doc` that answers `method` and `path`, with the path parameters it filled; or undefined. `path` is
 * the request's path as it came, still percent-encoded and with no query. Each segment is decoded once: `%41` is `A`,
 * `%252F` is the text `%2F`. A path with an empty segment, a malformed escape, bytes that are not UTF-8, a `.` or `..`
 * however written, an encoded slash or an invisible character matches nothing. A literal segment wins over a parameter;
 * a document that {@link parseApiDocument} accepted has no two operations the request could not choose between, and for
 * one that was not, a tie is no match rather than a guess.
 */
export function matchOperation(
  doc: ApiDocument,
  method: string,
  path: string,
): { readonly operation: ApiOperation; readonly params: Readonly<Record<string, string>> } | undefined {
  const requested = decodeRequest(path);
  if (requested === undefined) return undefined;
  let best: Fit | undefined;
  let tied = false;
  for (const operation of doc.operations) {
    if (operation.method !== method) continue;
    const found = fit(operation, requested);
    if (found === undefined) continue;
    if (best === undefined || found.literals > best.literals) {
      best = found;
      tied = false;
    } else if (found.literals === best.literals) tied = true;
  }
  if (best === undefined || tied) return undefined;
  return { operation: best.operation, params: Object.fromEntries(best.params) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Checking a value

const ARTICLE: Readonly<Record<BaseType, string>> = {
  object: 'an object',
  array: 'an array',
  string: 'a string',
  integer: 'an integer',
  number: 'a number',
  boolean: 'a boolean',
};

function typeRule(kind: Kind): string {
  return `must be ${ARTICLE[kind.base]}${kind.nullable ? ' or null' : ''}`;
}

function hasType(base: BaseType, value: unknown): boolean {
  switch (base) {
    case 'object':
      return isPlain(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
  }
}

/** How many code points `text` holds, as JSON Schema counts a string's length. */
function lengthOf(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++, count++) if ((text.codePointAt(i) ?? 0) > 0xffff) i++;
  return count;
}

function numberAt(shape: Obj, key: string): number | undefined {
  const value = own(shape, key);
  return typeof value === 'number' ? value : undefined;
}

function objectProblem(shape: Obj, value: Obj, path: Path): string | undefined {
  const properties = objectAt(shape['properties'], path);
  for (const key of Object.keys(value))
    if (!Object.hasOwn(properties, key)) return `${placeOf([...path, key])}: unknown field`;
  const required = shape['required'];
  for (const name of Array.isArray(required) ? (required as readonly string[]) : [])
    if (!Object.hasOwn(value, name)) return `${placeOf([...path, name])}: ${REQUIRED}`;
  for (const name of Object.keys(properties)) {
    if (!Object.hasOwn(value, name)) continue;
    const problem = problemAt(objectAt(properties[name], path), value[name], [...path, name]);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function arrayProblem(shape: Obj, value: readonly unknown[], path: Path): string | undefined {
  const min = numberAt(shape, 'minItems');
  const max = numberAt(shape, 'maxItems');
  if (min !== undefined && value.length < min) return `${placeOf(path)}: must have at least ${String(min)} items`;
  if (max !== undefined && value.length > max) return `${placeOf(path)}: must have at most ${String(max)} items`;
  const items = objectAt(shape['items'], path);
  for (const [i, item] of value.entries()) {
    const problem = problemAt(items, item, [...path, String(i)]);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function stringProblem(shape: Obj, value: string, path: Path): string | undefined {
  const values = shape['enum'];
  if (Array.isArray(values)) return values.includes(value) ? undefined : `${placeOf(path)}: ${LISTED_VALUES}`;
  const length = lengthOf(value);
  const min = numberAt(shape, 'minLength');
  const max = numberAt(shape, 'maxLength');
  if (min !== undefined && length < min) return `${placeOf(path)}: must be at least ${String(min)} characters long`;
  if (max !== undefined && length > max) return `${placeOf(path)}: must be at most ${String(max)} characters long`;
  return undefined;
}

function numberProblem(shape: Obj, value: number, path: Path): string | undefined {
  const min = numberAt(shape, 'minimum');
  const max = numberAt(shape, 'maximum');
  if (min !== undefined && value < min) return `${placeOf(path)}: must be at least ${String(min)}`;
  if (max !== undefined && value > max) return `${placeOf(path)}: must be at most ${String(max)}`;
  return undefined;
}

/** The first problem of `value` against a checked `shape`, as `<place>: <rule>`; undefined when it fits. */
function problemAt(shape: Obj, value: unknown, path: Path): string | undefined {
  const kind = kindOf(shape);
  if (value === null && kind.nullable) return undefined;
  if (!hasType(kind.base, value)) return `${placeOf(path)}: ${typeRule(kind)}`;
  switch (kind.base) {
    case 'object':
      return objectProblem(shape, value as Obj, path);
    case 'array':
      return arrayProblem(shape, value as readonly unknown[], path);
    case 'string':
      return stringProblem(shape, value as string, path);
    case 'integer':
    case 'number':
      return numberProblem(shape, value as number, path);
    case 'boolean':
      return undefined;
  }
}

/**
 * Checks input in the daemon and the SDK, and output in the SDK only (R22); never a page checking an answer.
 * Why `value` does not fit `schema`, as `<place>: <rule>` (`/name: must be a string`; the whole value is `/`), or
 * undefined when it does. The first problem: the value's own type, then an unknown field, then a required field
 * missing, then each property in the shape's order. The text names the place and the rule and never the value (a key
 * the shape does not have is named, written out as a pointer writes it, cut at 200 characters, and the whole place at 1,024). Recursion follows the
 * shape and not the value, so a value nested a million deep, or wide, is named where it leaves the shape. `schema` is
 * checked as a document's is: one outside the subset, or deeper than 8 levels, throws {@link ApiDocumentInvalid}.
 */
export function problemOf(schema: unknown, value: unknown): string | undefined {
  shapeAt(schema, [], 1, 'body');
  return problemAt(objectAt(schema, []), value, []);
}

// ---------------------------------------------------------------------------------------------------------------------
// Parameters, which are text on the wire

/** `-?[1-9][0-9]*` or `0`, of at most 16 digits: an integer as a query or a path writes it. */
function isWholeNumber(text: string): boolean {
  if (text === '0') return true;
  const digits = text.startsWith('-') ? text.slice(1) : text;
  if (digits.length === 0 || digits.length > MAX_WIRE_INTEGER || digits.startsWith('0')) return false;
  for (let i = 0; i < digits.length; i++) if (!isDigit(digits.charCodeAt(i))) return false;
  return true;
}

/** The end of the run of digits of `text` from `from`; `from` when there is none. */
function digitsEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && isDigit(text.charCodeAt(end))) end++;
  return end;
}

/** JSON's number grammar, `-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?`, of at most 32 characters. */
function isJsonNumber(text: string): boolean {
  if (text.length === 0 || text.length > MAX_WIRE_NUMBER) return false;
  let at = text.startsWith('-') ? 1 : 0;
  const wholeEnd = digitsEnd(text, at);
  if (wholeEnd === at || (text.charAt(at) === '0' && wholeEnd > at + 1)) return false;
  at = wholeEnd;
  if (text.charAt(at) === '.') {
    const fractionEnd = digitsEnd(text, at + 1);
    if (fractionEnd === at + 1) return false;
    at = fractionEnd;
  }
  if (text.charAt(at) === 'e' || text.charAt(at) === 'E') {
    const signed = text.charAt(at + 1) === '+' || text.charAt(at + 1) === '-' ? at + 2 : at + 1;
    const exponentEnd = digitsEnd(text, signed);
    if (exponentEnd === signed) return false;
    at = exponentEnd;
  }
  return at === text.length;
}

function integerOf(text: string): number | undefined {
  const number = isWholeNumber(text) ? Number(text) : undefined;
  return number !== undefined && Number.isSafeInteger(number) ? number : undefined;
}

function numberOf(text: string): number | undefined {
  const number = isJsonNumber(text) ? Number(text) : undefined;
  return number !== undefined && Number.isFinite(number) ? number : undefined;
}

function booleanOf(text: string): boolean | undefined {
  if (text === 'true') return true;
  return text === 'false' ? false : undefined;
}

/** A parameter's text as its shape's type, or undefined when it is not one. */
function convert(shape: Obj, text: unknown): unknown {
  if (typeof text !== 'string') return undefined;
  const base = kindOf(shape).base;
  if (base === 'integer') return integerOf(text);
  if (base === 'number') return numberOf(text);
  return base === 'boolean' ? booleanOf(text) : text;
}

/** The problem of the text values of `name` (`params` or `query`) against `shape`, or undefined. */
function wireProblem(
  shape: ApiShape | undefined,
  values: Readonly<Record<string, unknown>>,
  name: 'params' | 'query',
): string | undefined {
  const properties = shape === undefined ? {} : objectAt(shape['properties'], [name]);
  const typed: (readonly [string, unknown])[] = [];
  for (const key of Object.keys(values)) {
    if (!Object.hasOwn(properties, key)) return `${placeOf([name, key])}: unknown field`;
    const parameter = objectAt(properties[key], [name, key]);
    const converted = convert(parameter, values[key]);
    if (converted === undefined)
      return `${placeOf([name, key])}: ${typeRule({ ...kindOf(parameter), nullable: false })}`;
    typed.push([key, converted]);
  }
  return shape === undefined ? undefined : problemAt(shape, Object.fromEntries(typed), [name]);
}

/**
 * Why the path parameters and the query of a call do not fit `operation`, or undefined (R20). Both are text on the wire:
 * each value is converted by its parameter's type (an integer is `0` or `-?[1-9][0-9]*`, a number is JSON's grammar, a
 * boolean is `true` or `false`; anything else is a problem) and then held to its shape. A name the operation does not
 * declare is an unknown field, and one it requires and the call lacks is missing. The text names the place, `/params/id`
 * or `/query/limit`, and the rule, never the value.
 */
export function parametersProblem(
  operation: ApiOperation,
  params: Readonly<Record<string, string>>,
  query: Readonly<Record<string, string>>,
): string | undefined {
  return wireProblem(operation.params, params, 'params') ?? wireProblem(operation.query, query, 'query');
}

// ---------------------------------------------------------------------------------------------------------------------
// What a newer document breaks of an older one

type Direction = 'input' | 'output';

/** One side of a comparison: an operation, its document and its place in it. */
interface Side {
  readonly doc: ApiDocument;
  readonly operation: ApiOperation;
  readonly at: string;
}

function sideOf(doc: ApiDocument, operation: ApiOperation): Side {
  return { doc, operation, at: pointerOf(['paths', operation.path, operation.method.toLowerCase()]) };
}

/** An operation's identity: its method and its path with the names of its parameters left out. */
function routeOf(operation: ApiOperation): string {
  const path = templateOf(operation.path)
    .map((each) => (each.kind === 'param' ? '{}' : each.text))
    .join('/');
  return `${operation.method} /${path}`;
}

function propertiesOf(shape: Obj | undefined): Obj {
  return shape === undefined ? {} : objectAt(shape['properties'], []);
}

function requiredOf(shape: Obj | undefined): readonly unknown[] {
  const required = shape === undefined ? undefined : shape['required'];
  return Array.isArray(required) ? (required as readonly unknown[]) : [];
}

/** Whether `next` is tighter than `previous` as a limit: a maximum lower, a minimum higher, or a limit that was not there. */
function tighter(kind: 'min' | 'max', previous: number | undefined, next: number | undefined): boolean {
  if (next === undefined) return false;
  if (previous === undefined) return true;
  return kind === 'min' ? next > previous : next < previous;
}

const LIMITS: Readonly<Record<'string' | 'array' | 'integer' | 'number', readonly [string, string]>> = {
  string: ['minLength', 'maxLength'],
  array: ['minItems', 'maxItems'],
  integer: ['minimum', 'maximum'],
  number: ['minimum', 'maximum'],
};

function limitChanges(before: Obj, after: Obj, direction: Direction, places: Places, found: string[]): void {
  const keys = LIMITS[kindOf(before).base as keyof typeof LIMITS];
  for (const [i, key] of keys.entries()) {
    const kind = i === 0 ? 'min' : 'max';
    const was = numberAt(before, key);
    const now = numberAt(after, key);
    if (direction === 'input' && tighter(kind, was, now))
      found.push(`${places.after}/${key}: the limit on input is tighter`);
    if (direction === 'output' && tighter(kind, now, was))
      found.push(`${now === undefined ? places.before : places.after}/${key}: the limit on output is looser`);
  }
}

interface Places {
  readonly before: string;
  readonly after: string;
}

function enumOf(shape: Obj): readonly string[] | undefined {
  const values = shape['enum'];
  return Array.isArray(values) ? (values as readonly string[]) : undefined;
}

/** An enum that stays an enum: an input loses the values removed, an output gains the values added. */
function enumChanges(
  [was, now]: readonly [readonly string[], readonly string[]],
  direction: Direction,
  places: Places,
  found: string[],
): void {
  if (direction === 'input')
    was.forEach((value, i) => {
      if (!now.includes(value)) found.push(`${places.before}/enum/${String(i)}: an input enum value was removed`);
    });
  else
    now.forEach((value, i) => {
      if (!was.includes(value)) found.push(`${places.after}/enum/${String(i)}: an output enum value was added`);
    });
}

/** Whether a text of `length` characters is outside the length limits of `shape`. */
function outsideLimits(shape: Obj, length: number): boolean {
  const min = numberAt(shape, 'minLength');
  const max = numberAt(shape, 'maxLength');
  return (min !== undefined && length < min) || (max !== undefined && length > max);
}

/**
 * An enum replaced by length limits: an input is tighter only for each limit that a listed value breaks, and an output is
 * looser, for it may now be any text within the limits.
 */
function enumToLimits(was: readonly string[], after: Obj, direction: Direction, places: Places, found: string[]): void {
  if (direction === 'output') {
    found.push(`${places.before}/enum: the limit on output is looser`);
    return;
  }
  const lengths = was.map(lengthOf);
  const min = numberAt(after, 'minLength');
  const max = numberAt(after, 'maxLength');
  if (min !== undefined && lengths.some((length) => length < min))
    found.push(`${places.after}/minLength: the limit on input is tighter`);
  if (max !== undefined && lengths.some((length) => length > max))
    found.push(`${places.after}/maxLength: the limit on input is tighter`);
}

/**
 * Length limits replaced by an enum: an input is tighter, for it takes only the listed values; an output is no break unless
 * a listed value is outside the limits it had, which is a value it could not give before.
 */
function limitsToEnum(
  before: Obj,
  now: readonly string[],
  direction: Direction,
  places: Places,
  found: string[],
): void {
  if (direction === 'input') {
    found.push(`${places.after}/enum: the limit on input is tighter`);
    return;
  }
  now.forEach((value, i) => {
    if (outsideLimits(before, lengthOf(value)))
      found.push(`${places.after}/enum/${String(i)}: an output enum value was added`);
  });
}

/** What changed in a string: its limits, its enum, or one replaced by the other. */
function stringChanges(before: Obj, after: Obj, direction: Direction, places: Places, found: string[]): void {
  const was = enumOf(before);
  const now = enumOf(after);
  if (was !== undefined && now !== undefined) enumChanges([was, now], direction, places, found);
  else if (was !== undefined) enumToLimits(was, after, direction, places, found);
  else if (now !== undefined) limitsToEnum(before, now, direction, places, found);
  else limitChanges(before, after, direction, places, found);
}

/** What changed in how the object `before` holds the field `name` that `after` also holds. */
function fieldChanges(
  name: string,
  [before, after]: readonly [Obj, Obj],
  direction: Direction,
  at: Places,
  found: string[],
): void {
  const wasRequired = requiredOf(before).includes(name);
  const nowRequired = requiredOf(after).includes(name);
  if (direction === 'input' && !wasRequired && nowRequired) found.push(`${at.after}: the input field became required`);
  if (direction === 'output' && wasRequired && !nowRequired)
    found.push(`${at.after}: the output field became optional`);
  shapeChanges(objectAt(propertiesOf(before)[name], []), objectAt(propertiesOf(after)[name], []), direction, at, found);
}

function propertyChanges(before: Obj, after: Obj, direction: Direction, places: Places, found: string[]): void {
  const was = propertiesOf(before);
  const now = propertiesOf(after);
  const noun = direction === 'input' ? 'an input' : 'an output';
  for (const name of Object.keys(was)) {
    const segment = escapeSegment(name);
    const at = { before: `${places.before}/properties/${segment}`, after: `${places.after}/properties/${segment}` };
    if (Object.hasOwn(now, name)) fieldChanges(name, [before, after], direction, at, found);
    else found.push(`${at.before}: ${noun} field was removed`);
  }
  if (direction !== 'input') return;
  const nowRequired = requiredOf(after);
  Object.keys(now)
    .filter((name) => !Object.hasOwn(was, name) && nowRequired.includes(name))
    .forEach((name) => {
      found.push(`${places.after}/properties/${escapeSegment(name)}: a new required input field`);
    });
}

/**
 * Whether a client written for the type `was` works with `now`: the same type, or the one widening that keeps it
 * working, an input that takes numbers where it took integers, an output that gives integers where it gave numbers.
 */
function sameForClient(was: BaseType, now: BaseType, direction: Direction): boolean {
  if (was === now) return true;
  return direction === 'input' ? was === 'integer' && now === 'number' : was === 'number' && now === 'integer';
}

function nullChanges(was: Kind, now: Kind, direction: Direction, at: string, found: string[]): void {
  if (direction === 'input' && was.nullable && !now.nullable)
    found.push(`${at}/type: the input no longer accepts null`);
  if (direction === 'output' && !was.nullable && now.nullable) found.push(`${at}/type: the output may now be null`);
}

function itemChanges(before: Obj, after: Obj, direction: Direction, places: Places, found: string[]): void {
  limitChanges(before, after, direction, places, found);
  shapeChanges(
    objectAt(before['items'], []),
    objectAt(after['items'], []),
    direction,
    { before: `${places.before}/items`, after: `${places.after}/items` },
    found,
  );
}

/** What changed from the shape `before` to the shape `after` that breaks a client, as an input or as an output. */
function shapeChanges(before: Obj, after: Obj, direction: Direction, places: Places, found: string[]): void {
  const was = kindOf(before);
  const now = kindOf(after);
  if (!sameForClient(was.base, now.base, direction)) {
    found.push(`${places.after}/type: the type changed`);
    return;
  }
  nullChanges(was, now, direction, places.after, found);
  if (was.base === 'object') propertyChanges(before, after, direction, places, found);
  else if (was.base === 'array') itemChanges(before, after, direction, places, found);
  else if (was.base === 'string') stringChanges(before, after, direction, places, found);
  else if (was.base !== 'boolean') limitChanges(before, after, direction, places, found);
}

/** The pointer of a parameter of `side` in its document. */
function parameterPlace(side: Side, where: 'path' | 'query', name: string): string {
  const raw: unknown = side.doc.raw;
  const paths = objectAt(present(isPlain(raw) ? own(raw, 'paths') : undefined, 'the paths of the document'), []);
  const item = objectAt(own(paths, side.operation.path), []);
  const operation = objectAt(own(item, side.operation.method.toLowerCase()), []);
  const list = present(own(operation, 'parameters'), 'the parameters of the operation') as readonly Obj[];
  const index = list.findIndex((each) => each['name'] === name && each['in'] === where);
  return `${side.at}/parameters/${String(index)}`;
}

function parameterChanges(before: Side, after: Side, found: string[]): void {
  const wasPath = Object.keys(propertiesOf(before.operation.params));
  const nowPath = Object.keys(propertiesOf(after.operation.params));
  wasPath.forEach((name, i) => {
    const renamed = present(nowPath[i], 'the parameter of the same position');
    const places = {
      before: `${parameterPlace(before, 'path', name)}/schema`,
      after: `${parameterPlace(after, 'path', renamed)}/schema`,
    };
    shapeChanges(
      objectAt(propertiesOf(before.operation.params)[name], []),
      objectAt(propertiesOf(after.operation.params)[renamed], []),
      'input',
      places,
      found,
    );
  });
  const was = propertiesOf(before.operation.query);
  const now = propertiesOf(after.operation.query);
  const nowRequired = requiredOf(after.operation.query);
  for (const name of Object.keys(was)) {
    const wasAt = parameterPlace(before, 'query', name);
    if (!Object.hasOwn(now, name)) {
      found.push(`${wasAt}: the query parameter was removed`);
      continue;
    }
    const nowAt = parameterPlace(after, 'query', name);
    if (!requiredOf(before.operation.query).includes(name) && nowRequired.includes(name))
      found.push(`${nowAt}/required: the query parameter became required`);
    shapeChanges(
      objectAt(was[name], []),
      objectAt(now[name], []),
      'input',
      { before: `${wasAt}/schema`, after: `${nowAt}/schema` },
      found,
    );
  }
  for (const name of Object.keys(now))
    if (!Object.hasOwn(was, name) && nowRequired.includes(name))
      found.push(`${parameterPlace(after, 'query', name)}: a new required query parameter`);
}

const INPUT_AT = '/requestBody/content/application~1json/schema';
const OUTPUT_AT = '/responses/200/content/application~1json/schema';
const EVENT_AT = '/responses/200/content/text~1event-stream/itemSchema';

function operationChanges(before: Side, after: Side, found: string[]): void {
  const was = before.operation;
  const now = after.operation;
  if (was.id !== now.id) found.push(`${after.at}/operationId: the operationId changed`);
  parameterChanges(before, after, found);
  const places = (suffix: string): Places => ({ before: `${before.at}${suffix}`, after: `${after.at}${suffix}` });
  if (was.input === undefined && now.input !== undefined)
    found.push(`${after.at}/requestBody: the operation now requires a body`);
  else if (was.input !== undefined && now.input === undefined)
    found.push(`${before.at}/requestBody: the operation no longer takes a body`);
  else if (was.input !== undefined && now.input !== undefined)
    shapeChanges(was.input, now.input, 'input', places(INPUT_AT), found);
  if (was.stream !== now.stream) {
    found.push(`${after.at}/responses/200/content: the answer changes between a stream and a single reply`);
    return;
  }
  const [old, next, suffix] = was.stream ? [was.event, now.event, EVENT_AT] : [was.output, now.output, OUTPUT_AT];
  if (old !== undefined && next === undefined)
    found.push(`${before.at}/responses/200/content: the answer no longer has a body`);
  else if (old !== undefined && next !== undefined) shapeChanges(old, next, 'output', places(suffix), found);
}

/**
 * What `after` breaks of `before`, the released document, for a page written against `before` (R6): one line for each,
 * `<pointer>: <what>`, in the order of `before`'s operations. An operation removed; a body added or gone; a type that
 * changed; an input field removed or newly required, an input limit tighter, an input enum value removed, a nullable
 * input made not; an output field removed or made optional, an output limit looser, an output enum value added, an output
 * made nullable; a query parameter removed, newly required or changed; a stream made a single answer or the reverse. Adding
 * an operation, an optional input or an output field is not one. The pointer is in `after`, and for what `after` no
 * longer has, in `before`. Operations are the same one when their method and path are, whatever their parameters are
 * named. Whether `after` has a higher major is the caller's to compare.
 */
export function breakingChanges(before: ApiDocument, after: ApiDocument): readonly string[] {
  const found: string[] = [];
  const next = new Map(after.operations.map((operation) => [routeOf(operation), operation] as const));
  for (const operation of before.operations) {
    const same = next.get(routeOf(operation));
    if (same === undefined) found.push(`${sideOf(before, operation).at}: the operation was removed`);
    else operationChanges(sideOf(before, operation), sideOf(after, same), found);
  }
  return found;
}
