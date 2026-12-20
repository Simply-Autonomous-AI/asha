# The Image Generation team's scripted director and artist (docs/plans/archive/text-to-image.md R7; docs/plans/archive/image-generation.md
# R37: the recipe id picks the script): one build per user message without a model call, through the real agent SDK, the pack's two commands through the module-call route and the real consult
# machinery. The judgments stay model-driven: the writer writes the caption or the edit instruction, the rung of the
# pack's ladder the script chooses draws or edits (docs/plans/archive/image-generation.md R14), the critic looks at the preview
# on the vision model. See src/main.ts.
#
# Base pinned by digest (node:24-alpine since node-24-upgrade step 6, the same as images/default-image/Dockerfile).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/image-generation-director/src/main.js"]
