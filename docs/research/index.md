---
title: asha Research Notes
description: The measurements and desk research behind asha's model choices and quality measures, imported with their provenance — what was measured, on which machine, and what is still a claim.
---

# Research notes

The measurements and desk research behind a model choice or a quality measure, kept so a decision can be checked against what was actually observed. Each note states its status, its date and its source; a claim that was not checked is marked as a claim.

<div class="facts"><span>first import 2026-11-08</span><span>notes: 2, both 2026-11-03, from a sibling generation project</span><span>used by: <code>docs/plans/archive/video-generation.md</code></span></div>

> [!SUMMARY]
> - A note records what was measured, where, and what remains unverified; it is evidence, not a specification.
> - The two notes here are the video generation plan's sources for its long-chain limit and for VACE.
> - They were produced in a sibling generation project: its run ids, artefact paths and recipe names are that project's, and are kept as written.
> - A conclusion that moves into asha's code or plan is restated there with its figures; the note remains the measurement record.

## The notes {#notes}

1. [Long-video context, measured](2026-11-03-long-video-context-ab.md) — five ways of chaining Wan 2.2 segments compared on one seed and prompt; the structural loss is the model continuing its own output, SVI 2.0 Pro holds the picture, and the trust limit is about five segments.
2. [VACE extension and camera control](2026-11-03-vace-and-camera-control.md) — desk research only: what Wan2.2-VACE-Fun-A14B offers through diffusers 0.40.0, its masks and two modes, and its unpinned files.

## How a note is used {#use}

A note is cited by the plan or page that relies on it, and the plan restates the figure it needs. When a note is superseded by newer measurements, it stays and gains a note saying so — it is replaced, never rewritten, so the earlier observation can still be read.
