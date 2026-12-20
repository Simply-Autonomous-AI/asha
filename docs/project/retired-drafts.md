---
title: asha Retired Planning Drafts
description: The four planning artefacts written outside the repository in ~/.opencode/plan/ — three about video generation and one about the 3D modeler — what each proposed, and where its content went — reconciled into a tracked plan or rejected with the reason, never copied over one.
---

# Retired planning drafts

A plan lives in this repository, under `docs/plans/`, or it is a draft. Four drafts were written in `~/.opencode/plan/` while the video generation and 3D modeler plans were being worked out; this page records what each one proposed and what became of it, so a reader who finds a copy of one elsewhere knows which parts still hold.

<div class="facts"><span>reconciled 2026-11-08</span><span>artefacts: 4, from 2026-10-24 and 2026-11-07</span><span>plan of record: <code>docs/plans/archive/video-generation.md</code></span><span>sources: the four files, <code>git log</code>, <code>docs/plans/</code></span></div>

> [!SUMMARY]
> - A draft outside the repository is never a source of truth: the plan of record is the tracked page under `docs/plans/`.
> - Each of the four was reconciled — its content folded into a tracked plan, or rejected with the reason recorded here — and none was copied over a tracked page.
> - Three drafts predate the video generation plan; the fourth predates the two 3D modeler plans, which superseded it and were themselves built, retired or amended.
> - The one artefact with a life of its own is the progress report, now the session handoff (<code>HANDOFF.md</code>) at the repository root.

## The artefacts {#artefacts}

| File in `~/.opencode/plan/` | Written | What it proposed | What became of it |
|---|---|---|---|
| `video-generation.md` | 2026-11-07, 474 lines | The video generation plan itself, at `status: draft` | Superseded: <code>docs/plans/archive/video-generation.md</code> is a strict superset, committed `22c2fe32` |
| `plan.html` | 2026-11-07, 4 phases | Integrating VACE by calling `genr` as a service, with a recipe around it and asynchronous jobs | Its four surviving points folded into the tracked plan; its service design rejected |
| `video-generation.html` | 2026-11-07, a progress report | The plan's status, the review's findings and the step list, with inline diagrams | Folded into the session handoff (<code>HANDOFF.md</code>) |
| `3d-modeler.md` | 2026-10-24, 369 lines | A `teams/3d-modeler` design: a designer, one modeler per model, a renderer, a reviewer, a general-purpose `default-image`, and `run_script` | Superseded by <code>docs/plans/archive/nonneural-3d-modeler.md</code>, built and then retired, and by <code>docs/plans/archive/neural-3d-modeler.md</code> |

## The video drafts {#video}

**`video-generation.md` was the plan, before it was tracked.** A diff against <code>docs/plans/archive/video-generation.md</code> on 2026-11-08 found 38 lines present only in the draft, and every one of them a statement the tracked plan supersedes: its own facts line, four commands where the tracked plan has five, `~231 GB` where the measured install is `~301 GB`, VACE marked "researched only, never built" (the owner put it back in scope on 2026-11-08, R30), and the open questions and criteria as they stood before the plan review. Nothing else in it is missing from the tracked page.

**`plan.html` was a four-phase VACE integration.** Its phases were: read `genr`'s contracts; connect the harness to `genr`; wrap VACE in a recipe; show `.mp4` files in the portal's Send and Watch views. Four things survive, three of them in the tracked plan and one already built:

- **No `genr` service.** The draft's `genr` RPC is rejected: <code>docs/plans/archive/video-generation.md</code> R4 writes the engine from the upstream sources, and a `genr` runtime dependency is out of scope in the same page, because `genr`'s licence (PolyForm Noncommercial) does not allow its code to be vendored. The draft's diagram, "ASHA agent → genr produces media → portal displays result", is not the shape.
- **VACE is a command, not a recipe wrapping a service.** <code>docs/plans/archive/video-generation.md</code> R30 now specifies `extend`, with the two modes the research describes (`extend` and `reference`), on the pinned `Wan2.2-VACE-Fun-A14B` revision.
- **The portal plays returned video.** Built at `c4172a82`: `isPreviewableVideo` and the preview in the chat thread and the Watch view, recorded as <code>docs/plans/archive/video-generation.md</code> R20.
- **Asynchronous jobs were considered and are not the shape.** The draft asked for a job the agent submits and is notified about, never a blocked turn. The harness instead bounds each command (<code>docs/plans/archive/video-generation.md</code> R6: 1.5 × its measured first call, under a raised `MAX_COMMAND_TIMEOUT_MS` of 6 h) inside one agent turn whose `messageTimeoutMs` is the worst path's sum, 8,705,000 ms — so the turn *is* the job, the channel carries its progress, and no queue or scheduler is added. The draft's "SVI (Image)" label was a misreading: SVI 2.0 Pro is the long-chain video model, and the image model is the text-to-image pack's.

## The 3D modeler draft {#modeler}

**`3d-modeler.md` predates both 3D modeler plans and is covered by them.** It proposed a single `teams/3d-modeler` with a designer, one modeler agent per open-weight model, a renderer, and one reviewer as the only certifier. The repository's plans split that into <code>docs/plans/archive/nonneural-3d-modeler.md</code> — built, then removed by <code>docs/plans/archive/nonneural-3d-modeler-removal.md</code> — and <code>docs/plans/archive/neural-3d-modeler.md</code>, which is the live design: a scripted director, a writer, the vision reviewer's `look_at` turn, a deterministic checker and repair stage, and committed preview sheets as the quality bar.

Two of its proposals were dispositioned against it, with reasons, in the non-neural plan's corrections (<code>docs/plans/archive/nonneural-3d-modeler.md</code>): `run_script`, which ran model-written code inside the agent's own image, became the Python runtime's isolated `container` executor that any team uses; and the general-purpose `default-image` with a Python toolchain was dropped in favour of the existing SDK agent image. `images/default-image` exists today as the harness's small SDK image, not as the draft's larger general-purpose one. Its portal previews were built, by the image and file work rather than as a 3D-specific change.

## How a draft is retired {#retire}

A draft is **folded** into a tracked plan, **rejected** with the reason and the evidence here, or **handed off** in a tracked note — never copied over a page that has moved on. Overwriting destroys the record of what was tried and why it changed; a diff that finds nothing but superseded statements is the evidence that folding is complete.

No planning artefact lives outside the repository (the owner, 2026-11-08): a plan, a checklist, a status page or a progress report is a file in this checkout, under `docs/`, or it is not part of the project. `~/.opencode/plan/` is empty and its four drafts are retirement records only, so a working file written there has no status and is neither read nor continued.
