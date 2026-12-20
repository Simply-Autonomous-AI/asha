"""engine.run over the video_generation pack's six commands, every model faked (docs/plans/archive/video-generation.md R4,
R5, R13–R15, R21, R30, R33; A3, A4, A9, A20, A21, A22).

``python3 -I -B video-generation-engine.py <the video folder> <work folder>`` — imports ``engine`` (and through it
``encode``, ``review``, ``rife``, ``svi`` and ``vace``) from the video folder, with ``av`` replaced by
tests/unit/fixtures/fake_av.py (lossless frames, the encode's options recorded) and torch never imported:

- the three model sets' loaders return a ``Loaded`` holding a fake pipeline, which records each call's arguments,
  calls ``callback_on_step_end`` once a step, calls its own ``prepare_latents`` as diffusers' I2V pipeline does (so
  svi.py's replacement is exercised), and returns float frames — a moving gradient, 32 x 32 for a square, or what a
  scenario sets (NaN, infinity, one colour, a Metal error line written to file descriptor 2) — and a RIFE ``between``
  that blends linearly;
- svi.py's torch pieces (the anchor encoder, the decoder, the ops) are numpy ones; ``engine.generator`` returns
  ``["gen", seed]``; the shapes are 32 px (``engine.ASPECTS`` scaled down, so a clip is a few megabytes).

Then runs a script of calls, each in its own call folder ``<work>/<n>`` (the daemon's shape: inputs under
``in/channel/``, the write path ``out/channel``), through one ``engine.Current`` holding a folder for every catalogue
entry, and prints one JSON object: for each call, the line or the refusal (or `gpu_result_invalid` and what was found),
the files in ``out``, the record, the pipeline calls, the step lines, the encodes and the loads; then the pure
functions' results. Driven by tests/unit/video-generation-engine.test.ts; numpy, Pillow and the standard library.
"""

from __future__ import annotations

import io
import json
import os
import random
import shutil
import sys
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fake_av  # noqa: E402

sys.modules["av"] = fake_av

calls: list[dict[str, Any]] = []
#: Every set_adapters a fake expert was given, in order: [slot, names, weights].
adapter_log: list[Any] = []
loads: list[str] = []
caches = [0]
SCENARIO: dict[str, Any] = {"mode": "good"}


class Lat(np.ndarray):
    """A latent with torch's `detach`, so svi.chain's motion latent is a numpy array here."""

    def detach(self) -> "Lat":
        return self


def frames_for(n: int, height: int, width: int, k: int) -> Any:
    """A moving gradient: frame t is a ramp shifted by t, segment k a little brighter — never one colour."""
    y, x = np.mgrid[0:height, 0:width]
    out = np.empty((n, height, width, 3))
    for t in range(n):
        base = ((x + y + t) % 32) / 40.0 + 0.1 + 0.01 * k
        out[t] = np.stack([base, base * 0.9, base * 0.8], axis=-1)
    return out


def damaged(frames: Any) -> Any:
    mode = SCENARIO["mode"]
    if mode == "nan":
        frames[3, 2, 1, 0] = np.nan
    elif mode == "inf":
        frames[0, 0, 0, 2] = np.inf
        frames[5, 0, 0, 2] = -np.inf
    elif mode == "flat":
        frames[:] = 124 / 255
    elif mode == "flat-but-one":
        frames[:] = 124 / 255
        frames[40, 7, 9, 1] = 200 / 255
    elif mode == "metal":
        os.write(2, b"Execution of the command buffer was aborted due to an error during execution. "
                    b"(00000000a:kIOGPUCommandBufferCallbackErrorInnocentVictim)\n"
                    b"command buffer exited with error status.\n")
    return frames


class Adapters:
    def __init__(self, slot: str) -> None:
        self.slot = slot

    def set_adapters(self, names: list[str], weights: list[float]) -> None:
        adapter_log.append([self.slot, names, weights])


class FakePipe:
    def __init__(self, name: str) -> None:
        self.name = name
        self.transformer = Adapters("transformer")
        self.transformer_2 = Adapters("transformer_2")
        self.segment = 0

    def prepare_latents(self, image: Any, batch_size: int, num_channels_latents: int, height: int, width: int,
                        num_frames: int, dtype: Any, device: Any, generator: Any, latents: Any,
                        last_image: Any) -> Any:
        t = (num_frames - 1) // 4 + 1
        noise = np.zeros((batch_size, 16, t, height // 8, width // 8))
        condition = np.full((batch_size, 20, t, height // 8, width // 8), 7.0)
        return noise, condition

    def __call__(self, **kwargs: Any) -> Any:
        call: dict[str, Any] = {"pipe": self.name}
        for key, value in kwargs.items():
            if key == "callback_on_step_end":
                call[key] = value is not None
            elif key == "image":
                call[key] = f"{value.width}x{value.height}"
            elif key in ("video", "mask", "reference_images"):
                call[key] = [described(v) for v in value]
            else:
                call[key] = value
        n, h, w = kwargs["num_frames"], kwargs["height"], kwargs["width"]
        if self.name == "i2v" and kwargs.get("output_type") == "latent":
            _, condition = self.prepare_latents(kwargs["image"], 1, 16, h, w, n, None, None, None, None, None)
            call["condition"] = summary(condition)
        calls.append(call)
        for i in range(kwargs["num_inference_steps"]):
            if kwargs.get("callback_on_step_end") is not None:
                kwargs["callback_on_step_end"](self, i, 1000 - i, {})
        k = self.segment
        self.segment += 1
        if kwargs.get("output_type") == "latent":
            lat = np.full((1, 16, (n - 1) // 4 + 1, h // 8, w // 8), float(k + 1)).view(Lat)
            return type("Out", (), {"frames": lat})()
        frames = damaged(frames_for(n, h, w, k))
        if "video" in kwargs:
            # The window's last KEEP frames as the next window's tail reads them (engine.to_uint8, then each frame's
            # first pixel), so a test can see window k+1 keep window k's end.
            call["tailOut"] = [f"RGB {w}x{h} {tuple(int(v) for v in f[0, 0])}" for f in engine.to_uint8(frames[-17:])]
        return type("Out", (), {"frames": [frames]})()


def summary(condition: Any) -> dict[str, Any]:
    """What the replaced prepare_latents returned: the mask channels' value, and each latent frame's condition value."""
    return {"shape": list(condition.shape), "mask": float(condition[0, :4].mean()),
            "frames": [round(float(condition[0, 4:, f].mean()), 3) for f in range(condition.shape[2])]}


def described(image: Any) -> str:
    return f"{image.mode} {image.width}x{image.height} {image.getpixel((0, 0))}"


def between(a: Any, b: Any, t: float) -> Any:
    """RIFE's stand-in: a linear blend; a scenario makes it write Metal's lost-render line, or return one colour."""
    if SCENARIO["mode"] == "rife-metal":
        os.write(2, b"command buffer exited with error status.\n")
    if SCENARIO["mode"] == "rife-flat":
        return np.full_like(a, 124)
    return np.round(a * (1 - t) + b * t).astype(np.uint8)


def loader(name: str) -> Any:
    def load(dirs: dict[str, Path], scratch: Path) -> Any:
        loads.append(name)
        return engine.Loaded(name, FakePipe(name), between)

    return load


def muxed(container: Any, stream: Any, frames: list[Any]) -> None:
    """`frames` (the stand-in's VideoFrame or AudioFrame) encoded to `stream`, every packet muxed and the encoder
    flushed: a file the stand-in writes by hand holds what is muxed and nothing else (fake_av's docstring)."""
    for frame in [*frames, None]:
        for packet in stream.encode(frame):
            container.mux(packet)


def dropped_most(film: Any) -> dict[str, int]:
    """Over 20,000 seeded random lists of 2 to 48 reels of 1 to 2,700 frames at 1,600 samples a frame, the most
    samples of a reel's own sound its dropped last packet holds, and the most of those inside its picture (film.py's
    text: at most 960, and at most 511; the delta short unit-test review of cb6ee7bf..28618774, R1-SEM-003)."""
    rng = random.Random(20261117)
    own = inside = drops = 0
    for _ in range(20_000):
        frames = [rng.randint(1, 2700) for _ in range(rng.randint(2, 48))]
        start = 0
        for n, slot in zip(frames, film.sound_slots(frames, 1600, 1024)):
            if slot["keep"] < slot["packets"]:
                drops += 1
                kept = slot["keep"] * 1024
                own = max(own, n * 1600 - kept)
                # Its own sample i plays at slot["at"] + i; its picture ends at start + n x 1,600.
                inside = max(inside, min(n * 1600, start + n * 1600 - slot["at"]) - kept)
            start += n * 1600
    return {"own": own, "inside": inside, "drops": drops}


def film_script(call: Any, root: Path, encode: Any, engine: Any, review_module: Any) -> dict[str, Any]:
    """concat and review on a merge (docs/plans/archive/film-crew.md R21, R22), after the clip team's calls so their order
    stands. The picture items are flat colours that change with the frame — item k's frame t is (10 + 60k, 2t,
    200 - 2t) — so every output frame says which frames made it; a sounded item's sound is one level, left k/4 and
    right -k/4, so every output sample does too. The review's items are textured (the floors refuse a flat picture).
    Returns `concat` (each call's line, files, record, encodes, layout, every frame's colour, the poster's and chosen
    samples), `concatRefused`, `merge` (the reviews of four cuts) and `filmPure` (film.py's and encode.py's pieces)."""
    import film

    def flat(k: int, n: int, size: tuple[int, int] = (32, 32)) -> Any:
        t = np.arange(n)
        frames = np.zeros((n, size[1], size[0], 3), np.uint8)
        frames[..., 0] = 10 + 60 * k
        frames[..., 1] = (2 * t)[:, None, None]
        frames[..., 2] = (200 - 2 * t)[:, None, None]
        return frames

    def level(k: int, n: int) -> Any:
        return np.tile(np.array([[k / 4, -k / 4]], np.float32), (n * encode.SAMPLES_A_FRAME, 1))

    def written(name: str, frames: Any, sound: Any = None) -> Path:
        path = root / name
        encode.write_film(path, iter(frames), len(frames), (frames.shape[2], frames.shape[1]), {"command": "test"},
                          sound)
        return path

    a, b, c = written("a.mp4", flat(0, 30)), written("b.mp4", flat(1, 40)), written("c.mp4", flat(2, 26))
    sa, sb, sc = (written("sa.mp4", flat(0, 30), level(1, 30)), written("sb.mp4", flat(1, 40), level(2, 40)),
                  written("sc.mp4", flat(2, 26), level(3, 26)))
    wide = written("wide.mp4", flat(1, 30, (48, 32)))
    slow = root / "slow16.mp4"
    encode.write_video(slow, flat(1, 30), 16, {"command": "test"})
    short = written("short.mp4", flat(1, 20))
    # A sounded item whose sound is not R21's: 44,100 Hz, written by the stand-in directly.
    other_rate = root / "sound441.mp4"
    with fake_av.open(str(other_rate), "w", options={}) as container:
        stream = container.add_stream("libx264", rate=encode.Fraction(30, 1))
        stream.width, stream.height, stream.pix_fmt = 32, 32, "yuv420p"
        muxed(container, stream, [fake_av.VideoFrame.from_ndarray(frame, format="rgb24") for frame in flat(1, 30)])
        sound = container.add_stream("aac", rate=44100)
        sound.layout = "stereo"
        muxed(container, sound, [fake_av.AudioFrame.from_ndarray(np.zeros((2, 44100), np.float32), format="fltp",
                                                                 layout="stereo")])
    fake_av.ENCODES.pop()

    def filmed(result: dict[str, Any], samples: list[int] | None = None) -> dict[str, Any]:
        out: dict[str, Any] = {k: result.get(k) for k in ("line", "refused", "out", "record", "encodes", "scratch",
                                                          "stderr")}
        if "path" not in result:
            return out
        video = Path(result["path"])
        frames, rate = encode.read_video(video)
        out["rate"], out["layout"] = rate, result["video"]["layout"]
        out["pixels"] = [[int(v) for v in f[0, 0]] for f in frames]
        out["uniform"] = bool(all((f == f[0, 0]).all() for f in frames))
        with Image.open(video.with_name(video.stem + "-poster.png")) as im:
            out["poster"] = [list(im.size), list(im.convert("RGB").getpixel((5, 5)))]
        with Image.open(video.with_name(video.stem + "-sheet.jpg")) as im:
            out["sheet"] = [im.format, list(im.size)]
        out["sha256"] = __import__("hashlib").sha256(video.read_bytes()).hexdigest()
        out["bytes"] = video.stat().st_size
        heard = encode.read_sound(video)
        out["sound"] = None if heard is None else {
            "samples": len(heard), "at": {str(i): [round(float(v), 6) for v in heard[i]] for i in samples or []},
            "mirrored": bool((heard[:, 0] == -heard[:, 1]).all())}
        return out

    three = {"a.mp4": a, "b.mp4": b, "c.mp4": c}
    sounded = {"sa.mp4": sa, "sb.mp4": sb, "sc.mp4": sc}
    base = {"pipeline": "cpu", "name": "e1"}
    concat: dict[str, Any] = {
        "one": filmed(call("concat", {**base, "items": ["in:b.mp4"], "transitions": "cut"}, inputs=three)),
        "three": filmed(call("concat", {**base, "items": ["in:a.mp4", "in:b.mp4", "in:c.mp4"],
                                        "transitions": "cut,dissolve,fade"}, inputs=three)),
        # The first transition is ignored whatever it is; the same file named twice is given at each place.
        "twice": filmed(call("concat", {**base, "items": ["in:a.mp4", "in:a.mp4"], "transitions": "fade,continuous"},
                             inputs=three)),
        "sounded": filmed(call("concat", {**base, "items": ["in:sa.mp4", "in:sb.mp4", "in:sc.mp4"],
                                          "transitions": "cut,dissolve,fade"}, inputs=sounded),
                          [0, 28799, 28800, 38400, 47999, 48000, 73599, 73600, 83200, 92799, 92800, 131199, 131200,
                           140800, 150399, 150400, 172799]),
        # A reel's end and the next reel's start (R19): a dissolve or a fade there is a fade out, and a fade in.
        "reelEnd": filmed(call("concat", {**base, "items": ["in:sa.mp4", "in:sb.mp4"], "transitions": "cut,cut",
                                          "close": "fade"}, inputs=sounded),
                          [47999, 48000, 92799, 92800, 102400, 111999, 112000, 131199]),
        "reelStart": filmed(call("concat", {**base, "items": ["in:sc.mp4"], "transitions": "cut", "open": "fade"},
                                 inputs=sounded), [0, 19199, 19200, 28800, 38399, 38400, 60799]),
    }
    fake_av.PAD[0] = 20_000_001
    try:
        oversize = filmed(call("concat", {**base, "items": ["in:b.mp4"], "transitions": "cut"}, inputs=three))
    finally:
        fake_av.PAD[0] = 0
    everything = {**three, **sounded, "wide.mp4": wide, "slow16.mp4": slow, "short.mp4": short,
                  "sound441.mp4": other_rate}
    (root / "text.mp4").write_text("not a video", encoding="utf-8")
    everything["text.mp4"] = root / "text.mp4"

    def refused(items: list[str], transitions: str, **more: Any) -> list[Any]:
        result = call("concat", {**base, "items": [f"in:{i}" for i in items], "transitions": transitions, **more},
                      inputs=everything)
        return [result.get("refused", result.get("line")), result.get("out"), result.get("scratch")]

    concat_refused = {
        "size": refused(["a.mp4", "wide.mp4"], "cut,cut"),
        "rate": refused(["a.mp4", "slow16.mp4"], "cut,cut"),
        "silentAmongSounded": refused(["sa.mp4", "b.mp4"], "cut,cut"),
        "soundedAmongSilent": refused(["a.mp4", "sb.mp4"], "cut,cut"),
        "soundRate": refused(["sa.mp4", "sound441.mp4"], "cut,cut"),
        "fewerTransitions": refused(["a.mp4", "b.mp4"], "cut"),
        "moreTransitions": refused(["a.mp4"], "cut,cut"),
        "transitionWord": refused(["a.mp4", "b.mp4"], "cut,wipe"),
        "open": refused(["a.mp4"], "cut", open="dissolve"),
        "close": refused(["a.mp4"], "cut", close="continuous"),
        "unreadable": refused(["a.mp4", "text.mp4"], "cut,cut"),
        "missing": refused(["a.mp4", "gone.mp4"], "cut,cut"),
        "tooShort": refused(["a.mp4", "short.mp4", "c.mp4"], "cut,dissolve,dissolve"),
        "justFits": refused(["a.mp4", "c.mp4", "b.mp4"], "cut,dissolve,dissolve"),
        "noItems": refused([], "cut"),
        "twentyFive": refused(["a.mp4"] * 25, ",".join(["cut"] * 25)),
        "oversize": [oversize.get("refused"), oversize.get("out"), oversize.get("scratch")],
        "rung": refused(["a.mp4"], "cut", pipeline="wan-2-2-t2v-4step"),
    }
    try:
        engine.run("concat", {**base, "items": str(a), "transitions": "cut", "out": str(root / "direct")},
                   engine.Current({}), None)
        concat_refused["notAList"] = "ran"
    except engine.Refused as e:
        concat_refused["notAList"] = str(e)
    # A film's cut is not a clip: cut and extend refuse it (its sound and its transitions are not theirs to keep).
    e1 = Path(call("concat", {**base, "items": ["in:a.mp4", "in:b.mp4"], "transitions": "cut,cut"},
                   inputs=three)["path"])
    not_a_clip = [call("cut", {"video": "in:e1.mp4", "keep": 1, "name": "x1", "pipeline": "cpu"},
                       inputs={"e1.mp4": e1}).get("refused"),
                  call("extend", {"video": "in:e1.mp4", "mode": "extend", "prompt": "on", "seconds": 5, "seed": 1,
                                  "name": "x2", "pipeline": "svi"}, inputs={"e1.mp4": e1}).get("refused")]

    # review on a merge (R22): textured items, the second tinted hard, joined continuous, cut, dissolved and faded.
    def textured(n: int, k: int, tint: tuple[float, float, float] = (1.0, 0.9, 0.8)) -> Any:
        y, x = np.mgrid[0:32, 0:48]
        out = np.empty((n, 32, 48, 3))
        for t in range(n):
            ramp = ((x + y + t) % 32) / 40.0 + 0.1 + 0.01 * k
            out[t] = np.stack([ramp * tint[0], ramp * tint[1], ramp * tint[2]], axis=-1)
        return engine.to_uint8(out)

    x1, y1, x2 = (written("x1.mp4", textured(40, 0)), written("y1.mp4", textured(50, 1, (0.4, 1.0, 1.0))),
                  written("x2.mp4", textured(45, 2)))
    cuts = {"x1.mp4": x1, "y1.mp4": y1, "x2.mp4": x2}
    merge: dict[str, Any] = {}
    for label, transitions in (("continuous", "cut,continuous,continuous"), ("cut", "cut,cut,cut"),
                               ("soft", "cut,dissolve,fade")):
        cut = call("concat", {**base, "items": ["in:x1.mp4", "in:y1.mp4", "in:x2.mp4"], "transitions": transitions},
                   inputs=cuts)
        reviewed = call("review", {"video": "in:e1.mp4", "name": "e1r", "pipeline": "cpu"},
                        inputs={"e1.mp4": Path(cut["path"])})
        report = reviewed.get("review") or {}
        merge[label] = {"line": reviewed.get("line"), "refused": reviewed.get("refused"), "out": reviewed.get("out"),
                        "layout": cut["video"]["layout"],
                        **{k: report.get(k) for k in ("segments", "segmentFrames", "fps", "outputFps", "seams", "keep",
                                                      "reasons", "probes", "compares", "regions", "stills")},
                        "perSegment": [p["n"] for p in report.get("perSegment", [])],
                        "tiles": reviewed.get("tileImages")}
    # A cut of one item — a scene of one shot, a reel of one scene (film-crew step 7): one probe, its own middle, as a
    # cut of three takes one an item, and no tile; never a clip's early, middle and late three.
    single = call("concat", {**base, "items": ["in:x1.mp4"], "transitions": "cut"}, inputs=cuts)
    single_review = call("review", {"video": "in:e1.mp4", "name": "e1s", "pipeline": "cpu"},
                         inputs={"e1.mp4": Path(single["path"])})
    merge["single"] = {"line": single_review.get("line"), "out": single_review.get("out"),
                       **{k: (single_review.get("review") or {}).get(k) for k in ("segments", "probes", "compares")}}
    # The same cut reviewed as one piece (`segments` 0): a clip's review, no seam and no tile.
    whole = call("review", {"video": "in:e1.mp4", "name": "e1w", "pipeline": "cpu", "segments": 0},
                 inputs={"e1.mp4": Path(cut["path"])})
    merge["whole"] = {"line": whole.get("line"), "segments": (whole.get("review") or {}).get("segments"),
                      "seams": (whole.get("review") or {}).get("seams"),
                      "compares": (whole.get("review") or {}).get("compares")}
    # Each segment's floors' measures, and a cut's seams against another count of segments.
    merge["floors"] = {label: [[p["sharpness"] >= 20.0, p["lumaStd"] >= 3.0, p["clipped"] <= 0.06]
                               for p in ((call("review", {"video": "in:e1.mp4", "name": "e1f", "pipeline": "cpu"},
                                                inputs={"e1.mp4": Path(cut["path"])}).get("review") or {})
                                         .get("perSegment", []))] for label in ("soft",)}
    try:
        review_module.measure(textured(20, 0), None, [(0, 10), (10, 20)],
                              {"transitions": [], "own": [(0, 10), (10, 20)]})
        merge["seamCount"] = "measured"
    except ValueError as e:
        merge["seamCount"] = str(e)
    try:
        review_module.measure(textured(20, 0), None, [(0, 10), (10, 20)],
                              {"transitions": ["cut"], "own": [(0, 10), (9, 20)]})
        merge["ownOutside"] = "measured"
    except ValueError as e:
        merge["ownOutside"] = str(e)
    # An item whose header says one frame more than it decodes is refused by name, nothing written: the stand-in's
    # header is given a `claims` its frames do not keep.
    lying = root / "lying.mp4"
    head, _, rest = a.read_bytes().partition(b"\n")
    lying.write_bytes(json.dumps({**json.loads(head), "claims": 31}).encode() + b"\n" + rest)
    miscounted = call("concat", {**base, "items": ["in:lying.mp4"], "transitions": "cut"},
                      inputs={"lying.mp4": lying})
    concat_refused["miscounted"] = [miscounted.get("refused"), miscounted.get("out"), miscounted.get("scratch")]

    def raised(run: Any) -> str:
        try:
            run()
        except ValueError as e:
            return str(e)
        return "no error"

    plan = film.plan([30, 40, 26], ["cut", "dissolve", "fade"], "fade", "fade")
    quiet = np.zeros((1600 * 12, 2), np.float32)
    film_pure = {
        "plan": plan,
        "planOne": film.plan([5], ["fade"], "cut", "cut"),
        "transitions": [film.parse_transitions("cut,continuous,dissolve,fade", 4),
                        raised(lambda: film.parse_transitions("cut,wipe", 2)),
                        raised(lambda: film.parse_transitions("cut", 2)),
                        raised(lambda: film.parse_transitions("", 1))],
        "short": [raised(lambda: film.plan([12, 30], ["cut", "dissolve"], "cut", "cut")),
                  raised(lambda: film.plan([30, 24], ["cut", "dissolve"], "cut", "fade")),
                  raised(lambda: film.plan([11], ["cut"], "fade", "cut")),
                  film.plan([13, 25], ["cut", "dissolve"], "cut", "fade")["frames"]],
        "ends": [raised(lambda: film.plan([30], ["cut"], "dissolve", "cut")),
                 raised(lambda: film.plan([30], ["cut"], "cut", "wipe"))],
        # An item that decodes fewer frames than its header says, and one that decodes more, are refused by name.
        "miscounted": [raised(lambda: list(film.render([iter(flat(0, 29))], [30], ["cut"], "cut", "cut"))),
                       raised(lambda: list(film.render([iter(flat(0, 30)), iter(flat(1, 31))], [30, 30],
                                                       ["cut", "cut"], "cut", "cut")))],
        "weights": {"blend": [int(v) for v in film.blend(np.array([0, 13, 255], np.uint8),
                                                         np.array([13, 0, 0], np.uint8), 0)],
                    "blendLast": [int(v) for v in film.blend(np.array([0, 13, 255], np.uint8),
                                                             np.array([13, 0, 0], np.uint8), 11)],
                    "faded": [[int(v) for v in film.faded(np.array([2, 6, 255], np.uint8), step)]
                              for step in (0, 3, 11)]},
        "mixQuiet": [int(film.mix([quiet, quiet], ["cut", "fade"], "fade", "fade", 1600).shape[0]),
                     raised(lambda: film.mix([quiet[:-1]], ["cut"], "cut", "cut", 1600))],
        "rate": [encode.film_rate(3.6, False), encode.film_rate(90.0, False), encode.film_rate(90.0, True),
                 encode.film_rate(24.0, True)],
        "options": encode.film_options(90.0, True),
        "constants": [encode.FILM_FPS, encode.FILM_TIME_BASE, encode.FILM_GOP, encode.FILM_LEVEL_MAXRATE,
                      encode.SOUND_RATE, encode.SOUND_BIT_RATE, encode.SAMPLES_A_FRAME, film.SPAN,
                      encode.MAX_VIDEO_BYTES],
        "heldSound": [int(len(encode.held_sound(np.ones((1700, 2), np.float32), 1))),
                      [float(v) for v in encode.held_sound(np.ones((1500, 2), np.float32), 1)[[1499, 1500, 1599], 0]],
                      encode.held_sound(None, 3)],
        "sheetPicks": [encode.sheet_picks(108, 30.0), encode.sheet_picks(31, 30.0), encode.sheet_picks(1, 30.0)],
    }
    # join (R23): reels concat wrote, stream-copied into one part. Two silent reels at different bit rates (the
    # second's 5.33 s is under level 4.0's rate, the first's is held to it), then three sounded ones.
    def reel(name: str, items: list[str], inputs: dict[str, Any]) -> tuple[Path, str]:
        made = call("concat", {"pipeline": "cpu", "name": name, "items": [f"in:{i}" for i in items],
                               "transitions": ",".join(["cut"] * len(items))}, inputs=inputs)
        return Path(made["path"]), made["encodes"][0]["options"]["maxrate"]

    long_item = written("long.mp4", flat(2, 160))
    silent = {**three, "long.mp4": long_item}
    (r1, rate1), (r2, rate2) = reel("r1", ["a.mp4", "b.mp4"], silent), reel("r2", ["long.mp4"], silent)
    (s1, _), (s2, _), (s3, _) = (reel("r1", ["sa.mp4", "sb.mp4"], sounded), reel("r2", ["sc.mp4"], sounded),
                                 reel("r3", ["sb.mp4"], sounded))

    def joined(result: dict[str, Any], samples: list[int] | None = None) -> dict[str, Any]:
        out: dict[str, Any] = {k: result.get(k) for k in ("line", "refused", "out", "record", "encodes", "scratch",
                                                          "stderr")}
        if "path" not in result:
            return out
        part = Path(result["path"])
        frames, rate = encode.read_video(part)
        out["rate"], out["layout"] = rate, result["video"]["layout"]
        out["pixels"] = [[int(v) for v in f[0, 0]] for f in frames]
        out["sha256"] = __import__("hashlib").sha256(part.read_bytes()).hexdigest()
        out["bytes"] = part.stat().st_size
        found = encode.probe(part)
        out["probe"] = {"frames": found["frames"], "size": [found["width"], found["height"]],
                        "sound": found["sound"], "ticks": str(found["ticks"])}
        heard = encode.read_sound(part)
        out["sound"] = None if heard is None else {
            "samples": len(heard), "at": {str(i): [round(float(v), 6) for v in heard[i]] for i in samples or []}}
        return out

    parts = {"r1.mp4": r1, "r2.mp4": r2}
    sound_parts = {"s1.mp4": s1, "s2.mp4": s2, "s3.mp4": s3}
    join_base = {"pipeline": "cpu", "name": "f1"}
    join: dict[str, Any] = {
        "rates": [rate1, rate2],
        "sets": [encode.probe(r1)["videoSets"] == encode.probe(r2)["videoSets"],
                 encode.probe(r1)["videoSets"] == encode.probe(slow)["videoSets"]],
        "two": joined(call("join", {**join_base, "reels": ["in:r1.mp4", "in:r2.mp4"]}, inputs=parts)),
        "one": joined(call("join", {**join_base, "reels": ["in:r1.mp4"]}, inputs=parts)),
        "sounded": joined(call("join", {**join_base, "reels": ["in:s1.mp4", "in:s2.mp4", "in:s3.mp4"]},
                               inputs=sound_parts),
                          [0, 47999, 48000, 111615, 111616, 153215, 153216, 153599, 153600, 217599]),
        "reels": {name: [json.loads(path.with_suffix(".json").read_text())["frames"], path.stat().st_size,
                         __import__("hashlib").sha256(path.read_bytes()).hexdigest()]
                  for name, path in (("r1", r1), ("r2", r2), ("s1", s1), ("s2", s2), ("s3", s3))},
    }
    # Each reel a join refuses, by name, with nothing written.
    old_encode = root / "clip.mp4"
    encode.write_video(old_encode, flat(1, 30), 30, {"command": "test"})
    wide_reel, _ = reel("rw", ["wide.mp4"], everything)
    # A sounded reel whose sound is shorter than its picture: 30 frames with 20 frames' sound, written by the
    # stand-in directly (concat never writes one).
    short_sound = root / "shortsound.mp4"
    with fake_av.open(str(short_sound), "w", options={"video_track_timescale": "15360"}) as container:
        stream = container.add_stream("libx264", rate=encode.Fraction(30, 1))
        stream.width, stream.height, stream.pix_fmt = 32, 32, "yuv420p"
        stream.options = encode.film_options(1.0, True)
        muxed(container, stream, [fake_av.VideoFrame.from_ndarray(frame, format="rgb24") for frame in flat(1, 30)])
        spoken = container.add_stream("aac", rate=48000)
        spoken.layout = "stereo"
        muxed(container, spoken, [fake_av.AudioFrame.from_ndarray(np.zeros((2, 32000), np.float32), format="fltp",
                                                                  layout="stereo")])
    fake_av.ENCODES.pop()
    # A sounded reel with a film's encoder parameters whose sound is 44,100 Hz (the short unit-test review of dbf5dfea,
    # R1-SEM-002): refused on its sound's parameters, before a packet is copied.
    other_sound = root / "sound441r.mp4"
    with fake_av.open(str(other_sound), "w", options={"video_track_timescale": "15360"}) as container:
        stream = container.add_stream("libx264", rate=encode.Fraction(30, 1))
        stream.width, stream.height, stream.pix_fmt = 32, 32, "yuv420p"
        stream.options = encode.film_options(1.0, True)
        muxed(container, stream, [fake_av.VideoFrame.from_ndarray(frame, format="rgb24") for frame in flat(1, 30)])
        spoken = container.add_stream("aac", rate=44100)
        spoken.layout = "stereo"
        muxed(container, spoken, [fake_av.AudioFrame.from_ndarray(np.zeros((2, 44100), np.float32), format="fltp",
                                                                  layout="stereo")])
    fake_av.ENCODES.pop()
    # A reel whose header says one frame more than it holds (R1-SEM-007): copy_reels counts its packets.
    lying_reel = root / "lyingreel.mp4"
    head, _, rest = r1.read_bytes().partition(b"\n")
    lying_reel.write_bytes(json.dumps({**json.loads(head), "claims": 71}).encode() + b"\n" + rest)
    reels = {**parts, **sound_parts, "rw.mp4": wide_reel, "clip.mp4": old_encode, "slow16.mp4": slow,
             "text.mp4": root / "text.mp4", "shortsound.mp4": short_sound, "sound441r.mp4": other_sound,
             "lyingreel.mp4": lying_reel}

    def join_refused(names: list[str], **more: Any) -> list[Any]:
        result = call("join", {**join_base, "reels": [f"in:{n}" for n in names], **more}, inputs=reels)
        return [result.get("refused", result.get("line")), result.get("out"), result.get("scratch")]

    join["refused"] = {
        "size": join_refused(["r1.mp4", "rw.mp4"]),
        "sets": join_refused(["r1.mp4", "clip.mp4"]),
        "rate": join_refused(["r1.mp4", "slow16.mp4"]),
        "silentAmongSounded": join_refused(["s1.mp4", "r1.mp4"]),
        "soundedAmongSilent": join_refused(["r1.mp4", "s1.mp4"]),
        "shortSound": join_refused(["s1.mp4", "shortsound.mp4", "s2.mp4"]),
        "soundSets": join_refused(["s1.mp4", "sound441r.mp4"]),
        "miscounted": join_refused(["r1.mp4", "lyingreel.mp4"]),
        "unreadable": join_refused(["r1.mp4", "text.mp4"]),
        "missing": join_refused(["gone.mp4"]),
        "noReels": join_refused([]),
        "fortyNine": join_refused(["r1.mp4"] * 49),
        "rung": join_refused(["r1.mp4"], pipeline="vace"),
        "notAFilm": join_refused(["slow16.mp4"]),
    }
    try:
        engine.run("join", {**join_base, "reels": str(r1), "out": str(root / "direct")}, engine.Current({}), None)
        join["refused"]["notAList"] = "ran"
    except engine.Refused as e:
        join["refused"]["notAList"] = str(e)
    counter_dir = root / "join-taken"
    (counter_dir / "out" / "channel").mkdir(parents=True)
    (counter_dir / "out" / "channel" / "f1.json").write_bytes(b"old")
    try:
        engine.run("join", {**join_base, "reels": [str(r1)], "out": str(counter_dir / "out" / "channel")},
                   engine.Current({}), counter_dir)
        join["existing"] = "ran"
    except engine.Refused as e:
        join["existing"] = [str(e).replace(str(counter_dir), "<call>"),
                            sorted(p.name for p in (counter_dir / "out" / "channel").iterdir())]
    # Forty-eight reels are one part (K, R23): the same reel named at each place.
    many = call("join", {**join_base, "reels": ["in:r1.mp4"] * 48}, inputs=parts)
    join["fortyEight"] = [str(many.get("line", many.get("refused"))).rsplit(" ", 1)[0],
                          (many.get("record") or {}).get("frames"),
                          len((many.get("record") or {}).get("reels", [])), many.get("video", {}).get("frames")]
    film_pure["soundSlots"] = {
        # 30 frames are 48,000 samples, 46.875 packets: 47 with the last 896 real.
        "thirty": film.sound_slots([30, 30, 30], 1600, 1024),
        "sounded": film.sound_slots([70, 26, 40], 1600, 1024),
        "one": film.sound_slots([45], 1600, 1024),
        # The offset of a reel's sound from its picture never passes half a packet, over 48 reels of 2,700 frames.
        "worst": max(abs(slot["at"] - 1600 * 2700 * k) for k, slot in
                     enumerate(film.sound_slots([2700] * 48, 1600, 1024))),
        "worstOdd": max(abs(slot["at"] - 1600 * sum(range(151, 151 + k))) for k, slot in
                        enumerate(film.sound_slots(list(range(151, 199)), 1600, 1024))),
        "maxReels": engine.MAX_REELS,
        # The most a dropped packet holds of its reel's own sound at 1,600 samples a frame (the short code review of
        # dbf5dfea, R1-DOCS-001): reel 2's 727 frames are 1,163,200 samples, 1,136 packets, of which 1,135 are kept.
        "dropped": film.sound_slots([2680, 727, 720, 2087, 959], 1600, 1024)[1],
        "droppedMost": dropped_most(film),
    }
    # encode.py's own refusals (the short unit-test review of dbf5dfea, R1-COV-001): those no command reaches, as the
    # engine checks first, and files the pack never writes, each header written by hand (fake_av's docstring).
    def by_hand(name: str, header: dict[str, Any], rest: bytes = b"") -> Path:
        path = root / name
        path.write_bytes(json.dumps(header).encode() + b"\n" + rest)
        return path

    def rooted(run: Any) -> str:
        return raised(run).replace(str(root), "<root>")

    sa_head, _, sa_rest = sa.read_bytes().partition(b"\n")
    sa_header = json.loads(sa_head)
    empty = by_hand("empty.mp4", {"comment": "", "rate": "30", "shape": [0, 32, 32, 3]})
    no_video = by_hand("novideo.mp4", {"comment": "", "rate": "30", "shape": None})
    two_sounds = by_hand("twosounds.mp4", {**sa_header, "soundStreams": 2}, sa_rest)
    s16 = by_hand("s16.mp4", {**sa_header, "audio": {**sa_header["audio"], "format": "s16"}}, sa_rest)
    listed = by_hand("listed.mp4", {"comment": encode.LAYOUT_PREFIX + "[]", "rate": "30", "shape": [1, 2, 2, 3]},
                     bytes(12))
    nowhere = root / "never.mp4"
    encode_refused = {
        "vbv": raised(lambda: encode.vbv(0)),
        "videoNone": raised(lambda: encode.write_video(nowhere, np.zeros((0, 32, 32, 3), np.uint8), 30, {})),
        "videoOdd": raised(lambda: encode.write_video(nowhere, np.zeros((1, 31, 32, 3), np.uint8), 30, {})),
        "filmRate": raised(lambda: encode.film_rate(0, False)),
        "filmNone": raised(lambda: encode.write_film(nowhere, iter([]), 0, (32, 32), {})),
        "filmOdd": raised(lambda: encode.write_film(nowhere, iter(flat(0, 1)), 1, (33, 32), {})),
        "filmSound": raised(lambda: encode.write_film(nowhere, iter(flat(0, 1)), 1, (32, 32), {},
                                                      np.zeros((1599, 2), np.float32))),
        "filmMore": raised(lambda: encode.write_film(nowhere, iter(flat(0, 3)), 2, (32, 32), {})),
        "filmFewer": raised(lambda: encode.write_film(nowhere, iter(flat(0, 1)), 2, (32, 32), {})),
        "written": nowhere.exists(),
        "twoSounds": rooted(lambda: encode.probe(two_sounds)),
        "noVideo": rooted(lambda: encode.probe(no_video)),
        "s16": rooted(lambda: encode.read_sound(s16)),
        "layoutList": rooted(lambda: encode.read_layout(listed)),
        "noFrame": rooted(lambda: encode.read_video(empty)),
        "noFirst": rooted(lambda: encode.read_frame(empty, "first")),
    }
    return {"concat": concat, "concatRefused": concat_refused, "notAClip": not_a_clip, "merge": merge,
            "filmPure": film_pure, "join": join, "encodeRefused": encode_refused}


def vace_q8(vace: Any, root: Path) -> dict[str, Any]:
    """vace.py's Q8_0 experts (docs/plans/archive/video-generation.md R2 and R30's Q8 amendment, step 4's follow-on): its pure
    pieces — the shapes a converter may record read, each recorded tensor put back, a quantized one dequantized first,
    and the refusals — and `vace.load` with torch, diffusers, transformers and gguf faked, so what each expert is
    loaded from and with is recorded: the GGUF read twice (its metadata, then diffusers' `load_gguf_checkpoint`), the
    dict with its recorded tensors restored handed to `from_single_file` with the written config and
    `GGUFQuantizationConfig`. A quantized tensor's shape is its bytes' (two scale bytes, then one byte a value), not
    its values', as a real Q8_0 tensor's is in diffusers 0.40.0 (`quantizers/gguf/utils.py`), so only a restore that
    dequantizes before it sizes or records one passes. (The pinned files record no shape: run14 restored none.)"""

    def refusal(fn: Any) -> Any:
        try:
            return fn()
        except ValueError as e:
            return str(e)

    def q8_bytes(values: Any) -> Any:
        """A fake quantized tensor: one row of two scale bytes, then `values` as bytes."""
        return np.concatenate([[255, 255], values]).astype(np.uint8).reshape(1, -1)

    state = {"patch_embedding.weight": np.arange(24.0).reshape(6, 4), "q": q8_bytes(np.arange(8)), "x": np.zeros(3)}
    asked: list[Any] = []
    dequantized: list[Any] = []

    def quantized(t: Any) -> bool:
        asked.append(list(t.shape))
        return t.dtype == np.uint8

    rows = refusal(lambda: vace.restore_shapes(
        state, {"patch_embedding.weight": (6, 1, 2, 2), "q": (2, 1, 2, 2)}, quantized,
        lambda t: (dequantized.append(list(t.shape)), t[:, 2:].astype(np.float64).reshape(-1) * 10)[1]))

    # The fake modules: each call recorded in `log`, in order.
    log: list[Any] = []

    class Param(np.ndarray):
        """diffusers' GGUFParameter: a quantized tensor, its bytes in blocks."""

    def module(name: str, **attrs: Any) -> Any:
        m = type(sys)(name)
        for k, v in attrs.items():
            setattr(m, k, v)
        return m

    class Field:
        def __init__(self, value: Any) -> None:
            self.value = value

        def contents(self) -> Any:
            return self.value

    class Reader:
        def __init__(self, path: str) -> None:
            log.append(["GGUFReader", Path(path).relative_to(root).as_posix()])
            self.fields = {"general.architecture": Field("wan"),
                           "comfy.gguf.orig_shape.patch_embedding.weight": Field([4, 2, 1, 1, 2]),
                           "comfy.gguf.orig_shape.vace_patch_embedding.weight": Field([4, 1, 1, 2, 2])}

    def load_gguf_checkpoint(path: Any) -> dict[str, Any]:
        log.append(["load_gguf_checkpoint", Path(path).relative_to(root).as_posix()])
        flat = np.arange(16.0).reshape(4, 4)
        return {"patch_embedding.weight": flat, "vace_patch_embedding.weight": q8_bytes(np.arange(16) + 1).view(Param),
                "blocks.0.ffn.weight": np.zeros((2, 2)).view(Param)}

    class Quant:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

    class Transformer:
        @staticmethod
        def from_single_file(source: Any, **kwargs: Any) -> Any:
            # Whatever it is given is recorded, so a loader that passes a path or leaves out an argument fails the
            # test's assertion rather than this fake.
            config = kwargs.get("config")
            dict_given = isinstance(source, dict)
            log.append(["from_single_file",
                        {k: list(v.shape) for k, v in source.items()} if dict_given
                        else Path(source).relative_to(root).as_posix(),
                        {**kwargs, "config": config and Path(config).relative_to(root).as_posix(),
                         "quantization_config": getattr(kwargs.get("quantization_config"), "kwargs", None)},
                        config and json.loads((Path(config) / "config.json").read_text(encoding="utf-8"))[
                            "vace_in_channels"],
                        float(source["patch_embedding.weight"][1, 0, 0, 0, 0]) if dict_given else None])
            return f"expert {len([e for e in log if e[0] == 'from_single_file'])}"

    def from_pretrained(kind: str) -> Any:
        def make(path: Any, **kwargs: Any) -> Any:
            log.append([kind, Path(path).relative_to(root).as_posix(), kwargs])
            return type(kind, (), {"encode": lambda self, x: x, "decode": lambda self, x: x})()

        return staticmethod(make)

    class Pipeline:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs, self.vae = kwargs, kwargs["vae"]

        def to(self, device: str) -> "Pipeline":
            log.append(["to", device])
            return self

    fakes = {
        "torch": module("torch", bfloat16="bf16", float32="f32"),
        "gguf": module("gguf", GGUFReader=Reader),
        "diffusers": module(
            "diffusers", GGUFQuantizationConfig=Quant, WanVACETransformer3DModel=Transformer, WanVACEPipeline=Pipeline,
            AutoencoderKLWan=type("AutoencoderKLWan", (), {"from_pretrained": from_pretrained("vae")}),
            FlowMatchEulerDiscreteScheduler=type("F", (), {"from_config": staticmethod(
                lambda config, shift: log.append(["scheduler", config, shift]) or "euler")})),
        "diffusers.models": module("diffusers.models"),
        "diffusers.models.model_loading_utils": module("diffusers.models.model_loading_utils",
                                                        load_gguf_checkpoint=load_gguf_checkpoint),
        "diffusers.quantizers": module("diffusers.quantizers"),
        "diffusers.quantizers.gguf": module("diffusers.quantizers.gguf"),
        "diffusers.quantizers.gguf.utils": module(
            "diffusers.quantizers.gguf.utils", GGUFParameter=Param,
            dequantize_gguf_tensor=lambda t: module("dequantized", to=lambda dtype: (
                log.append(["dequantize", list(t.shape), dtype]),
                np.asarray(t)[:, 2:].astype(np.float64).reshape(4, 4) * 100)[1])),
        "transformers": module(
            "transformers",
            AutoTokenizer=type("T", (), {"from_pretrained": from_pretrained("tokenizer")}),
            UMT5EncoderModel=type("U", (), {"from_pretrained": from_pretrained("text_encoder")})),
    }
    dirs = {i: root / "q8-models" / i for i in (vace.T2V, vace.VACE, vace.VACE_Q8)}
    for path, value in ((dirs[vace.T2V] / "transformer" / "config.json", {"_class_name": "WanTransformer3DModel",
                                                                          "num_layers": 40, "in_channels": 16}),
                        (dirs[vace.T2V] / "scheduler" / "scheduler_config.json", {"shift": 3.0}),
                        (dirs[vace.T2V] / "model_index.json", {"boundary_ratio": 0.875}),
                        (dirs[vace.VACE] / "high_noise_model" / "config.json",
                         {"dim": 5120, "num_layers": 40, "in_dim": 16, "vace_layers": [0, 5], "vace_in_dim": 96})):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value), encoding="utf-8")
    scratch = root / "q8-scratch"
    scratch.mkdir()
    saved = {k: sys.modules.get(k) for k in fakes}
    sys.modules.update(fakes)
    try:
        pipe = refusal(lambda: vace.load(dirs, scratch, lambda p: log.append(["lightning", sorted(p.kwargs)])))
    finally:
        for k, v in saved.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v
    return {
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
        "experts": list(vace.EXPERTS),
        "load": log,
        "pipe": pipe if isinstance(pipe, str) else {k: v if isinstance(v, (str, float)) else type(v).__name__
                                                     for k, v in pipe.kwargs.items()},
    }


def body(folder: str, work: str) -> dict[str, Any]:
    global engine
    sys.path.insert(0, folder)
    import encode
    import engine as engine_module
    import svi
    import strips as strips_module
    import review as review_module
    import vace

    engine = engine_module
    engine.ASPECTS = {"square": (32, 32), "landscape": (48, 32), "portrait": (32, 48)}
    engine.generator = lambda seed: ["gen", seed]

    def numpy_ops() -> Any:
        return svi.Ops(cat=lambda parts, dim: np.concatenate(parts, axis=dim),
                       zeros=lambda like, shape: np.zeros(shape),
                       repeat_batch=lambda t, n: np.repeat(t, n, axis=0))

    svi.torch_ops = numpy_ops
    svi.torch_anchor_encoder = lambda pipe: (
        lambda image, device, dtype: np.full((1, 16, 1, image.height // 8, image.width // 8), 0.5))

    def decoder(pipe: Any) -> Any:
        def decode(latents: Any) -> Any:
            k = int(latents[0, 0, 0, 0, 0]) - 1
            return frames_for(81, latents.shape[3] * 8, latents.shape[4] * 8, k)

        return decode

    svi.torch_decoder = decoder

    root = Path(work)
    dirs = {i: Path(f"/m/{i}") for i in engine.MODEL_IDS}
    current = engine.Current(dirs, loaders={n: loader(n) for n in ("t2v", "i2v", "vace")},
                             empty_cache=lambda: caches.__setitem__(0, caches[0] + 1))
    results: list[dict[str, Any]] = []
    counter = [0]

    def call(command: str, args: dict[str, Any], inputs: dict[str, Any] | None = None, mode: str = "good",
             given: Any = None, clock: list[float] | None = None) -> dict[str, Any]:
        counter[0] += 1
        SCENARIO["mode"] = mode
        call_dir = root / str(counter[0])
        (call_dir / "in" / "channel").mkdir(parents=True)
        for name, source in (inputs or {}).items():
            target = call_dir / "in" / "channel" / name
            if isinstance(source, Path):
                shutil.copy(source, target)
            else:
                source.save(target)
        out = call_dir / "out" / "channel"
        full = {**args, "out": str(out)}
        for key, value in list(full.items()):
            if isinstance(value, str) and value.startswith("in:"):
                full[key] = str(call_dir / "in" / "channel" / value[3:])
            elif isinstance(value, list):  # a `paths` argument (docs/plans/archive/film-crew.md R24b): the daemon gives a list
                full[key] = [str(call_dir / "in" / "channel" / v[3:]) for v in value]
        before_calls, before_encodes, before_adapters = len(calls), len(fake_av.ENCODES), len(adapter_log)
        ticks = iter(clock or [100.0, 161.7])
        saved = os.dup(2)
        log = call_dir / "stderr.log"
        fd = os.open(log, os.O_WRONLY | os.O_CREAT, 0o600)
        os.dup2(fd, 2)
        os.close(fd)
        result: dict[str, Any] = {"command": command}
        try:
            result["line"] = engine.run(command, full, given or current, call_dir, clock=lambda: next(ticks))
        except engine.Refused as e:
            result["refused"] = str(e)
        except engine.GpuResultInvalid as e:
            result["gpu"] = e.found
        finally:
            sys.stderr.flush()
            os.dup2(saved, 2)
            os.close(saved)
        result["stderr"] = log.read_text(encoding="utf-8").splitlines()
        result["out"] = sorted(p.name for p in out.iterdir()) if out.exists() else None
        result["outDir"] = str(out)
        result["scratch"] = sorted(p.name for p in call_dir.iterdir() if p.name.startswith("scratch-"))
        result["calls"] = calls[before_calls:]
        result["adapters"] = adapter_log[before_adapters:]
        if given is not None:
            result["givenLoads"] = list(given.loads)
        result["encodes"] = fake_av.ENCODES[before_encodes:]
        record = out / f"{args['name']}.json"
        if record.exists() and command != "review":
            result["record"] = json.loads(record.read_text(encoding="utf-8"))
        review_file = out / f"{args['name']}-review.json"
        if review_file.exists():
            result["review"] = json.loads(review_file.read_text(encoding="utf-8"))
            # Each probe file (R14): its format and size, its mean error against its own probe frame, and the least
            # error against any frame of another picture — so the file is its own frame at full resolution (the short
            # unit-test review of d8bc3578, R1-SEM-001).
            clip, _ = encode.read_video(Path(full["video"]))
            result["probeImages"] = []
            for k, probe in enumerate(result["review"]["probes"], start=1):
                with Image.open(out / f"{args['name']}-p{k:02d}.jpg") as im:
                    shown = np.asarray(im.convert("RGB")).astype(np.float64)
                    own = clip[probe["frame"]]
                    errors = np.abs(clip.astype(np.float64) - shown[None]).mean(axis=(1, 2, 3))
                    others = [e for f, e in zip(clip, errors) if not np.array_equal(f, own)]
                    result["probeImages"].append({"format": im.format, "size": list(im.size),
                                                  "own": float(errors[probe["frame"]]), "other": float(min(others))})
            # Each comparison tile (R12): its file's format and size, and whether its bytes are compare_jpeg's own.
            result["tileImages"] = []
            for compare in result["review"]["compares"]:
                file = out / f"{args['name']}-c{compare['segment']:02d}.jpg"
                with Image.open(file) as im:
                    result["tileImages"].append({"format": im.format, "size": list(im.size), "same": file.read_bytes()
                                                 == review_module.compare_jpeg(clip, compare,
                                                                               result["review"]["regions"])})
        video = out / f"{args['name']}.mp4"
        if video.exists():
            frames, rate = encode.read_video(video)
            result["video"] = {"frames": len(frames), "rate": rate, "size": list(frames.shape[1:3]),
                               "layout": encode.read_layout(video)}
            result["path"] = str(video)
            if command == "animate":
                # The colour match (R4): frame 0 of the file (RIFE copies source frame 0) against the still fitted
                # to the clip, each channel's mean; and the fake pipeline's own frame 0, which an unmatched clip is.
                start = np.asarray(engine.fitted(Image.open(full["image"]).convert("RGB"), (frames.shape[2], frames.shape[1])),
                                   dtype=np.float64)
                raw = frames_for(81, frames.shape[1], frames.shape[2], 0)[0] * 255
                mean = lambda a: a.reshape(-1, 3).mean(axis=0)  # noqa: E731
                result["colour"] = {"matched": round(float(np.abs(mean(frames[0].astype(np.float64)) - mean(start)).max()), 3),
                                    "unmatched": round(float(np.abs(mean(raw) - mean(start)).max()), 3)}
        manifest = out / f"{args['name']}-strips.json"
        if manifest.exists():
            result["strips"] = json.loads(manifest.read_text(encoding="utf-8"))
            result["images"] = {}
            for p in sorted(out.glob("*.jpg")):
                with Image.open(p) as im:
                    result["images"][p.name] = {"bytes": p.stat().st_size, "size": list(im.size), "format": im.format}
        poster = out / f"{args['name']}-poster.png"
        if poster.exists():
            with Image.open(poster) as p:
                result["poster"] = list(p.size)
        result["loads"] = list(loads)
        result["caches"] = caches[0]
        results.append(result)
        return result

    gen = {"prompt": "a red paper boat", "aspect": "square", "seed": 7, "name": "b1", "pipeline": "wan-2-2-t2v-4step"}
    b1 = call("generate", {**gen, "request": "a boat", "case": "new"})
    call("generate", gen)  # the same set again: it stays resident, no second load
    # Refusals before anything loads.
    call("generate", {**gen, "pipeline": "vace"})
    call("generate", {**gen, "pipeline": "cpu"})
    call("generate", {**gen, "aspect": "round"})
    for mode in ("nan", "inf", "flat", "metal", "flat-but-one"):
        call("generate", {**gen, "pipeline": "wan-2-2-t2v-8step", "name": "b2"}, mode=mode)
    # A textured still (the colour match maps each frame onto its colour spread, so a flat still would flatten them).
    yy, xx = np.mgrid[0:48, 0:64]
    still = Image.fromarray(np.stack([(xx * 3 + 40) % 256, (yy * 4 + 20) % 256, (xx + yy + 60) % 256],
                                     axis=-1).astype(np.uint8))
    animate = {"image": "in:boat.png", "prompt": "the boat drifts", "seed": 3, "name": "b3",
               "pipeline": "wan-2-2-i2v-svi"}
    call("animate", {**animate, "segments": 1}, inputs={"boat.png": still})
    long = call("animate", {**animate, "segments": 3}, inputs={"boat.png": still})
    five = call("animate", {**animate, "segments": 5, "name": "b5"}, inputs={"boat.png": still})
    call("animate", {**animate, "segments": 6}, inputs={"boat.png": still})
    call("animate", {**animate, "segments": 2, "image": "in:missing.png"})
    extend = {"prompt": "the boat sails on", "seconds": 10, "seed": 9, "name": "b6", "pipeline": "vace"}
    b1_mp4 = Path(b1["path"])
    call("extend", {**extend, "video": "in:b1.mp4", "mode": "extend"}, inputs={"b1.mp4": b1_mp4})
    refs = {"boat.png": still, "r1.png": Image.new("RGB", (40, 40), (10, 200, 10)),
            "r2.jpg": Image.new("RGB", (40, 40), (10, 10, 200))}
    call("extend", {**extend, "image": "in:boat.png", "mode": "reference", "reference": "in:r1.png",
                    "reference2": "in:r2.jpg", "seconds": 5}, inputs=refs)
    call("extend", {**extend, "video": "in:b1.mp4", "mode": "extend", "pipeline": "svi", "seconds": 3},
         inputs={"b1.mp4": b1_mp4})
    call("extend", {**extend, "video": "in:b1.mp4", "image": "in:boat.png", "mode": "extend"},
         inputs={"b1.mp4": b1_mp4, "boat.png": still})
    call("extend", {**extend, "mode": "extend"})
    call("extend", {**extend, "image": "in:boat.png", "mode": "extend", "reference": "in:r1.png"}, inputs=refs)
    call("extend", {**extend, "image": "in:boat.png", "mode": "reference"}, inputs=refs)
    call("extend", {**extend, "image": "in:boat.png", "mode": "extend", "seconds": 25}, inputs=refs)
    short = engine.Current({i: p for i, p in dirs.items() if i != "wan-2-2-vace-fun-a14b-q8"},
                           loaders={n: loader(n) for n in ("t2v", "i2v", "vace")}, empty_cache=lambda: None)
    call("extend", {**extend, "image": "in:boat.png", "mode": "extend"}, inputs=refs, given=short)
    five_mp4 = Path(five["path"])
    call("review", {"video": "in:b5.mp4", "reference": "in:boat.png", "name": "b5", "pipeline": "cpu"},
         inputs={"b5.mp4": five_mp4, "boat.png": still})
    call("cut", {"video": "in:b5.mp4", "keep": 4, "name": "b5c", "pipeline": "cpu"}, inputs={"b5.mp4": five_mp4})
    call("cut", {"video": "in:b5.mp4", "keep": 6, "name": "b5c", "pipeline": "cpu"}, inputs={"b5.mp4": five_mp4})
    call("cut", {"video": "in:b5.mp4", "keep": 4, "segment_frames": 80, "name": "b5c", "pipeline": "cpu"},
         inputs={"b5.mp4": five_mp4})
    bare = root / "bare.mp4"
    with fake_av.open(str(bare), "w") as container:
        stream = container.add_stream("libx264", rate=engine_module.encode.Fraction(30, 1))
        muxed(container, stream, [fake_av.VideoFrame.from_ndarray(np.zeros((32, 32, 3), np.uint8), format="rgb24")
                                  for _ in range(3)])
    call("cut", {"video": "in:bare.mp4", "keep": 1, "name": "x", "pipeline": "cpu"}, inputs={"bare.mp4": bare})
    fake_av.PAD[0] = 20_000_001
    try:
        call("cut", {"video": "in:b5.mp4", "keep": 4, "name": "b5c", "pipeline": "cpu"}, inputs={"b5.mp4": five_mp4})
        call("generate", {**gen, "name": "big"})
    finally:
        fake_av.PAD[0] = 0
    # Inputs refused before any model set loads (R5; the short review of 5483afbf, R1-DOCS-001): a server holding none.
    fresh = engine.Current(dict(dirs), loaders={n: loader(n) for n in ("t2v", "i2v", "vace")}, empty_cache=lambda: None)
    call("animate", {**animate, "segments": 2, "image": "in:missing.png"}, given=fresh)
    call("extend", {**extend, "video": "in:junk.mp4", "mode": "extend"}, given=fresh)
    # RIFE's lost render and its one-colour output (R4; R1-RELIABILITY-002).
    call("generate", {**gen, "name": "b7"}, mode="rife-metal")
    call("generate", {**gen, "name": "b7"}, mode="rife-flat")
    # VACE windows counted per rung and mode (R1-DESIGN-003): 13 s is four extend windows (16.0 s), 20 s five (the cap,
    # 20.0 s), and reference mode's 21 s five (21.06 s); past those, vace refuses before anything loads (8d752e38's
    # short reviews, R1-DOCS-001): 21 s in extend mode, 22 s in reference mode.
    call("extend", {**extend, "video": "in:b1.mp4", "mode": "extend", "seconds": 13}, inputs={"b1.mp4": b1_mp4})
    call("extend", {**extend, "video": "in:b1.mp4", "mode": "extend", "seconds": 20}, inputs={"b1.mp4": b1_mp4})
    call("extend", {**extend, "image": "in:boat.png", "mode": "reference", "reference": "in:r1.png", "seconds": 21},
         inputs=refs)
    call("extend", {**extend, "video": "in:b1.mp4", "mode": "extend", "seconds": 21}, inputs={"b1.mp4": b1_mp4},
         given=fresh)
    call("extend", {**extend, "image": "in:boat.png", "mode": "reference", "reference": "in:r1.png", "seconds": 22},
         inputs=refs, given=fresh)
    # strips (R33): two figures on the five-segment clip (32 x 32 frames at 30 fps), a 16 fps clip of b1's frames, and
    # each refusal before a file is written; one call is given an out folder already holding a manifest.
    call("strips", {"video": "in:b5.mp4", "figures": "person f03 250 250 500 750; animal f06 0 0 1000 1000",
                    "name": "b5s", "pipeline": "cpu"}, inputs={"b5.mp4": five_mp4})
    slow = root / "slow.mp4"
    b1_frames, _ = encode.read_video(b1_mp4)
    encode.write_video(slow, b1_frames, 16, {"command": "generate"})
    call("strips", {"video": "in:slow.mp4", "figures": "person f01 0 0 500 500", "name": "b9s", "pipeline": "cpu"},
         inputs={"slow.mp4": slow})
    for figures in ("person f07 1 2 3 4", "person f03 5 2 5 4", "person f03 1 2 1001 4", "dog f03 1 2 3 4",
                    "; ".join(["person f01 1 2 3 4"] * 6)):
        call("strips", {"video": "in:b5.mp4", "figures": figures, "name": "b5s", "pipeline": "cpu"},
             inputs={"b5.mp4": five_mp4})
    call("strips", {"video": "in:junk.mp4", "figures": "person f01 1 2 3 4", "name": "b5s", "pipeline": "cpu"},
         inputs=None)
    call("strips", {"video": "in:b5.mp4", "figures": "person f01 1 2 3 4", "name": "b5s", "pipeline": "gpu"},
         inputs={"b5.mp4": five_mp4})
    counter[0] += 1
    taken = root / str(counter[0])
    (taken / "out" / "channel").mkdir(parents=True)
    (taken / "out" / "channel" / "b5s-m1-3.jpg").write_bytes(b"old")
    try:
        engine.run("strips", {"video": str(five_mp4), "figures": "person f01 1 2 3 4", "name": "b5s",
                              "pipeline": "cpu", "out": str(taken / "out" / "channel")}, current, taken)
        strips_existing = "ran"
    except engine.Refused as e:
        strips_existing = str(e).replace(str(taken), "<call>")
    strips_left = sorted(p.name for p in (taken / "out" / "channel").iterdir())

    # strips' cells hold the crop it names, in time order, under their labels (the short unit-test review of 7f7486dc,
    # R1-SEM-003): a 64 x 48 clip whose red follows x, green follows y and blue follows the frame, a figure in its
    # lower-right corner; each cell's mean against the mean of that frame's crop, and each label row's brightest pixel.
    grad = np.zeros((40, 48, 64, 3), np.uint8)
    grad[..., 0] = (np.arange(64) * 4)[None, None, :]
    grad[..., 1] = (np.arange(48) * 5)[None, :, None]
    grad[..., 2] = (np.arange(40) * 6)[:, None, None]
    gradient = root / "gradient.mp4"
    encode.write_video(gradient, grad, 30, {"command": "generate"})
    graded = call("strips", {"video": "in:gradient.mp4", "figures": "person f06 700 600 900 950", "name": "g1s",
                             "pipeline": "cpu"}, inputs={"gradient.mp4": gradient})
    figure = graded["strips"]["figures"][0]
    x0, y0, x1, y1 = figure["crop"]
    cw, ch = figure["cell"]
    cells_seen = []
    for k, image_name in enumerate(figure["images"]):
        with Image.open(Path(graded["outDir"]) / image_name) as im:
            sheet = np.asarray(im.convert("RGB")).astype(float)
        for c in range(6):
            frame = figure["shown"][k * 6 + c]["frame"] if k * 6 + c < len(figure["shown"]) else None
            if frame is None:
                continue
            col, row = c % 3, c // 3
            top = row * (ch + 14)
            cell = sheet[top + 14:top + 14 + ch, col * cw:(col + 1) * cw]
            want = grad[frame, y0:y1, x0:x1].reshape(-1, 3).astype(float).mean(axis=0)
            cells_seen.append({"error": float(np.abs(cell.reshape(-1, 3).mean(axis=0) - want).max()),
                               "label": float(sheet[top:top + 14, col * cw:(col + 1) * cw].max())})
    # The bound on one image (R33): a strips image over strips.MAX_IMAGE_BYTES is refused and nothing written.
    saved_bound = strips_module.MAX_IMAGE_BYTES
    strips_module.MAX_IMAGE_BYTES = 1000
    try:
        oversize = call("strips", {"video": "in:b5.mp4", "figures": "person f03 250 250 500 750", "name": "b5s",
                                   "pipeline": "cpu"}, inputs={"b5.mp4": five_mp4})
    finally:
        strips_module.MAX_IMAGE_BYTES = saved_bound
    # The inputs every command reads (engine.py's rung_of, read_still, review's segments): a call naming no pipeline,
    # a still that is no image, a GIF, one of too many pixels, and review asked for segments the video does not hold.
    no_pipeline = call("strips", {"video": "in:b5.mp4", "figures": "person f01 1 2 3 4", "name": "b5s"},
                       inputs={"b5.mp4": five_mp4})
    (root / "text.png").write_text("not an image", encoding="utf-8")
    Image.new("RGB", (8, 8)).save(root / "still.gif", format="GIF")
    still_inputs = {"text.png": root / "text.png", "still.gif": root / "still.gif"}
    not_image = call("animate", {"image": "in:text.png", "prompt": "p", "segments": 1, "seed": 1, "name": "x",
                                 "pipeline": "wan-2-2-i2v-svi"}, inputs=still_inputs)
    gif = call("animate", {"image": "in:still.gif", "prompt": "p", "segments": 1, "seed": 1, "name": "x",
                           "pipeline": "wan-2-2-i2v-svi"}, inputs=still_inputs)
    saved_pixels = engine.MAX_INPUT_PIXELS
    engine.MAX_INPUT_PIXELS = 10
    try:
        huge = call("animate", {"image": "in:still.png", "prompt": "p", "segments": 1, "seed": 1, "name": "x",
                                "pipeline": "wan-2-2-i2v-svi"}, inputs={"still.png": Image.new("RGB", (8, 8))})
    finally:
        engine.MAX_INPUT_PIXELS = saved_pixels
    # The probe frames' two refusals (R14), each before any file is written (the short reviews of d8bc3578,
    # R1-COVERAGE-001, R1-SEM-002): a probe file that exists, and a probe JPEG over the bound one image keeps.
    counter[0] += 1
    probe_taken = root / str(counter[0])
    (probe_taken / "out" / "channel").mkdir(parents=True)
    (probe_taken / "out" / "channel" / "b5r-p02.jpg").write_bytes(b"old")
    try:
        engine.run("review", {"video": str(five_mp4), "name": "b5r", "pipeline": "cpu",
                              "out": str(probe_taken / "out" / "channel")}, current, probe_taken)
        probe_existing = "ran"
    except engine.Refused as e:
        probe_existing = str(e).replace(str(probe_taken), "<call>")
    probe_left = sorted(p.name for p in (probe_taken / "out" / "channel").iterdir())
    saved_image_bound = review_module.MAX_IMAGE_BYTES
    review_module.MAX_IMAGE_BYTES = 1000
    try:
        probe_big = call("review", {"video": "in:b5.mp4", "name": "b5r", "pipeline": "cpu"},
                         inputs={"b5.mp4": five_mp4})
    finally:
        review_module.MAX_IMAGE_BYTES = saved_image_bound
    # The comparison tiles' two refusals (R12), each before any file is written (f62f7900's short unit-test review,
    # R1-SEM-003): a tile file that exists, and a tile over the bound — compare_jpeg's own, its bound lowered while the
    # probe frames keep theirs.
    counter[0] += 1
    tile_taken = root / str(counter[0])
    (tile_taken / "out" / "channel").mkdir(parents=True)
    (tile_taken / "out" / "channel" / "b5r-c03.jpg").write_bytes(b"old")
    try:
        engine.run("review", {"video": str(five_mp4), "name": "b5r", "pipeline": "cpu",
                              "out": str(tile_taken / "out" / "channel")}, current, tile_taken)
        tile_existing = "ran"
    except engine.Refused as e:
        tile_existing = str(e).replace(str(tile_taken), "<call>")
    tile_left = sorted(p.name for p in (tile_taken / "out" / "channel").iterdir())
    real_compare = review_module.compare_jpeg

    def bounded_compare(*args: Any) -> bytes:
        saved = review_module.MAX_IMAGE_BYTES
        review_module.MAX_IMAGE_BYTES = 1000
        try:
            return real_compare(*args)
        finally:
            review_module.MAX_IMAGE_BYTES = saved

    review_module.compare_jpeg = bounded_compare
    try:
        tile_big = call("review", {"video": "in:b5.mp4", "name": "b5r", "pipeline": "cpu"},
                        inputs={"b5.mp4": five_mp4})
    finally:
        review_module.compare_jpeg = real_compare
    review_one = call("review", {"video": "in:b5.mp4", "segments": 1, "name": "r1", "pipeline": "cpu"},
                      inputs={"b5.mp4": five_mp4})
    review_two = call("review", {"video": "in:b1.mp4", "segments": 2, "name": "r2", "pipeline": "cpu"},
                      inputs={"b1.mp4": b1_mp4})
    # R11b (docs/plans/archive/film-crew.md): five figures are cropped, six to an image each — thirty JPEGs — in the order
    # located; the longest five-figure line the schema's 160 characters hold is read whole.
    five_figures = "; ".join(f"{kind} f0{k} {100 * k} 100 {100 * k + 150} 600"
                             for k, kind in enumerate(("person", "animal", "person", "person", "animal"), start=1))
    five_call = call("strips", {"video": "in:b5.mp4", "figures": five_figures, "name": "b5f", "pipeline": "cpu"},
                     inputs={"b5.mp4": five_mp4})
    longest = "; ".join(["person f06 1000 1000 1000 1000"] * 5)
    try:
        strips_module.parse_figures(longest)
        longest_read = "read"
    except ValueError as e:
        longest_read = str(e)
    # frame (docs/plans/archive/film-crew.md R20): the first and the last frame of the five-segment clip, each PNG compared
    # with the decoded frame it names and with its neighbour; then each refusal, with what out holds after it.
    def framed(result: dict[str, Any], video: Path, name: str) -> dict[str, Any]:
        out_dir = Path(result["outDir"])
        clip, _ = encode.read_video(video)
        with Image.open(out_dir / f"{name}.png") as im:
            pixels, described_png = np.asarray(im.convert("RGB")), [im.format, im.mode, list(im.size)]
        index = result["record"]["frame"]
        other = index + 1 if index == 0 else index - 1
        with Image.open(out_dir / f"{name}-preview.png") as im:
            shown = np.asarray(im.convert("RGB"))

            def lanczos(k: int) -> Any:
                return np.asarray(Image.fromarray(clip[k]).resize(im.size, Image.Resampling.LANCZOS))

            # The preview is lossless, so it is its frame scaled by Lanczos exactly (the short unit-test review of
            # dbf5dfea, R1-ASR-001), and not its neighbour's.
            preview = [im.format, list(im.size), (out_dir / f"{name}-preview.png").stat().st_size < 1_000_000,
                       bool(np.array_equal(shown, lanczos(index))), bool(np.array_equal(shown, lanczos(other)))]
        return {"line": result.get("line"), "out": result.get("out"), "record": result.get("record"),
                "png": described_png, "preview": preview, "own": bool(np.array_equal(pixels, clip[index])),
                "neighbour": bool(np.array_equal(pixels, clip[other])), "encodes": result.get("encodes"),
                "sha256": __import__("hashlib").sha256((out_dir / f"{name}.png").read_bytes()).hexdigest(),
                "bytes": (out_dir / f"{name}.png").stat().st_size, "stderr": result.get("stderr"),
                "scratch": result.get("scratch"), "loads": result.get("loads") == loads_before_frame}

    loads_before_frame = list(loads)
    frame_args = {"video": "in:b5.mp4", "name": "fr1", "pipeline": "cpu"}
    frame_first = framed(call("frame", {**frame_args, "at": "first"}, inputs={"b5.mp4": five_mp4}), five_mp4, "fr1")
    frame_last = framed(call("frame", {**frame_args, "at": "last", "name": "fr2"}, inputs={"b5.mp4": five_mp4}),
                        five_mp4, "fr2")
    (root / "notes.mp4").write_text("not a video", encoding="utf-8")
    frame_refused = [
        call("frame", {**frame_args, "at": "middle"}, inputs={"b5.mp4": five_mp4}),
        call("frame", {**frame_args, "at": "first", "video": "in:junk.mp4"}),
        call("frame", {**frame_args, "at": "last", "video": "in:notes.mp4"}, inputs={"notes.mp4": root / "notes.mp4"}),
        call("frame", {**frame_args, "at": "first", "pipeline": "svi"}, inputs={"b5.mp4": five_mp4}),
        call("frame", {"video": "in:b5.mp4", "at": "first", "name": "fr1"}, inputs={"b5.mp4": five_mp4}),
    ]
    counter[0] += 1
    frame_taken = root / str(counter[0])
    (frame_taken / "out" / "channel").mkdir(parents=True)
    (frame_taken / "out" / "channel" / "fr1-preview.png").write_bytes(b"old")
    try:
        engine.run("frame", {"video": str(five_mp4), "at": "first", "name": "fr1", "pipeline": "cpu",
                             "out": str(frame_taken / "out" / "channel")}, current, frame_taken)
        frame_existing = "ran"
    except engine.Refused as e:
        frame_existing = str(e).replace(str(frame_taken), "<call>")
    frame_left = sorted(p.name for p in (frame_taken / "out" / "channel").iterdir())
    film_results = film_script(call, root, encode, engine, review_module)
    inputs_refused = {"oversize": [oversize.get("refused"), oversize.get("out")],
                      "noPipeline": no_pipeline.get("refused"),
                      "notImage": not_image.get("refused"), "gif": gif.get("refused"), "huge": huge.get("refused"),
                      "reviewOne": [review_one.get("line"), (review_one.get("review") or {}).get("segments")],
                      "reviewTwo": review_two.get("refused"),
                      "probeExisting": [probe_existing, probe_left],
                      "probeBig": [probe_big.get("refused"), probe_big.get("out")],
                      "tileExisting": [tile_existing, tile_left],
                      "tileBig": [tile_big.get("refused"), tile_big.get("out")]}

    # An existing output: the call's out folder already holds b1.mp4.
    counter[0] += 1
    exists_dir = root / str(counter[0])
    (exists_dir / "out" / "channel").mkdir(parents=True)
    (exists_dir / "out" / "channel" / "b1-sheet.jpg").write_bytes(b"old")
    try:
        engine.run("generate", {**gen, "out": str(exists_dir / "out" / "channel")}, current, exists_dir)
        existing = "ran"
    except engine.Refused as e:
        existing = str(e)

    # The pure functions.
    ops = numpy_ops()
    anchor = np.full((1, 16, 1, 2, 2), 0.5)
    motion = np.full((1, 16, 1, 2, 2), 2.0)
    first = svi.condition(anchor, None, 21, 1, ops)
    later = svi.condition(anchor, motion, 21, 2, ops)
    try:
        svi.condition(anchor, motion, 1, 1, ops)
        overflow = "built"
    except ValueError as e:
        overflow = str(e)
    stock_calls: list[Any] = []

    def stock(*a: Any) -> Any:
        stock_calls.append(a[-1])
        return np.zeros((1, 16, 21, 2, 2)), np.full((1, 20, 21, 2, 2), 3.0)

    prepare = svi.make_prepare(stock, lambda image, device, dtype: anchor, {"motion": motion}, ops)
    noise, cond = prepare("img", 1, 16, 16, 16, 81)
    try:
        prepare("img", 1, last_image="last")
        pinned = "built"
    except ValueError as e:
        pinned = str(e)
    raw = {"blocks.0.self_attn.q.lora_A.default.weight": 1, "blocks.0.self_attn.q.lora_B.default.weight": 2}
    try:
        svi.svi_state_dict({"diffusion_model.blocks.0.x.lora_A.weight": 1}, "odd.safetensors")
        odd = "renamed"
    except ValueError as e:
        odd = str(e)
    t2v_config = {"_class_name": "WanTransformer3DModel", "_diffusers_version": "0.35.0", "num_layers": 40,
                  "in_channels": 16, "num_attention_heads": 40}
    author = {"dim": 5120, "num_layers": 40, "in_dim": 16, "vace_layers": [0, 5, 10], "vace_in_dim": 96}
    try:
        vace.transformer_config(t2v_config, {**author, "in_dim": 36})
        base = "built"
    except ValueError as e:
        base = str(e)
    tail = [Image.new("RGB", (32, 32), (k, k, k)) for k in range(17)]
    window = vace.window_inputs(tail, 81, (32, 32), None)
    ref_window = vace.window_inputs(None, 81, (32, 32), [still])
    try:
        vace.window_inputs(tail[:16], 81, (32, 32), None)
        short_tail = "built"
    except ValueError as e:
        short_tail = str(e)
    released_log: list[str] = []
    owner = type("Vae", (), {})()
    owner.decode = lambda x: released_log.append(f"decode {x}") or f"decoded {x}"
    vace.released(owner, "decode", lambda: released_log.append("released"))
    decoded = owner.decode("z")
    rng = np.random.default_rng(1)
    reference = (rng.random((24, 24, 3)) * 200 + 20).astype(np.uint8)
    source = rng.random((2, 24, 24, 3)) * 0.3 + 0.35
    source[1, :, :, 0] *= 0.5
    matched = engine.mkl_match(source, reference)
    target = reference.reshape(-1, 3) / 255.0
    import review

    texture = (np.random.default_rng(2).random((96, 192, 3)) * 180 + 30).astype(np.uint8)
    lost = np.repeat(texture[None], 30, axis=0)
    lost[20:, 24:72, 48:96] = texture[24:72, 48:96].mean(axis=(0, 1)).astype(np.uint8)
    clipped = np.repeat(texture[None], 20, axis=0)
    clipped[10:, :10] = 255
    still_clip = review.measure(np.repeat(texture[None], 20, axis=0), None, [(0, 10), (10, 20)])
    lost_clip = review.measure(lost, None, [(0, 10), (10, 20), (20, 30)])
    clipped_clip = review.measure(clipped, None, [(0, 10), (10, 20)])
    try:
        review.measure(lost, None, [(0, 10), (12, 30)])
        gap = "measured"
    except ValueError as e:
        gap = str(e)
    # R13's floors (layer 1) on synthetic frames, each built to fail one floor alone: a uniform gray (blank and flat);
    # a smooth ramp across the width (no edges: sharpness alone); columns alternating 126 and 130 (sharp, but a luma
    # std of 2.0: flat alone); a texture whose second segment is tinted (a seam colour step past 20, a corruption) and
    # one tinted mildly (a step under it, kept).
    gray = np.full((10, 96, 192, 3), 128, np.uint8)
    ramp = np.repeat(np.repeat(np.linspace(0, 255, 192).round().astype(np.uint8)[None, None, :, None], 96, axis=1),
                     10, axis=0).repeat(3, axis=3)
    columns = np.where(np.arange(192) % 2 == 0, 126, 130).astype(np.uint8)
    stripes = np.broadcast_to(columns[None, None, :, None], (10, 96, 192, 3)).copy()
    tinted = np.repeat(texture[None], 20, axis=0).astype(np.int16)
    mild = tinted.copy()
    tinted[10:, :, :, 0] += 60
    tinted[10:, :, :, 2] -= 60
    mild[10:, :, :, 0] += 12
    floor_clips = {
        "blank": review.measure(gray, None, [(0, 10)]),
        "ramp": review.measure(ramp, None, [(0, 10)]),
        "stripes": review.measure(stripes, None, [(0, 10)]),
        "corrupt": review.measure(np.clip(tinted, 0, 255).astype(np.uint8), None, [(0, 10), (10, 20)]),
        "mild": review.measure(np.clip(mild, 0, 255).astype(np.uint8), None, [(0, 10), (10, 20)]),
    }
    # R13's fifth floor, fineRise (D183; evals/probes/degradation-measures-2026-11-19/): a smooth texture — the noise
    # averaged over 5 x 5 pixels, so it has little power near the pixel scale — whose segment 2 has a mesh of rows
    # alternating +12 and -12 laid over it (power at 0.5 cycles a pixel: refused), or a faint one of +1 and -1 (kept);
    # and the strong mesh in a film's cut after a `cut` seam, where the later item is its own base (kept).
    kernel = np.ones(5) / 5
    smooth = np.apply_along_axis(lambda r: np.convolve(r, kernel, mode="same"), 1, texture.astype(np.float64))
    smooth = np.apply_along_axis(lambda c: np.convolve(c, kernel, mode="same"), 0, smooth)
    rows = np.where(np.arange(96) % 2 == 0, 1.0, -1.0)[:, None, None]

    def meshed(amplitude: float) -> Any:
        clip = np.repeat(smooth[None], 20, axis=0)
        clip[10:] += amplitude * rows
        return np.clip(clip, 0, 255).round().astype(np.uint8)

    strong, faint = meshed(12.0), meshed(1.0)
    mesh_clips = {
        "mesh": review.measure(strong, None, [(0, 10), (10, 20)]),
        "faint": review.measure(faint, None, [(0, 10), (10, 20)]),
        "afterCut": review.measure(strong, None, [(0, 10), (10, 20)], {"transitions": ["cut"], "own": [(0, 10), (10, 20)]}),
        "continuous": review.measure(strong, None, [(0, 10), (10, 20)],
                                     {"transitions": ["continuous"], "own": [(0, 10), (10, 20)]}),
        "flat": review.measure(gray.repeat(2, axis=0), None, [(0, 10), (10, 20)]),
    }

    def floored(transition: str | None = None, **changes: float | None) -> list[Any]:
        """keep_of on two segments that hold every floor exactly at its limit, but for `changes` to segment 2; the seam
        between them named `transition` (a film's cut's), or naming none (a clip's)."""
        at = {"sharpness": review.LIMITS["sharpnessMin"], "lumaStd": review.LIMITS["lumaStdMin"],
              "clipped": review.LIMITS["clippedMax"], "fineRise": review.LIMITS["fineRiseMax"]}
        seam = {"deltaE": changes.pop("seam", review.LIMITS["seamDeltaEMax"]),
                **({} if transition is None else {"transition": transition})}
        return list(review.keep_of([dict(at), {**at, **changes}], [seam]))

    floor_edges = {
        "atEveryLimit": floored(),
        "sharpness": floored(sharpness=19.99),
        "lumaStd": floored(lumaStd=2.999),
        "clipped": floored(clipped=0.06001),
        "seam": floored(seam=20.001),
        # A film's cut (R22; the short unit-test review of dbf5dfea, R1-SEM-001): the floor holds at a continuous seam
        # alone; a cut, a dissolve and a fade over it are kept.
        "seamContinuous": floored("continuous", seam=20.001),
        "seamCut": floored("cut", seam=20.001),
        "seamDissolve": floored("dissolve", seam=20.001),
        "seamFade": floored("fade", seam=20.001),
        "fineRise": floored(fineRise=0.57001),
        "fineRiseNull": floored(fineRise=None),
    }
    probe_one = review.probe_frames([(0, 151)])
    probe_many = review.probe_frames([(0, 81), (81, 157), (157, 233)])
    probe_small = list(Image.open(io.BytesIO(review.probe_jpeg(texture))).size)
    try:
        review.probe_jpeg((np.random.default_rng(3).random((1200, 1600, 3)) * 255).astype(np.uint8))
        probe_big = "encoded"
    except ValueError as e:
        probe_big = str(e)
    # The comparison tiles (R12): a 320 x 320 clip, flat gray but for a still textured patch at x 32-112, y 40-120 and
    # a patch of fresh noise every frame at x 200-300, y 180-280; segment 2 tints the whole picture blue.
    tile_rng = np.random.default_rng(4)
    tiled = np.full((20, 320, 320, 3), 120, np.uint8)
    tiled[:, 40:120, 32:112] = (tile_rng.random((80, 80, 3)) * 200 + 20).astype(np.uint8)
    tiled[:, 180:280, 200:300] = (tile_rng.random((20, 100, 100, 3)) * 200 + 20).astype(np.uint8)
    tiled[10:, :, :, 2] = np.clip(tiled[10:, :, :, 2].astype(np.int16) + 60, 0, 255).astype(np.uint8)
    tile_review = review.measure(tiled, None, [(0, 10), (10, 20)])
    tile_compare = tile_review["compares"][0]
    with Image.open(io.BytesIO(review.compare_jpeg(tiled, tile_compare, tile_review["regions"]))) as im:
        tile_size, tile_format = list(im.size), im.format
        tile = np.asarray(im.convert("RGB")).astype(np.float64)

    def panel_error(row: int, column: int, frame: int, kind: str | None) -> float:
        """The mean error of one panel of the tile against what it should show: the whole frame fitted, or the region
        enlarged ZOOM times; the label's band left out."""
        shown = tile[row * review.PANEL + 16:(row + 1) * review.PANEL, column * review.PANEL:(column + 1) * review.PANEL]
        source = Image.fromarray(tiled[frame])
        if kind is None:
            want = source.resize((review.PANEL, review.PANEL), Image.Resampling.LANCZOS)
        else:
            x0, y0, x1, y1 = tile_review["regions"][kind]
            want = source.crop((x0, y0, x1, y1)).resize((review.PANEL, review.PANEL), Image.Resampling.NEAREST)
        return round(float(np.abs(np.asarray(want, np.float64)[16:] - shown).mean()), 1)

    def label_error(row: int, column: int, label: str) -> float:
        """The mean error of one panel's label band against `label` drawn as compare_jpeg draws it: white text on a
        black box at the panel's top-left corner."""
        from PIL import ImageDraw

        width = 8 + 6 * len(label)
        band = Image.new("RGB", (width + 1, 15), (0, 0, 0))
        ImageDraw.Draw(band).text((4, 2), label, fill=(255, 255, 255))
        x, y = column * review.PANEL, row * review.PANEL
        shown = tile[y:y + 15, x:x + width + 1]
        return round(float(np.abs(np.asarray(band, np.float64) - shown).mean()), 1)

    rows_named = ("", " still x2", " moving x2")
    label_errors = {"own": [label_error(r, c, f"segment {s}{w}") for r, w in enumerate(rows_named)
                            for c, s in enumerate((1, 2))],
                    "swapped": [label_error(r, c, f"segment {s}{w}") for r, w in enumerate(rows_named)
                                for c, s in enumerate((2, 1))]}
    a, b = tile_compare["frames"]
    tile_errors = {"own": [panel_error(r, c, f, k) for r, k in enumerate((None, "still", "moving"))
                           for c, f in enumerate((a, b))],
                   "swapped": [panel_error(r, c, f, k) for r, k in enumerate((None, "still", "moving"))
                               for c, f in enumerate((b, a))]}
    bound = review.MAX_IMAGE_BYTES
    review.MAX_IMAGE_BYTES = 1000
    try:
        review.compare_jpeg(tiled, tile_compare, tile_review["regions"])
        tile_big = "encoded"
    except ValueError as e:
        tile_big = str(e)
    finally:
        review.MAX_IMAGE_BYTES = bound
    small = review.measure(np.repeat(texture[None], 20, axis=0), None, [(0, 10), (10, 20)])
    tiles = {"compares": tile_review["compares"], "regions": tile_review["regions"], "size": tile_size,
             "format": tile_format, "errors": tile_errors, "labels": label_errors, "big": tile_big,
             "one": review.compares(review.probe_frames([(0, 151)])), "smallRegions": small["regions"],
             "names": [engine.compare_names("b2r", 1), engine.compare_names("b2r", 3)]}
    lightning_log: list[Any] = []

    class LoraPipe:
        """A pipe for engine.lightning and engine.load_i2v: each load_lora_weights recorded, its adapters as given."""

        def __init__(self, adapters: dict[str, list[str]] | None = None, layers: dict[str, int] | None = None) -> None:
            self.adapters, self.layers = adapters, layers or {}
            self.loaded: dict[str, list[str]] = {"transformer": [], "transformer_2": []}
            self.transformer = Slot(self, "transformer")
            self.transformer_2 = Slot(self, "transformer_2")
            self.scheduler = type("S", (), {"config": {"shift": 1.0}})()

        def load_lora_weights(self, source: Any, **kwargs: Any) -> None:
            slot = "transformer_2" if kwargs.get("load_into_transformer_2") else "transformer"
            lightning_log.append([source if isinstance(source, str) else sorted(source), kwargs])
            self.loaded[slot].append(kwargs["adapter_name"])

        def get_list_adapters(self) -> dict[str, list[str]]:
            return self.adapters if self.adapters is not None else self.loaded

        def to(self, device: str) -> "LoraPipe":
            lightning_log.append(["to", device])
            return self

    class Slot:
        def __init__(self, pipe: "LoraPipe", name: str) -> None:
            self.pipe, self.name = pipe, name

        def modules(self) -> list[Any]:
            adapter = "svi" if self.name == "transformer" else "svi_2"
            count = self.pipe.layers.get(adapter, 1)
            return [type("M", (), {"lora_A": {adapter: 1}})() for _ in range(count)]

    def outcome(fn: Any) -> Any:
        try:
            fn()
            return "ok"
        except RuntimeError as e:
            return str(e)

    lightning_ok = outcome(lambda: engine.lightning(Path("/m/l"))(LoraPipe()))
    lightning_calls = list(lightning_log)
    lightning_missing = outcome(lambda: engine.lightning(Path("/m/l"))(LoraPipe({"transformer": ["lightning"]})))
    # load_i2v with torch, diffusers and safetensors faked: SVI's files hold one pair each.
    fake_modules = {
        "torch": type(sys)("torch"), "diffusers": type(sys)("diffusers"),
        "safetensors": type(sys)("safetensors"), "safetensors.torch": type(sys)("safetensors.torch"),
    }
    fake_modules["torch"].bfloat16 = "bf16"
    made: list[Any] = []
    fake_modules["diffusers"].WanImageToVideoPipeline = type("W", (), {"from_pretrained": staticmethod(
        lambda folder, **kw: made[-1])})
    fake_modules["diffusers"].FlowMatchEulerDiscreteScheduler = type("F", (), {"from_config": staticmethod(
        lambda config, shift: ["euler", shift])})
    fake_modules["safetensors.torch"].load_file = lambda path: dict(raw)
    saved_modules = {k: sys.modules.get(k) for k in fake_modules}
    sys.modules.update(fake_modules)
    saved_rife = engine.rife.load
    engine.rife.load = lambda folder, device: between
    i2v_dirs = {i: Path(f"/m/{i}") for i in engine.SETS["i2v"]}

    def load_i2v(pipe: Any) -> Any:
        made.append(pipe)
        del lightning_log[:]
        result = outcome(lambda: engine.load_i2v(i2v_dirs, root))
        return [result, list(lightning_log), getattr(pipe, "scheduler", None)]

    try:
        i2v_ok = load_i2v(LoraPipe())
        i2v_short = load_i2v(LoraPipe(layers={"svi": 0}))
        i2v_missing = load_i2v(LoraPipe({"transformer": ["lightning", "svi"], "transformer_2": ["lightning_2"]}))
    finally:
        engine.rife.load = saved_rife
        for k, v in saved_modules.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v
    pure = {
        "lightning": [lightning_ok, lightning_calls, lightning_missing],
        "loadI2v": [i2v_ok, i2v_short[0], i2v_missing[0]],
        "reviewStill": still_clip,
        "reviewLost": lost_clip,
        "reviewClipped": clipped_clip,
        "reviewGap": gap,
        "floorClips": {k: {"perSegment": v["perSegment"], "seams": v["seams"], "keep": v["keep"],
                           "reasons": v["reasons"]} for k, v in floor_clips.items()},
        "floorEdges": floor_edges,
        "meshClips": {k: {"fineRise": [p["fineRise"] for p in v["perSegment"]], "keep": v["keep"],
                          "reasons": v["reasons"]} for k, v in mesh_clips.items()},
        "fineConstants": [review.FINE_BLOCK, list(review.FINE_HIGH), list(review.FINE_MID), review.FINE_TEXTURED,
                          review.FINE_PERCENTILE],
        "probes": [probe_one, probe_many, probe_small, probe_big],
        "tiles": tiles,
        "stillsOfLost": lost_clip["stills"],
        "sixFrames": review.six_frames(721),
        "first": {"shape": list(first.shape), "frames": [float(first[0, :, f].mean()) for f in range(3)],
                  "zeros": float(np.abs(first[0, :, 1:]).sum())},
        "later": {"shape": list(later.shape), "frames": [float(later[1, :, f].mean()) for f in range(3)]},
        "overflow": overflow,
        "prepare": {"noise": list(noise.shape), "shape": list(cond.shape), "mask": float(cond[0, :4].mean()),
                    "frames": [float(cond[0, 4:, f].mean()) for f in range(3)], "stockLastImage": stock_calls},
        "pinned": pinned,
        "renamed": sorted(svi.svi_state_dict(raw, "svi.safetensors")),
        "pairs": svi.lora_pairs(svi.svi_state_dict(raw, "svi.safetensors")),
        "odd": odd,
        "vaceConfig": vace.transformer_config(t2v_config, author),
        "vaceBase": base,
        "vaceQ8": vace_q8(vace, root),
        "window": {"video": [described(v) for v in window["video"][15:19]], "videoLength": len(window["video"]),
                   "mask": [described(m) for m in window["mask"][15:19]], "maskLength": len(window["mask"]),
                   "keys": sorted(window)},
        "refWindow": {"keys": sorted(ref_window), "references": [described(r) for r in ref_window["reference_images"]]},
        "shortTail": short_tail,
        "released": [decoded, released_log],
        "schedule": [[i, round(t, 4)] for i, t in __import__("rife").schedule(9, 16, 30)],
        "scheduleCount": len(__import__("rife").schedule(81, 16, 30)),
        "same": __import__("rife").interpolate(np.zeros((3, 2, 2, 3), np.uint8), 16, 16, between).shape[0],
        "mkl": {"meanError": [float(np.abs(f.reshape(-1, 3).mean(axis=0) - target.mean(axis=0)).max()) for f in matched],
                "covError": [float(np.abs(np.cov(f.reshape(-1, 3), rowvar=False) - np.cov(target, rowvar=False)).max())
                             for f in matched]},
        "extendWindows": {f"{rung}/{mode}/{'video' if from_video else 'still'}/{seconds}":
                          list(engine.extend_windows(seconds, rung, mode, from_video))
                          for rung, mode, from_video, seconds in (
                              ("svi", "extend", True, 5), ("svi", "extend", True, 6), ("svi", "extend", True, 24),
                              ("svi", "extend", False, 24), ("svi", "reference", True, 6),
                              ("vace", "extend", True, 4), ("vace", "extend", True, 5), ("vace", "extend", True, 24),
                              ("vace", "reference", True, 5), ("vace", "reference", True, 6),
                              ("vace", "reference", True, 24))},
        "vaceMaxSeconds": [engine.vace_max_seconds("extend"), engine.vace_max_seconds("reference")],
        "aspectOf": [engine.aspect_of(*s) for s in ((640, 640), (1920, 1080), (1080, 1920), (1000, 900), (4, 3))],
        "outputCount": [encode.output_count(n, 16, 30) for n in (81, 157, 385)],
        "vbv": encode.vbv(81 / 16),
        "existing": existing,
        "stripsExisting": [strips_existing, strips_left],
        "stripsCells": {"count": len(cells_seen), "maxError": round(max(c["error"] for c in cells_seen), 1),
                        "dimmestLabel": min(c["label"] for c in cells_seen), "crop": figure["crop"],
                        "cell": figure["cell"]},
        "inputsRefused": inputs_refused,
        **film_results,
        "frame": {"first": frame_first, "last": frame_last,
                  "refused": [[r.get("refused"), r.get("out")] for r in frame_refused],
                  "existing": [frame_existing, frame_left]},
        "fiveFigures": {"line": five_call.get("line"), "out": five_call.get("out"),
                        "figures": [[f["n"], f["kind"], f["still"], f["images"]]
                                    for f in (five_call.get("strips") or {"figures": []})["figures"]],
                        "longest": [len(longest), longest_read], "max": strips_module.MAX_FIGURES},
        "stripsPure": {
            "window30": strips_module.window(60, 151, 30.0)[:3] + [len(strips_module.window(60, 151, 30.0))],
            "window16": [len(strips_module.window(40, 81, 16.0)), strips_module.window(40, 81, 16.0)[0]],
            "windowShort": strips_module.window(5, 20, 30.0),
            "windowEnd": strips_module.window(150, 151, 30.0)[-1],
            "crop": [list(strips_module.crop_box([412, 180, 470, 430], 832, 480)),
                     list(strips_module.crop_box([0, 0, 1000, 1000], 832, 480)),
                     list(strips_module.crop_box([990, 990, 1000, 1000], 832, 480))],
            "cell": [list(strips_module.cell_size((0, 0, 40, 30))), list(strips_module.cell_size((0, 0, 832, 480))),
                     list(strips_module.cell_size((0, 0, 400, 100)))],
            "names": strips_module.image_names("b1s", 2, 3),
        },
    }
    return {"results": results, "pure": pure}


def main(folder: str, work: str) -> int:
    """body under the standard library's coverage recorder for engine.py, strips.py, review.py (since the short
    unit-test review of d8bc3578, R1-COV-001), film.py and encode.py (since dbf5dfea's, R1-COV-001) (tests/unit/fixtures/py-cover.py's
    `recording`; the short unit-test review of 7f7486dc, R1-COV-001), the report printed beside the results."""
    import importlib.util

    spec = importlib.util.spec_from_file_location("py_cover", Path(__file__).with_name("py-cover.py"))
    cover = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cover)
    measured = {name: os.path.join(folder, f"{name}.py") for name in ("engine", "strips", "review", "film", "encode")}
    data = {path: os.path.join(work, f"{name}.cover") for name, path in measured.items()}
    with cover.recording(data):
        out = body(folder, work)
    out["coverage"] = {name: cover.report(data[path], path) for name, path in measured.items()}
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1], sys.argv[2]))
