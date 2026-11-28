"""Every rung of the image_generation ladders on fake libraries (docs/plans/image-generation.md R10, A9).

``python3 -I -B image-generation-pipelines.py <the images folder>`` — installs fake ``torch``, ``diffusers`` and
``transformers`` modules in ``sys.modules`` (the unit suite never loads any of them), imports ``pipelines`` from that
folder, and for each rung of each command:

- runs its ``load`` over the folders ``/m/<catalogue id>`` of exactly its ``MODEL_IDS``, recording every class's
  ``from_pretrained`` (the class, the path, its keyword arguments), every constructor, every ``to`` and every LoRA
  call, an object named in a record by its class and the path it came from (``Class(/m/id/sub)``);
- calls its ``generate`` (prompt ``"  a blue mug  "``, aspect ``portrait``, seed 7) or ``edit`` (a 640 x 480 RGB
  image, instruction ``" add steam "``, seed 7) on the pipeline it loaded, recording the pipeline's call (a function
  argument shown as ``step callback``);
- runs the step callback it passed, as diffusers does, once per step (``callback_on_step_end(pipe, i, t, tensors)``,
  ``i`` from 0, each call's return what the pipeline reads ``latents`` back from) or as HiDream-O1's ``generate_image``
  does (``callback(i, total, preview)``), and keeps what the rung wrote on stderr meanwhile, line by line, under
  ``steps`` (docs/plans/image-generation.md R25);

HiDream-O1's two rungs keep their own loader (its eleven adaptations are image-generation-adaptations.py's); they are
called on a recording stand-in for ``(model, processor, generate_image)``. HiDream-E1-1's vendored pipeline module is a
fake installed under the private name it is loaded as. Then the named adaptations shared between rungs, each on its
fake. Prints one JSON object. Driven by tests/unit/image-generation-engine.test.ts; Pillow and the standard library only.
"""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import sys
import types
from pathlib import Path
from typing import Any

from PIL import Image

records: list[list[Any]] = []
#: Whether each step callback call returned the very tensors dict it was given, as diffusers reads them back.
returned_tensors: list[bool] = []


def label(value: Any) -> Any:
    """A value as the records show it: a fake by its label, a path as text, an image by its size and mode."""
    if isinstance(value, Fake):
        return value.label
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, Image.Image):
        return f"image {value.width}x{value.height} {value.mode}"
    if isinstance(value, dict):
        return {k: label(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [label(v) for v in value]
    if isinstance(value, Generator):
        return value.label
    if isinstance(value, types.FunctionType):
        return "step callback"
    return value


# --- A fake torch: dtypes as names, the seeded CPU generator, Metal's cache. ---


class Generator:
    def __init__(self, device: str) -> None:
        self.label = f"Generator({device})"

    def manual_seed(self, seed: int) -> "Generator":
        self.label += f".manual_seed({seed})"
        return self


torch = types.ModuleType("torch")
torch.bfloat16 = "bfloat16"  # type: ignore[attr-defined]
torch.float32 = "float32"  # type: ignore[attr-defined]
torch.float64 = "float64"  # type: ignore[attr-defined]
torch.Generator = Generator  # type: ignore[attr-defined]
sys.modules["torch"] = torch


# --- Fake diffusers and transformers: any class name, recorded. ---

#: The configs a fake scheduler carries: I1-Full's UniPC (hidream-i1-full-scheduler's scheduler_config.json).
CONFIGS = {"UniPCMultistepScheduler": {"flow_shift": 3.0, "num_train_timesteps": 1000}}


class Fake:
    """An object a fake class made: it records its moves and calls, and returns one image when called."""

    def __init__(self, cls: str, where: str) -> None:
        self.label = f"{cls}({where})"
        self.config = dict(CONFIGS.get(cls, {}))

    def to(self, device: str) -> "Fake":
        records.append(["to", self.label, device])
        return self

    def load_lora_weights(self, *args: Any, **kwargs: Any) -> None:
        records.append(["load_lora_weights", self.label, label(list(args)), label(kwargs)])

    def set_adapters(self, *args: Any, **kwargs: Any) -> None:
        records.append(["set_adapters", self.label, label(list(args)), label(kwargs)])

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        # The pipeline module's torch at the call, read through the class's module: LongCat's float64 shim shows here.
        module_torch = getattr(sys.modules[type(self).__module__], "torch", None)
        float64 = None if module_torch is None else module_torch.float64
        records.append(["call", self.label, label(list(args)), label(kwargs), float64])
        callback = kwargs.get("callback_on_step_end")
        # As diffusers does before its loop: `self._num_timesteps = len(timesteps)`, read as `num_timesteps`.
        self.num_timesteps = kwargs["num_inference_steps"]
        for i in range(kwargs["num_inference_steps"] if callback is not None else 0):
            tensors = {"latents": "the latents"}
            returned_tensors.append(callback(self, i, 1000 - i, tensors) is tensors)
        return types.SimpleNamespace(images=[Image.new("RGB", (64, 48), (128, 128, 128))])


def fake_class(library: str, name: str) -> type:
    """A class named `name` in `library`: `from_pretrained` and its constructor each record and make one Fake."""

    def from_pretrained(cls: type, path: Any, *args: Any, **kwargs: Any) -> Fake:
        records.append(["from_pretrained", name, label(path), label(list(args)), label(kwargs)])
        made = Fake.__new__(cls)
        Fake.__init__(made, name, str(path))
        return made

    def construct(self: Fake, *args: Any, **kwargs: Any) -> None:
        records.append(["new", name, label(list(args)), label(kwargs)])
        Fake.__init__(self, name, "new")

    return type(name, (Fake,), {"from_pretrained": classmethod(from_pretrained), "__init__": construct,
                                "__module__": library})


class Library(types.ModuleType):
    def __getattr__(self, name: str) -> type:
        if name.startswith("__"):
            raise AttributeError(name)
        cls = fake_class(self.__name__, name)
        setattr(self, name, cls)
        return cls


for library in ("diffusers", "transformers"):
    sys.modules[library] = Library(library)
sys.modules["diffusers"].torch = torch  # type: ignore[attr-defined]  # what LongCat's pipeline module imports


def main(folder: str) -> None:
    sys.path.insert(0, folder)
    pipelines = importlib.import_module("pipelines")
    common = importlib.import_module("pipelines.common")
    hidream_o1 = importlib.import_module("pipelines.hidream_o1")

    # HiDream-E1-1's vendored module, as it is found once loaded.
    e1 = types.ModuleType("hidream_e1_pipeline")
    e1.HiDreamImageEditingPipeline = fake_class("hidream_e1_pipeline", "HiDreamImageEditingPipeline")  # type: ignore[attr-defined]  # noqa: E501
    e1.torch = torch  # type: ignore[attr-defined]
    sys.modules["hidream_e1_pipeline"] = e1

    o1_calls: list[dict[str, Any]] = []
    o1_refs: list[str] = []
    o1_previews: list[int] = []

    def preview() -> None:
        o1_previews.append(1)

    def generate_image(**kw: Any) -> Any:
        """generate_image's stand-in: each reference file read while the call runs, by its format, size and mode."""
        seen = []
        for ref in kw["ref_image_paths"]:
            o1_refs.append(ref)
            with Image.open(ref) as im:
                seen.append([Path(ref).name, im.format, im.width, im.height, im.mode])
        o1_calls.append({**label({k: v for k, v in kw.items() if k not in ("model", "ref_image_paths")}),
                         "model": [type(kw["model"]).__name__, kw["model"]._model], "ref_image_paths": seen})
        for i in range(kw["num_inference_steps"]):  # the vendored loop: callback(step_idx, len(timesteps), preview)
            kw["callback"](i, kw["num_inference_steps"], preview)
        return Image.new("RGB", (1792, 2304), (128, 128, 128))

    out: dict[str, Any] = {}
    steps: dict[str, Any] = {}
    for command, rungs in pipelines.LADDERS.items():
        for m in rungs:
            records.clear()
            dirs = {i: Path(f"/m/{i}") for i in m.MODEL_IDS}
            if m.load is hidream_o1.load:
                pipe = ("the model", "the processor", generate_image)
                load: list[Any] = []
            else:
                pipe = m.load(dirs)
                load = list(records)
            records.clear()
            returned_tensors.clear()
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr):
                if command == "generate":
                    image = m.generate(pipe, "  a blue mug  ", "portrait", 7)
                else:
                    image = m.edit(pipe, Image.new("RGB", (640, 480), (10, 20, 30)), " add steam ", 7)
            out[f"{command} {m.PIPELINE}"] = {"load": load, "call": list(records) or o1_calls[-1:],
                                              "result": label(image)}
            steps[f"{command} {m.PIPELINE}"] = {"lines": stderr.getvalue().splitlines(),
                                                "returned_tensors": sorted(set(returned_tensors))}

    # The shared adaptations, each on its fake.
    records.clear()
    tokenizer = common.right_padded_tokenizer(Path("/m/llama"))
    scheduler = common.euler_for_unipc(sys.modules["diffusers"].UniPCMultistepScheduler.from_pretrained("/m/s"))
    try:
        common.euler_for_unipc(sys.modules["diffusers"].FlowMatchEulerDiscreteScheduler.from_pretrained("/m/t"))
        unshifted = "not refused"
    except RuntimeError as e:
        unshifted = str(e)
    pipeline_module = types.ModuleType("a_pipeline_module")
    pipeline_module.torch = torch  # type: ignore[attr-defined]
    with common.float64_as_float32(pipeline_module):
        inside = [pipeline_module.torch.float64, pipeline_module.torch.bfloat16]
    after = pipeline_module.torch is torch
    with contextlib.suppress(KeyError):
        with common.float64_as_float32(pipeline_module):
            raise KeyError("a failing call")
    after_failure = pipeline_module.torch is torch
    omnigen = importlib.import_module("pipelines.omnigen_v1")
    out["adaptations"] = {
        "records": list(records),
        "tokenizer": label(tokenizer),
        "euler": label(scheduler),
        "unshifted": unshifted,
        "float64_inside": inside,
        "torch_restored": [after, after_failure],
        "placeholder": [omnigen.with_image_placeholder(" add steam "), omnigen.with_image_placeholder(""),
                        omnigen.with_image_placeholder("put <img><|image_1|></img> on a table")],
        "suffix": [common.with_suffix(" a ", " b "), common.with_suffix("a", ""), common.with_suffix("", "b")],
        "fit": [common.fit_to_megapixels(640, 480, 768 * 768), common.fit_to_megapixels(4000, 10, 1024 * 1024),
                common.fit_to_megapixels(1, 1, 589_824)],
        "e1_vendored": [str(importlib.import_module("pipelines.hidream_e1_1").VENDORED.relative_to(Path(folder).resolve()))],
        # O1's edit reference is a temporary file: gone once the call returns.
        "o1_refs_left": [Path(r).exists() for r in o1_refs],
    }
    # on_step_end prints the pipeline's own timestep count, not the rung's STEPS: a pipeline of 7 timesteps.
    seven = types.SimpleNamespace(num_timesteps=7)
    direct = io.StringIO()
    with contextlib.redirect_stderr(direct):
        common.on_step_end(seven, 0, 999, {})
        common.on_step_end(seven, 6, 1, {})
    out["steps"] = {**steps, "o1_previews_asked": len(o1_previews), "seven_timesteps": direct.getvalue().splitlines()}
    print(json.dumps(out))


if __name__ == "__main__":
    main(sys.argv[1])
