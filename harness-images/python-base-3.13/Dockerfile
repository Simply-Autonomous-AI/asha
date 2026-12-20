# The Python environments' base for 3.13 (docs/plans/archive/nonneural-3d-modeler.md R5, B1): a `container` environment's image is
# built FROM it, its lock's wheels installed at build with --no-index (the build reaches no network). Debian
# slim-bookworm, because the wheels are manylinux_2_28 ones. 3.13 for the environments whose wheels (torch's) have
# no cp314 build.
#
# Base pinned by digest: python:3.13-slim-bookworm, its multi-arch index read with `docker buildx imagetools
# inspect` on the reference Mac 2026-10-25.
FROM python:3.13-slim-bookworm@sha256:e32be0e55814a08977501ca863271d9bd02443710db8f2afaf8372e2c4508530
