# A synthetic model of the Ministral base's architecture for the tests of the model training pack's model-loading
# blocks (docs/plans/archive/model-training-team.md, Answered 92): `Mistral3ForConditionalGeneration`, a `ministral3` language
# model under `text_config` and a `pixtral` vision tower under `vision_config`, with random BF16 weights of a few hundred
# KB, written in two shards with their `model.safetensors.index.json`, a word-level tokenizer that transformers loads
# and a short `chat_template.jinja`. Its tensor names are the real base's (read from its index at the pinned revision,
# 2026-11-29): each decoder layer's two norms, four attention and three MLP projections, the embedding, the final norm
# and the head, all under `language_model.`, and a few `vision_tower.*` and `multi_modal_projector.*` tensors. Run by the `train` environment's
# interpreter (tests/helpers/train-python.ts), on the studio alone, since it imports mlx:
#
#   python -I -B synthetic_mistral3.py <folder> [--layers N] [--inv-freq] [--norm-scale] [--tokenizer-from <base>]
#
# --tokenizer-from takes the tokenizer of a real base's folder in place of the word-level one — its tokenizer.json,
# tokenizer_config.json, special_tokens_map.json and chat_template.jinja, copied, and its vocabulary's size — so that
# llama.cpp's converter, which recognises a tokenizer by its digest, converts the model (`quantise`'s test);
# --inv-freq adds `language_model.model.layers.0.self_attn.rotary_emb.inv_freq`, which mlx-lm's `ministral3` sanitize
# drops on load, so a fuse loses a language-model tensor; --norm-scale adds a `weight_scale_inv` of 2 beside layer 0's
# input norm, which that sanitize multiplies into the norm and drops, so a fuse moves a norm. Both are mlx-lm's own
# behaviour, which the blocks' identity check must catch.

import argparse
import json
import os
import shutil
import sys

import mlx.core as mx
import numpy as np
from tokenizers import Tokenizer
from tokenizers.models import WordLevel
from tokenizers.pre_tokenizers import WhitespaceSplit

HIDDEN = 64
HEADS = 4
KV_HEADS = 2
HEAD_DIM = 16
INTERMEDIATE = 128
VOCAB = 96
VISION_HIDDEN = 32
# A chat template of the base's form, short; `fuse` carries the base's file and answers its sha256.
TEMPLATE = "{{ bos_token }}{% for m in messages %}[INST]{{ m['content'] }}[/INST]{% endfor %}"
WORDS = ["<unk>", "<s>", "</s>", "[INST]", "[/INST]", "[TOOL_CALLS]", "[ARGS]"] + [f"w{i}" for i in range(VOCAB - 7)]


def config(layers, vocab):
    return {
        "architectures": ["Mistral3ForConditionalGeneration"],
        "dtype": "bfloat16",
        "image_token_index": 10,
        "model_type": "mistral3",
        "multimodal_projector_bias": False,
        "projector_hidden_act": "gelu",
        "spatial_merge_size": 2,
        "tie_word_embeddings": False,
        "text_config": {
            "head_dim": HEAD_DIM,
            "hidden_act": "silu",
            "hidden_size": HIDDEN,
            "intermediate_size": INTERMEDIATE,
            "max_position_embeddings": 4096,
            "model_type": "ministral3",
            "num_attention_heads": HEADS,
            "num_hidden_layers": layers,
            "num_key_value_heads": KV_HEADS,
            "rms_norm_eps": 1e-05,
            "rope_parameters": {
                "beta_fast": 32.0, "beta_slow": 1.0, "factor": 16.0, "llama_4_scaling_beta": 0.1, "mscale": 1.0,
                "mscale_all_dim": 1.0, "original_max_position_embeddings": 256, "rope_theta": 1000000.0,
                "rope_type": "yarn", "type": "yarn",
            },
            "sliding_window": None,
            "vocab_size": vocab,
        },
        "vision_config": {
            "head_dim": 8, "hidden_size": VISION_HIDDEN, "image_size": 56, "intermediate_size": 64,
            "model_type": "pixtral", "num_attention_heads": 4, "num_channels": 3, "num_hidden_layers": 1,
            "patch_size": 14, "rope_theta": 10000.0,
        },
        "vision_feature_layer": -1,
    }


def shapes(layers, inv_freq, norm_scale, vocab):
    q, kv = HEADS * HEAD_DIM, KV_HEADS * HEAD_DIM
    out = {
        "language_model.model.embed_tokens.weight": (vocab, HIDDEN),
        "language_model.model.norm.weight": (HIDDEN,),
        "language_model.lm_head.weight": (vocab, HIDDEN),
    }
    for n in range(layers):
        p = f"language_model.model.layers.{n}."
        out.update({
            p + "input_layernorm.weight": (HIDDEN,),
            p + "post_attention_layernorm.weight": (HIDDEN,),
            p + "self_attn.q_proj.weight": (q, HIDDEN),
            p + "self_attn.k_proj.weight": (kv, HIDDEN),
            p + "self_attn.v_proj.weight": (kv, HIDDEN),
            p + "self_attn.o_proj.weight": (HIDDEN, q),
            p + "mlp.gate_proj.weight": (INTERMEDIATE, HIDDEN),
            p + "mlp.up_proj.weight": (INTERMEDIATE, HIDDEN),
            p + "mlp.down_proj.weight": (HIDDEN, INTERMEDIATE),
        })
    if inv_freq:
        out["language_model.model.layers.0.self_attn.rotary_emb.inv_freq"] = (HEAD_DIM // 2,)
    if norm_scale:
        out["language_model.model.layers.0.input_layernorm.weight_scale_inv"] = (HIDDEN,)
    out.update({
        "vision_tower.patch_conv.weight": (VISION_HIDDEN, 3, 14, 14),
        "vision_tower.ln_pre.weight": (VISION_HIDDEN,),
        "vision_tower.transformer.layers.0.attention.q_proj.weight": (VISION_HIDDEN, VISION_HIDDEN),
        "multi_modal_projector.norm.weight": (VISION_HIDDEN,),
        "multi_modal_projector.linear_1.weight": (HIDDEN, VISION_HIDDEN),
    })
    return out


def tokenizer(folder):
    vocab = {w: i for i, w in enumerate(WORDS)}
    t = Tokenizer(WordLevel(vocab, unk_token="<unk>"))
    t.pre_tokenizer = WhitespaceSplit()
    t.save(os.path.join(folder, "tokenizer.json"))
    with open(os.path.join(folder, "tokenizer_config.json"), "w", encoding="utf-8") as f:
        json.dump({"tokenizer_class": "PreTrainedTokenizerFast", "bos_token": "<s>", "eos_token": "</s>",
                   "unk_token": "<unk>", "model_max_length": 4096}, f, indent=2)


def main(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("folder")
    ap.add_argument("--layers", type=int, default=2)
    ap.add_argument("--inv-freq", action="store_true")
    ap.add_argument("--norm-scale", action="store_true")
    ap.add_argument("--tokenizer-from")
    a = ap.parse_args(argv)
    os.makedirs(a.folder)
    vocab = VOCAB
    if a.tokenizer_from is not None:
        with open(os.path.join(a.tokenizer_from, "config.json"), encoding="utf-8") as f:
            vocab = json.load(f)["text_config"]["vocab_size"]
    rng = np.random.default_rng(7)
    names = sorted(shapes(a.layers, a.inv_freq, a.norm_scale, vocab).items())
    weights = {}
    for name, shape in names:
        if name.endswith("weight_scale_inv"):
            value = np.full(shape, 2.0, dtype=np.float32)
        elif "norm" in name:
            value = 1.0 + 0.1 * rng.standard_normal(shape, dtype=np.float32)
        else:
            value = 0.05 * rng.standard_normal(shape, dtype=np.float32)
        weights[name] = mx.array(value).astype(mx.bfloat16)
    half = len(names) // 2
    shards = {"model-00001-of-00002.safetensors": names[:half], "model-00002-of-00002.safetensors": names[half:]}
    weight_map = {}
    for shard, part in shards.items():
        mx.save_safetensors(os.path.join(a.folder, shard), {n: weights[n] for n, _ in part}, metadata={"format": "pt"})
        weight_map.update({n: shard for n, _ in part})
    total = sum(w.nbytes for w in weights.values())
    with open(os.path.join(a.folder, "model.safetensors.index.json"), "w", encoding="utf-8") as f:
        json.dump({"metadata": {"total_size": total}, "weight_map": dict(sorted(weight_map.items()))}, f, indent=2)
    with open(os.path.join(a.folder, "config.json"), "w", encoding="utf-8") as f:
        json.dump(config(a.layers, vocab), f, indent=2)
    with open(os.path.join(a.folder, "generation_config.json"), "w", encoding="utf-8") as f:
        json.dump({"bos_token_id": 1, "eos_token_id": 2}, f)
    if a.tokenizer_from is None:
        tokenizer(a.folder)
        with open(os.path.join(a.folder, "chat_template.jinja"), "w", encoding="utf-8") as f:
            f.write(TEMPLATE)
    else:
        for name in ("tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "chat_template.jinja"):
            shutil.copyfile(os.path.join(a.tokenizer_from, name), os.path.join(a.folder, name))
    print(json.dumps({"tensors": len(weights), "language": sum(n.startswith("language_model.") for n in weights)}))


if __name__ == "__main__":
    main(sys.argv[1:])
