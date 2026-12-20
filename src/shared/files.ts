// Files for agents (docs/plans/archive/agent-files.md): the bounds and the name rules the CLI, the daemon and the agent
// SDK share, so the three can never disagree. Sizes are bytes (the plan's 25,000,000 and 256,000,000 exactly).

/**
 * The largest file an agent returns until an allowance raises its space's `fileBytes` (R12; film-crew R32). An attached
 * file has no largest size since 2026-12-07 (the owner: "it should not have any such limit. Some phones take photos at
 * up to 200 MBs."): the space's disk bounds it, checked by the daemon as it takes the upload.
 */
export const MAX_ATTACHMENT_BYTES = 25_000_000;
/** A channel file space holds at most this many bytes of regular files (R11). */
export const SPACE_MAX_BYTES = 256_000_000;
/** …and at most this many entries — every file, directory, link and other entry below its root (R11). */
export const SPACE_MAX_ENTRIES = 1_000;
/** Files one message can attach, and one reply return (R1, R3a, R12). */
export const MAX_FILES_PER_MESSAGE = 10;
/** The upload manifest's line, its `\n` included (R3a). */
export const MANIFEST_MAX_BYTES = 8 * 1024;
/** A file name's UTF-8 bytes (R13). */
export const FILE_NAME_MAX_BYTES = 255;

/** Previews a message shows inline in the portal's thread; every file keeps its line (3d-modeler R18, film-crew R26). */
export const MAX_INLINE_PREVIEWS = 8;
/** A name the portal shows as an image: an extension a browser draws from the bytes' own magic (R18). */
const PREVIEWABLE_IMAGE_PATTERN = /^.+\.(?:png|jpe?g)$/i;
/** A name the portal plays as a video: an extension a browser plays from the bytes' own container (video-generation R20). */
const PREVIEWABLE_VIDEO_PATTERN = /^.+\.(?:mp4|webm)$/i;
/** A name the portal plays as a sound: a WAV, as R38's listening pieces and mixes are (docs/plans/archive/film-crew.md R26). */
const PREVIEWABLE_AUDIO_PATTERN = /^.+\.wav$/i;

/** An upload's own folder in the space: `upload-` and 64 random bits as 16 hex characters (R3a). */
export const UPLOAD_FOLDER_PATTERN = /^upload-[0-9a-f]{16}$/;

/**
 * A file name, attached or returned (R13): no `/`, NUL or other control character (C0, DEL, C1), and not `.` or
 * `..`. Its length in UTF-8 bytes is checked apart (FILE_NAME_MAX_BYTES), and NFC is checked apart (the CLI
 * normalises; the daemon refuses a name that is not).
 */
const FILE_NAME_PATTERN = /^(?!\.\.?$)[^/\p{Cc}]+$/u;
/** A returned name, which becomes a path on the user's host (R12a, R13): the same, and never beginning with `.`. */
const RETURNED_NAME_PATTERN = /^(?!\.)[^/\p{Cc}]+$/u;

/**
 * A text's length in UTF-8 bytes. Not `Buffer.byteLength`: the portal's page applies these rules too
 * (docs/plans/archive/portal.md R8a, R15), and a browser has no `Buffer`.
 */
function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Whether the portal draws a returned file inline as an image (3d-modeler R18): by its name, so CLI and portal agree. */
export function isPreviewableImage(name: string): boolean {
  return PREVIEWABLE_IMAGE_PATTERN.test(name);
}

/** A previewable image's media type, by its extension (docs/plans/archive/portal-agent-activity.md R1). */
export type PreviewImageType = 'image/png' | 'image/jpeg';

/**
 * The media type a previewable image's object URL is typed with, so a new tab opened on it draws the image rather than
 * offering to save it (portal-agent-activity R1). A name isPreviewableImage refuses has none: a defect to ask for it.
 */
export function previewImageType(name: string): PreviewImageType {
  if (!isPreviewableImage(name)) throw new Error(`${name} is not a previewable image`);
  return /\.png$/i.test(name) ? 'image/png' : 'image/jpeg';
}

/** Whether the portal plays a returned file inline as a video (video-generation R20): by its name, as an image is. */
export function isPreviewableVideo(name: string): boolean {
  return PREVIEWABLE_VIDEO_PATTERN.test(name);
}

/** A previewable video's media type, by its extension (video-generation R20). */
export type PreviewVideoType = 'video/mp4' | 'video/webm';

/** The media type a previewable video's object URL is typed with. A name isPreviewableVideo refuses has none. */
export function previewVideoType(name: string): PreviewVideoType {
  if (!isPreviewableVideo(name)) throw new Error(`${name} is not a previewable video`);
  return /\.mp4$/i.test(name) ? 'video/mp4' : 'video/webm';
}

/** Whether the portal plays a returned file inline as a sound (docs/plans/archive/film-crew.md R26): a `.wav`, by its name. */
export function isPreviewableAudio(name: string): boolean {
  return PREVIEWABLE_AUDIO_PATTERN.test(name);
}

/** A previewable sound's media type (film-crew R26). */
export type PreviewAudioType = 'audio/wav';

/** The media type a previewable sound's object URL is typed with. A name isPreviewableAudio refuses has none. */
export function previewAudioType(name: string): PreviewAudioType {
  if (!isPreviewableAudio(name)) throw new Error(`${name} is not a previewable sound`);
  return 'audio/wav';
}

/**
 * A returned file the portal shows inline: an image drawn, a video played (3d-modeler R18, video-generation R20), or a
 * sound played (film-crew R26).
 */
export type PreviewMediaType = PreviewImageType | PreviewVideoType | PreviewAudioType;

/** A name the portal's thread draws as text (docs/plans/archive/film-crew.md R26): a Markdown document, by its extension. */
const PREVIEWABLE_DOCUMENT_PATTERN = /^.+\.md$/i;
/** The most bytes of a document the thread draws (film-crew R26); a longer one says how many remain. */
export const DOCUMENT_PREVIEW_MAX_BYTES = 65_536;

/** Whether the portal's thread draws a returned file inline as text (film-crew R26): a `.md`, by its name. */
export function isPreviewableDocument(name: string): boolean {
  return PREVIEWABLE_DOCUMENT_PATTERN.test(name);
}

/** Whether the portal shows a file inline on an object URL: an image, a video or a sound (film-crew R26). */
export function isPreviewableMedia(name: string): boolean {
  return isPreviewableImage(name) || isPreviewableVideo(name) || isPreviewableAudio(name);
}

/** The media type a previewable file's object URL is typed with. A name isPreviewableMedia refuses has none. */
export function previewMediaType(name: string): PreviewMediaType {
  if (isPreviewableVideo(name)) return previewVideoType(name);
  if (isPreviewableAudio(name)) return previewAudioType(name);
  return previewImageType(name);
}

/** What is wrong with a file name (R13), or undefined. `returned`: a name the CLI will save on the host. */
export function fileNameProblem(name: string, options: { readonly returned: boolean }): string | undefined {
  if (name === '') return 'the name is empty';
  if (utf8Bytes(name) > FILE_NAME_MAX_BYTES) return `the name is over ${String(FILE_NAME_MAX_BYTES)} bytes in UTF-8`;
  if (name.normalize('NFC') !== name) return 'the name is not in Unicode NFC';
  if (!FILE_NAME_PATTERN.test(name)) return 'the name is "." or "..", or holds "/", NUL or another control character';
  if (options.returned && !RETURNED_NAME_PATTERN.test(name)) return 'a returned name may not begin with "."';
  return undefined;
}

/**
 * The name a taken name gets (R13): `-<n>` before its last extension, or at the end when its only dot is its first
 * character (or it has none) — `a.tar.gz` → `a.tar-2.gz`, `.bashrc` → `.bashrc-2`, `notes` → `notes-2`. When the
 * result would pass 255 bytes, whole characters are removed from the end of the part before the suffix until it fits;
 * an extension so long it leaves no character before the suffix is treated as part of the name, the suffix put at the
 * end (*until the completion review, finding 12, this threw, and the upload route answered 500*).
 */
export function suffixedName(name: string, n: number): string {
  if (!Number.isInteger(n) || n < 2)
    throw new Error(`suffixedName: the suffix number must be an integer from 2, not ${String(n)}`);
  const dot = name.lastIndexOf('.');
  const suffix = `-${String(n)}`;
  // Split only when the stem's first character fits before the suffix and the extension: by characters, not bytes.
  const first = name.codePointAt(0);
  const split =
    dot > 0 &&
    first !== undefined &&
    utf8Bytes(String.fromCodePoint(first)) <= FILE_NAME_MAX_BYTES - utf8Bytes(suffix + name.slice(dot));
  const [stem, extension] = split ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const room = FILE_NAME_MAX_BYTES - utf8Bytes(suffix + extension);
  const chars = Array.from(stem);
  while (utf8Bytes(chars.join('')) > room) chars.pop();
  return `${chars.join('')}${suffix}${extension}`;
}

/** Final names for one upload's files, unique within the upload by the suffix rule applied to the manifest alone (R3a). */
export function uniqueNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    let final = name;
    // Not a `for`: the loop's own counter is `n`, suffixing `name` afresh each time, but what the loop tests is
    // `final` — whether the latest suffix is itself taken (sonarjs/misplaced-loop-counter, dismissed as a false
    // positive: `final` is what the loop must converge on, and it is reassigned every pass).
    let n = 2;
    while (taken.has(final)) {
      final = suffixedName(name, n);
      n += 1;
    }
    taken.add(final);
    return final;
  });
}
