# Reference QR codes for the harness's src/cli/qr.ts, built by segno's own encoder steps (segno.encoder, 1.6.6):
# its segment writer, terminator and pad codewords, its Reed-Solomon blocks and interleaving (make_final_message), its
# function patterns, codeword placement, masking and format information. One step differs from segno.make_qr:
# segno's write_padding_bits adds 8 zero bits when the stream already ends on a codeword boundary (in byte mode it
# always does, so its public output carries one 0x00 codeword ahead of the pad codewords); ISO/IEC 18004:2015 7.4.10
# adds padding bits only when it does not, and that is what is written here. Both decode to the same text.
import json, sys
import segno
import segno.encoder as e
import segno.consts as c

TEXTS = [
    "asha",
    "https://example.com/",
    "https://simplyautonomous.ai/account",
    "https://test.simplyautonomous.ai/account/hosts/bind",
    "https://simplyautonomous.ai/account/hosts/bind?a=0123456789abcdefghijklmnopq",
    "https://test.simplyautonomous.ai/account/hosts/bind/" + "x" * 48,
]
M = c.ERROR_LEVEL_M

def code(text, version, mask):
    buff = e.Buffer()
    e.write_segment(buff, e.make_segment(text.encode("utf-8"), c.MODE_BYTE), None, e.version_range(version), False)
    capacity = c.SYMBOL_CAPACITY[version][M]
    e.write_terminator(buff, capacity, None, len(buff))
    if len(buff) % 8:
        buff.extend([0] * (8 - len(buff) % 8))
    e.write_pad_codewords(buff, version, capacity, len(buff))
    data = list(buff.toints())
    final = e.make_final_message(version, M, buff)
    width = e.calc_matrix_size(version)
    matrix = e.make_matrix(width, width)
    e.add_finder_patterns(matrix, width, width)
    e.add_alignment_patterns(matrix, width, width)
    e.add_codewords(matrix, final, version)
    _, matrix = e.find_and_apply_best_mask(matrix, width, width, mask)
    e.add_format_info(matrix, version, M, mask)
    return data, ["".join("1" if b & 1 else "0" for b in row) for row in matrix]

cases = []
for text in TEXTS:
    version = segno.make_qr(text, error="m", mode="byte", boost_error=False).version
    masks = []
    for mask in range(8):
        data, rows = code(text, version, mask)
        masks.append(rows)
    cases.append({"text": text, "version": version, "dataCodewords": data, "masks": masks})
json.dump({
    "description": "QR codes for src/cli/qr.ts's tests, built by segno " + segno.__version__ + "'s encoder steps (pypi.org/project/segno, BSD-3-Clause): for each text, byte mode, error correction level M, the smallest version, its data codewords, and the code at each of the 8 masks, row by row, 1 for a dark module, without the quiet zone. segno's own make_qr differs in one step: when the bit stream ends on a codeword boundary after the terminator (always, in byte mode) it adds a 0x00 codeword ahead of the pad codewords, where ISO/IEC 18004:2015 7.4.10 adds none; these codes follow the standard, and both decode to the same text. Made once by tests/fixtures/cloud/make-qr-codes.py, run with segno 1.6.6 in a venv (python3.14 -I make-qr-codes.py > qr-codes.json); never edited by hand.",
    "cases": cases,
}, sys.stdout, indent=2)
sys.stdout.write("\n")
