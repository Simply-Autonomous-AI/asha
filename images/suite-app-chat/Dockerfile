# TEST-ONLY IMAGE — never shipped (tools/release/pack.mts leaves images/suite-* and dist/images/suite-* out).
# The scripted twin of Chat's image (docs/plans/chat.md; part 3 tasks, T20; R78): the real answering loop, store and API
# of images/chat with the language model and the web search replaced by a fixed script (src/script.ts), so that the stage
# suite's flows prove the whole path with real code, the same answers each time and no model and no search credit. It
# includes Chat's own code (image.json `includes`: the build stages images/chat beside it, and its source imports Chat's
# files by name). Built as the other images are: the staged compiled agent and SDK under app/, /workspace owned by the
# user it runs as, nothing installed. /workspace is the persisted folder: a person's chats are database files in it.
# /channel is the harness's volume, mounted at start.
#
# Base pinned by digest (node:24-alpine, the same as every image that has one).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/suite-app-chat/src/main.js"]
