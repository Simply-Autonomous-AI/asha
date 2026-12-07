// What a loaded model is named by on the wire (the web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06):
// its id, the pack that holds it and its display name, each held to one rule here. The telemetry sample's validator
// (`src/daemon/cloud/loaded-models.ts`) and a pack manifest's rung (`ladderRung` in `modules.ts`) both read these, so a
// pack that installs never names a rung the sample would have to refuse (review M1 of harness 00b42c194).

/** The most characters a rung's name, or any loaded model's display name, has. */
export const RUNG_NAME_MAX = 64;

/**
 * A catalogue id, a rung's value or a pack's id: lower-case letters, digits, dots, dashes and underscores, 1 to 128,
 * so a path (a slash) or a file name with a space cannot pass for one (R28). Matches "hidream-i1-fast" and
 * "image_generation"; rejects "models/a.gguf" and "A Model".
 * https://regex101.com/?flavor=javascript&regex=%5E%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C127%7D%24&testString=hidream-i1-fast%0Aimage_generation%0Amodels%2Fa.gguf%0AA%20Model
 */
export const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/** The characters a display name never holds: a slash or a backslash, so no path passes for one. */
const NOT_IN_NAME: ReadonlySet<string> = new Set(['/', '\\']);
/** The control characters' last code, and DEL's. */
const LAST_CONTROL = 0x1f;
const DEL = 0x7f;

/** Whether the one UTF-16 unit at `at` may stand in a display name: no control character, DEL, slash or backslash. */
function nameUnitOk(name: string, at: number): boolean {
  const code = name.charCodeAt(at);
  return code > LAST_CONTROL && code !== DEL && !NOT_IN_NAME.has(name.charAt(at));
}

/** A display name: 1 to {@link RUNG_NAME_MAX} UTF-16 units, none a control character, a slash or a backslash. */
export function displayNameOk(name: string): boolean {
  if (name.length < 1 || name.length > RUNG_NAME_MAX) return false;
  return Array.from({ length: name.length }, (_, at) => at).every((at) => nameUnitOk(name, at));
}

/**
 * `name` made a display name: each unit {@link displayNameOk} refuses a space, the result trimmed and cut to
 * {@link RUNG_NAME_MAX}; `fallback` (an id, which the rule always takes) when nothing is left. "Wan 2.2 T2V/I2V" is
 * "Wan 2.2 T2V I2V"; "" is `fallback`.
 */
export function wireName(name: string, fallback: string): string {
  const out = Array.from({ length: name.length }, (_, at) => (nameUnitOk(name, at) ? name.charAt(at) : ' ')).join('');
  const cut = out.trim().slice(0, RUNG_NAME_MAX).trim();
  return cut === '' ? fallback.slice(0, RUNG_NAME_MAX) : cut;
}

/**
 * A rung's name from its summary: the words before its first colon or comma, trimmed, at most {@link RUNG_NAME_MAX}
 * characters. "Qwen-Image-Edit 2511 Lightning: the edit rung" is "Qwen-Image-Edit 2511 Lightning"; "Wan 2.2 T2V A14B
 * with Lightning, 4 steps at 640 square" is "Wan 2.2 T2V A14B with Lightning"; a summary with neither is itself.
 */
export function rungName(summary: string): string {
  // The first colon or comma: matches ":" in "HiDream-I1 Fast: 16 steps"; finds none in "Model-free".
  // https://regex101.com/?flavor=javascript&regex=%5B%3A%2C%5D&testString=HiDream-I1%20Fast%3A%2016%20steps%0AModel-free
  const cut = /[:,]/.exec(summary);
  return (cut === null ? summary : summary.slice(0, cut.index)).trim().slice(0, RUNG_NAME_MAX);
}
