# TEST-ONLY IMAGE — never shipped (images/suite-* are left out of every release). The coding team's member image for
# its twin pack's agent suite (docs/plans/coding-team.md R29): images/coding-team-member/Dockerfile's lines, but for
# opencode's, so its 31 Alpine files and no opencode; opencode's program path is a script (the plan's fake-opencode.sh,
# written here as images/suite-coding/ writes its own), which runs this image's stand-in, src/stand-in.ts, by main.js.
#
# Base pinned by digest (node:22-alpine, read from the local image 2026-09-26), coding-agent R5's.
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY vendor/ /tmp/vendor/
RUN apk add --no-network /tmp/vendor/*.apk && rm -rf /tmp/vendor \
 && mkdir -p /repo /home/opencode/.config/opencode /workspace /etc/opencode \
 && chown 1001:1001 /repo && chown node:node /workspace && chmod 0755 /repo && chmod -R 0555 /home/opencode
COPY opencode.json /etc/opencode/opencode.json
RUN chmod 0444 /etc/opencode/opencode.json
COPY app/ /app/
# R29: opencode's program path is a script, the stand-in in this image's own program (src/stand-in.ts).
RUN mkdir -p /opt/opencode/bin \
 && printf '#!/bin/sh\nexec node /app/images/suite-coding-team-member/src/main.js --opencode-stand-in "$@"\n' > /opt/opencode/bin/opencode \
 && chmod 0755 /opt/opencode/bin/opencode
ENTRYPOINT ["node", "/app/images/suite-coding-team-member/src/main.js"]
