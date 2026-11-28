// How a log record becomes its JSON text, and an error its record (PRINCIPLES §11): the one implementation both
// logging facades use, the daemon's (src/daemon/log.ts) and the agent's (src/agent-sdk/log.ts). It is here, not in
// src/daemon, because an agent image carries the compiled src/agent-sdk and src/shared and nothing else of the harness
// (stageAgentImage, src/daemon/images/index.ts). Imports nothing.

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly cause?: SerializedError | string;
  /** An AggregateError's inner errors, each serialized as this one is. */
  readonly errors?: readonly (SerializedError | string)[];
}

/** How a facade writes its errors. */
export interface ErrorForm {
  /** Whether each error's stack is written. */
  readonly stacks: boolean;
  /**
   * How a thrown or `cause` value that is no Error is written: `json`, as its JSON text, an Error inside it written
   * whole; `string`, as its String — for an object, its type alone, never what it holds.
   */
  readonly other: 'json' | 'string';
}

/**
 * How many errors deep a cause chain and an AggregateError's inner errors are written, the outermost error being the
 * first. Every walk is bounded (PRINCIPLES §9): a chain can have no end — a `cause` getter that makes a new error each
 * time it is read — and one deep enough overflows the stack, which throws from the log call and loses the record.
 */
const MAX_ERROR_DEPTH = 16;

/** One walk over an error: its form, and the errors it has written whole. */
interface Walk {
  readonly form: ErrorForm;
  readonly written: Set<Error>;
}

/** `error` with its name, message, stack (if the form keeps stacks), cause chain and an AggregateError's inner errors. */
export function serializeError(error: unknown, form: ErrorForm): SerializedError | string {
  return serializeAt(error, 1, { form, written: new Set() });
}

/**
 * The record's JSON text: `head` (ts, level, event) leads, then each field, then `head` again, so no field overwrites
 * it — a field named `level` must never hide an error from the 3am query. Every Error in a field, at any depth (a list,
 * an object), is written as serializeError writes it: JSON.stringify writes only an Error's own enumerable properties —
 * none, for most errors, since name, message, stack, cause and an AggregateError's errors are not — so an Error in any
 * field but error()'s own `error` was written `{}` (the logging facades' review, 2026-10-23). A field JSON cannot write
 * — a circular object, a BigInt, a toJSON that throws — is written as its type, as an unwritable `error` is, and the
 * rest of the record whole: before, JSON.stringify threw out of the log call, and the whole record was lost.
 */
export function recordJson(
  head: Readonly<Record<string, unknown>>,
  fields: Readonly<Record<string, unknown>>,
  form: ErrorForm,
): string {
  const errorsWhole = (_key: string, value: unknown): unknown =>
    value instanceof Error ? serializeError(value, form) : value;
  const members = Object.entries({ ...head, ...fields, ...head }).flatMap(([key, value]) => {
    const text = fieldJson(value, errorsWhole);
    // A value JSON leaves out of an object (undefined, a function, a symbol) is left out here too.
    return text === undefined ? [] : [`${JSON.stringify(key)}:${text}`];
  });
  return `{${members.join(',')}}`;
}

function fieldJson(value: unknown, replacer: (key: string, value: unknown) => unknown): string | undefined {
  try {
    return JSON.stringify(value, replacer);
  } catch {
    return JSON.stringify(Object.prototype.toString.call(value));
  }
}

/** `error` at `depth` of the walk. */
function serializeAt(error: unknown, depth: number, walk: Walk): SerializedError | string {
  return error instanceof Error
    ? (notWalked(error, depth, walk.written) ?? serializeErrorObject(error, depth, walk))
    : serializeOther(error, depth, walk);
}

/**
 * Why `error` is named here and not written: met again — a cycle (a cause that is its own effect, an AggregateError
 * among its own errors) or one error in two places — it is written whole above it in the line, since a cause is written
 * before the inner errors and each whole before the next; or it is deeper than the bound. Undefined when it is written.
 */
function notWalked(error: Error, depth: number, written: ReadonlySet<Error>): string | undefined {
  if (written.has(error)) return `[written above: ${error.name}: ${error.message}]`;
  if (depth > MAX_ERROR_DEPTH) {
    return `[deeper than ${String(MAX_ERROR_DEPTH)} errors, not written: ${error.name}: ${error.message}]`;
  }
  return undefined;
}

function serializeErrorObject(error: Error, depth: number, walk: Walk): SerializedError {
  walk.written.add(error);
  const inner = (value: unknown): SerializedError | string => serializeAt(value, depth + 1, walk);
  return {
    name: error.name,
    message: error.message,
    ...(walk.form.stacks && error.stack !== undefined ? { stack: error.stack } : {}),
    ...(error.cause === undefined ? {} : { cause: inner(error.cause) }),
    ...(error instanceof AggregateError ? { errors: (error.errors as unknown[]).map(inner) } : {}),
  };
}

/** A thrown or `cause` value that is no Error, as text, by the walk's form. */
function serializeOther(value: unknown, depth: number, walk: Walk): string {
  if (typeof value !== 'object' || value === null) return String(value);
  return walk.form.other === 'json' ? jsonOf(value, depth, walk) : stringOf(value);
}

/**
 * An object's JSON text, an Error inside it written whole within the same walk. The errors it writes join the walk's
 * only once its text is made: text that cannot be made is not written, nor are they.
 */
function jsonOf(value: object, depth: number, walk: Walk): string {
  const attempt: Walk = { form: walk.form, written: new Set(walk.written) };
  try {
    const text = JSON.stringify(value, (_key, inner: unknown) =>
      inner instanceof Error ? serializeAt(inner, depth, attempt) : inner,
    );
    for (const each of attempt.written) walk.written.add(each);
    return text;
  } catch {
    // Circular or otherwise unserializable: its type is all that can be said.
    return Object.prototype.toString.call(value);
  }
}

/**
 * A value's String — an object's own toString, or its type — and when String cannot make one (a null prototype, a
 * toString that throws), its type.
 */
function stringOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}
