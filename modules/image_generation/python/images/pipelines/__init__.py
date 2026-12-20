"""The pipeline registry (docs/plans/archive/image-generation.md R10): every rung of the two ladders, one module each, in the
ladder's rank order, rank 1 first.

Each module exposes `PIPELINE` (its id, the `pipeline` argument's value), `COMMAND` (`"generate"` or `"edit"`),
`MODEL_IDS` (the catalogue entries it loads), `STEPS`, `GUIDANCE` (its guidance settings), `load(dirs)` and
`generate(pipe, prompt, aspect, seed)` or `edit(pipe, image, instruction, seed)`. `hidream-o1` is a rung of both
ladders, so the registry is per command. Nothing here imports torch: a module imports what it needs when it loads.
"""

from __future__ import annotations

from types import ModuleType

from . import (
    chroma1_hd,
    firered_image_edit_1_1,
    flux_2_klein_4b,
    hidream_i1_fast,
    hidream_i1_full,
    hidream_o1_edit,
    hidream_o1_generate,
    joyai_image_edit,
    longcat_image_edit,
    omnigen_v1,
    qwen_image_2512,
    qwen_image_edit_2511,
    qwen_image_edit_2511_lightning,
    z_image,
    z_image_turbo,
)

#: Each command's rungs in the ladder's order, as module.json's `ladder.rungs` lists them.
LADDERS: dict[str, tuple[ModuleType, ...]] = {
    "generate": (flux_2_klein_4b, z_image_turbo, hidream_i1_fast, z_image, chroma1_hd, qwen_image_2512,
                 hidream_o1_generate, hidream_i1_full),
    "edit": (omnigen_v1, longcat_image_edit, hidream_o1_edit, joyai_image_edit, firered_image_edit_1_1,
             qwen_image_edit_2511_lightning, qwen_image_edit_2511),
}

#: command -> pipeline id -> its module.
REGISTRY: dict[str, dict[str, ModuleType]] = {
    command: {m.PIPELINE: m for m in rungs} for command, rungs in LADDERS.items()
}

#: Every catalogue entry's revision (modules/image_generation/catalogue/<id>.json), recorded in each image's record: the
#: catalogue is outside the server's sandbox read set, so the server carries the table; the pack test pins it to the
#: entries.
REVISIONS: dict[str, str] = {
    "birefnet": "e2bf8e4460fc8fa32bba5ea4d94b3233d367b0e4",
    "chroma1-hd": "0e0c60ece1e82b17cb7f77342d765ba5024c40c0",
    "firered-image-edit-1-1": "3bc3f2a12722fd9883eb6357500de191d56baaf5",
    "flux-2-klein-4b": "e7b7dc27f91deacad38e78976d1f2b499d76a294",
    "hidream-i1-fast": "4856a5d8cd6fbd194780ed9f289bdf696d3afc10",
    "hidream-i1-fast-text-encoders": "4856a5d8cd6fbd194780ed9f289bdf696d3afc10",
    "hidream-i1-full": "8ccbbfb270ccdae26d6bb0081df67dc81e4033bf",
    "hidream-i1-full-scheduler": "8ccbbfb270ccdae26d6bb0081df67dc81e4033bf",
    "hidream-o1-image": "0b0901d99f200389e138c61946af1185f5f49a13",
    "joyai-image-edit": "4b41fb25d961f37668750178ccbb380da326201c",
    "llama-3.1-8b-instruct": "4699cc75b550f9c6f3173fb80f4703b62d946aa5",
    "longcat-image-edit": "7b54ef423aa7854be7861600024be5c56ab7875a",
    "longcat-image-edit-scheduler": "7b54ef423aa7854be7861600024be5c56ab7875a",
    "omnigen-v1": "016e2f61d12a98303f6bbdf122687694d7984268",
    "qwen-image-2512": "25468b98e3276ca6700de15c6628e51b7de54a26",
    "qwen-image-edit-2511": "6f3ccc0b56e431dc6a0c2b2039706d7d26f22cb9",
    "qwen-image-edit-2511-common": "6f3ccc0b56e431dc6a0c2b2039706d7d26f22cb9",
    "qwen-image-edit-2511-lightning": "d74eba145674fd7e31b949324e148e21e7118abd",
    "qwen-image-edit-2511-text-encoder": "6f3ccc0b56e431dc6a0c2b2039706d7d26f22cb9",
    "z-image": "04cc4abb7c5069926f75c9bfde9ef43d49423021",
    "z-image-turbo": "f332072aa78be7aecdf3ee76d5c247082da564a6",
    "z-image-turbo-text-encoder": "f332072aa78be7aecdf3ee76d5c247082da564a6",
    "z-image-turbo-vae": "f332072aa78be7aecdf3ee76d5c247082da564a6",
}

#: Catalogue entries no rung loads, which the daemon downloads and passes all the same (src/daemon/modules/ladder.ts
#: rungDownloads: an entry no rung names is always wanted): BiRefNet, the background remover of P2's method (c)
#: (docs/plans/archive/film-crew.md R24a (c); its code vendored under vendor/birefnet), which the film-crew probe loads and the
#: server never does.
UNLADDERED: tuple[str, ...] = ("birefnet",)

#: Every catalogue entry: the `--model` ids the daemon may pass, those a rung loads and the unladdered.
MODEL_IDS: tuple[str, ...] = tuple(sorted({i for rungs in LADDERS.values() for m in rungs for i in m.MODEL_IDS}
                                          | set(UNLADDERED)))
