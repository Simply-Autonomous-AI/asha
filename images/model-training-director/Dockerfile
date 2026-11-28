# The model training team's scripted director (docs/plans/model-training-team.md R12, R25; its build notes "The
# director"): it consults no model, starts every job, holds the ledger and decides from numbers. Until step 5's item 2
# builds the director's turns, src/main.ts refuses every delivery by name, and no recipe names this image.
#
# Base pinned by digest (node:22-alpine, the same as images/default-image/Dockerfile).
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/model-training-director/src/main.js"]
