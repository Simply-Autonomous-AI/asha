"""HiDream-O1's eleven adaptations on fake modules (docs/plans/archive/text-to-image.md R4, A4).

``python3 -I -B image-generation-adaptations.py <the images folder>`` — installs fake ``torch`` and ``transformers`` modules
in ``sys.modules`` (the unit suite never loads either), imports ``engine`` (for its offline variables) and the O1 rung's
``pipelines.hidream_o1`` (where the adaptations live since image-generation R10) from that folder, runs each
adaptation on a fake vendored namespace and prints one JSON object: what each one rebound, as values the test compares
exactly.
Driven by tests/unit/image-generation-engine.test.ts; standard library only.
"""

from __future__ import annotations

import contextlib
import importlib
import json
import os
import sys
import types
from typing import Any


# --- A fake torch: just what the adaptations touch. ---

autocasts: list[tuple[str, bool]] = []


class Device:
    def __init__(self, kind: str) -> None:
        self.type = kind


class Tensor:
    """A 1-d list of floats on a named device, with the arithmetic restore_vision_rope uses."""

    def __init__(self, values: list[float], device: str = "cpu", dtype: str = "float32", meta: bool = False) -> None:
        self.values = list(values)
        self.device = Device(device)
        self.dtype = dtype
        self.is_meta = meta

    def numel(self) -> int:
        return len(self.values)

    def __truediv__(self, other: float) -> "Tensor":
        return Tensor([v / other for v in self.values], self.device.type, self.dtype)

    def __rpow__(self, base: float) -> "Tensor":
        return Tensor([base**v for v in self.values], self.device.type, self.dtype)

    def __rtruediv__(self, num: float) -> "Tensor":
        return Tensor([num / v for v in self.values], self.device.type, self.dtype)

    def to(self, device: Any = None, dtype: Any = None) -> "Tensor":
        kind = device.type if isinstance(device, Device) else (device or self.device.type)
        return Tensor(self.values, kind, dtype or self.dtype, self.is_meta)

    def cpu(self) -> "Tensor":
        return self.to("cpu")

    def copy_(self, other: "Tensor") -> "Tensor":
        self.values = list(other.values)
        return self


torch = types.ModuleType("torch")
torch.Tensor = Tensor  # type: ignore[attr-defined]
torch.float = "float32"  # type: ignore[attr-defined]
torch.arange = lambda start, stop, step, dtype=None: Tensor([float(v) for v in range(start, stop, step)], dtype=dtype or "float32")  # type: ignore[attr-defined]  # noqa: E501


@contextlib.contextmanager
def autocast(device_type: str, enabled: bool = True):  # type: ignore[no-untyped-def]
    autocasts.append((device_type, enabled))
    yield


torch.autocast = autocast  # type: ignore[attr-defined]
torch.no_grad = contextlib.nullcontext  # type: ignore[attr-defined]
sys.modules["torch"] = torch


# --- A fake transformers: the RoPE table and Qwen3-VL's own default function. ---


def transformers_default(*args: object) -> str:
    return "transformers' default"


def transformers_linear(*args: object) -> str:
    return "linear"


TRANSFORMERS_TABLE = {"linear": transformers_linear}
for name in ("transformers", "transformers.modeling_rope_utils", "transformers.models", "transformers.models.qwen3_vl",
             "transformers.models.qwen3_vl.modeling_qwen3_vl"):
    sys.modules[name] = types.ModuleType(name)
sys.modules["transformers.modeling_rope_utils"].ROPE_INIT_FUNCTIONS = TRANSFORMERS_TABLE  # type: ignore[attr-defined]


class TransformersRotary:
    compute_default_rope_parameters = staticmethod(transformers_default)


sys.modules["transformers.models.qwen3_vl.modeling_qwen3_vl"].Qwen3VLTextRotaryEmbedding = TransformersRotary  # type: ignore[attr-defined]  # noqa: E501


def load_o1(folder: str) -> types.ModuleType:
    """The O1 rung's module, after engine.py (which sets the offline variables on import)."""
    sys.path.insert(0, folder)
    importlib.import_module("engine")
    return importlib.import_module("pipelines.hidream_o1")


def main(folder: str) -> None:
    engine = load_o1(folder)
    out: dict[str, object] = {"offline": [os.environ.get("HF_HUB_OFFLINE"), os.environ.get("TRANSFORMERS_OFFLINE")]}

    # 1. give_default_rope: the vendored namespace gets "default", transformers' own table is untouched.
    class VendoredRotary:
        def forward(self, x: Tensor, position_ids: object) -> str:
            return f"forward on {x.device.type}"

    qvl = types.SimpleNamespace(ROPE_INIT_FUNCTIONS={"linear": transformers_linear}, Qwen3VLTextRotaryEmbedding=VendoredRotary)
    engine.give_default_rope(qvl)
    engine.give_default_rope(qvl)
    out["give_default_rope"] = {
        "vendored_keys": sorted(qvl.ROPE_INIT_FUNCTIONS),
        "vendored_default_is_transformers": qvl.ROPE_INIT_FUNCTIONS["default"] is transformers_default,
        "transformers_keys": sorted(TRANSFORMERS_TABLE),
        "class_default": VendoredRotary.compute_default_rope_parameters(),
    }

    # 2. adapt_causal_mask: input_embeds renamed, cache_position dropped, wrapped once.
    seen: list[dict[str, object]] = []

    def real_mask(**kw: object) -> str:
        seen.append(kw)
        return "mask"

    qvl.create_causal_mask = real_mask
    engine.adapt_causal_mask(qvl)
    wrapped = qvl.create_causal_mask
    engine.adapt_causal_mask(qvl)
    result = qvl.create_causal_mask(input_embeds=1, cache_position=2, attention_mask=3)
    out["adapt_causal_mask"] = {"result": result, "real_got": seen, "wrapped_once": qvl.create_causal_mask is wrapped}

    # 3. fp32_rope_on_mps: autocast off on mps around the forward, untouched on cpu.
    engine.fp32_rope_on_mps(qvl)
    engine.fp32_rope_on_mps(qvl)
    rotary = VendoredRotary()
    on_mps = rotary.forward(Tensor([0.0], "mps"), None)
    after_mps = list(autocasts)
    on_cpu = rotary.forward(Tensor([0.0], "cpu"), None)
    out["fp32_rope_on_mps"] = {"mps": on_mps, "cpu": on_cpu, "autocasts_mps": after_mps, "autocasts_after_cpu": list(autocasts)}

    # 4. unipc_step_on_cpu: the step runs on cpu tensors, its result back on the sample's device.
    calls: list[list[str]] = []

    class StepOut:
        def __init__(self, prev: Tensor) -> None:
            self.prev_sample = prev

    class Scheduler:
        def step(self, model_output: Tensor, timestep: object, sample: Tensor, *args: object, return_dict: bool = True,
                 **kwargs: object) -> object:
            calls.append([model_output.device.type, sample.device.type])
            return StepOut(sample) if return_dict else (sample, "extra")

    unipc = types.SimpleNamespace(FlowUniPCMultistepScheduler=Scheduler)
    engine.unipc_step_on_cpu(unipc)
    engine.unipc_step_on_cpu(unipc)
    scheduler = Scheduler()
    as_dict = scheduler.step(Tensor([1.0], "mps"), 5, Tensor([2.0], "mps"))
    as_tuple = scheduler.step(Tensor([1.0], "mps"), 5, Tensor([2.0], "mps"), return_dict=False)
    on_cpu_step = scheduler.step(Tensor([1.0], "cpu"), 5, Tensor([2.0], "cpu"))
    out["unipc_step_on_cpu"] = {
        "original_saw": calls,
        "dict_prev_device": as_dict.prev_sample.device.type,
        "tuple": [as_tuple[0].device.type, as_tuple[1]],
        "cpu_prev_device": on_cpu_step.prev_sample.device.type,
    }

    # 5. add_special_tokens: the five attributes generate_image reads.
    tokenizer = types.SimpleNamespace()
    engine.add_special_tokens(tokenizer)
    out["add_special_tokens"] = vars(tokenizer)

    # 6. refuse_partial_load: the exact message; a clean load passes.
    engine.refuse_partial_load({"missing_keys": [], "unexpected_keys": None, "mismatched_keys": []})
    try:
        engine.refuse_partial_load({"missing_keys": ["b", "a", "c", "d"], "unexpected_keys": ["x"]})
        out["refuse_partial_load"] = "not refused"
    except RuntimeError as e:
        out["refuse_partial_load"] = str(e)

    # 7–8. realias_rope and restore_vision_rope over a fake module tree.
    class TextRotary:
        def __init__(self) -> None:
            self.inv_freq = Tensor([1.0, 2.0], "cpu")
            self.original_inv_freq = Tensor([0.0, 0.0], "meta", meta=True)

    class Qwen3VLVisionRotaryEmbedding:
        def __init__(self) -> None:
            self.inv_freq = Tensor([0.0, 0.0, 0.0, 0.0], "cpu", "bfloat16")

    text, vision = TextRotary(), Qwen3VLVisionRotaryEmbedding()

    class Model:
        def modules(self) -> list[object]:
            return [self, text, vision]

    model = Model()
    out["realias_rope"] = {"count": engine.realias_rope(model), "aliased": text.original_inv_freq is text.inv_freq}
    out["restore_vision_rope"] = {
        "count": engine.restore_vision_rope(model),
        "inv_freq": vision.inv_freq.values,
        "dtype": vision.inv_freq.dtype,
    }

    # 9. refuse_meta_tensors: attributes, parameters and buffers still on meta are named.
    class MetaModel:
        def named_modules(self) -> list[tuple[str, object]]:
            return [("rotary", types.SimpleNamespace(original_inv_freq=Tensor([0.0], meta=True), ok=Tensor([1.0])))]

        def named_parameters(self) -> list[tuple[str, Tensor]]:
            return [("w", Tensor([1.0])), ("lm_head.weight", Tensor([0.0], meta=True))]

        def named_buffers(self) -> list[tuple[str, Tensor]]:
            return [("buf", Tensor([0.0], meta=True))]

    try:
        engine.refuse_meta_tensors(MetaModel())
        out["refuse_meta_tensors"] = "not refused"
    except RuntimeError as e:
        out["refuse_meta_tensors"] = str(e)

    # 10. NoFlashAttention: every forward asks for the standard path; attributes pass through.
    forwards: list[dict[str, object]] = []

    class Inner:
        config = "the config"

        def __call__(self, *args: object, **kwargs: object) -> str:
            forwards.append(kwargs)
            return "out"

    proxy = engine.NoFlashAttention(Inner())
    out["no_flash_attention"] = {"result": proxy(1, use_flash_attn=True, x=2), "kwargs": forwards, "config": proxy.config}

    print(json.dumps(out, sort_keys=True))


if __name__ == "__main__":
    main(sys.argv[1])
