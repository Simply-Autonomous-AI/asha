// The permissive-licence allowlist (docs/plans/archive/extension-modules.md R26; the owner's answer to question 1, record
// `module-distribution`, 2026-09-27: "permissive only"). Adding an identifier is the owner's decision.

export const PERMISSIVE_LICENCES = ['MIT', 'ISC', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD'] as const;

/**
 * The licence ids a TeamPack Python environment's distributions may carry (docs/plans/archive/nonneural-3d-modeler.md R8), beside the
 * modules' list: the five the owner admitted for Python environments on 2026-10-24 (record
 * `python-runtime-licences`, option a; the decider's own lock already carries distributions under the first two).
 * Adding an identifier is the owner's decision, as for the modules'.
 */
export const PYTHON_LICENCE_IDS = [...PERMISSIVE_LICENCES, 'PSF-2.0', 'HPND', 'Unlicense', 'Zlib', 'BSL-1.0'] as const;

/**
 * Distributions admitted by name under licences off {@link PYTHON_LICENCE_IDS}. Each pair admits exactly that
 * distribution under exactly that licence string: any other distribution under either licence, or one of these under
 * another string off the list, is refused.
 *
 * - `certifi`, `tqdm`, `regex`: the owner's answer to record `python-licences-transformers` (option b, 2026-11-02),
 *   for the image_generation pack's transformers closure (docs/plans/archive/text-to-image.md R3).
 * - `soxr`, `frozendict`, `cffi`: the owner, 2026-11-22, "LGPL licenses should be treated like every other license.
 *   The user agrees and then we're good." (docs/plans/archive/film-crew-v2.md R9), for the audio pack's closure as P4's
 *   setup resolved it on 2026-11-19 (soxr under librosa, frozendict under einx, cffi under soundfile). R9 requires each
 *   to be named in that pack's NOTICE, which comes with the pack.
 */
export const PYTHON_LICENCES_BY_NAME: readonly { readonly distribution: string; readonly licence: string }[] = [
  { distribution: 'certifi', licence: 'MPL-2.0' },
  { distribution: 'tqdm', licence: 'MPL-2.0 AND MIT' },
  { distribution: 'regex', licence: 'Apache-2.0 AND CNRI-Python' },
  { distribution: 'soxr', licence: 'LGPL-2.1-or-later' },
  { distribution: 'frozendict', licence: 'LGPL-3.0-only' },
  { distribution: 'cffi', licence: 'MIT-0' },
];
