# The model training team's scripted director (docs/plans/archive/model-training-team.md R12, R25; its build notes "The
# director"): it consults no model, starts every job, holds the ledger and decides from numbers. Until step 5's item 2
# builds the director's turns, src/main.ts refuses every delivery by name, and no recipe names this image.
#
# Base pinned by digest (node:24-alpine since node-24-upgrade step 6, the same as images/default-image/Dockerfile).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/model-training-director/src/main.js"]
