```
engine: llama-cpp-1.0.0
basis: upstream-release
repo: ggml-org/llama.cpp
commit: b1b770d90d94cad9e9ea5b993bdbc383a522fb28
tag: v1.0.0
tagObject: a6d1a74dbebce3a16f4f2ceddbf38c21a08d8674
defaultBranch: master
ancestorOfDefaultBranch: yes
release: v1.0.0 published 2026-11-13T10:20:19Z, not a draft, not a pre-release
licenseSha256: 94f29bbed6a22c35b992c5c6ebf0e7c92f13b836b90f36f461c9cf2f0f1d010d
verified: 2026-11-26
```

The record of an upstream release (docs/plans/archive/model-builds.md R4, R5), written by `tools/engines/verify.mts llama-cpp-1.0.0 --write`: upstream's tag `v1.0.0` is the object above and peels to `b1b770d90d94cad9e9ea5b993bdbc383a522fb28`, that commit is an ancestor of upstream's default branch, the release of that tag is published and is neither a draft nor a pre-release, and `LICENSE` at that commit has the sha256 above. No one has read this commit's code for asha: it is trusted as upstream's released code, as Homebrew's stock llama.cpp is.
