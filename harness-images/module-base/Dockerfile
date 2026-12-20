# The extension modules' base image (docs/plans/archive/extension-modules.md R5, R6 (b), R37). The harness stages its build
# context: the compiled module runtime and shared code under app/ — nothing else. Every ToolModule's and
# ModelProvider's image is built FROM it with the installed module directory copied to /module, by the harness, with
# --network=none: no npm install and no network.
#
# Node's fetch sends every request through the egress proxy, which every module network names asha-egress (R6 (b);
# premise probe P2, evals/probes/extension-modules-2026-10-01/: NODE_USE_ENV_PROXY=1 in the pinned Node 22.23.2; proved
# again in this pinned Node 24.22.3 on 2026-12-01, evals/probes/node-24-upgrade-2026-12-01/images/p2.out.txt).
# Plain http:// requests go to the proxy too, which refuses and logs them.
#
# Base pinned by digest: the agent images' base (images/*/Dockerfile).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
ENV NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://asha-egress:3128 HTTP_PROXY=http://asha-egress:3128
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json
COPY app/ /app/
USER node
ENTRYPOINT ["node", "/app/src/module-runtime/main.js"]
