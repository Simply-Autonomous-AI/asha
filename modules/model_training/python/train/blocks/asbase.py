# A fused Qwen3 model written as the base is published (docs/plans/archive/model-training-team.md R11, R16; its build notes
# "What is copied from the Pico V3 tools", `fuse`). Made after `repair_fused.py` of the Pico V3 pipeline at its snapshot
# commit 41155a00, as the Pico V3 tools at their commit 5b885f55 carry it (vendor/pico-v2/v2pipeline/convert/,
# Apache-2.0), whose rule is that a LoRA over the attention and MLP projections touches nothing else, so the base's
# copies are exactly right for the fused model. Its two repairs are of Qwen3.5 (norms saved as `1 + w`, and the
# multi-token-prediction head and vision tower dropped); a Qwen3 base has neither part, and a norm the fuse moved is
# refused by the identity check (blocks/fusecheck.py) before this runs, so neither is copied. What is taken from it:
#
# - the fused shards, which hold every tensor and only the base's names (the identity check), copied as they are and
#   verified by sha256, with the fuse's index when it wrote one;
# - the base's own `config.json`, tokenizer and generation files, never the copies mlx-lm's save writes again;
# - the chat template: the base's `chat_template.jinja`, or, as the Qwen3 base ships none, its `tokenizer_config.json`
#   `chat_template` written as UTF-8, the bytes the GGUF converter embeds and the profile's `chatTemplateSha256`
#   (read 2026-12-01 at the base's pinned revision: 87a2728c…).

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

from blocks import Refused
from blocks.fusecheck import INDEX, weight_map

#: The base's files a fuse does not change, carried from its folder.
CARRY = ("config.json", "tokenizer.json", "tokenizer_config.json", "vocab.json", "merges.txt",
         "generation_config.json", "special_tokens_map.json", "added_tokens.json")
TEMPLATE = "chat_template.jinja"
# Files are hashed in pieces of this many bytes.
CHUNK = 1 << 20


def file_sha(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for piece in iter(lambda: f.read(CHUNK), b""):
            h.update(piece)
    return h.hexdigest()


def template_of(base: Path) -> str:
    """The base's chat template: its chat_template.jinja, or its tokenizer_config.json's `chat_template`."""
    jinja = base / TEMPLATE
    if jinja.is_file():
        return jinja.read_text(encoding="utf-8")
    try:
        config = json.loads((base / "tokenizer_config.json").read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise Refused(f"fuse: the base has no {TEMPLATE}, and its tokenizer_config.json could not be read: {error}")
    template = config.get("chat_template") if isinstance(config, dict) else None
    if not isinstance(template, str):
        raise Refused(f"fuse: the base has no {TEMPLATE} and its tokenizer_config.json no chat_template")
    return template


def as_base(src: Path, out: Path, base: Path) -> int:
    """`src`, a fuse's output, written to `out`, which must not exist, as the base is published; the count of its
    tensors."""
    if out.exists():
        raise Refused(f"fuse: {out} exists; refusing to write over it")
    template = template_of(base)
    names = weight_map(src)
    out.mkdir(parents=True)
    for shard in sorted(set(names.values())):
        shutil.copyfile(src / shard, out / shard)
        if file_sha(src / shard) != file_sha(out / shard):
            raise Refused(f"fuse: {shard} changed bytes in its copy")
    if (src / INDEX).is_file():
        shutil.copyfile(src / INDEX, out / INDEX)
    for name in CARRY:
        if (base / name).is_file():
            shutil.copyfile(base / name, out / name)
    (out / TEMPLATE).write_bytes(template.encode("utf-8"))
    return len(names)
