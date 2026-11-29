# Models — pins, licences, the cache and serving

The detail behind [AGENTS.md](../AGENTS.md) §3 (models) and §2 (§7, §12).

- **Every model is pinned by Hugging Face commit sha and a sha256 per file.**
  A name or a branch (`main`) is never a pin. The catalogue entry
  (`catalogue/<id>.json`) is the pin; docs/architecture/models.html records
  where each value came from and when.
  A hosted model, served by a `ModelProvider` module (docs/architecture/modules.html),
  is pinned instead by the vendor's exact model id as its card gives it — never
  an alias that moves (`latest`), an inference profile or an ARN — with its card,
  launch date, prices, terms and retention policy each by URL and date read,
  checked by the manifest's schema; its price is re-read within 90 days, or the
  docs guard fails (extension-modules R20, 2026-10-02). This replaces the
  commit-sha rule for hosted models only.
- **The licence is verified for the exact repo and revision being served** —
  not the family, not the predecessor (§12). Record the licence id, the URL of
  the licence file at that revision, and the date read.
  - **When the publisher ships no licence file,** the model card declaring it
    is the licence record: its `README.md` at that revision goes in `files`,
    pinned by sha256, and `license.source` points to it. This is the owner's
    decision (2026-09-26): an Apache-2.0 model with no LICENSE file is
    acceptable.
  - **Every model must be under a commercially permissive licence, or one the
    owner lists** (the owner's requirement; the list, record
    `image-to-3d-encoder-licence-2`, option b, 2026-11-03): today the DINOv3
    License (2025-08-14) and the Llama 3.1 Community License (the owner,
    2026-11-05: plan `image-generation`'s question 1, answered (a) by the
    direction to follow that plan's recommendations; three HiDream rungs load
    Llama 3.1 8B Instruct, docs/architecture/models.html records it).
  - **Each user agrees to every model's licence** (the owner, 2026-11-02: "The
    model licenses should be for the user of the ASHA harness to agree to"):
    the harness's `catalogue/` and every pack's models alike are covered by
    one agreement before they are used. How it works (the owner's answer to record
    `model-licence-agreement`, 2026-11-03, placed at the launch by the owner,
    2026-11-04): the first launch in a home, from the portal or the command
    line, shows every licence and asks, where the launch was made, for
    agreement to all of them; a no launches nothing, a yes is saved and never
    asked again, and `--accept-all-licenses` agrees without asking; a
    licence or notice added or changed later is asked once more, alone, at
    the first launch that uses it (the owner, record
    `licence-agreement-later-additions`, option b, 2026-11-04) — plan
    `licence-agreement`. Built (2026-11-04, the owner's instruction to
    finish it 2026-11-28): each yes is appended to
    `ASHA_HOME/licence-agreement.json` (0600) by one writer,
    `writeLicenceAgreement`, each item held by a fingerprint (the sha256 of
    its pinned licence file, the revision of a card-only model, the sha256
    of a notice's text); a launch using an item not agreed is refused before
    anything starts, and the portal's dialog or the terminal's typed `yes`
    agrees through `POST /v1/licences`. Test homes agree through the same
    writer or the flag; nothing else bypasses it. A model under a listed
    licence (the planning agent's reading of option b's "offered to the
    user") is offered to each user through this agreement, as Llama 3.1 8B
    Instruct's rungs are (the owner's direction on plan `image-generation`,
    its question 1, (a), 2026-11-05: "every user agrees to the licence at
    the first launch, as for every model").
- **A pack's Python wheels are admitted on their own licence**
  (`PYTHON_LICENCE_IDS` and `PYTHON_LICENCES_BY_NAME` in
  `src/shared/licences.ts`, checked against each environment's
  `licences.json`). LGPL is treated like any other licence (the owner,
  2026-11-22: "LGPL licenses should be treated like every other license. The
  user agrees and then we're good"; plan `film-crew-v2` R9): each admitted
  wheel is named in its pack's notice and covered by the user's agreement.
  An identifier, or a wheel by name, joins the list only by the owner's
  decision — today `soxr` (LGPL-2.1-or-later), `frozendict` (LGPL-3.0-only)
  and `cffi` (MIT-0) for the audio pack, beside `certifi`, `tqdm` and `regex`.
- **Weights are GGUF or safetensors.** Pickle formats (`.bin`, `.pt`, `.pth`)
  are never downloaded.
- **Only the harness writes the model cache.** Downloads go to the entry's
  resume folder, `.resume-<the cache folder>`, under its lock; every file is
  verified against its sha256, and the folder is promoted by a single atomic
  rename. A file fetched from its first byte with a wrong sha256 is fatal and
  is never retried; a file kept from an earlier attempt that no longer matches
  is deleted and fetched again, and a part file continued by a ranged request
  whose whole does not match is deleted and fails the attempt
  (`docs/plans/archive/model-builds.md` R16). The cache is
  content-addressed: `models/sha256-<tree digest>/`.
- **Model serving runs on the host, agents run in colima.** llama.cpp uses
  Metal, which colima's Linux VM does not expose. A PC build substitutes only
  the llama.cpp install step (a CUDA build); the model files and the
  OpenAI-compatible API it serves are the same. See docs/architecture/models.html.
- **External facts (§12).** Model licences, revisions, digests, and llama.cpp /
  colima behaviour are external facts; docs/architecture/models.html records
  each with source and the date it was read.
- **One model backend (§7): one program, llama.cpp, at pinned commits.** A
  model is served by Homebrew's `llama-server` or by an **engine**, llama.cpp
  compiled on the machine from one commit an `engines/<id>.json` pins, each
  with its analysis on record (`docs/plans/archive/model-builds.md` R1–R6): an
  upstream release, or any other commit with a fresh agent's review of its
  whole diff from the newest release before it, with no high finding and no
  medium the owner has not accepted by name (R4, as the owner's answer of
  2026-11-27 amended it; one is accepted today, in
  `engines/llama-cpp-deepseek41-draft.json` and its record). An engine whose `verified` date is more than 90 days old fails the gate's
  unit test naming it; `npm run engines:verify -- <id>` checks it against
  upstream again, and the release runs that for every engine. Only the
  harness's `engines/` serve a model, and nothing at run time selects or
  changes one (docs/architecture/models.html#engines). Adding a second model
  backend or a second container runtime is a new moving part — justify it in
  writing first. (vLLM was evaluated on 2026-09-26 and set aside by the owner:
  with inference on the host rather than in containers, llama.cpp covers Metal
  and CUDA alike.)
