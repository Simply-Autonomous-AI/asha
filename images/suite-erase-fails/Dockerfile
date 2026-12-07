# TEST-ONLY IMAGE — never shipped (tools/release/pack.mts leaves images/suite-* and dist/images/suite-* out).
# agent-persistence A17's image whose erase-user exits 1; see src/main.ts. Built as the memory image is: the staged
# compiled agent and SDK under app/, /memory and /workspace owned by the user it runs as, nothing installed.
#
# Base pinned by digest (node:24-alpine since node-24-upgrade step 6, the same as images/memory/Dockerfile).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /memory && chown node:node /memory && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/suite-erase-fails/src/main.js"]
