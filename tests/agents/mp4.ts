// What an MP4 file itself says of its video track (docs/plans/archive/video-generation.md R19): its frame count and its length,
// read from the container's boxes (ISO/IEC 14496-12) with no decoder, so a suite can hold a clip to its record — the
// frames the record counts and a duration within one frame of the record's — on any machine, with nothing installed.
// The video track is the `trak` whose `hdlr` names `vide`; its frame count is its `stsz` sample count, and its length
// its `mdhd` duration over its timescale. A file with no such track, or a box that runs past its parent, throws.

/** A box: its four-character type and the bytes of its body. */
interface Box {
  readonly type: string;
  readonly body: Buffer;
}

/** A box's header: a 32-bit size, then the four-character type; a size of 1 means a 64-bit size follows the type, and
 * a size of 0 runs to the parent's end. */
const SIZE_BYTES = 4;
const HEADER = 8;
const LARGE_HEADER = 16;
const LARGE_SIZE = 1;
const TO_END = 0;
/** A full box's version and flags, before its fields. */
const FULL_BOX = 4;
/** `hdlr`: version and flags, pre-defined (4), then the handler type. */
const HANDLER_AT = 8;
/** `mdhd` version 0: version and flags, creation and modification times (4 each), then timescale and duration (4 each);
 * version 1: the two times 8 bytes each, then the timescale (4) and the duration (8). */
const MDHD_V0_TIMESCALE = 12;
const MDHD_V0_DURATION = 16;
const MDHD_V1_TIMESCALE = 20;
const MDHD_V1_DURATION = 24;
/** `stsz`: version and flags, the default sample size (4), then the sample count. */
const STSZ_COUNT = 8;
/** Each read field's end: the bytes a box's body must hold for it. */
const HANDLER_END = HANDLER_AT + SIZE_BYTES;
const MDHD_V0_END = MDHD_V0_DURATION + SIZE_BYTES;
const MDHD_V1_END = MDHD_V1_DURATION + HEADER;
const STSZ_END = STSZ_COUNT + SIZE_BYTES;

/** `body`, refused naming the box when it is shorter than the `bytes` its fields need. */
function holding(body: Buffer, bytes: number, what: string): Buffer {
  if (body.length < bytes)
    throw new Error(`${what} is ${String(body.length)} bytes, short of the ${String(bytes)} its fields need`);
  return body;
}

/** The box at byte `at` of `bytes`, and where the next begins. */
function boxAt(bytes: Buffer, at: number): { readonly box: Box; readonly next: number } {
  if (at + HEADER > bytes.length) throw new Error(`an MP4 box header at byte ${String(at)} runs past its parent`);
  const small = bytes.readUInt32BE(at);
  const type = bytes.toString('latin1', at + SIZE_BYTES, at + HEADER);
  const large = small === LARGE_SIZE;
  if (large && at + LARGE_HEADER > bytes.length)
    throw new Error(`the MP4 box ${type}'s 64-bit size runs past its parent`);
  const header = large ? LARGE_HEADER : HEADER;
  const sizeOf = (): number => (small === TO_END ? bytes.length - at : small);
  const size = large ? Number(bytes.readBigUInt64BE(at + HEADER)) : sizeOf();
  if (size < header || at + size > bytes.length)
    throw new Error(`the MP4 box ${type} at byte ${String(at)} claims ${String(size)} bytes, past its parent`);
  return { box: { type, body: bytes.subarray(at + header, at + size) }, next: at + size };
}

/** The boxes directly inside `bytes` from byte `at`, in order. */
function boxesIn(bytes: Buffer, at = 0): Box[] {
  if (at >= bytes.length) return [];
  const { box, next } = boxAt(bytes, at);
  return [box, ...boxesIn(bytes, next)];
}

/** The one box of `type` directly inside `bytes`, or a failure naming what holds it. */
function only(bytes: Buffer, type: string, inside: string): Buffer {
  const found = boxesIn(bytes).filter((b) => b.type === type);
  const [box] = found;
  if (found.length !== 1 || box === undefined)
    throw new Error(`${inside} holds ${String(found.length)} ${type} boxes, not one`);
  return box.body;
}

const handlerOf = (mdia: Buffer): string =>
  holding(only(mdia, 'hdlr', 'mdia'), HANDLER_END, 'a track’s hdlr').toString('latin1', HANDLER_AT, HANDLER_END);

/** `mdhd`'s timescale and duration: version 0 holds 32-bit times, version 1 64-bit ones. */
function mediaTime(mdia: Buffer): { readonly timescale: number; readonly duration: number } {
  const mdhd = only(mdia, 'mdhd', 'mdia');
  if (mdhd.length < FULL_BOX) throw new Error('the video track’s mdhd is empty');
  if (mdhd.readUInt8(0) === 1) {
    holding(mdhd, MDHD_V1_END, 'the video track’s version-1 mdhd');
    return {
      timescale: mdhd.readUInt32BE(MDHD_V1_TIMESCALE),
      duration: Number(mdhd.readBigUInt64BE(MDHD_V1_DURATION)),
    };
  }
  holding(mdhd, MDHD_V0_END, 'the video track’s mdhd');
  return { timescale: mdhd.readUInt32BE(MDHD_V0_TIMESCALE), duration: mdhd.readUInt32BE(MDHD_V0_DURATION) };
}

/** `stsz`'s sample count. */
const sampleCount = (stbl: Buffer): number =>
  holding(only(stbl, 'stsz', 'stbl'), STSZ_END, 'the video track’s stsz').readUInt32BE(STSZ_COUNT);

/** An MP4's video track: its frames and its length in seconds, from its boxes. */
export function mp4Video(bytes: Buffer): { readonly frames: number; readonly seconds: number } {
  const moov = only(bytes, 'moov', 'the file');
  const videos = boxesIn(moov)
    .filter((b) => b.type === 'trak')
    .map((trak) => only(trak.body, 'mdia', 'trak'))
    .filter((mdia) => handlerOf(mdia) === 'vide');
  const [mdia] = videos;
  if (videos.length !== 1 || mdia === undefined)
    throw new Error(`the file holds ${String(videos.length)} video tracks, not one`);
  const { timescale, duration } = mediaTime(mdia);
  if (timescale === 0) throw new Error('the video track’s mdhd has a timescale of 0');
  const stbl = only(only(mdia, 'minf', 'mdia'), 'stbl', 'minf');
  return { frames: sampleCount(stbl), seconds: duration / timescale };
}
