# The memory agent. The harness stages this file's build context: the compiled
# agent, SDK and shared protocol under app/, and under app/node_modules/ the
# runtime files of the OpenTelemetry packages the SDK sends spans with, copied
# from the harness's own install — nothing else. No npm install and no
# network: the build only copies.
#
# Memory lives in this container's own filesystem at /memory — nothing is
# mounted (the owner's option A, docs/architecture/memory.html) — so it lasts exactly as long
# as the container.
#
# /workspace is the agent's own directory for its file tools, owned by the user it
# runs as (docs/plans/archive/agent-tools.md R9, R15); it lasts as long as the container.
#
# Base pinned by digest (node:24-alpine since node-24-upgrade step 6, the same image as default-image).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /memory && chown node:node /memory && mkdir -p /workspace && chown node:node /workspace
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/images/memory/src/main.js"]
