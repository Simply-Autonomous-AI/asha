# TEST-ONLY IMAGE — never shipped (tools/release/pack.mts leaves images/suite-* and dist/images/suite-* out).
# The web repository's plan stage-e2e.md, R12: the stage suite's scripted member, which stands in for the Image
# Generation application's team and makes no model call; see src/main.ts. Built as the other images are: the staged
# compiled agent and SDK under app/, /workspace owned by the user it runs as, nothing installed. /channel is the
# harness's volume, mounted at start.
#
# Base pinned by digest (node:24-alpine, the same as images/suite-jobs/Dockerfile).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/suite-app-stage/src/main.js"]
