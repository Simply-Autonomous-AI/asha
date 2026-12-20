# The egress proxy (docs/plans/archive/extension-modules.md R6, R37): the one way out of a module's network. The harness
# stages its build context, the compiled proxy and shared code under app/, and builds it with --network=none. It runs
# with every capability dropped, read-only, on the home's egress bridge and on each module network.
#
# Base pinned by digest: the agent images' base (images/*/Dockerfile).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/src/egress-proxy/main.js"]
