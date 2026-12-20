# The command plugins' glibc base (docs/plans/archive/extension-modules.md R26, R28, R37): every command plugin's Dockerfile
# begins `ARG ASHA_PLUGIN_BASE` and `FROM ${ASHA_PLUGIN_BASE}`, and the harness passes this image's exact tag (its
# source digest names this pinned base). Debian bookworm, because the AWS CLI v2 for Linux needs glibc (AWS's install
# guide, read 2026-09-27); the node image, because it holds a non-root user 1000:1000 (`node`), whom every plugin's
# command runs as (R28's last instruction, `USER 1000:1000`), and Node, with which unzip.mjs unpacks a release zip
# (this slim image has no unzip, and a build reaches no network to install one).
#
# Base pinned by digest: node:24-bookworm-slim, read from colima-asha's image store on the studio 2026-11-30 (Node v24.23.0,
# Debian 12.15; docs/plans/archive/node-24-upgrade.md step 6).
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
COPY unzip.mjs /usr/local/lib/asha/unzip.mjs
