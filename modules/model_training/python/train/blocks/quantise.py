# The `quantise` block (docs/plans/archive/model-training-team.md R16, R26; its build notes "The blocks" and "What is copied
# from the Pico V3 tools"; Answered 46): a fused model's safetensors made the GGUF a run serves. Made from
# `gguf_convert.py` of the Pico V3 pipeline at its snapshot commit 41155a00, as the Pico V3 tools at their commit
# 5b885f55 carry it (vendor/pico-v2/v2pipeline/convert/, Apache-2.0): its `convert`'s two steps and their arguments —
# `convert_hf_to_gguf.py <src> --outfile <f16> --outtype f16`, then `llama-quantize <f16> <final> <quant>` — its
# output name `model-<quant>.gguf` (`gguf_filename`), and its deletion of the F16 intermediate (D-009), unchanged. What
# changes, as the build notes say:
#
# - the converter and the quantiser are the two `engineTool` arguments' paths (R26), which the daemon resolves and
#   checks against the engine's record, never a tree it finds; both must be of one engine's folder, whose
#   `engine.json` names the engine's id and commit for the result;
# - it records no sha256 of its own (the daemon's sealed outputs hold every file's, R5), and no candidate tree, config
#   or manifest: its source is the `fused/` folder of the `fuse` or the `parity` job it is given;
# - its D-053 repair is not run here: `fuse` and `parity` refuse a fuse whose untrained tensors moved (R16, Answered
#   91), so the folder it is given has passed that check;
# - it reads back the GGUF's `tokenizer.chat_template`, as UTF-8, and answers its sha256 (R16);
# - the quantisation is Q8_0, the one type a profile names today (R9; the Ministral base's), since its arguments name
#   no base; a base whose profile names another is the lead's call to make when it comes (Status mt6u).
#
# Both steps run in a child process, bounded, offline (the converter by this environment's interpreter with -E -s, its
# own folder first on its path, as its `conversion` package needs), their standard error's tail the refusal when one
# fails.
#
# What it answers: `chatTemplateSha256`, `quantisation`, and `engine` with its `id` and `commit` (Answered 46).
#
# Arguments: exactly one of `fused` (a `fuse` job's output) and `parity` (the `parity` job's); `convert` and
# `quantize`, the daemon's paths of the engine's two tools.

import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

from blocks import Refused
from blocks.parity import OFFLINE

BLOCK = "quantise"
QUANT = "Q8_0"
# Each step's bound: the F16 conversion of an 8B model took tens of minutes (the tool's words); 6 h, the manifest's
# bound for a block until probe P3 sets it.
STEP_TIMEOUT_S = 6 * 3600
TAIL = 20


def gguf_filename(quant: str) -> str:
    """Output name — must differ per quant so builds do not collide."""
    return f"model-{quant.lower()}.gguf"


def engine_of(convert, quantize):
    """The engine both tools are of: `<folder>/convert/convert_hf_to_gguf.py` and `<folder>/bin/llama-quantize`, its
    `engine.json` read for the id and the commit."""
    folder = Path(quantize).parent.parent
    if Path(convert).parent.parent != folder:
        raise Refused(f"{BLOCK}: the converter and the quantiser are not of one engine's folder")
    try:
        record = json.loads((folder / "engine.json").read_text(encoding="utf-8"))
        return {"id": record["id"], "commit": record["commit"]}
    except (OSError, ValueError, KeyError, TypeError):
        raise Refused(f"{BLOCK}: the engine's engine.json could not be read")


def step(command, what):
    try:
        # Bytes, not text: llama-quantize's log is not all UTF-8 (a byte 0xc4 the studio's first run met, 2026-11-29).
        done = subprocess.run(command, capture_output=True, env={**os.environ, **OFFLINE}, timeout=STEP_TIMEOUT_S,
                              check=False)
    except subprocess.TimeoutExpired:
        raise Refused(f"{BLOCK}: {what} did not finish within {STEP_TIMEOUT_S} s")
    if done.returncode != 0:
        tail = " | ".join(done.stderr.decode("utf-8", "replace").strip().splitlines()[-TAIL:])
        raise Refused(f"{BLOCK}: {what} exited {done.returncode}: {tail}")


def chat_template_of(path):
    """The GGUF's `tokenizer.chat_template`, as UTF-8 bytes, read by the `gguf` package of the environment's lock."""
    from gguf import GGUFReader

    field = GGUFReader(str(path)).fields.get("tokenizer.chat_template")
    if field is None:
        raise Refused(f"{BLOCK}: the GGUF it wrote holds no tokenizer.chat_template")
    return bytes(field.parts[field.data[0]])


def run(job):
    given = [name for name in ("fused", "parity") if name in job.arguments]
    if len(given) != 1:
        raise Refused(f"{BLOCK}: exactly one of fused and parity must be given")
    src = Path(job.arguments[given[0]]) / "fused"
    if not (src / "model.safetensors.index.json").is_file():
        raise Refused(f"{BLOCK}: the {given[0]} job left no fused/ model")
    convert, quantize = job.arguments.get("convert"), job.arguments.get("quantize")
    if not (isinstance(convert, str) and os.path.isfile(convert) and isinstance(quantize, str)
            and os.path.isfile(quantize)):
        raise Refused(f"{BLOCK}: the daemon gave no converter and quantiser")
    engine = engine_of(convert, quantize)
    out = Path(job.out)
    f16 = out / f"model-f16-{QUANT.lower()}.gguf"
    final = out / gguf_filename(QUANT)
    # Not -I: its -P would drop the converter's own folder from sys.path, where its `conversion` package is.
    step([sys.executable, "-E", "-s", "-B", convert, str(src), "--outfile", str(f16), "--outtype", "f16"], "the converter")
    try:
        step([quantize, str(f16), str(final), QUANT], "llama-quantize")
    finally:
        f16.unlink(missing_ok=True)  # D-009: recreatable from the fused model; never retained
    template = chat_template_of(final)
    return {"chatTemplateSha256": hashlib.sha256(template).hexdigest(), "quantisation": QUANT, "engine": engine}
