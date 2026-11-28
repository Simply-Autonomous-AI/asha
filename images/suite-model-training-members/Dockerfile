# TEST-ONLY IMAGE — never shipped (tools/release/pack.mts leaves images/suite-* and dist/images/suite-* out).
# docs/plans/model-training-team.md, its build notes "Tests and the twin" and Answered 32: the twin's one scripted image
# for its eleven model members, answering each consult from the case's table in /workspace/answers.md; see
# src/answers.ts. Built as the other images are: the staged compiled agent and SDK under app/, /workspace owned by the
# user it runs as, nothing installed. /channel and /spaces/<name> are the harness's volumes, mounted at start.
#
# Base pinned by digest (node:22-alpine, the same as images/default-image/Dockerfile).
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/suite-model-training-members/src/main.js"]
