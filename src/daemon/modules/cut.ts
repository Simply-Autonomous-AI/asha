// What reaches the model from a module or a plugin (docs/plans/archive/extension-modules.md R10 (a), R33): at most 8,192 bytes
// of JSON, counted as the agent SDK counts a tool's result (`resultBytes`: the UTF-8 bytes of its JSON), cut by the
// harness before it answers, with a marker naming the bytes cut — never left for the SDK, which treats a larger result
// as a crash of the tool. An object's longest string fields are cut first (a plugin's stdout and stderr); anything else
// becomes {result_cut, partial}, the start of its JSON.

/** The most bytes of JSON one tool result may carry (agent-tools R3). */
export const MAX_RESULT_JSON_BYTES = 8 * 1024;

/**
 * `JSON.stringify`, typed to admit the `undefined` it returns at runtime for `undefined`, a function or a symbol —
 * a gap in TypeScript's own declaration of `JSON.stringify` (it declares a bare `string`, unconditionally), which
 * would otherwise make `?? 'null'` below look like dead code to `@typescript-eslint/no-unnecessary-condition`.
 */
const stringify = JSON.stringify as (value: unknown) => string | undefined;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(stringify(value) ?? 'null', 'utf8');
}

/** The longest prefix of `text` (whole characters) whose UTF-8 bytes are at most `bytes`. */
function prefixOf(text: string, bytes: number): string {
  if (bytes <= 0) return '';
  // Array.from, not a spread, so it is one function call reading the string's iterator (unicode code points) rather
  // than a `...` spread: same result, outside @typescript-eslint/no-misused-spread's spread-only check.
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(chars.slice(0, mid).join(''), 'utf8') <= bytes) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join('');
}

/** The marker a cut string ends with. */
const cutMarker = (bytes: number): string => ` [${String(bytes)} bytes cut]`;

/** Cuts `out`'s string fields, longest first, each once at most, until its JSON fits or none is worth cutting
 * (helper of {@link cutResult}). Each field is measured once and cut once, then left: re-cutting a marker — the
 * old form, which re-selected the just-cut field when its marker was still the longest string — turned a flat
 * answer with many short fields into up to tens of minutes of blocked daemon event loop on one ≤1 MiB result
 * (the s2 review's R1-DESIGN-001). */
function cutLongestStrings(out: Record<string, unknown>): void {
  const fields = Object.keys(out)
    .filter((k) => typeof out[k] === 'string')
    .map((k) => ({ name: k, bytes: Buffer.byteLength(out[k] as string, 'utf8') }));
  fields.sort((a, b) => b.bytes - a.bytes);
  // The object's JSON once a cut field holds only its marker: its `bytes` replaced by the marker's — no stringify
  // of the whole (a growing object) inside the loop, which the old form's per-round reduce and this one's per-field
  // fits() check would both have been. A field too short to hold its marker is skipped: cutting it costs bytes, and
  // the {result_cut, partial} fallback below is the honest answer for a result of nothing but those.
  let projected = jsonBytes(out);
  for (const field of fields) {
    if (projected <= MAX_RESULT_JSON_BYTES) return;
    const marker = Buffer.byteLength(cutMarker(field.bytes), 'utf8');
    if (field.bytes <= marker) continue;
    cutOneField(out, field.name, field.bytes, projected);
    projected = jsonBytes(out);
  }
}

/** Cuts the field `name` of `out` (a string of `bytes` bytes) until the object fits or the field is eaten, from its
 * parent object's `projected` JSON size (helper of {@link cutLongestStrings}); the field is left holding its marker,
 * never re-selected. */
function cutOneField(out: Record<string, unknown>, name: string, bytes: number, projected: number): void {
  const text = out[name] as string;
  let keep = Math.max(0, bytes - (projected - MAX_RESULT_JSON_BYTES) - 64);
  for (;;) {
    const kept = prefixOf(text, keep);
    out[name] = `${kept}${cutMarker(bytes - Buffer.byteLength(kept, 'utf8'))}`;
    if (keep === 0) return;
    const now = jsonBytes(out);
    if (now <= MAX_RESULT_JSON_BYTES) return;
    keep = Math.max(0, keep - Math.max(64, now - MAX_RESULT_JSON_BYTES));
  }
}

/** The start of `json`, as `{result_cut, partial}`, cut until it fits `MAX_RESULT_JSON_BYTES` (helper of {@link cutResult}). */
function truncateToPartial(json: string): { readonly result_cut: string; readonly partial: string } {
  const total = Buffer.byteLength(json, 'utf8');
  let keep = MAX_RESULT_JSON_BYTES - 100;
  for (;;) {
    const partial = prefixOf(json, keep);
    const cut = { result_cut: `${String(total - Buffer.byteLength(partial, 'utf8'))} bytes cut`, partial };
    if (jsonBytes(cut) <= MAX_RESULT_JSON_BYTES || keep <= 0) return cut;
    keep -= Math.max(64, jsonBytes(cut) - MAX_RESULT_JSON_BYTES);
  }
}

/** `value` as it may reach the model: unchanged when its JSON fits, else cut to fit with a marker (R10 (a), R33). */
export function cutResult(value: unknown): unknown {
  if (jsonBytes(value) <= MAX_RESULT_JSON_BYTES) return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    cutLongestStrings(out);
    if (jsonBytes(out) <= MAX_RESULT_JSON_BYTES) return out;
  }
  return truncateToPartial(stringify(value) ?? 'null');
}
