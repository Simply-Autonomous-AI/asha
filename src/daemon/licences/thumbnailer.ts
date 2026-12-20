// The thumbnail container's notice (docs/plans/archive/licence-agreement.md R11; the owner's answer (a) to
// `web-cc4-sharp-bundle-licences`, 2026-11-28): the harness's one notice of its own, not a pack's. It names the three
// licences the prebuilt libvips of the sharp image library brings that the owner admitted for the sealed thumbnail
// container alone, with the sources THIRD_PARTY_LICENSES.md gives, and is fingerprinted by its text's sha256 as a
// pack's notice is (R2). Cloud Connect 4's thumbnail container starts in no home whose agreement does not hold it.

import { createHash } from 'node:crypto';

import { THUMBNAILER_PACK } from '../../shared/lines.js';
import type { AgreementNotice } from '../../shared/protocol.js';

/** What the user is shown and agrees to (R11): changing a word is a new fingerprint, asked again. */
export const THUMBNAILER_NOTICE_TEXT = [
  'File storage for Cloud Connect makes a small picture (a thumbnail) of each image your agents return, inside a sealed',
  'container on this computer that has no network and can read nothing else, with the sharp image library and the libvips',
  'library it ships. That library is distributed under three licences you have not agreed to before:',
  '(1) libvips 8.18.7 and the GLib family it is built with, under the GNU Lesser General Public License version 3, taken',
  'through the "any later version" clause of libvips\'s own LGPL-2.1 (https://raw.githubusercontent.com/libvips/libvips/v8.18.7/LICENSE);',
  '(2) cairo 1.18.6, under the Mozilla Public License 1.1, which its authors offer beside LGPL-2.1 at your choice',
  '(https://gitlab.freedesktop.org/cairo/cairo/-/raw/1.18.6/COPYING);',
  '(3) aom 3.15.1, under the Alliance for Open Media Patent License 1.0 beside its BSD-2-Clause licence',
  '(https://aomedia.googlesource.com/aom/+/refs/tags/v3.15.1/PATENTS).',
  'The other libraries in that bundle carry MIT, BSD, zlib, libpng, FreeType, IJG and similar licences, listed in',
  "asha's THIRD_PARTY_LICENSES.md. Only the JPEG, PNG, GIF and WebP readers are loaded; every other reader is blocked.",
].join(' ');

/** The notice as an agreement lists it (R1, R2): its pack name, its text and the sha256 of that text. */
export const THUMBNAILER_NOTICE: AgreementNotice = {
  pack: THUMBNAILER_PACK,
  text: THUMBNAILER_NOTICE_TEXT,
  fingerprint: createHash('sha256').update(THUMBNAILER_NOTICE_TEXT).digest('hex'),
};
