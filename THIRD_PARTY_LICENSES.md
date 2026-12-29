# Third-party licences

What asha uses that others made, each under its own licence (docs/plans/archive/oss-release.md R29). asha's own licence is in [LICENSE](./LICENSE). Read on 2026-10-16 unless a row says otherwise: the packages from `package-lock.json` and their own licence files as installed, the host tools from their Homebrew formulae, the base images from the Dockerfiles that pin them, and each model's licence file at its pinned revision.

## Packages asha runs with

The production dependency tree (`npm ls --omit=dev --all`), every package of it, shipped in a release's tarball:

| Package | Version | Licence |
|---|---|---|
| `@opentelemetry/api` | 1.9.1 | Apache-2.0 |
| `@opentelemetry/api-logs` | 0.222.0 | Apache-2.0 |
| `@opentelemetry/core` | 2.11.0 | Apache-2.0 |
| `@opentelemetry/exporter-trace-otlp-http` | 0.222.0 | Apache-2.0 |
| `@opentelemetry/otlp-exporter-base` | 0.222.0 | Apache-2.0 |
| `@opentelemetry/otlp-transformer` | 0.222.0 | Apache-2.0 |
| `@opentelemetry/resources` | 2.11.0 | Apache-2.0 |
| `@opentelemetry/sdk-logs` | 0.222.0 | Apache-2.0 |
| `@opentelemetry/sdk-metrics` | 2.11.0 | Apache-2.0 |
| `@opentelemetry/sdk-trace` | 2.11.0 | Apache-2.0 |
| `@opentelemetry/semantic-conventions` | 1.43.0 | Apache-2.0 |

## Packages used only to build and test

The development dependencies, by licence. They are installed by `npm install` in a checkout, never shipped in a release:

| Licence | Packages |
|---|---|
| 0BSD | 1: `tslib` |
| Apache-2.0 | 16: `@eslint/config-array`, `@eslint/config-helpers`, `@eslint/core`, `@eslint/object-schema`, `@eslint/plugin-kit`, `@humanfs/core`, `@humanfs/node`, `@humanfs/types`, `@humanwhocodes/module-importer`, `@humanwhocodes/retry`, `detect-libc`, `eslint-visitor-keys`, `expect-type`, `playwright-core`, `typescript` |
| BSD-2-Clause | 6: `eslint-scope`, `espree`, `esrecurse`, `estraverse`, `esutils`, `uri-js` |
| BSD-3-Clause | 3: `esquery`, `smol-toml`, `source-map-js` |
| BlueOak-1.0.0 | 1: `minimatch` |
| ISC | 10: `flatted`, `glob-parent`, `isexe`, `knip`, `picocolors`, `semver`, `unbash`, `walk-up-path`, `which`, `yaml` |
| LGPL-3.0-only | 2: `@sonarsource/analyzer-commons-configurations`, `eslint-plugin-sonarjs` |
| MIT | 192: `@babel/helper-string-parser`, `@babel/helper-validator-identifier`, `@babel/parser`, `@babel/types`, `@bcoe/v8-coverage`, `@cacheable/memory`, `@cacheable/utils`, `@emnapi/core`, `@emnapi/runtime`, `@emnapi/wasi-threads`, `@eslint-community/eslint-utils`, `@eslint-community/regexpp`, `@eslint/js`, `@jridgewell/resolve-uri`, `@jridgewell/sourcemap-codec`, `@jridgewell/trace-mapping`, `@keyv/bigmap`, `@keyv/serialize`, `@napi-rs/wasm-runtime`, `@oxc-parser/binding-android-arm-eabi`, `@oxc-parser/binding-android-arm64`, `@oxc-parser/binding-darwin-arm64`, `@oxc-parser/binding-darwin-x64`, `@oxc-parser/binding-freebsd-x64`, `@oxc-parser/binding-linux-arm-gnueabihf`, `@oxc-parser/binding-linux-arm-musleabihf`, `@oxc-parser/binding-linux-arm64-gnu`, `@oxc-parser/binding-linux-arm64-musl`, `@oxc-parser/binding-linux-ppc64-gnu`, `@oxc-parser/binding-linux-riscv64-gnu`, `@oxc-parser/binding-linux-riscv64-musl`, `@oxc-parser/binding-linux-s390x-gnu`, `@oxc-parser/binding-linux-x64-gnu`, `@oxc-parser/binding-linux-x64-musl`, `@oxc-parser/binding-openharmony-arm64`, `@oxc-parser/binding-win32-arm64-msvc`, `@oxc-parser/binding-win32-ia32-msvc`, `@oxc-parser/binding-win32-x64-msvc`, `@oxc-project/types`, `@oxc-resolver/binding-android-arm-eabi`, `@oxc-resolver/binding-android-arm64`, `@oxc-resolver/binding-darwin-arm64`, `@oxc-resolver/binding-darwin-x64`, `@oxc-resolver/binding-freebsd-x64`, `@oxc-resolver/binding-linux-arm-gnueabihf`, `@oxc-resolver/binding-linux-arm-musleabihf`, `@oxc-resolver/binding-linux-arm64-gnu`, `@oxc-resolver/binding-linux-arm64-musl`, `@oxc-resolver/binding-linux-ppc64-gnu`, `@oxc-resolver/binding-linux-riscv64-gnu`, `@oxc-resolver/binding-linux-riscv64-musl`, `@oxc-resolver/binding-linux-s390x-gnu`, `@oxc-resolver/binding-linux-x64-gnu`, `@oxc-resolver/binding-linux-x64-musl`, `@oxc-resolver/binding-openharmony-arm64`, `@oxc-resolver/binding-wasm32-wasi`, `@oxc-resolver/binding-win32-arm64-msvc`, `@oxc-resolver/binding-win32-x64-msvc`, `@rolldown/binding-android-arm-eabi`, `@rolldown/binding-android-arm64`, `@rolldown/binding-darwin-arm64`, `@rolldown/binding-darwin-x64`, `@rolldown/binding-freebsd-x64`, `@rolldown/binding-linux-arm-gnueabihf`, `@rolldown/binding-linux-arm64-gnu`, `@rolldown/binding-linux-arm64-musl`, `@rolldown/binding-linux-ppc64-gnu`, `@rolldown/binding-linux-s390x-gnu`, `@rolldown/binding-linux-x64-gnu`, `@rolldown/binding-linux-x64-musl`, `@rolldown/binding-openharmony-arm64`, `@rolldown/binding-win32-arm64-msvc`, `@rolldown/binding-win32-x64-msvc`, `@rolldown/pluginutils`, `@tybys/wasm-util`, `@types/chai`, `@types/deep-eql`, `@types/esrecurse`, `@types/estree`, `@types/json-schema`, `@types/node`, `@typescript-eslint/eslint-plugin`, `@typescript-eslint/parser`, `@typescript-eslint/project-service`, `@typescript-eslint/scope-manager`, `@typescript-eslint/tsconfig-utils`, `@typescript-eslint/type-utils`, `@typescript-eslint/types`, `@typescript-eslint/typescript-estree`, `@typescript-eslint/utils`, `@typescript-eslint/visitor-keys`, `@vitest/coverage-v8`, `@vitest/istanbul-lib-coverage`, `@vitest/istanbul-lib-report`, `@vitest/mocker`, `@vitest/spy`, `acorn`, `acorn-jsx`, `ajv`, `assertion-error`, `ast-v8-to-istanbul`, `balanced-match`, `brace-expansion`, `builtin-modules`, `bytes`, `cacheable`, `chai`, `cross-spawn`, `debug`, `deep-is`, `es-module-lexer`, `escape-string-regexp`, `eslint`, `estree-walker`, `fast-deep-equal`, `fast-json-stable-stringify`, `fast-levenshtein`, `fd-package-json`, `fdir`, `file-entry-cache`, `find-up`, `flat-cache`, `formatly`, `fsevents`, `functional-red-black-tree`, `get-tsconfig`, `globals`, `hashery`, `hookified`, `ignore`, `imurmurhash`, `is-extglob`, `is-glob`, `jiti`, `js-tokens`, `json-schema-traverse`, `json-stable-stringify-without-jsonify`, `jsx-ast-utils-x`, `keyv`, `levn`, `locate-path`, `lodash.merge`, `magic-string`, `magicast`, `marked`, `ms`, `nanoid`, `natural-compare`, `obug`, `optionator`, `oxc-parser`, `oxc-resolver`, `p-limit`, `p-locate`, `package-manager-detector`, `path-exists`, `path-key`, `picomatch`, `postcss`, `prelude-ls`, `prettier`, `punycode`, `qified`, `refa`, `regexp-ast-analysis`, `resolve-pkg-maps`, `rolldown`, `scslre`, `shebang-command`, `shebang-regex`, `std-env`, `strip-json-comments`, `tinybench`, `tinyexec`, `tinyglobby`, `tinyrainbow`, `ts-api-utils`, `type-check`, `typescript-eslint`, `undici-types`, `vite`, `vitest`, `why-is-node-running`, `word-wrap`, `yocto-queue`, `zod` |
| MPL-2.0 | 12: `lightningcss`, `lightningcss-android-arm64`, `lightningcss-darwin-arm64`, `lightningcss-darwin-x64`, `lightningcss-freebsd-x64`, `lightningcss-linux-arm-gnueabihf`, `lightningcss-linux-arm64-gnu`, `lightningcss-linux-arm64-musl`, `lightningcss-linux-x64-gnu`, `lightningcss-linux-x64-musl`, `lightningcss-win32-arm64-msvc`, `lightningcss-win32-x64-msvc` |

## Host tools asha installs

Installed with Homebrew the first time each is needed, never shipped:

| Tool | What for | Licence | Source |
|---|---|---|---|
| colima | the VM the agent containers run in | MIT | Homebrew formula `colima` (0.10.3), <https://colima.run> |
| docker (the CLI) | the containers' commands | Apache-2.0 | Homebrew formula `docker` (29.9.0), <https://www.docker.com/> |
| llama.cpp (`llama-server`) | serving the models on the host, Metal | MIT | Homebrew formula `llama.cpp` (0.6.0), <https://llama.app> |
| gitleaks | the secret scan, for the tests only | MIT | Homebrew formula `gitleaks` (8.30.1), <https://gitleaks.io/> |
| cmake | compiling an engine, at the first launch that needs one (`docs/plans/archive/model-builds.md` R21); a dependency of asha's formula | BSD-3-Clause | Homebrew formula `cmake` (4.5.1, read 2026-11-26), <https://www.cmake.org/> |

## Engines

Compiled on the machine from the commit an `engines/<id>.json` pins, at the first launch that needs it, never shipped compiled (`docs/plans/archive/model-builds.md` R21). Each licence is as that tree's own files state it, read at the commit on 2026-11-26 (<https://github.com/ggml-org/llama.cpp/tree/b1b770d90d94cad9e9ea5b993bdbc383a522fb28>) unless its row says otherwise:

| Engine | Repository and commit | Licence | Third-party code compiled into it, from the tree's `vendor/`, each under its own licence |
|---|---|---|---|
| `llama-cpp-1.0.0` | `ggml-org/llama.cpp` at `b1b770d90d94cad9e9ea5b993bdbc383a522fb28` (`v1.0.0`) | MIT (`LICENSE`) | cpp-httplib, MIT (`vendor/cpp-httplib/LICENSE`); hash: rotate-bits, MIT (`vendor/hash/rotate-bits/LICENSE.md`), sha1, public domain (`vendor/hash/sha1/sha1.c`), sha256, public domain (`vendor/hash/sha256/LICENSE`), xxHash, BSD-2-Clause (`vendor/hash/xxhash/LICENSE`); miniaudio, public domain or MIT-0 (`vendor/miniaudio/miniaudio.h`); nlohmann/json, MIT (`vendor/nlohmann/json.hpp`, `licenses/LICENSE-jsonhpp`); sheredom's subprocess.h, the Unlicense (`vendor/sheredom/subprocess.h`); stb_image, MIT or public domain (`vendor/stb/stb_image.h`) |
| `llama-cpp-deepseek41-draft` | `ggml-org/llama.cpp` at `b72050d03ae14bb3cb5138ecefab3f3f65157d31` (pull request #30817's head, a `diff-review` engine, its medium M1 accepted by the owner; read at the commit on 2026-11-27, <https://github.com/ggml-org/llama.cpp/tree/b72050d03ae14bb3cb5138ecefab3f3f65157d31>) | MIT (`LICENSE`, the same file as `v1.0.0`'s) | the same `vendor/` libraries under the same licence files as `llama-cpp-1.0.0` (each licence file the same git object at both commits); `vendor/cpp-httplib/httplib.{h,cpp}` and `vendor/miniaudio/miniaudio.h` differ in code, their licence statements unchanged (MIT; public domain or MIT-0) |

An engine that lists tools (R26) also keeps the tree's `gguf-py/` (MIT, `gguf-py/LICENSE`) and `conversion/` (under the tree's `LICENSE`, MIT) as its converter; no engine of the harness lists one today.

## Base images

Pulled by digest and built on in the colima VM, never shipped: Docker's official `node` images, whose build files are MIT and which hold Node.js (MIT) and their distribution's packages, each under its own licence.

- `node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5` (every Alpine image under `images/` and `harness-images/`, 17 Dockerfiles; read 2026-11-30 from Docker Hub, `docker.io/library/node:24-alpine`, by `docker pull` in asha's VM, image created 2026-11-11, Node v24.22.3, Alpine 3.24.4; docs/plans/archive/node-24-upgrade.md R5)
- `node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f` (`harness-images/plugin-base/`; read 2026-11-30 from Docker Hub, `docker.io/library/node:24-bookworm-slim`, by `docker pull` in asha's VM on the studio, image created 2026-12-01 00:20Z, Node v24.23.0, Debian 12.15; docs/plans/archive/node-24-upgrade.md R5)

## Files the coding images vendor

Downloaded by the user's machine when it stages `images/coding/` or `images/suite-coding/` (docs/plans/archive/coding-agent.md R5), checked by the sha256 each image's `image.json` pins (and opencode's also by npm's sha512), installed into the image with no network, never in the repository and never shipped. Read on 2026-11-26: opencode's licence at its tag, the Alpine packages' from the `APKINDEX` of Alpine v3.24's aarch64 repository that holds each; `suite-coding` vendors all but opencode.

| File | Package | Version | Licence | Source |
|---|---|---|---|---|
| `opencode-linux-arm64-musl-1.19.4.tgz` | opencode-linux-arm64-musl | 1.19.4 | MIT | <https://github.com/anomalyco/opencode/blob/v1.19.4/LICENSE> |
| `bash-5.3.9-r1.apk` | bash | 5.3.9-r1 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `brotli-libs-1.2.1-r0.apk` | brotli-libs | 1.2.1-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `c-ares-1.34.9-r0.apk` | c-ares | 1.34.9-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `git-2.54.1-r0.apk` | git | 2.54.1-r0 | GPL-2.0-only | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `git-init-template-2.54.1-r0.apk` | git-init-template | 2.54.1-r0 | GPL-2.0-only | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libcurl-8.23.0-r0.apk` | libcurl | 8.23.0-r0 | curl | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libexpat-2.11.0-r0.apk` | libexpat | 2.11.0-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libidn2-2.3.8-r0.apk` | libidn2 | 2.3.8-r0 | GPL-2.0-or-later OR LGPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libncursesw-6.6_p20260516-r0.apk` | libncursesw | 6.6_p20260516-r0 | X11 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libpsl-0.21.5-r3.apk` | libpsl | 0.21.5-r3 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libunistring-1.4.2-r0.apk` | libunistring | 1.4.2-r0 | GPL-2.0-or-later OR LGPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `ncurses-terminfo-base-6.6_p20260516-r0.apk` | ncurses-terminfo-base | 6.6_p20260516-r0 | X11 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `nghttp2-libs-1.70.0-r0.apk` | nghttp2-libs | 1.70.0-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `pcre2-10.49-r0.apk` | pcre2 | 10.49-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `readline-8.3.3-r1.apk` | readline | 8.3.3-r1 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `ripgrep-15.1.0-r0.apk` | ripgrep | 15.1.0-r0 | MIT OR Unlicense | <https://dl-cdn.alpinelinux.org/alpine/v3.24/community/aarch64/APKINDEX.tar.gz> |
| `zstd-libs-1.6.0-r1.apk` | zstd-libs | 1.6.0-r1 | BSD-3-Clause OR GPL-2.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |

## Files the coding team's images vendor

Downloaded by the user's machine when it stages `images/coding-team-member/` or `images/coding-team-director/` (docs/plans/archive/coding-team.md R11), or the twin's test-only `images/suite-coding-team-member/` (R29), which vendors the member's Alpine files and not opencode's archive, checked by the sha256 each image's `image.json` pins, installed into the image with no network, never in the repository and never shipped. Both images vendor every Alpine file of the table above, and the member image opencode's archive too; these 16 more bring Python 3 and pip, and zsh with its libcap2 (added 2026-11-28). Read on 2026-11-26 (zsh and libcap2 on 2026-11-28; libffi again on 2026-12-06, and libffi, pyc, the four python3 files, sqlite-libs and xz-libs on 2026-12-10, and sqlite-libs again on 2026-12-28, when the mirror had dropped the earlier revisions) from the `APKINDEX` of Alpine v3.24's aarch64 `main` repository, each file's sha256 checked against its download the same day. The GPL-licensed files run as separate programs in the container: asha links none into its own code and redistributes none.

| File | Package | Version | Licence | Source |
|---|---|---|---|---|
| `gdbm-1.26-r0.apk` | gdbm | 1.26-r0 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libbz2-1.0.8-r6.apk` | libbz2 | 1.0.8-r6 | bzip2-1.0.6 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libcap2-2.78-r0.apk` | libcap2 | 2.78-r0 | BSD-3-Clause OR GPL-2.0-only | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libffi-3.8.3-r0.apk` | libffi | 3.8.3-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libpanelw-6.6_p20260516-r0.apk` | libpanelw | 6.6_p20260516-r0 | X11 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `mpdecimal-4.0.1-r0.apk` | mpdecimal | 4.0.1-r0 | BSD-2-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `py3-pip-26.1.2-r1.apk` | py3-pip | 26.1.2-r1 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `py3-pip-pyc-26.1.2-r1.apk` | py3-pip-pyc | 26.1.2-r1 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `pyc-3.14.11-r0.apk` | pyc | 3.14.11-r0 | PSF-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `python3-3.14.11-r0.apk` | python3 | 3.14.11-r0 | PSF-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `python3-ndbm-3.14.11-r0.apk` | python3-ndbm | 3.14.11-r0 | PSF-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `python3-pyc-3.14.11-r0.apk` | python3-pyc | 3.14.11-r0 | PSF-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `python3-pycache-pyc0-3.14.11-r0.apk` | python3-pycache-pyc0 | 3.14.11-r0 | PSF-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `sqlite-libs-3.54.1-r1.apk` | sqlite-libs | 3.54.1-r1 | blessing | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `xz-libs-5.8.5-r0.apk` | xz-libs | 5.8.5-r0 | GPL-2.0-or-later AND 0BSD AND Public-Domain AND LGPL-2.1-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `zsh-5.9-r7.apk` | zsh | 5.9-r7 | MIT-Modern-Variant AND GPL-2.0-only | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |

## Files the coding team's member image vendors for the unit suite

Downloaded by the user's machine when it stages `images/coding-team-member/` or `images/coding-team-director/` (docs/plans/archive/coding-team.md R11, the build notes' "The unit suite's files"), so that the harness's own unit suite can run in a member's container and as the director's commands of record (debt D277); both images vendor the same files, and the twin's none of them, and none is in the repository or shipped. Read on 2026-11-29 from the `APKINDEX` of Alpine v3.24's aarch64 `main` and `community` repositories, each Alpine file's sha256 checked against its download the same day, and gitleaks from its own release at github.com, its sha256 the line of the release's `gitleaks_8.30.1_checksums.txt`. The GPL-licensed files, libimagequant (GPL-3.0-or-later, which Alpine's Pillow requires) among them, run as separate programs or are loaded by them in the container: asha links none into its own code and redistributes none.

| File | Package | Version | Licence | Source |
|---|---|---|---|---|
| `acl-libs-2.3.2-r1.apk` | acl-libs | 2.3.2-r1 | LGPL-2.1-or-later AND GPL-2.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `coreutils-9.11-r0.apk` | coreutils | 9.11-r0 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `coreutils-env-9.11-r0.apk` | coreutils-env | 9.11-r0 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `coreutils-fmt-9.11-r0.apk` | coreutils-fmt | 9.11-r0 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `coreutils-sha512sum-9.11-r0.apk` | coreutils-sha512sum | 9.11-r0 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `curl-8.23.0-r0.apk` | curl | 8.23.0-r0 | curl | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `dash-0.5.13.1-r2.apk` | dash | 0.5.13.1-r2 | BSD-3-Clause AND GPL-2.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `freetype-2.14.3-r0.apk` | freetype | 2.14.3-r0 | FTL OR GPL-2.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `jq-1.8.2-r0.apk` | jq | 1.8.2-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `lcms2-2.19-r0.apk` | lcms2 | 2.19-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libattr-2.5.2-r2.apk` | libattr | 2.5.2-r2 | LGPL-2.1-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libbsd-0.12.2-r0.apk` | libbsd | 0.12.2-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libcrypto3-3.5.10-r0.apk` | libcrypto3 | 3.5.10-r0 | Apache-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libgfortran-15.2.0-r5.apk` | libgfortran | 15.2.0-r5 | GPL-2.0-or-later AND LGPL-2.1-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libimagequant-4.2.2-r0.apk` | libimagequant | 4.2.2-r0 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/community/aarch64/APKINDEX.tar.gz> |
| `libintl-1.0-r0.apk` | libintl | 1.0-r0 | LGPL-2.1-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libjpeg-turbo-3.1.3-r0.apk` | libjpeg-turbo | 3.1.3-r0 | BSD-3-Clause AND IJG AND Zlib | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libmd-1.2.0-r0.apk` | libmd | 1.2.0-r0 | BSD-3-Clause AND BSD-2-Clause AND ISC AND Beerware AND Public Domain | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libpng-1.6.59-r0.apk` | libpng | 1.6.59-r0 | Libpng | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libproc2-4.0.6-r0.apk` | libproc2 | 4.0.6-r0 | GPL-2.0-or-later AND LGPL-2.1-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libsharpyuv-1.6.0-r0.apk` | libsharpyuv | 1.6.0-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libssl3-3.5.10-r0.apk` | libssl3 | 3.5.10-r0 | Apache-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libwebp-1.6.0-r0.apk` | libwebp | 1.6.0-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libwebpdemux-1.6.0-r0.apk` | libwebpdemux | 1.6.0-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libwebpmux-1.6.0-r0.apk` | libwebpmux | 1.6.0-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libxau-1.0.12-r0.apk` | libxau | 1.0.12-r0 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libxcb-1.17.0-r2.apk` | libxcb | 1.17.0-r2 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `libxdmcp-1.1.5-r1.apk` | libxdmcp | 1.1.5-r1 | MIT | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `lsof-4.99.6-r0.apk` | lsof | 4.99.6-r0 | custom | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `oniguruma-6.9.10-r0.apk` | oniguruma | 6.9.10-r0 | BSD-2-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `openblas-0.3.30-r2.apk` | openblas | 0.3.30-r2 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/community/aarch64/APKINDEX.tar.gz> |
| `openjpeg-2.5.4-r2.apk` | openjpeg | 2.5.4-r2 | BSD-2-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `openssl-3.5.10-r0.apk` | openssl | 3.5.10-r0 | Apache-2.0 | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `perl-5.42.3-r0.apk` | perl | 5.42.3-r0 | Artistic-1.0-Perl OR GPL-1.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `procps-ng-4.0.6-r0.apk` | procps-ng | 4.0.6-r0 | GPL-2.0-or-later AND LGPL-2.1-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `py3-numpy-2.4.6-r0.apk` | py3-numpy | 2.4.6-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/community/aarch64/APKINDEX.tar.gz> |
| `py3-numpy-pyc-2.4.6-r0.apk` | py3-numpy-pyc | 2.4.6-r0 | BSD-3-Clause | <https://dl-cdn.alpinelinux.org/alpine/v3.24/community/aarch64/APKINDEX.tar.gz> |
| `py3-pillow-12.2.0-r0.apk` | py3-pillow | 12.2.0-r0 | custom:PIL | <https://dl-cdn.alpinelinux.org/alpine/v3.24/community/aarch64/APKINDEX.tar.gz> |
| `py3-pillow-pyc-12.2.0-r0.apk` | py3-pillow-pyc | 12.2.0-r0 | custom:PIL | <https://dl-cdn.alpinelinux.org/alpine/v3.24/community/aarch64/APKINDEX.tar.gz> |
| `skalibs-libs-2.15.0.0-r0.apk` | skalibs-libs | 2.15.0.0-r0 | ISC | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `tar-1.35-r5.apk` | tar | 1.35-r5 | GPL-3.0-or-later | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `tiff-4.7.2-r0.apk` | tiff | 4.7.2-r0 | libtiff | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `unzip-6.0-r16.apk` | unzip | 6.0-r16 | custom | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `utmps-libs-0.1.3.3-r0.apk` | utmps-libs | 0.1.3.3-r0 | ISC | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `zip-3.0-r13.apk` | zip | 3.0-r13 | Info-ZIP | <https://dl-cdn.alpinelinux.org/alpine/v3.24/main/aarch64/APKINDEX.tar.gz> |
| `gitleaks_8.30.1_linux_arm64.tar.gz` | gitleaks | 8.30.1 | MIT | <https://github.com/gitleaks/gitleaks/blob/v8.30.1/LICENSE> |

## Files the thumbnail image vendors

The image `images/thumbnailer` makes the small JPEG preview of a picture a server's agents return, for Cloud Connect's file storage, inside a container with no network and no access to any other file (built on the agents' base image above; no operating-system package). Its six npm packages are vendored by their pinned sha256 (`images/thumbnailer/image.json`), each read at the npm registry on 2026-11-28 with its licence from the package's own `license` field:

| Package | Version | Licence | Source |
|---|---|---|---|
| `sharp` | 0.35.5 | Apache-2.0 | <https://registry.npmjs.org/sharp/0.35.5> |
| `@img/sharp-linuxmusl-arm64` | 0.35.5 | Apache-2.0 | <https://registry.npmjs.org/@img/sharp-linuxmusl-arm64/0.35.5> |
| `@img/sharp-libvips-linuxmusl-arm64` | 1.3.4 | LGPL-3.0-or-later | <https://registry.npmjs.org/@img/sharp-libvips-linuxmusl-arm64/1.3.4> |
| `@img/colour` | 1.1.0 | MIT | <https://registry.npmjs.org/@img/colour/1.1.0> |
| `detect-libc` | 2.1.2 | Apache-2.0 | <https://registry.npmjs.org/detect-libc/2.1.2> |
| `semver` | 7.8.6 | ISC | <https://registry.npmjs.org/semver/7.8.6> |

`@img/sharp-libvips-linuxmusl-arm64` is one prebuilt shared library, libvips 8.18.7 with the libraries it is built with. Its own README, read in the package on 2026-11-28, gives them and their licences, and its `versions.json` their versions: aom 3.15.1 (BSD-2-Clause and the Alliance for Open Media Patent License 1.0); cairo 1.18.6 (MPL-1.1); cgif 0.5.4, expat 2.8.5, harfbuzz 14.5.0, lcms 2.19.1, libffi 3.8.0, libnsgif, libultrahdr 2.0.2, libxml2 2.15.4 and pixman 0.46.4 (MIT); fontconfig 2.18.3 (the fontconfig licence), freetype 2.14.3 (the FreeType licence) and libtiff 4.7.2 (the libtiff licence), each BSD-like; fribidi 1.0.17, GLib 2.90.0, libexif 0.6.26, libheif 1.23.5, librsvg 2.63.2, pango 1.58.2, proxy-libintl 0.5 and libvips 8.18.7 (LGPL-3.0, used through the "any later version" clause of LGPL-2.0 or LGPL-2.1); highway 1.4.0 (BSD-3-Clause); libarchive 3.8.9 (BSD-2-Clause); libimagequant 2.4.1 (BSD-2-Clause); libpng 1.6.58 (the libpng licence); libwebp 1.6.0 (BSD-3-Clause); mozjpeg (the zlib, IJG and BSD-3-Clause licences); and zlib-ng 2.3.3 (the zlib licence). The program loads only the JPEG, PNG, GIF and WebP readers among them; every other reader is blocked before it reads a byte.

Three of these licences were admitted by the owner for this sealed thumbnail container alone, on 2026-11-28 (record `web-cc4-sharp-bundle-licences`, option a), each read at its project's own source that day:

- **cairo 1.18.6, MPL-1.1.** Its `COPYING` at tag 1.18.6 (<https://gitlab.freedesktop.org/cairo/cairo/-/raw/1.18.6/COPYING>) offers cairo under LGPL-2.1 or MPL-1.1, at the user's choice; the bundle names MPL-1.1.
- **aom 3.15.1, the Alliance for Open Media Patent License 1.0**, beside its BSD-2-Clause `LICENSE`: the `PATENTS` file at tag v3.15.1 (<https://aomedia.googlesource.com/aom/+/refs/tags/v3.15.1/PATENTS>).
- **libvips 8.18.7 and the GLib family above, LGPL-3.0.** libvips's own `LICENSE` at tag v8.18.7 (<https://raw.githubusercontent.com/libvips/libvips/v8.18.7/LICENSE>) is LGPL-2.1, whose "any later version" clause the bundle's README uses to distribute the whole library under LGPL-3.0.

## Files the model training pack ports

Source code of another project carried, changed, in `modules/model_training/` (docs/plans/archive/model-training-team.md, Answered 88), each with its licence's notice in the pack's `NOTICE` and the licence's text in its `LICENSE-APACHE-2.0`. Read on 2026-11-29 at the commit named, the file's sha256 checked against the copy the Pico V3 tools' pinned install holds:

| File | Ported from | Commit | sha256 of the original | Licence | Licence file |
|---|---|---|---|---|---|
| `python/train/scorer/ast_checker.py` | ShishirPatil/gorilla, `berkeley-function-call-leaderboard/bfcl_eval/eval_checker/ast_eval/ast_checker.py` | `f7cf7359b7ac615a0b294831c5ba2bc95ee4a000` | `2aae7a68461a8f76c0be3894c8901b66b56967a1989d3ab066051e3fb97f1538` | Apache-2.0 | <https://github.com/ShishirPatil/gorilla/blob/f7cf7359b7ac615a0b294831c5ba2bc95ee4a000/LICENSE> (no copyright line; the text is the one under [Licence texts](#apache-20)) |

## Files the application shell vendors

`src/app-shell/vendor/a2ui.js` is one bundle of other people's code, the A2UI renderer that draws the widgets of a chat in the applications' pages, and `src/shared/a2ui/catalog.json` is the catalog of its components, a byte copy of the file that the renderer's own package ships (`@a2ui/web_core`, `src/v1_0/schemas/catalogs/basic/catalog.json`). Neither is built here: the website's repository builds the bundle once from the packages below at these exact versions (its `npm run vendor:a2ui`, with its own pinned bundler), and this repository keeps a byte copy, with no npm dependency of its own on any of them and no bundler. `src/app-shell/vendor/a2ui.build.json` names each package with its integrity, the build's options and the sha256 of each copied file, and a test holds the copies to it. `src/app-shell/vendor/a2ui.LICENSES.txt` holds each package's licence file as the package ships it, with the names and addresses of its copyright holders, since the licences ask that their notices be passed on with the code; the texts of the three licences that were missing are under "Licence texts" below. `src/app-shell/vendor/a2ui.d.ts` is written by hand and is ours. Read on 2026-12-16 from that record, which lists the 13 packages the bundle holds (the packages' other dependencies are not in it):

| Package | Version | Licence | Source |
|---|---|---|---|
| `@a2ui/lit` | 0.17.1 | Apache-2.0 | <https://registry.npmjs.org/@a2ui/lit/0.17.1> |
| `@a2ui/web_core` | 0.18.0 | Apache-2.0 | <https://registry.npmjs.org/@a2ui/web_core/0.18.0> |
| `@lit/context` | 1.1.6 | BSD-3-Clause | <https://registry.npmjs.org/@lit/context/1.1.6> |
| `@lit/reactive-element` | 2.1.2 | BSD-3-Clause | <https://registry.npmjs.org/@lit/reactive-element/2.1.2> |
| `@preact/signals-core` | 1.15.0 | MIT | <https://registry.npmjs.org/@preact/signals-core/1.15.0> |
| `lit` | 3.3.3 | BSD-3-Clause | <https://registry.npmjs.org/lit/3.3.3> |
| `lit-element` | 4.2.2 | BSD-3-Clause | <https://registry.npmjs.org/lit-element/4.2.2> |
| `lit-html` | 3.3.3 | BSD-3-Clause | <https://registry.npmjs.org/lit-html/3.3.3> |
| `signal-polyfill` | 0.2.3 | Apache-2.0 | <https://registry.npmjs.org/signal-polyfill/0.2.3> |
| `signal-utils` | 0.21.1 | MIT | <https://registry.npmjs.org/signal-utils/0.21.1> |
| `validate-color` | 2.2.4 | MIT | <https://registry.npmjs.org/validate-color/2.2.4> |
| `zod` | 3.25.76 | MIT | <https://registry.npmjs.org/zod/3.25.76> |
| `zod-to-json-schema` | 3.25.2 | ISC | <https://registry.npmjs.org/zod-to-json-schema/3.25.2> |

## Models

Downloaded from Hugging Face by the user's machine, pinned by revision and checked by sha256, never redistributed here. Each licence file was read at the revision named; its copyright line is quoted as the file gives it:

| Model | Repository | Revision | Licence | Licence file | Copyright line | Read |
|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash-1017-ud-q4_k_xl` | `unsloth/DeepSeek-V4.1-Flash-1017-GGUF` | `dfcee0ec8d6b874c6663eca0fc55d90ab32534c8` | mit | <https://huggingface.co/unsloth/DeepSeek-V4.1-Flash-1017-GGUF/blob/dfcee0ec8d6b874c6663eca0fc55d90ab32534c8/README.md> | none | 2026-11-28 (catalogue 2026-11-25) |
| `gemma-4-12b-it-q8_0` | `ggml-org/gemma-4-12B-it-GGUF` | `501d13dba70e3c02b1b12c78fd9e6b08ad413960` | apache-2.0 | <https://huggingface.co/ggml-org/gemma-4-12B-it-GGUF/blob/501d13dba70e3c02b1b12c78fd9e6b08ad413960/README.md> | none | 2026-11-26 (catalogue 2026-11-25) |
| `glm-5.3-flash-ud-q4_k_xl` | `unsloth/GLM-5.3-Flash-GGUF` | `a38483c8cd5df544f53d70fb281afe97369d5ab6` | mit | <https://huggingface.co/unsloth/GLM-5.3-Flash-GGUF/blob/a38483c8cd5df544f53d70fb281afe97369d5ab6/README.md> | none | 2026-11-27 (catalogue 2026-11-27) |
| `gpt-oss-120b-mxfp4` | `ggml-org/gpt-oss-120b-GGUF` | `f59990363fbbb67f01bce03e5e7bf0929e3e320b` | apache-2.0 | <https://huggingface.co/ggml-org/gpt-oss-120b-GGUF/blob/f59990363fbbb67f01bce03e5e7bf0929e3e320b/README.md> | none | 2026-11-27 (catalogue 2026-11-27) |
| `pico-v2-q8_0` | `OculusMindAI/OculusMind-ToolCall-8B-v2` | `3a3d1b36fbfd397e67545786057b0e335a8efffc` | apache-2.0 | <https://huggingface.co/OculusMindAI/OculusMind-ToolCall-8B-v2/blob/3a3d1b36fbfd397e67545786057b0e335a8efffc/LICENSE> | Copyright 2026 Andrew Paris LLC | 2026-10-16 (catalogue 2026-10-09) |
| `qwen3-0.6b-q8_0` | `Qwen/Qwen3-0.6B-GGUF` | `23749fefcc72300e3a2ad315e1317431b06b590a` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3-0.6B-GGUF/blob/23749fefcc72300e3a2ad315e1317431b06b590a/LICENSE> | Copyright 2025 Alibaba Cloud | 2026-10-16 (catalogue 2026-09-26) |
| `qwen3-1.7b-q8_0` | `Qwen/Qwen3-1.7B-GGUF` | `90862c4b9d2787eaed51d12237eafdfe7c5f6077` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3-1.7B-GGUF/blob/90862c4b9d2787eaed51d12237eafdfe7c5f6077/LICENSE> | Copyright 2025 Alibaba Cloud | 2026-10-16 (catalogue 2026-09-26) |
| `qwen3-14b-q4_k_m` | `Qwen/Qwen3-14B-GGUF` | `530227a7d994db8eca5ab5ced2fb692b614357fd` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3-14B-GGUF/blob/530227a7d994db8eca5ab5ced2fb692b614357fd/LICENSE> | Copyright 2025 Alibaba Cloud | 2026-10-27 (catalogue 2026-10-27) |
| `qwen3-4b-q4_k_m` | `Qwen/Qwen3-4B-GGUF` | `bc640142c66e1fdd12af0bd68f40445458f3869b` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3-4B-GGUF/blob/bc640142c66e1fdd12af0bd68f40445458f3869b/LICENSE> | Copyright 2025 Alibaba Cloud | 2026-10-16 (catalogue 2026-09-26) |
| `qwen3-8b-q4_k_m` | `Qwen/Qwen3-8B-GGUF` | `7c41481f57cb95916b40956ab2f0b139b296d974` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3-8B-GGUF/blob/7c41481f57cb95916b40956ab2f0b139b296d974/LICENSE> | Copyright 2025 Alibaba Cloud | 2026-10-16 (catalogue 2026-09-26) |
| `qwen3-embedding-0.6b-q8_0` | `Qwen/Qwen3-Embedding-0.6B-GGUF` | `370f27d7550e0def9b39c1f16d3fbaa13aa67728` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/blob/370f27d7550e0def9b39c1f16d3fbaa13aa67728/README.md> | none | 2026-10-16 (catalogue 2026-09-26) |
| `qwen3-vl-8b-instruct-q4_k_m` | `Qwen/Qwen3-VL-8B-Instruct-GGUF` | `f982a07559d4a2f6c8744d840bf6fccab30eea96` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3-VL-8B-Instruct-GGUF/blob/f982a07559d4a2f6c8744d840bf6fccab30eea96/README.md> | none | 2026-10-25 (catalogue 2026-10-25) |
| `qwen3.5-2b-base` | `Qwen/Qwen3.5-2B-Base` | `b1485b2fa6dfa1287294f269f5fb618e03d52d7c` | apache-2.0 | <https://huggingface.co/Qwen/Qwen3.5-2B-Base/blob/b1485b2fa6dfa1287294f269f5fb618e03d52d7c/LICENSE> | Copyright 2026 Alibaba Cloud | 2026-10-16 (catalogue 2026-10-03) |
| `qwen3.6-35b-a3b-q4_k_m` | `unsloth/Qwen3.6-35B-A3B-GGUF` | `a483e9e6cbd595906af30beda3187c2663a1118c` | apache-2.0 | <https://huggingface.co/unsloth/Qwen3.6-35B-A3B-GGUF/blob/a483e9e6cbd595906af30beda3187c2663a1118c/README.md> | none | 2026-12-17 (catalogue 2026-12-17) |
| `qwen3.8-27b-q4_k_m` | `unsloth/Qwen3.8-27B-GGUF` | `4af51b3542f775b0a8e4b310bfb3f17e01c306c9` | apache-2.0 | <https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/blob/4af51b3542f775b0a8e4b310bfb3f17e01c306c9/README.md> | none | 2026-12-17 (catalogue 2026-12-17) |
| `qwen3.8-27b-q8_0` | `ggml-org/Qwen3.8-27B-GGUF` | `c1869413dece09109e55b7dcc2c77ef382b0d0bd` | apache-2.0 | <https://huggingface.co/ggml-org/Qwen3.8-27B-GGUF/blob/c1869413dece09109e55b7dcc2c77ef382b0d0bd/README.md> | none | 2026-11-15 (catalogue 2026-11-15) |
| `strands-decider-2b-hobson-v19` | `StrandsAgents/strands-decider-2B-hobson-v19` | `bb282d786bc251fd4e3068de3ada9ddbb38127cd` | apache-2.0 | <https://huggingface.co/StrandsAgents/strands-decider-2B-hobson-v19/blob/bb282d786bc251fd4e3068de3ada9ddbb38127cd/LICENSE.md> | none | 2026-10-16 (catalogue 2026-10-03) |

## Licence texts

### Apache-2.0

As the `@opentelemetry/api` package holds it, and every production package above declares it:

```text
Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the copyright notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

### BSD-3-Clause

As the `@lit/context` package holds it, with its holder's line as a placeholder (each package's own line is in `src/app-shell/vendor/a2ui.LICENSES.txt`); `lit`, `lit-element`, `lit-html`, `@lit/context` and `@lit/reactive-element`, vendored above, declare it, and their five files have this text:

```text
BSD 3-Clause License

Copyright (c) <year> <copyright holder>. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its
   contributors may be used to endorse or promote products derived from
   this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### ISC

As the `zod-to-json-schema` package holds it, with its holder's line as a placeholder; the one vendored package that declares it:

```text
ISC License

Copyright (c) <year> <copyright holder>

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

### MIT

As the `@preact/signals-core` package holds it, with its holder's line as a placeholder; `signal-utils` and `zod` title the same text "MIT License" and `validate-color` the same as here, and the four are vendored above:

```text
The MIT License (MIT)

Copyright (c) <year> <copyright holder>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
