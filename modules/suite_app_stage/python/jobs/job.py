# TEST-ONLY — never shipped (modules/suite_* is left out of every release: tools/release/preconditions.mts NOT_SHIPPED).
# The stage stub's job (the web repository's plan stage-e2e.md, R12; S10 and S13): the standard library alone, so its
# lock pins nothing. The daemon runs it as resource-scheduler R17 says:
#
#   <bundle>/Python -I -B job.py --job <id> --command <ok|fail|edit> --dir <job folder> --attempt <n>
#
# It counts three steps, one a second, printing each as the step line a host server's calls print
# (`jobs server: step <i>/3`, R23). `ok` then writes `out/result.json` (R22) and exits 0; `fail` says so on stderr and
# exits 1, so the job ends `failed` at its last step: the two end states the console must draw apart.
#
# `edit` (S13: an edit of the image the person uploaded) reads args.json's `image`, the daemon's copy of the channel
# file the member named, and checks it is a whole PNG (every chunk's CRC, IHDR first and valid, IEND last and nothing
# after it, one zlib stream of image data with nothing after it, a non-interlaced image's inflating to exactly its rows)
# or a JPEG (SOI, a frame header before the scan, EOI last); refused otherwise, it exits 1 saying why. It then
# writes the edit's stand-in result into the folder `out` names: `edited.png`, a solid picture a sixteenth of the
# input's width and height (at least 1 by 1), its colour the first three bytes of sha256(<input sha256>\n<instruction>),
# so the result is tied to exactly that input and that instruction. No model and no image library: it draws nothing
# from the input's pixels. `out/result.json` names the input's format, size, sha256 and dimensions and the output's.

import argparse
import hashlib
import json
import os
import struct
import sys
import time
import zlib

STEPS = 3
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
# The samples a pixel of each PNG colour type has, and the bit depths it allows (the PNG specification, 11.2.2 IHDR).
PNG_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
PNG_DEPTHS = {0: {1, 2, 4, 8, 16}, 2: {8, 16}, 3: {1, 2, 4, 8}, 4: {8, 16}, 6: {8, 16}}
# Interlace methods: none, and Adam7, whose passes' rows are not counted.
PNG_INTERLACES = {0, 1}
# The JPEG frame headers that carry the image's size: SOF0 to SOF15 but DHT (C4), JPG (C8) and DAC (CC).
JPEG_FRAMES = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
# The JPEG markers that stand alone, with no length: TEM and RST0 to RST7.
JPEG_STANDALONE = {0x01, 0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7}
JPEG_SOS = 0xDA
EDIT_SCALE = 16
EDITED = "edited.png"
READ_BYTES = 1 << 20


class Refused(Exception):
    pass


def say(line):
    print(line, file=sys.stderr, flush=True)


def read_exact(f, size, what):
    data = f.read(size)
    if len(data) != size:
        raise Refused(f"the image ends inside {what}")
    return data


def inflated_bytes(inflater, data):
    """How many bytes `data` inflates to, inflated a block at a time, so a small chunk cannot take much memory."""
    total = 0
    while data:
        total += len(inflater.decompress(data, READ_BYTES))
        data = inflater.unconsumed_tail
    return total


def png_header(data):
    """IHDR's (width, height, depth, colour, interlace), each checked; Refused naming the first that is wrong."""
    if len(data) != 13:
        raise Refused(f"the IHDR chunk holds {len(data)} bytes, not 13")
    width, height, depth, colour, _, _, interlace = struct.unpack(">IIBBBBB", data)
    if width == 0 or height == 0:
        raise Refused(f"IHDR names a size of {width}x{height}")
    if colour not in PNG_DEPTHS:
        raise Refused(f"IHDR names colour type {colour}")
    if depth not in PNG_DEPTHS[colour]:
        raise Refused(f"IHDR names bit depth {depth} for colour type {colour}")
    if interlace not in PNG_INTERLACES:
        raise Refused(f"IHDR names interlace method {interlace}")
    return width, height, depth, colour, interlace


def png_facts(path):
    """(width, height) of the whole, valid PNG at `path`, whose signature `facts_of` read; Refused naming what is wrong."""
    with open(path, "rb") as f:
        f.seek(len(PNG_SIGNATURE))
        header = None
        inflater = zlib.decompressobj()
        inflated = 0
        first = True
        while True:
            length, kind = struct.unpack(">I4s", read_exact(f, 8, "a chunk's head"))
            name = kind.decode("latin-1")
            data = read_exact(f, length, f"the {name} chunk")
            (crc,) = struct.unpack(">I", read_exact(f, 4, f"the {name} chunk's CRC"))
            if zlib.crc32(kind + data) != crc:
                raise Refused(f"the {name} chunk fails its CRC")
            if first and kind != b"IHDR":
                raise Refused(f"the first chunk is {name}, not IHDR")
            first = False
            if kind == b"IHDR":
                header = png_header(data)
            elif kind == b"IDAT":
                inflated += inflated_bytes(inflater, data)
            elif kind == b"IEND":
                break
        if f.read(1) != b"":
            raise Refused("bytes follow the IEND chunk")
    inflated += len(inflater.flush())
    if not inflater.eof:
        raise Refused("the image data's stream does not end")
    if inflater.unused_data:
        raise Refused("bytes follow the image data's stream")
    width, height, depth, colour, interlace = header
    if interlace == 0:
        row = (width * PNG_CHANNELS[colour] * depth + 7) // 8
        if inflated != height * (1 + row):
            raise Refused(f"the image data inflates to {inflated} bytes, not the {height * (1 + row)} of its rows")
    return width, height


def jpeg_facts(path):
    """(width, height) of the JPEG at `path`, whose SOI `facts_of` read: a frame header before the scan, EOI last."""
    with open(path, "rb") as f:
        f.seek(2)
        while True:
            if read_exact(f, 1, "a marker") != b"\xff":
                raise Refused("a JPEG segment does not start with 0xFF")
            marker = read_exact(f, 1, "a marker")[0]
            while marker == 0xFF:
                marker = read_exact(f, 1, "a marker")[0]
            if marker in JPEG_STANDALONE:
                continue
            (length,) = struct.unpack(">H", read_exact(f, 2, "a segment's length"))
            if length < 2:
                raise Refused(f"a JPEG segment's length is {length}")
            if marker in JPEG_FRAMES:
                _, height, width = struct.unpack(">BHH", read_exact(f, 5, "the frame header"))
                break
            if marker == JPEG_SOS:
                raise Refused("the JPEG's scan comes before any frame header")
            read_exact(f, length - 2, "a segment")
        f.seek(-2, os.SEEK_END)
        if f.read(2) != b"\xff\xd9":
            raise Refused("the JPEG does not end with EOI")
    if width == 0 or height == 0:
        raise Refused(f"the JPEG's frame header names {width}x{height}")
    return width, height


def facts_of(path):
    with open(path, "rb") as f:
        head = f.read(len(PNG_SIGNATURE))
    if head == PNG_SIGNATURE:
        return ("png", *png_facts(path))
    if head[:2] == b"\xff\xd8":
        return ("jpeg", *jpeg_facts(path))
    raise Refused("not a PNG or a JPEG")


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            block = f.read(READ_BYTES)
            if not block:
                return digest.hexdigest()
            digest.update(block)


def chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


def solid_png(width, height, colour):
    """A PNG of `width` by `height` 8-bit RGB pixels, every one `colour` (three bytes), each row filtered None."""
    rows = (b"\x00" + colour * width) * height
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return PNG_SIGNATURE + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b"")


def write_json(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = path + ".partial"
    with open(temporary, "w", encoding="utf-8") as f:
        json.dump(value, f, sort_keys=True)
        f.write("\n")
    os.replace(temporary, path)


def step(index):
    time.sleep(1)
    say(f"jobs server: step {index}/{STEPS}")


def edit(given):
    """The edit (S13): the input checked and measured, then edited.png written into `out`; the result names both."""
    with open(os.path.join(given.dir, "args.json"), encoding="utf-8") as f:
        arguments = json.load(f)
    image, instruction, out_dir = arguments["image"], arguments["instruction"], arguments["out"]
    form, width, height = facts_of(image)
    size = os.path.getsize(image)
    digest = sha256_of(image)
    step(1)
    colour = hashlib.sha256(f"{digest}\n{instruction}".encode("utf-8")).digest()[:3]
    out_width, out_height = max(1, width // EDIT_SCALE), max(1, height // EDIT_SCALE)
    picture = solid_png(out_width, out_height, colour)
    step(2)
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, EDITED), "wb") as f:
        f.write(picture)
    step(3)
    write_json(
        os.path.join(given.dir, "out", "result.json"),
        {
            "attempt": given.attempt,
            "command": "edit",
            "input": {"format": form, "width": width, "height": height, "size": size, "sha256": digest},
            "output": {
                "name": EDITED,
                "width": out_width,
                "height": out_height,
                "size": len(picture),
                "sha256": hashlib.sha256(picture).hexdigest(),
            },
            "steps": STEPS,
        },
    )
    return 0


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    parser.add_argument("--command", required=True, choices=["ok", "fail", "edit"])
    parser.add_argument("--dir", required=True)
    parser.add_argument("--attempt", required=True, type=int)
    parser.add_argument("--model", action="append", default=[])
    given = parser.parse_args(argv)
    if given.command == "edit":
        try:
            return edit(given)
        except Refused as refused:
            say(f"job {given.job}: edit refused: {refused}")
            return 1
    for index in range(1, STEPS + 1):
        step(index)
    if given.command == "fail":
        say(f"job {given.job}: fails on purpose after step {STEPS}")
        return 1
    write_json(
        os.path.join(given.dir, "out", "result.json"),
        {"command": given.command, "steps": STEPS, "attempt": given.attempt},
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
