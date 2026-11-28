# The analysis prompt for an engine's diff review

This is the prompt a `diff-review` engine's record is written from ([model-builds](../docs/plans/model-builds.md) R4, R6). It is given to a fresh agent, one that shares no context with whoever chose the commit, with the output of `git diff --binary <base.commit> <commit>` saved to a file, that file's sha256, and a checkout at `commit`. The agent adds to the record `verify.mts --write` began — its header block and its `## Files` table — under these headings, in this order, each a level-two heading (`## Identity`) answered with the files read:

1. **Identity** — the repository, the commit, the base release and its commit, the diff's sha256, the number of files and lines, and who authored the commits.
2. **Network** — any new socket, HTTP client, download, URL or telemetry in code the server runs or the build runs.
3. **Files and processes** — any new write outside the paths the server is given, any new process started, any new use of the environment.
4. **The server's surface** — any change under `tools/server/`, to request parsing, to the key check, to the listen address or to the routes left open without a key.
5. **The build** — any change to CMake or build scripts that fetches, executes a program, adds a submodule or links a library not already linked; and whether each of asha's fixed flags still names an option of this tree.
6. **Binary and generated content** — any binary file, embedded blob, minified or generated code added, and what it is.
7. **Parsing of the model file** — new readers of GGUF fields or tensors: bounds on sizes, counts and offsets read from the file.
8. **Code asha never runs** — tests, other languages and, unless the engine lists the tool, the conversion scripts and the quantiser: listed and set aside. For an engine that lists `convert` or `quantize`, `convert_hf_to_gguf.py`, `gguf-py/gguf/`, `conversion/` and `tools/quantize/` are code asha runs, and headings 2, 3, 6 and 7 are answered for them too.
9. **Findings** — each with a severity by the rubric of [`sdlc/code-review/code-review-review.md`](../sdlc/code-review/code-review-review.md), the file and the lines; then the three counts.

A high or medium finding means the engine is not committed; it is put to the owner with the record.
