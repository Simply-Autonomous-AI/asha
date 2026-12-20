# Chat's image (docs/plans/chat.md; part 3 tasks, T5a): the chat agent that answers a person from what a web search finds,
# and serves the REST routes of src/api.ts through the SDK's serveApi to the Chat application's page; see src/main.ts. Built
# as the other images are: the staged compiled agent and SDK under app/, /workspace owned by the user it runs as, nothing
# installed. /workspace is the persisted folder: a person's chats are database files in it. /channel is the harness's volume,
# mounted at start.
#
# Base pinned by digest (node:24-alpine, the same as every image that has one).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/chat/src/main.js"]
