---
title: VACE Extension and Camera Control
description: Desk research on Wan2.2-VACE-Fun-A14B — what diffusers 0.40.0 exposes, its masks, its two modes, and which files are unpinned — nothing downloaded or run.
---

# VACE extension and camera control for Wan 2.2 — candidates (2026-11-03)

<div class="facts"><span>status: as imported, 2026-11-03</span><span>source: a sibling generation project’s docs/research/</span></div>

> [!SUMMARY]
> - Desk research only: read from the Hugging Face API, model configs, the VideoX-Fun repository and diffusers 0.40.0; nothing was downloaded or run.
> - [V] marks what was checked directly; everything else is a community claim.
> - The author’s two expert transformers are safetensors and Apache-2.0, and its VAE and T5 are `.pth` files that asha will not take.
> - Its two useful modes are extension (masks and kept frames) and reference images; asha’s `extend` command uses both.

**Status: desk research only**, read 2026-11-03 from the Hugging Face API, model
configs, the VideoX-Fun repository and the installed diffusers 0.40.0 source.
Nothing was downloaded or run. [V] = checked directly; everything else is a
claim from community pages.

## Seams and drift: Wan2.2-VACE-Fun-A14B through diffusers' WanVACEPipeline

* `alibaba-pai/Wan2.2-VACE-Fun-A14B`, apache-2.0: two expert transformers as
  safetensors (34.7 GB each); VAE and T5 as .pth (we hold safetensors of both
  already) [V]. Config `in_dim 16`: built on the T2V base [V, inferred from config].
  No official `Wan-AI/Wan2.2-VACE-A14B` exists [V].
* diffusers 0.40.0 `pipeline_wan_vace.py` [V]: `WanVACETransformer3DModel`;
  `video` + `mask` (0 = keep, 1 = generate) — extension is the last 17 frames
  kept, the rest generated; `reference_images`; two experts
  (`transformer_2`, `boundary_ratio`, `guidance_scale_2`). No `image=` input;
  batch 1.
* Third-party diffusers conversions: `linoyts/Wan2.2-VACE-Fun-14B-diffusers`
  (no licence tag), `Pyros13/Wan2.2-VACE-Fun-A14B-Diffusers` (apache-2.0) [V].
  Preferred under rules/04.2: convert the author's safetensors ourselves.
* Unverified: whether the T2V Lightning LoRAs work on Fun VACE; community
  reports of colour shift (we colour-match already); 16–24 overlap frames
  recommended.
* Estimated 85–100 GiB resident (not measured).

## Camera motion: Wan2.2-Fun-A14B-Control-Camera

* `alibaba-pai/Wan2.2-Fun-A14B-Control-Camera`, apache-2.0, I2V A14B
  (`in_dim 36`, control adapter with 24 input channels), expert safetensors,
  71.1 GB [V]. Input: start image + a camera-pose file turned into a control
  video by VideoX-Fun's `process_pose_file` [V].
* diffusers has no camera / Plücker conditioning at all [V]: VideoX-Fun's
  transformer and pose processing would be vendored (Apache-2.0).
* Lower priority: Uni3C (Wan 2.1, author weights only as .pth), ReCamMaster
  (Wan 2.1 1.3B, .ckpt, re-renders an existing video).
