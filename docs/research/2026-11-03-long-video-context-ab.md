---
title: Long-Video Context, Measured
description: Which way of handing one Wan 2.2 segment to the next keeps the picture — the pinned pixel and latent hand-offs, SVI 2.0 Pro, and the ten-segment limit, measured on one seed and prompt.
---

# Long video: how many frames to hand the next segment (A/B, 2026-11-03)

<div class="facts"><span>status: as imported, 2026-11-03</span><span>measured on the studio</span><span>source: a sibling generation project’s docs/research/</span></div>

> [!SUMMARY]
> - Five-segment chains were compared on one seed and prompt: the pixel hand-off, the exact latent hand-off, and SVI 2.0 Pro’s start-image anchor.
> - The loss is the model continuing its own output, not the decode round trip; an exact latent hand-off falls as fast as the pixel one.
> - SVI 2.0 Pro holds structure (0.94–0.97 aligned tower SSIM); the trust limit is about five segments (0.948), with 0.807 at ten.
> - Run ids, artefact paths and recipe names are the sibling project’s, kept as written; asha’s plan restates the figures it uses.

Observed on studio, commit 82f8cd8 (runs) and aebde59 (re-review with the
centre-crop camera measure). Recipe `image-to-video-wan-2-2-long`, 3 segments of
81 frames at 16 fps, 704x576, seed 42, input `docs/workflows/inputs/35c7e592171d.png`,
Lightning 8 steps, `color_match: mkl`. Three-line story prompt, one line per
segment:

```
waves crash against the rocks below the lighthouse as the camera slowly pushes in
the lighthouse beam sweeps across the dark water as dusk falls
the camera rises above the lighthouse as the first stars appear
```

Reviewed by `harness/src/video_review.py`; runs and reviews are in
`artifacts/runs/<id>` and `artifacts/reviews/<id>` on studio, the A/B lines in
`artifacts/reports/long-video-ab-ctx-20261103T1138Z.jsonl`.

## Results

"Change" is the mean absolute luma difference per frame (0–255 scale), per
segment. "Seam jump" is the change across the seam over the median change
inside segments; "speed ratio" is the mean change in the 8 frames after the seam
over the 8 before.

| context | run | change s1 / s2 / s3 | spread | seam jump 1 / 2 | speed ratio 1 / 2 | sharpness s1 / s2 / s3 | flicker |
|---|---|---|---|---|---|---|---|
| 1 (baseline) | e1326be9 | 1.475 / 1.521 / 4.69 | 3.18 | — | — | 929 / 904 / 700 | — |
| 5 | 753198d8 | 1.475 / 1.623 / 5.131 | 3.48 | 2.01 / 4.14 | 1.70 / 3.59 | 929 / 1030 / 858 | 0.247 |
| 9 | f46368f5 | 1.475 / 1.546 / 4.538 | 3.08 | 2.45 / 4.08 | 1.52 / 3.50 | 929 / 948 / 761 | 0.200 |
| 17 | a0bef1cd | 1.475 / 1.774 / 2.865 | 1.94 | 3.43 / 4.00 | 1.89 / 2.23 | 929 / 855 / 720 | 0.177 |

Camera motion (phase correlation on the frame centre) is 0.002–0.007 px/frame
in every segment of every arm: the camera never moves, although lines 1 and 3
ask for a push-in and a rise. The contact sheet of the 17 arm agrees — the
framing of frame 208 is the framing of frame 0.

## What the pictures show (17 arm, `sheet.jpg`, `seam-2.jpg`)

* The speed-up is the water, not the camera: segment 3's sea turns to white,
  smoothed foam churning across the whole lower half.
* The seams are visible: the first new frame after the second seam differs
  from the last handed-on frame about 4x as much as neighbouring frames do in
  every arm; at the first seam 2.0x (context 5) to 3.4x (context 17) — more
  context made the first seam WORSE. The baseline's seams were not measured.
* Sharpness falls segment by segment in every arm (929 to 720–858).

## Reading

* One seed per arm, so these are single observations, not findings: 5 and 9
  context frames did not help; 17 cut the speed spread from 3.18 to 1.94 but
  did not remove it; the second seam stayed at ~4x in every arm and the first
  grew with the context.
* Two causes are not separated by this A/B: the third line of the prompt changes
  what the segment is asked for, and the chain may compound its own drift
  (each segment continues frames that are already busier and softer than the
  ones before). Next: the same chain with one prompt for every segment, and one
  with colour matching off, both at 17.

## Diagnostic runs: the prompt switch and colour matching (2026-11-03)

Same chain, context 17, seed 42; commit aebde59. Reports
`artifacts/reports/long-video-ab-oneprompt-20261103T1338Z.jsonl` and
`long-video-ab-nomatch-20261103T1419Z.jsonl`.

| arm | run | change s1 / s2 / s3 | spread | seam jump 1 / 2 | speed ratio 1 / 2 | ΔE s1 / s2 / s3 | sharpness s1 / s2 / s3 |
|---|---|---|---|---|---|---|---|
| story prompt (above) | a0bef1cd | 1.475 / 1.774 / 2.865 | 1.94 | 3.43 / 4.00 | 1.89 / 2.23 | 0.38 / 0.40 / 0.40 | 929 / 855 / 720 |
| one prompt for all segments | 96c19247 | 1.476 / 1.600 / 1.428 | 1.12 | 3.98 / 3.95 | 1.81 / 1.41 | 0.37 / 0.36 / 0.32 | 923 / 855 / 816 |
| story prompt, `color_match: none` | aef09077 | 1.415 / 1.952 / 3.875 | 2.74 | 4.61 / 5.11 | 2.27 / 2.64 | 1.04 / 5.73 / 13.24 | 879 / 1034 / 932 |

The one prompt: "waves crash against the rocks below the lighthouse as its beam
sweeps across the water at dusk".

Reading (one seed each):

* **The speed-up follows the change of prompt at the seam.** With one prompt
  for every segment the speed is flat (spread 1.12); with a new line per
  segment, segment 3 ("the camera rises above the lighthouse as the first stars
  appear") runs 2–3x faster. The lines are not at fault as text — the
  model cannot move the camera here, and turns the new instruction into busier
  water. What the pipeline does wrong is switch the conditioning abruptly at a
  seam, so the new segment starts a different motion regime.
* **Colour matching is not the cause.** Without it the chain still speeds up,
  and its colour drifts away from the start image segment by segment (ΔE 1.0 →
  5.7 → 13.2): the matching is doing its job.
* **The seam jump does not depend on either.** ~4x the median frame change at
  both seams with one prompt: the re-rendered context, which context_pin
  addresses, is the remaining suspect. Sharpness still falls per segment
  (923 → 816).

## Ten segments, pinned, at 30 fps (2026-11-03)

Run 20261103T154007121Z-5b98e311, commit b1c19b4: one prompt, context 17,
`context_pin: on`, `segments: 10`, `output_fps: 30` (RIFE 4.25). 1231 frames,
41 s, 7884 s on studio. Report `artifacts/reports/long-video-ab-ten-20261103T1540Z.jsonl`.
Seam numbers are measured on the 30 fps output and are not comparable to the
16 fps tables above (`seamsComparable: false`).

* Speed stays flat: per-segment change 0.69–1.13, spread 1.63; seam speed
  ratios 1.03–2.42 (the first seam the highest).
* The seams do not show in the seam strips: no pop at any of the nine.
* **The picture degrades segment by segment, and the measures miss it.** On the
  contact sheet, from segment 3 on the image turns posterized and
  over-contrasted: halos around the tower, the red lantern lost to white, the
  foam turned lilac and blue, the rocks flattened. ΔE to the start image stays
  0.27–0.39 (the colour match holds the global histogram) and the Laplacian
  sharpness stays 723–917 (the halos count as edges). The review needs a
  measure of structure against the start frame, not of colour or sharpness.
* At 30 fps the per-frame change alternates high and low (e.g. 1.57, 0.44,
  1.21, 0.17): pairs of output frames that straddle a source frame change more
  than pairs inside one source interval. To be checked by eye for judder in the
  water.

* **The loss happens at the hand-offs, not inside segments.** Whole-video
  pass (every 6th frame, block SSIM against frame 0 on the tower and lantern,
  no water): segment 1 0.99, then 0.97, 0.93, 0.89, 0.87, 0.83, 0.82, 0.79,
  0.75, 0.73 — flat inside each segment, a step down of 0.02–0.04 at every
  seam. Full-resolution crops of the tower every 2 s agree: the red lantern
  is gone by segment 3, the tower turns into a dark haloed silhouette by
  segment 5. Whatever compounds is in passing the context on (decode, colour
  match, re-encode, pin), not in sampling a segment.

Next: the same chain at 5 segments with `color_match: none`, to see whether
colour matching drives the burn-in; then the VACE arm with the start image as
a reference.

## Colour matching off, five pinned segments (2026-11-03)

Run 20261103T181455349Z-9cf8b39d, commit b1c19b4: one prompt, context 17,
pinned, 5 segments, `color_match: none`; 16 fps. Report
`artifacts/reports/long-video-ab-drift-nomatch-20261103T1814Z.jsonl`.

| per segment | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| tower SSIM to frame 0, MKL on (5b98e311) | 0.99 | 0.97 | 0.93 | 0.89 | 0.87 |
| tower SSIM to frame 0, matching off | 0.99 | 0.96 | 0.91 | 0.85 | 0.80 |
| ΔE to the start image, matching off | 1.2 | 4.4 | 8.4 | 15.0 | 18.8 |

Colour matching does not cause the structural loss; it slows it. Without it the
colour runs away (mean saturation doubles by segment 4) and structure falls
faster. The loss is in the pixel hand-off itself — next, the latent hand-off.

## The pixel hand-off's round trip, measured (2026-11-03)

In the latent hand-off experiment (runs/exp-latent/latent_chain.py on studio,
gate-workspace at b1c19b4; same chain as above, 5 segments), each hand-off
compared the encode of the handed-on frames with the previous segment's own
final latents for the same positions: mean absolute difference 0.196, 0.191,
0.215, 0.208 (latent units) at hand-offs 1–4. That is what the pixel hand-off
pins to instead of the latents the frames came from. The pinned latents were
then held exactly (maximum error 0.0). That run was SIGKILLed in its single
whole-chain decode, so it produced no video; its re-run is owed
(docs/queue.yaml).

## The latent hand-off, run to completion (2026-11-03)

`runs/exp-latent/latent_chain.py`, gate-workspace at b1c19b4; kept in
`artifacts/experiments/latent-handoff-20261103` on studio (script, review,
sheets, 16 and 30 fps videos). Same chain as the five-segment runs above (one
prompt, context 17, seed 42, MKL on the output only), with each segment pinned
to the previous segment's own final latents (maximum error 0.0 at every
hand-off) and decoded on its own. Sampling shared the GPU with another tenant
from segment 2 on, so segment times (766, 965, ~1000, 1391, 1504 s) are not
comparable.

| per segment | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| tower SSIM to frame 0, pixel hand-off (5b98e311) | 0.99 | 0.97 | 0.93 | 0.89 | 0.87 |
| tower SSIM to frame 0, latent hand-off | 0.993 | 0.975 | 0.940 | 0.902 | 0.869 |
| sharpness, latent hand-off | 936 | 862 | 779 | 738 | 628 |

Seam jumps 1.96–2.58x, speed ratios 1.45–1.88; ΔE 0.09–0.31; speed flat
(1.42–1.67).

**The round trip is not the cause.** With the hand-off exact, structure falls
as fast as it did through decode and re-encode. The tower crops show the same
failure: the red lantern turns cyan and the tower gains halos by segment 4.
What compounds is the model continuing its own output: every segment
regenerates the scene from a context that is already slightly off, and nothing
pulls it back to the start image. The next arm is the one built for exactly
that: Stable Video Infinity 2.0 Pro, whose LoRA is trained on the model's own
errors and which conditions every segment on the start image as an anchor.

## Stable Video Infinity 2.0 Pro (2026-11-03)

`runs/exp-svi/svi_chain.py`, gate-workspace at b1c19b4; kept in
`artifacts/experiments/svi-pro-20261103` on studio. Same base, Lightning (slot
1, 0.6), 8 steps euler shift 5, CFG 1, one prompt, seed 42, 5 segments, but
SVI 2.0 Pro's conditioning: every segment `[VAE(start image) | previous
segment's last latent | latent zeros]` under the stock first-frame mask, the
SVI Pro LoRA pair (`epfl-vita/svi-model`, MIT) in slot 2 at 1.0, nothing
pinned, the first 5 frames of every later segment dropped. **No colour match.**
385 frames; the GPU was shared with another tenant throughout (segments
935–1104 s).

| per segment | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| tower SSIM to frame 0, unaligned | 0.977 | 0.936 | 0.929 | 0.910 | 0.819 |
| the same, after the best shift within ±8 px (MKL'd) | 0.963 | 0.973 | 0.962 | 0.954 | 0.942 |
| the latent hand-off, after the same shift search | 0.979 | 0.955 | 0.922 | 0.892 | 0.868 |
| sharpness | 954 | 976 | 996 | 969 | 986 |
| ΔE to the start image (no matching) | 0.99 | 1.55 | 2.79 | 5.84 | 9.68 |

Seam jumps 1.87–2.50x, speed ratios 1.00–1.40; per-segment change 0.82–1.19.
The shift search is `runs/exp-review/why.py` (block SSIM over the tower,
every 12th frame, MKL to the start image first, ±8 px in steps of 2); the best
shift grows from (2, 0) to (6, 4) px over the chain, and for the latent
hand-off it is (0, 0) throughout.

**Structure holds.** On the tower crops and the contact sheet the lantern
stays red, the tower sharp and unhaloed, the rocks and foam intact to the last
frame — where both pinned chains had lost the lantern and haloed the tower by
segment 4. The fall in unaligned SSIM is the camera drifting a few pixels, not
the picture: aligned, the tower is 0.94–0.97 in every segment. Colour does
drift without matching; MKL on the output (the motion latent taken before it,
so it is never fed back) is the recipe's default.

Built as `image-to-video-wan-2-2-long-svi` (commit bc2074e): the engine's
`context_handoff: svi`. The VACE arm was dropped, not run: SVI answers the
question it was queued to answer, and the GPU time went to the ten-segment
demo through the recipe.

## Ten segments through the SVI recipe: the limit (2026-11-04)

`genr run image-to-video-wan-2-2-long-svi --param segments=10`, seed 42, the
lighthouse prompt, every other parameter the recipe's default (MKL on the
output, RIFE to 30 fps). Studio's checkout at bc2074e, clean. Run
`20261104T072008183Z-c2a9c397`, kept in `artifacts/runs/`; 1433 frames at
30 fps, 48 s, 3 h 14 min (segment 1 shared the GPU with another job; the rest
ran 17–21 min each). An earlier attempt, `20261104T033907894Z-46b337e8`,
hit the 3 h `GENR_EXECUTE_TIMEOUT_MS` default after 7 segments under
contention; this one ran with it raised to 6 h.

The ±8 px shift search ran out of range from segment 6 (the camera pulls back
slowly, the tower ending 50 px off its first position), so the measure here is
`artifacts/experiments/svi-demo-20261104/aligned.py`: the tower (x 38–62 %,
y 8–52 %) found in every 24th frame by block SSIM over ±48 px, then refined
±3 px; Laplacian sharpness of the tower so found and of the bottom third; mean
RGB of the top fifth. The search is by position only: the camera also pulls
back in segments 9–10 (the tower smaller, 50 px off, at the edge of the
search), so those two segments mix picture loss with framing.

| per segment | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|
| tower SSIM, found | 0.973 | 0.969 | 0.962 | 0.958 | 0.948 | 0.926 | 0.904 | 0.887 | 0.860 | 0.807 |
| tower sharpness | 494 | 505 | 475 | 467 | 441 | 402 | 380 | 341 | 304 | 328 |
| foreground sharpness | 1606 | 1770 | 1557 | 1505 | 1558 | 1226 | 937 | 551 | 425 | 704 |
| sky mean RGB | 156,155,180 | 156,155,180 | 157,157,182 | 158,158,183 | 158,159,185 | 155,157,183 | 153,155,181 | 154,157,184 | 145,150,177 | 135,139,166 |

`video_review` on the same video (seams at 16 fps mapped to 30, not
comparable to the 16 fps runs above): block-SSIM structure 0.99, 0.98, 0.98,
0.97, 0.92, 0.86, 0.83, 0.82, 0.81, 0.79; ΔE after matching 0.32–0.42 to
segment 5, 0.51 in 6, 0.70–1.14 in 7–10; clipped 0–0.7 % to segment 8, 1.3 %
in 9, 4.2 % in 10.

**The limit is about five segments, on this one seed and prompt.** Through
segment 5 every measure stays within about 11 % of segment 1, and the steepest
steps come after it; the line is a judgement on a gradual curve, not a
threshold crossed. From segment 6 the picture softens a step per
segment, foam and rocks first, and by 9–10 the sky cools and darkens under the
colour match. Nothing breaks the way the pinned chains did — the lantern stays
red until the lamp lights in segment 10, as the prompt asks; the tower and house keep their shape — so this is gradual decay, not
collapse. Five segments (385 frames at 16 fps, 24 s; about 720 at 30 fps) is
the recipe's default, and the demo on its docs page is a five-segment run
through the recipe.

**The demo at the limit.** `--param segments=5`, everything else as above:
run `20261104T103802994Z-121964b9` (kept in `artifacts/runs/`), 721 frames at
30 fps, 24 s, 1 h 12 min with the GPU to itself. `video_review` gives the ten-segment
run's figures for segments 1–4 to the third decimal, and segment 5's structure
and ΔE too (tower SSIM 0.973, 0.969, 0.962, 0.958, 0.948 in both); segment 5's
sharpness differs only because that segment ends a frame earlier here, so the
sampled frames differ. The chain is reproducible run to run on the same seed. It is on the recipe's page
after the suite's own two passes.

**The suite's passes** (c5d72b3, report
`artifacts/reports/rerun-docs-image-to-video-wan-2-2-long-svi.json`): portrait
with one prompt and landscape with one line per segment, five segments each,
both passed — 721 frames at 30 fps, 3978.5 s and 3973.8 s, peak 125.00 and
124.00 GiB. `video_review` structure 0.99 → 0.96 (portrait) and 0.99 → 0.92
(landscape, unaligned, the camera drifting), ΔE after matching 0.27–0.57.
