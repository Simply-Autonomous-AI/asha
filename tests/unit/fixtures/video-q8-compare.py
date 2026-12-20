"""P1 run14's tools on synthetic runs (docs/plans/archive/video-generation.md, the Q8 amendment of 2026-11-15):
evals/probes/video-generation-2026-11-15/tools/compare_q8.py, whole and by its pure functions, and the pure pieces of
evals/probes/video-generation-2026-11-14-prep/vace_extend.py's `weights=q8` (the manifest check and the GGUF shape
restore), each under the standard library's coverage recorder (tests/unit/fixtures/py-cover.py's `recording`).

``python3 -I -B video-q8-compare.py <repo> <work folder>`` — copies compare_q8.py and the video_generation pack's
review.py into ``<work>/tools`` (compare_q8.py loads the review beside it, as on the studio), writes run folders shaped
as run-clip.sh and vace_extend.py write them — a 5-frame source clip, two extend windows of 6 frames keeping 2, a
6-frame reference clip, 48 x 48 frames of a smooth texture — and runs the compare's ``main`` on scenarios, each a
change to run14's folder; prints one JSON object: each scenario's folder, the sha256 of its inputs (computed here, apart
from the compare), its printed summary and written result, or its refusal; then the pure functions' results; then
the coverage of compare_q8.py and of vace_extend.py's pure functions. Driven by tests/unit/video-q8-compare.test.ts;
numpy, Pillow and the standard library.
"""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import os
import shutil
import sys
import types

import numpy as np
from PIL import Image

SIZE = 48
SOURCE, FRAMES_PER_CALL, KEEP, CALLS = 5, 6, 2, 2
EXTENDED = SOURCE + CALLS * (FRAMES_PER_CALL - KEEP)
BF16_PEAK, Q8_PEAK = 334_748_178_528, 300_000_000_000
VACE_PURE = ("parse", "weights_files", "orig_shapes", "restore_shapes")


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def sha256_of(path):
    with open(path, "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()


def texture(n, seed):
    """n frames of a smooth colour texture drifting one pixel a frame (uint8, n x SIZE x SIZE x 3)."""
    rng = np.random.default_rng(seed)
    base = rng.uniform(40, 215, (SIZE // 4 + n, SIZE // 4, 3))
    big = np.kron(base, np.ones((4, 4, 1)))
    return np.stack([big[4 * i:4 * i + SIZE, :SIZE] for i in range(n)]).round().astype(np.uint8)


def record(weights, seed=1):
    return {"args": {"seed": seed, "clip": "t2v-a-frames.npy", "prompt": "a lighthouse", "refs": "a.png,b.png",
                     "ref_prompt": "circling", "tiling": 0, "trace": 1, "empty_cache": 1,
                     **({"weights": weights} if weights != "bf16" else {})},
            **({"weights": weights} if weights != "bf16" else {}),
            "settings": {"steps": 4, "frames_per_call": FRAMES_PER_CALL, "keep": KEEP, "height": SIZE, "width": SIZE},
            "load_s": 36.5 if weights == "bf16" else 41.0,
            "extend": [{"call": k, "seconds": (449.5 if weights == "bf16" else 610.0) + k} for k in range(CALLS)],
            "extended_frames": EXTENDED, "reference": {"seconds": 508.0 if weights == "bf16" else 690.0}}


def write_run(folder, name, rec, frames, reference, peak, exit_code=0):
    os.makedirs(folder)
    with open(os.path.join(folder, name + ".json"), "w") as fh:
        json.dump(rec, fh)
    np.save(os.path.join(folder, name + "-frames.npy"), frames)
    np.save(os.path.join(folder, name + "-reference-frames.npy"), reference)
    with open(os.path.join(folder, "clip.log"), "w") as fh:
        fh.write('{"phase": "done"}\nexit %d\n' % exit_code)
    with open(os.path.join(folder, "footprint.txt"), "w") as fh:
        fh.write("     2804.08 real        28.53 user       112.39 sys\n          6667059200  maximum resident set size\n"
                 "        %d  peak memory footprint\n" % peak)


def run_compare(compare, work, label, change):
    """One scenario: run13's folder as made, run14's as `change(new)` leaves `new` — its frames, reference frames,
    record, peak, exit code, `extra` files (name -> text) and `delete` (names removed after writing)."""
    root = os.path.join(work, label)
    source, windows, reference = texture(SOURCE, 1), texture(EXTENDED - SOURCE, 2), texture(FRAMES_PER_CALL, 3)
    frames = np.concatenate([source, windows])
    write_run(os.path.join(root, "ref"), "vace-ec2", record("bf16"), frames, reference, BF16_PEAK)
    new = {"frames": frames.copy(), "reference": reference.copy(), "record": record("q8"), "peak": Q8_PEAK,
           "exit": 0, "extra": {}, "delete": []}
    change(new)
    write_run(os.path.join(root, "new"), "vace-q8", new["record"], new["frames"], new["reference"], new["peak"],
              new["exit"])
    for name, text in new["extra"].items():
        with open(os.path.join(root, "new", name), "w") as fh:
            fh.write(text)
    for name in new["delete"]:
        os.remove(os.path.join(root, "new", name))
    Image.fromarray(source[0]).save(os.path.join(root, "poster.png"))
    out = os.path.join(root, "compare.json")
    argv = sys.argv
    sys.argv = ["compare_q8.py", f"ref={root}/ref", f"new={root}/new", f"poster={root}/poster.png", f"out={out}"]
    printed = io.StringIO()
    try:
        with contextlib.redirect_stdout(printed):
            compare.main()
    except SystemExit as exc:
        return {"refused": str(exc)}
    finally:
        sys.argv = argv
    with open(out) as fh:
        written = json.load(fh)
    inputs = {side: {part: sha256_of(os.path.join(root, side, name + part))
                     for part in (".json", "-frames.npy", "-reference-frames.npy")}
              for side, name in (("ref", "vace-ec2"), ("new", "vace-q8"))}
    return {"root": root, "inputs": inputs, "poster": sha256_of(os.path.join(root, "poster.png")),
            "printed": json.loads(printed.getvalue()), "written": written}


def brighten_window_2(new):
    a, b = SOURCE + (FRAMES_PER_CALL - KEEP), EXTENDED
    new["frames"][a:b] = np.clip(new["frames"][a:b].astype(np.int16) + 20, 0, 255).astype(np.uint8)


def blur_reference(new):
    ref = new["reference"].astype(np.float64)
    new["reference"] = ((ref + np.roll(ref, 1, 1) + np.roll(ref, -1, 1) + np.roll(ref, 1, 2) + np.roll(ref, -1, 2))
                        / 5).round().astype(np.uint8)


def scenarios():
    def tweak(**fields):
        return lambda new: new.update(fields)

    def other_seed(new):
        new["record"]["args"]["seed"] = 2
        new["record"]["settings"]["steps"] = 8

    def other_source(new):
        new["frames"][0, 0, 0, 0] ^= 1

    def other_window_1(new):
        new["frames"][SOURCE:SOURCE + FRAMES_PER_CALL - KEEP] = texture(FRAMES_PER_CALL - KEEP, 9)

    def fewer_frames(new):
        new["frames"] = new["frames"][:-1]

    def bf16_twice(new):
        new["record"] = record("bf16")

    return {
        "same": lambda new: None,
        "brighter-window-2": brighten_window_2,
        "blurred-reference": blur_reference,
        "other-window-1": other_window_1,
        "peak-not-lower": tweak(peak=BF16_PEAK),
        "lost-render": tweak(extra={"gpu-invalid.txt": "12: command buffer exited with error status\n"}),
        "cap-hit": tweak(extra={"footprint-cap.txt": "2026-11-15T20:00:00Z footprint 360000000000 B over the cap of "
                                                     "330 GiB: SIGTERM 4242\n"}, exit=143),
        "unreadable-sample": tweak(extra={"footprint-cap.txt": "2026-11-15T20:00:00Z footprint unreadable (1): gone\n"}),
        "other-seed": other_seed,
        "other-source": other_source,
        "fewer-frames": fewer_frames,
        "bf16-twice": bf16_twice,
        "missing-reference": tweak(delete=["vace-q8-reference-frames.npy"]),
    }


def refusal(fn):
    try:
        fn()
    except SystemExit as exc:
        return str(exc)
    return None


def run_main(module, args):
    argv = sys.argv
    sys.argv = ["compare_q8.py", *args]
    try:
        module.main()
    finally:
        sys.argv = argv


def pure_results(compare, vace, review, work):
    sharma = [((50, 2.6772, -79.7751), (50, 0, -82.7485)), ((50, 0, 0), (50, -1, 2)),
              ((50, 2.5, 0), (73, 25, -18)), ((60.2574, -34.0099, 36.2677), (60.4626, -34.1751, 39.4387)),
              ((50, 2.5, 0), (50, 0, -2.5)), ((2.0776, 0.0795, -1.135), (0.9033, -0.0636, -0.5514))]
    # Sharma, Wu and Dalal's pairs 8-14: the hue difference across 180 degrees, each way.
    hue_wrap = [((50, 2.49, -0.001), (50, -2.49, 0.0009)), ((50, 2.49, -0.001), (50, -2.49, 0.001)),
                ((50, 2.49, -0.001), (50, -2.49, 0.0011)), ((50, 2.49, -0.001), (50, -2.49, 0.0012)),
                ((50, -0.001, 2.49), (50, 0.0009, -2.49)), ((50, -0.001, 2.49), (50, 0.001, -2.49)),
                ((50, -0.001, 2.49), (50, 0.0011, -2.49))]
    unfinished = os.path.join(work, "unfinished")
    os.makedirs(unfinished)
    with open(os.path.join(unfinished, "clip.log"), "w") as fh:
        fh.write('{"phase": "loaded"}\n')
    with open(os.path.join(unfinished, "footprint.txt"), "w") as fh:
        fh.write("")
    valid = {"exit": 0, "gpuInvalid": False, "capHit": False, "footprintUnreadable": 0, "peakFootprint": 2,
             "valid": True}

    state = {"patch_embedding.weight": np.arange(24.0).reshape(6, 4), "q": np.arange(8.0), "x": np.zeros(3)}
    asked, dequantized = [], []

    def quantized(t):
        asked.append(list(t.shape))
        return t.size == 8

    rows = vace.restore_shapes(state, {"patch_embedding.weight": (6, 1, 2, 2), "q": (2, 1, 2, 2)}, quantized,
                               lambda t: (dequantized.append(t.tolist()), t * 10)[1])
    manifest = [{"entry": vace.VACE, "path": "high_noise_model/diffusion_pytorch_model.safetensors", "sha256": "h"},
                {"entry": vace.VACE, "path": "high_noise_model/config.json", "sha256": "c"},
                {"entry": vace.Q8, "path": vace.Q8_FILES[0][1], "sha256": "q1"},
                {"entry": vace.Q8, "path": vace.Q8_FILES[1][1], "sha256": "q2"},
                {"entry": vace.Q8, "path": "README.md", "sha256": "r"}]
    words = ["clip=c", "prompt=p", "seed=1", "refs=a", "ref_prompt=r"]
    return {
        "ciede2000": [round(compare.ciede2000(a, b), 4) for a, b in sharma],
        "ciede2000HueWrap": [round(compare.ciede2000(a, b), 4) for a, b in hue_wrap],
        "ciede2000Reversed": round(compare.ciede2000((50, -1, 2), (50, 0, 0)), 4),
        "windowBounds": compare.window_bounds(81, 81, 17, 5),
        "pairIdentical": compare.pair_measures(review, texture(4, 7), texture(4, 7)),
        "pairShapes": refusal(lambda: compare.pair_measures(review, texture(4, 7), texture(3, 7))),
        "parseDefaults": compare.parse(["ref=r", "new=n", "poster=p", "out=o"]),
        "parseBadWord": refusal(lambda: compare.parse(["ref=r", "colour=x"])),
        "parseTwice": refusal(lambda: compare.parse(["ref=r", "ref=s"])),
        "parseNoEquals": refusal(lambda: compare.parse(["ref"])),
        "usage": (refusal(lambda: run_main(compare, [])) or "").splitlines()[0],
        "parseMissing": refusal(lambda: compare.parse(["ref=r", "new=n", "out=o"])),
        "unfinishedState": compare.run_state(unfinished),
        "verdictRefInvalid": compare.verdict(compare.run_state(unfinished), valid, []),
        "origShapes": {k: list(v) for k, v in vace.orig_shapes({
            "comfy.gguf.orig_shape.patch_embedding.weight": [5120, 16, 1, 2, 2],
            "comfy.gguf.orig_shape.vace_patch_embedding.weight": [5120, 96, 1, 2, 2],
            "general.architecture": "wan"}).items()},
        "restoreRows": rows,
        "restoredShapes": {k: list(v.shape) for k, v in state.items()},
        "restoredValues": {k: v.ravel().tolist() for k, v in state.items()},
        "quantizedAsked": asked,
        "dequantizeCalls": dequantized,
        "restoreMissing": refusal(lambda: vace.restore_shapes({}, {"a": (1,)}, lambda t: False, None)),
        "restoreSize": refusal(lambda: vace.restore_shapes({"a": np.zeros(6)}, {"a": (4, 2)}, lambda t: False, None)),
        "weightsFilesBf16": vace.weights_files(manifest, "bf16"),
        "weightsFilesQ8": vace.weights_files(manifest, "q8"),
        "weightsFilesQ8Missing": refusal(lambda: vace.weights_files(manifest[:3], "q8")),
        "vaceParseBadWord": refusal(lambda: vace.parse([*words, "colour=x"])),
        "vaceParseNoEquals": refusal(lambda: vace.parse([*words, "trace"])),
        "vaceParseTwice": refusal(lambda: vace.parse([*words, "seed=2"])),
        "vaceParseMissing": refusal(lambda: vace.parse(words[1:])),
        "vaceParseRefs": refusal(lambda: vace.parse([*words[:3], "refs=a,b,c,d", "ref_prompt=r"])),
        "weightsRefused": refusal(lambda: vace.parse([*words, "weights=q4"])),
        "weightsQ8": vace.parse([*words, "weights=q8"])["weights"],
        "weightsDefault": vace.parse(words).get("weights"),
    }


def function_lines(path, names):
    """The source lines of the module-level functions `names` in `path`, by name: from its `def` to its last."""
    with open(path) as fh:
        module = compile(fh.read(), path, "exec")
    codes = {c.co_name: c for c in module.co_consts if isinstance(c, types.CodeType)}
    return {n: (codes[n].co_firstlineno, max(line for _, _, line in codes[n].co_lines() if line)) for n in names}


def main():
    repo, work = sys.argv[1], sys.argv[2]
    tools = os.path.join(work, "tools")
    os.makedirs(tools)
    shutil.copy(os.path.join(repo, "evals", "probes", "video-generation-2026-11-15", "tools", "compare_q8.py"), tools)
    shutil.copy(os.path.join(repo, "modules", "video_generation", "python", "video", "review.py"), tools)
    compare_path = os.path.join(tools, "compare_q8.py")
    vace_path = os.path.join(repo, "evals", "probes", "video-generation-2026-11-14-prep", "vace_extend.py")
    cover = load("py_cover", os.path.join(repo, "tests", "unit", "fixtures", "py-cover.py"))
    data = {compare_path: os.path.join(work, "compare.cover"), vace_path: os.path.join(work, "vace.cover")}
    with cover.recording(data):
        compare = load("compare_q8", compare_path)
        vace = load("vace_extend", vace_path)
        results = {label: run_compare(compare, work, label, change) for label, change in scenarios().items()}
        review = load("review", os.path.join(tools, "review.py"))
        pure = pure_results(compare, vace, review, work)
    vace_report = cover.report(data[vace_path], vace_path)
    spans = function_lines(vace_path, VACE_PURE)
    coverage = {
        "compare": cover.report(data[compare_path], compare_path),
        "scriptSha256": sha256_of(compare_path),
        "reviewSha256": sha256_of(os.path.join(tools, "review.py")),
        "vacePureMissingLines": {n: [line for line in vace_report["lines"]["missing"] if a <= line <= b]
                                 for n, (a, b) in spans.items()},
        "vacePureMissingBranches": {n: [arc for arc in vace_report["branches"]["missing"]
                                        if a <= int(arc.split("->")[0]) <= b] for n, (a, b) in spans.items()},
    }
    print(json.dumps({"results": results, "pure": pure, "coverage": coverage}))


if __name__ == "__main__":
    main()
