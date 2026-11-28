# TEST-ONLY IMAGE — never shipped (images/suite-* are left out of every release). The coding image's build for the
# agent suite's isolation test (docs/plans/coding-agent.md R18): git, ripgrep and bash as the coding image has them,
# without opencode, whose program path is a script (R18): src/opencode-stand-in.ts, run by main.js.
#
# WORKDIR and the /app/package.json line are images/default-image/Dockerfile's, exactly (the lead's implementation
# call, 2026-11-26); the rest is images/coding/Dockerfile's but for opencode's lines.
#
# Base pinned by digest (node:22-alpine, read from the local image 2026-09-26).
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY vendor/ /tmp/vendor/
RUN apk add --no-network /tmp/vendor/*.apk && rm -rf /tmp/vendor \
 && mkdir -p /work /bundle /result /home/opencode/.config/opencode /workspace /etc/opencode \
 && chown 1001:1001 /work && chown node:node /workspace && chmod 0700 /result && chmod -R 0555 /home/opencode
COPY opencode.json /etc/opencode/opencode.json
RUN chmod 0444 /etc/opencode/opencode.json
COPY app/ /app/
# R18: opencode's program path is a script, the stand-in in this image's own program (src/opencode-stand-in.ts).
RUN mkdir -p /opt/opencode/bin \
 && printf '#!/bin/sh\nexec node /app/images/suite-coding/src/main.js --opencode-stand-in "$@"\n' > /opt/opencode/bin/opencode \
 && chmod 0755 /opt/opencode/bin/opencode
ENTRYPOINT ["node", "/app/images/suite-coding/src/main.js"]
