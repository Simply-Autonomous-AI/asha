# The Image Generation team's scripted director (docs/plans/archive/text-to-image.md R7): one build per user message without a
# model call, through the real agent SDK, the pack's two commands through the module-call route and the real consult
# machinery. The judgments stay model-driven: the writer writes the caption or the edit instruction, the rung of the
# pack's ladder the script chooses draws or edits (docs/plans/image-generation.md R14), the critic looks at the preview
# on the vision model. See src/main.ts.
#
# Base pinned by digest (node:22-alpine, the same as images/default-image/Dockerfile).
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/image-generation-director/src/main.js"]
