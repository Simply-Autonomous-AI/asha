// Secret redaction (docs/plans/archive/extension-modules.md R33, R35): every value of a module's secrets replaced by
// `[redacted]` in what the harness logs or returns from that module, and a trailing fragment that is a prefix of one —
// a capture or a line cut in the middle of a secret — of at least MIN_FRAGMENT characters, and a leading fragment
// that is a suffix of one: the second half of a secret split across two lines (review of 2026-10-02, B-8).

const REDACTED = '[redacted]';
/** The shortest trailing prefix of a secret that is redacted: a shorter one is too common to tell from text. */
export const MIN_FRAGMENT = 4;

/** `text` with the longest prefix of `secret` (at least MIN_FRAGMENT characters, less than all of it) it ends with redacted. */
function withoutTrailingFragment(text: string, secret: string): string {
  for (let n = Math.min(secret.length - 1, text.length); n >= MIN_FRAGMENT; n -= 1)
    if (text.endsWith(secret.slice(0, n))) return `${text.slice(0, text.length - n)}${REDACTED}`;
  return text;
}

/** `text` with the longest suffix of `secret` (at least MIN_FRAGMENT characters, less than all of it) it begins with redacted. */
function withoutLeadingFragment(text: string, secret: string): string {
  for (let n = Math.min(secret.length - 1, text.length); n >= MIN_FRAGMENT; n -= 1)
    if (text.startsWith(secret.slice(secret.length - n))) return `${REDACTED}${text.slice(n)}`;
  return text;
}

/** Which edge of a text is the edge of the whole it was cut from: a fragment is redacted only at an edge that is one. */
export interface RedactEdges {
  /** The text begins the whole: a leading fragment of a secret (a suffix of one) is redacted. Default true. */
  readonly leading?: boolean;
  /** The text ends the whole: a trailing fragment of a secret (a prefix of one) is redacted. Default true. */
  readonly trailing?: boolean;
}

/**
 * `text` with every secret replaced, and, at an edge `edges` does not say is a cut, the fragment of one it begins or ends
 * with. A slice of a longer text (a model's reply released piece by piece) passes the edges that are not the whole's
 * own as false: there a fragment is the start of other text, not the end of a secret cut short.
 */
export function redact(text: string, secrets: readonly string[], edges: RedactEdges = {}): string {
  const { leading = true, trailing = true } = edges;
  let out = text;
  // Longest first, so a secret that contains another is redacted whole.
  const values = [...new Set(secrets.filter((s) => s.length > 0))].sort((a, b) => b.length - a.length);
  for (const secret of values) out = out.split(secret).join(REDACTED);
  for (const secret of values) {
    if (trailing) out = withoutTrailingFragment(out, secret);
    if (leading) out = withoutLeadingFragment(out, secret);
  }
  return out;
}

/** The deepest nesting `redactValue` descends into: a module answer deeper than this fails the module (the s2
 * review's R1-SECURITY-003 — unbounded recursion on a hostile-but-legal ≤1 MiB line overflowed the stack and took
 * the daemon down, against R34, which makes a misbehaving module fail its calls, never the daemon). */
export const MAX_REDACT_DEPTH = 128;

/** One redaction to do: `key` inside `parent`, at what `depth` it sits. */
interface Spot {
  readonly parent: object;
  readonly key: PropertyKey;
  readonly depth: number;
}

/** Walks one spot: a string in its parent's slot redacted; a container whose keys hold a secret (R33: a key a
 * secret or its fragment) rebuilt renamed into that slot, its children then walked in the rebuilt one. True when a
 * container past {@link MAX_REDACT_DEPTH} was met and not walked. */
function visit(spot: Spot, stack: Spot[], secrets: readonly string[], numbers: ReadonlySet<number>): boolean {
  const holder = spot.parent as Record<PropertyKey, unknown>;
  let current: unknown = holder[spot.key];
  if (typeof current === 'string') {
    holder[spot.key] = redact(current, secrets);
    return false;
  }
  if (typeof current === 'number' && numbers.has(current)) {
    holder[spot.key] = REDACTED;
    return false;
  }
  if (typeof current !== 'object' || current === null) return false; // another number, a boolean, null: nothing inside
  if (spot.depth + 1 > MAX_REDACT_DEPTH) return true; // not walked: the answer fails on this, redaction there is moot
  // A non-array's keys may need redacting (R33 names keys too). Rebuilt renamed rather than deleted — a computed
  // `delete` is out, and the secret key must not survive into what logs or a model reads. Two keys redacting to one
  // collapse, last wins: the behaviour the recursive form had.
  const entries = Object.entries(current);
  if (entries.some(([k]) => redact(k, secrets) !== k)) {
    current = Object.fromEntries(entries.map(([k, v]) => [redact(k, secrets), v]));
    holder[spot.key] = current;
  }
  const childKeys: (string | number)[] = Array.isArray(current)
    ? [...current.keys()]
    : Object.keys(current as Record<string, unknown>);
  for (const child of childKeys) {
    const name: PropertyKey = typeof child === 'string' ? redact(child, secrets) : child;
    stack.push({ parent: current as object, key: name, depth: spot.depth + 1 });
  }
  return false;
}

/** `value` with every string in it — at any depth, keys included — redacted; a module's answer as the harness passes
 * it on (B-13). A work list, not recursion: a module (anyone may publish one) answering a value nested thousands of
 * levels deep must reach the typed failure below, never a RangeError out of the daemon's stdout listener (R34: a
 * misbehaving module fails its calls, never the daemon). Containers are rebuilt renamed in their parent's slot
 * where a key needs it (the parsed answer line is the daemon's alone, nothing else reads it while this runs), under
 * a synthetic root so the top level is rebuilt the same way any other member is. */
export function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (secrets.length === 0) return value;
  if (typeof value === 'string') return redact(value, secrets);
  const numbers = secretNumbers(secrets);
  if (typeof value === 'number') return numbers.has(value) ? REDACTED : value;
  if (typeof value !== 'object' || value === null) return value;
  let deep = false;
  const root: { v: unknown } = { v: value };
  const stack: Spot[] = [{ parent: root, key: 'v', depth: 0 }];
  for (let spot = stack.pop(); spot !== undefined; spot = stack.pop())
    if (visit(spot, stack, secrets, numbers)) deep = true;
  if (deep) throw new RangeError(`a value nested deeper than ${String(MAX_REDACT_DEPTH)} levels`);
  return root.v;
}

/**
 * The numbers a value may hold a secret of digits alone as (chat part 2, T7, security review 2): a JSON number is no
 * string, so no search of strings finds it. Compared as numbers, so a secret longer than a double holds exactly is still
 * the number its text parses to. Any length: `redact` takes a whole secret of any length out of a text.
 */
function secretNumbers(secrets: readonly string[]): ReadonlySet<number> {
  // Digits alone: matches "73519046"; not "7351a", "12.5" or "". Tester: https://regex101.com/?regex=%5E%5Cd%2B%24&testString=73519046%0A7351a%0A12.5
  return new Set(secrets.filter((secret) => /^\d+$/u.test(secret)).map(Number));
}

/** A character JSON leaves bare that JSON written as ASCII writes `\uXXXX`: any past printable ASCII. */
const PAST_ASCII = /[^\x20-\x7e]/gu;

/** A C0 control or DEL, which a Python repr writes `\xNN` when it has no short escape for it. */
function pythonHex(character: string): string {
  const code = character.charCodeAt(0);
  return code < 0x20 || code === 0x7f ? `\\x${code.toString(16).padStart(2, '0')}` : character;
}

/** `secret` as a Python 3 repr writes it between its quotes, a single quote escaped or not (which quote it chose). */
function pythonForms(secret: string): string[] {
  const body = secret.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t');
  const escaped = Array.from(body, pythonHex).join('');
  return [escaped, escaped.replaceAll("'", "\\'")];
}

/**
 * Every form `secrets` take in a text that escaped them, for a search of a text that may hold them escaped: each secret;
 * as JSON writes it between its quotes, letters past ASCII bare and as `\uXXXX`; as a Python repr writes it, a single
 * quote escaped or not; and each line of a secret of many lines (at least MIN_FRAGMENT characters), which one written
 * line by line leaves (chat part 2, T7, security reviews 1 and 2). In order, none twice, none empty. Made once, when the
 * secrets are read, never for each line searched.
 */
export function secretForms(secrets: readonly string[]): readonly string[] {
  const forms = secrets.flatMap((secret) => {
    const json = JSON.stringify(secret).slice(1, -1);
    const lines = secret.includes('\n') ? secret.split('\n').filter((line) => line.length >= MIN_FRAGMENT) : [];
    return [
      secret,
      json,
      json.replace(PAST_ASCII, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`),
      ...pythonForms(secret),
      ...lines,
    ];
  });
  return [...new Set(forms.filter((form) => form.length > 0))];
}

/**
 * The forms ({@link secretForms}) of the secrets `read` gives, made again only when those secrets change: asked at each
 * redaction, the forms of an unchanged list are the same array, so the cost of making them is paid once for each change
 * (chat part 2, T7, security review 3). A change is any difference in the list, its order included.
 */
export function formsWhenChanged(read: () => readonly string[]): () => readonly string[] {
  let held: readonly string[] | undefined;
  let forms: readonly string[] = [];
  return () => {
    const now = read();
    if (held === undefined || now.length !== held.length || now.some((secret, i) => secret !== held?.[i])) {
      held = [...now];
      forms = secretForms(now);
    }
    return forms;
  };
}
