# A trained-looking LoRA adapter of a synthetic base for the tests of the model training pack's `fuse` block
# (docs/plans/archive/model-training-team.md R16; Answered 92), as the `train` block leaves one (`adapter/adapters.safetensors`
# and `adapter/adapter_config.json`): mlx-lm 0.29.1's own LoRA layers over the modules given, in every layer, at rank 4
# and scale 2.0, with `lora_b` drawn at random instead of zero, so the fuse moves exactly the modules it adapts. Run by
# the `train` environment's interpreter, on the studio alone, since it imports mlx:
#
#   python -I -B synthetic_adapter.py <base folder> <adapter folder> <module>[,<module>...]

import json
import os
import sys
from pathlib import Path

import mlx.core as mx
from mlx.utils import tree_flatten
from mlx_lm.tuner.utils import linear_to_lora_layers
from mlx_lm.utils import load_model


def main(argv):
    base, into, keys = argv[0], argv[1], argv[2].split(",")
    mx.random.seed(11)
    model, _ = load_model(Path(base), lazy=True)
    model.freeze()
    parameters = {"rank": 4, "scale": 2.0, "dropout": 0.0, "keys": keys}
    linear_to_lora_layers(model, -1, parameters)
    weights = dict(tree_flatten(model.trainable_parameters()))
    weights = {k: (0.05 * mx.random.normal(v.shape) if k.endswith(".lora_b") else v) for k, v in weights.items()}
    os.makedirs(into)
    mx.save_safetensors(os.path.join(into, "adapters.safetensors"), weights)
    with open(os.path.join(into, "adapter_config.json"), "w", encoding="utf-8") as f:
        json.dump({"fine_tune_type": "lora", "num_layers": -1, "lora_parameters": parameters}, f, indent=2)
    print(json.dumps(sorted(weights)))


if __name__ == "__main__":
    main(sys.argv[1:])
