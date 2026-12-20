# The Python environments' base for 3.14 (docs/plans/archive/nonneural-3d-modeler.md R5, B1): a `container` environment's image is
# built FROM it, its lock's wheels installed at build with --no-index (the build reaches no network). Debian
# slim-bookworm, because the wheels are manylinux_2_28 ones.
#
# Base pinned by digest: python:3.14-slim-bookworm, its multi-arch index read with `docker buildx imagetools
# inspect` on the reference Mac 2026-10-25.
FROM python:3.14-slim-bookworm@sha256:945c2676dc2b18e0c1f16879244122c57c0ffede60006bf3df159c507a31bcae
