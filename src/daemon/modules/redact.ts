// Secret redaction (docs/plans/extension-modules.md R33, R35): every value of a module's secrets replaced by
// `[redacted]` in what the harness logs or returns from that module, and a trailing fragment that is a prefix of one —
// a capture or a line cut in the middle of a secret — of at least MIN_FRAGMENT characters, and a leading fragment
// that is a suffix of one: the second half of a secret split across two lines (review of 2026-10-02, B-8).

const REDACTED = '[redacted]';
/** The shortest trailing prefix of a secret that is redacted: a shorter one is too common to tell from text. */
const MIN_FRAGMENT = 4;

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  // Longest first, so a secret that contains another is redacted whole.
  const values = [...new Set(secrets.filter((s) => s.length > 0))].sort((a, b) => b.length - a.length);
  for (const secret of values) out = out.split(secret).join(REDACTED);
  for (const secret of values) {
    for (let n = Math.min(secret.length - 1, out.length); n >= MIN_FRAGMENT; n -= 1) {
      if (out.endsWith(secret.slice(0, n))) {
        out = `${out.slice(0, out.length - n)}${REDACTED}`;
        break;
      }
    }
    for (let n = Math.min(secret.length - 1, out.length); n >= MIN_FRAGMENT; n -= 1) {
      if (out.startsWith(secret.slice(secret.length - n))) {
        out = `${REDACTED}${out.slice(n)}`;
        break;
      }
    }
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
function visit(spot: Spot, stack: Spot[], secrets: readonly string[]): boolean {
  const holder = spot.parent as Record<PropertyKey, unknown>;
  let current: unknown = holder[spot.key];
  if (typeof current === 'string') {
    holder[spot.key] = redact(current, secrets);
    return false;
  }
  if (typeof current !== 'object' || current === null) return false; // a number, a boolean, null: nothing inside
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
  if (typeof value !== 'object' || value === null) return value;
  let deep = false;
  const root: { v: unknown } = { v: value };
  const stack: Spot[] = [{ parent: root, key: 'v', depth: 0 }];
  for (let spot = stack.pop(); spot !== undefined; spot = stack.pop()) if (visit(spot, stack, secrets)) deep = true;
  if (deep) throw new RangeError(`a value nested deeper than ${String(MAX_REDACT_DEPTH)} levels`);
  return root.v;
}
