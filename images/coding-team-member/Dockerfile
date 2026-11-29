# A coding team's model member (docs/plans/coding-team.md R11, R12, R34): opencode at v1.19.4 and the build notes' 33
# Alpine files — coding-agent's 17 (git, ripgrep, bash among them) and the team's 16 for Python 3, pip and zsh — each
# vendored by its pinned sha256 into the build context's vendor/ by the harness's staging (image.json's `vendor`),
# installed here with no network. No USER line: the SDK runs as root and spawns each consult's opencode as uid 1001
# (coding-agent R9). It works in the team's workspace volume at /repo, which a new volume takes as uid 1001's; it has
# no /work and no /bundle (the build notes' "The images' folders"): coding-agent's opencode lines but for those.
#
# Base pinned by digest (node:22-alpine, read from the local image 2026-09-26), coding-agent R5's.
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY vendor/ /tmp/vendor/
RUN apk add --no-network /tmp/vendor/*.apk && mkdir -p /opt/opencode/bin \
 && tar -xzf /tmp/vendor/opencode-linux-arm64-musl-1.19.4.tgz -C /tmp/vendor package/bin/opencode \
 && mv /tmp/vendor/package/bin/opencode /opt/opencode/bin/opencode && rm -rf /tmp/vendor \
 && mkdir -p /repo /home/opencode/.config/opencode /workspace /etc/opencode \
 && chown 1001:1001 /repo && chown node:node /workspace && chmod 0755 /repo && chmod -R 0555 /home/opencode
COPY opencode.json /etc/opencode/opencode.json
RUN chmod 0444 /etc/opencode/opencode.json
COPY app/ /app/
ENTRYPOINT ["node", "/app/images/coding-team-member/src/main.js"]
