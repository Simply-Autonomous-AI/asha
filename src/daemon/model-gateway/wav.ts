// A sound a model may hear (docs/plans/archive/film-crew.md R35): a RIFF WAVE file whose header agrees with itself, PCM or
// IEEE float, at most SOUND_MAX_SECONDS long by its own sample rate and block. Pure: the gateway reads the bytes from
// the channel space and asks this what is wrong with them.

/** The most bytes of one sound (R35): a 60 s listening piece of 16 kHz mono 16-bit is 1,920,044 bytes (R38). */
export const SOUND_MAX_BYTES = 2_000_000;
/** The longest one sound may last (R35), in seconds. */
const SOUND_MAX_SECONDS = 60;
/** WAVE_FORMAT_PCM and WAVE_FORMAT_IEEE_FLOAT: what llama.cpp's miniaudio decodes, and what R38's pieces are. */
const WAVE_FORMAT_PCM = 1;
const WAVE_FORMAT_IEEE_FLOAT = 3;
const FORMATS: readonly number[] = [WAVE_FORMAT_PCM, WAVE_FORMAT_IEEE_FLOAT];

/** The RIFF layout: `RIFF`, its size, `WAVE` (12 bytes), then chunks of an id, a 32-bit size and a body. */
const ID_BYTES = 4;
const RIFF_HEADER_BYTES = 12;
const WAVE_AT = 8;
const CHUNK_HEADER_BYTES = 8;
/** A `fmt ` chunk's fields, by their offset in its body; its body is at least 16 bytes. */
const FMT_MIN_BYTES = 16;
const FMT = { format: 0, channels: 2, rate: 4, byteRate: 8, block: 12, bits: 14 } as const;
const BITS_PER_BYTE = 8;
const MS_PER_SECOND = 1000;

/** The fields of a `fmt ` chunk a length is read from. */
interface Format {
  readonly format: number;
  readonly channels: number;
  readonly rate: number;
  readonly byteRate: number;
  readonly block: number;
  readonly bits: number;
}

/** Why `fmt` is no format a length can be read from, or undefined. */
function formatProblem(fmt: Format): string | undefined {
  if (!FORMATS.includes(fmt.format))
    return `its fmt chunk is format ${String(fmt.format)}, and a sound is PCM (1) or IEEE float (3)`;
  const block = (fmt.channels * fmt.bits) / BITS_PER_BYTE;
  if (fmt.channels === 0 || fmt.rate === 0 || fmt.block !== block || fmt.byteRate !== fmt.rate * fmt.block)
    return `its fmt chunk does not agree with itself: byte rate ${String(fmt.byteRate)} for ${String(fmt.rate)} Hz × a block of ${String(fmt.block)} bytes (${String(fmt.channels)} channel(s) of ${String(fmt.bits)} bits)`;
  return undefined;
}

/** A length in seconds as a refusal names it: to the millisecond, no trailing zeros. */
function seconds(dataBytes: number, byteRate: number): string {
  return String(Math.round((dataBytes / byteRate) * MS_PER_SECOND) / MS_PER_SECOND);
}

/** The `fmt ` chunk whose body starts at `body`. */
function formatAt(bytes: Buffer, body: number): Format {
  return {
    format: bytes.readUInt16LE(body + FMT.format),
    channels: bytes.readUInt16LE(body + FMT.channels),
    rate: bytes.readUInt32LE(body + FMT.rate),
    byteRate: bytes.readUInt32LE(body + FMT.byteRate),
    block: bytes.readUInt16LE(body + FMT.block),
    bits: bytes.readUInt16LE(body + FMT.bits),
  };
}

/** Why a `data` chunk of `size` bytes whose body starts at `body` is no sound to hear under `fmt`, or undefined. */
function dataProblem(bytes: Buffer, body: number, size: number, fmt: Format | undefined): string | undefined {
  if (fmt === undefined) return 'its data chunk comes before any fmt chunk';
  const held = bytes.length - body;
  if (size > held)
    return `its data chunk declares ${String(size)} bytes, and the file holds ${String(held)} after its header`;
  if (size > SOUND_MAX_SECONDS * fmt.byteRate)
    return `${seconds(size, fmt.byteRate)} s long, over the ${String(SOUND_MAX_SECONDS)} s one sound may last`;
  return undefined;
}

/**
 * Why `bytes` is no sound a model may hear (R35), or undefined when it is one: `RIFF`, then `WAVE` at byte 8, then
 * chunks, a `fmt ` chunk before the `data` chunk, the data chunk whole in the file and at most SOUND_MAX_SECONDS long
 * by the format's own rate and block — the rate a decoder plays it at, so a header cannot shorten what is heard. The
 * caller checks SOUND_MAX_BYTES first.
 */
export function wavProblem(bytes: Buffer): string | undefined {
  if (
    bytes.length < RIFF_HEADER_BYTES ||
    bytes.toString('latin1', 0, ID_BYTES) !== 'RIFF' ||
    bytes.toString('latin1', WAVE_AT, RIFF_HEADER_BYTES) !== 'WAVE'
  )
    return "its first bytes are not a WAV's (RIFF, then WAVE at byte 8)";
  let fmt: Format | undefined;
  // The chunks, in order, until the data chunk: a walk over a header the file itself sizes.
  for (let at = RIFF_HEADER_BYTES; at + CHUNK_HEADER_BYTES <= bytes.length;) {
    const id = bytes.toString('latin1', at, at + ID_BYTES);
    const size = bytes.readUInt32LE(at + ID_BYTES);
    const body = at + CHUNK_HEADER_BYTES;
    if (id === 'data') return dataProblem(bytes, body, size, fmt);
    if (id === 'fmt ' && size >= FMT_MIN_BYTES && body + FMT_MIN_BYTES <= bytes.length) {
      fmt = formatAt(bytes, body);
      const problem = formatProblem(fmt);
      if (problem !== undefined) return problem;
    }
    // A chunk's body is padded to an even length (RIFF).
    at = body + size + (size & 1);
  }
  return 'it has no data chunk';
}
