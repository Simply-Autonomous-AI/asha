# The coding agent (docs/plans/coding-agent.md R5, R8, R9): opencode at v1.19.4 and git, ripgrep and bash from
# Alpine's signed packages, each vendored by its pinned sha256 into the build context's vendor/ by the harness's
# staging (image.json's `vendor`), installed here with no network. No USER line: the SDK runs as root and spawns every
# program of a task as uid 1001 (R9).
#
# WORKDIR and the /app/package.json line are images/default-image/Dockerfile's, exactly (the lead's implementation
# call, 2026-11-26); the rest is the plan's build notes ("The image").
#
# Base pinned by digest (node:22-alpine, read from the local image 2026-09-26).
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY vendor/ /tmp/vendor/
RUN apk add --no-network /tmp/vendor/*.apk && mkdir -p /opt/opencode/bin \
 && tar -xzf /tmp/vendor/opencode-linux-arm64-musl-1.19.4.tgz -C /tmp/vendor package/bin/opencode \
 && mv /tmp/vendor/package/bin/opencode /opt/opencode/bin/opencode && rm -rf /tmp/vendor \
 && mkdir -p /work /bundle /result /home/opencode/.config/opencode /workspace /etc/opencode \
 && chown 1001:1001 /work && chown node:node /workspace && chmod 0700 /result && chmod -R 0555 /home/opencode
COPY opencode.json /etc/opencode/opencode.json
RUN chmod 0444 /etc/opencode/opencode.json
COPY app/ /app/
ENTRYPOINT ["node", "/app/images/coding/src/main.js"]
