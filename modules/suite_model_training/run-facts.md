# The twin's run facts

The facts the director's image reads at every delivery, from `/workspace/run-facts.md`, as this document's one fenced
block labelled `json` (docs/plans/archive/model-training-team.md R9, R18, R25; Answered 55 and 79). They are the twin's own:

- `module`: this pack.
- `profile`, `profiles`: `twin-base`, the one base the twin's `train` takes (its `base` argument's enum in
  `module.json`). The twin trains and converts nothing, so its base is the file it serves: `servedAs` is
  `qwen3-8b-q4_k_m`, the pack's one `runModels` base. Its `chatTemplateSha256` (the sha256 of that file's
  `tokenizer.chat_template` bytes), `tensors` (the file's tensor count) and stop token (its `tokenizer.ggml.eos_token_id`,
  151645, `<|im_end|>`) were read from the catalogue's `Qwen3-8B-Q4_K_M.gguf` (sha256
  `d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785`) by `src/daemon/run-models/gguf-header.ts` and its
  GGUF header on 2026-11-27; the tool-call start is the catalogue entry's `toolCallStart`, and its end the chat
  template's `</tool_call>`. The LoRA targets are Qwen3's projection modules.
- `resumable`: the commands of `module.json` whose job says `resumable`, `train` alone.
- `defaults`: the strategist's starting recipe for a twin run; no job reads it, since the twin trains nothing.
- `servedPeakGiB`: `qwen3-8b-q4_k_m`'s `serve.residentPeakGiB` in the catalogue.
- `baseLicence`, `compatible`: the served file's licence, Apache-2.0, accepting itself and MIT, with no attribution
  line.

```json
{
  "module": "suite_model_training",
  "profile": {
    "id": "twin-base",
    "chatTemplateSha256": "57f1fd00f0013a2be96aa79b857391f27e23df5b5f847072b524c897e24d0361",
    "toolCall": { "start": "<tool_call>\n", "format": "tagged-json", "end": "</tool_call>" },
    "stop": ["<|im_end|>"],
    "loraTargets": { "attention": ["q_proj", "k_proj", "v_proj", "o_proj"], "mlp": ["gate_proj", "up_proj", "down_proj"] },
    "tensors": 399,
    "quantisations": ["q4_k_m"],
    "servedAs": "qwen3-8b-q4_k_m"
  },
  "profiles": ["twin-base"],
  "resumable": ["train"],
  "defaults": {
    "recipe": {
      "learningRate": 0.0001,
      "rank": 16,
      "alpha": 32,
      "dropout": 0,
      "epochs": 1,
      "stopAfter": 600,
      "maxSeqTokens": 4096,
      "gradAccum": 1
    },
    "weights": "attention"
  },
  "servedPeakGiB": 14.9,
  "baseLicence": "apache-2.0",
  "compatible": { "apache-2.0": { "accepts": ["apache-2.0", "mit"], "attribution": {} } }
}
```
