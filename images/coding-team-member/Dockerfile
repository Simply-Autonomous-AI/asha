# A coding team's model member (docs/plans/archive/coding-team.md R11, R12, R34): opencode at v1.19.4 and the build notes' 33
# Alpine files — coding-agent's 17 (git, ripgrep, bash among them) and the team's 16 for Python 3, pip and zsh — each
# vendored by its pinned sha256 into the build context's vendor/ by the harness's staging (image.json's `vendor`),
# installed here with no network. No USER line: the SDK runs as root and spawns each consult's opencode as uid 1001
# (coding-agent R9). It works in the team's workspace volume at /repo, which a new volume takes as uid 1001's; it has
# no /work and no /bundle (the build notes' "The images' folders"): coding-agent's opencode lines but for those.
#
# The harness's own unit suite runs in this image (debt D277), so it also vendors the programs that suite needs (the
# build notes' "The unit suite's files"): 45 more Alpine files (python3's numpy and Pillow, curl, zip, jq, openssl,
# perl, lsof, procps-ng's ps, GNU tar and coreutils, dash, with the libraries they need) and the gitleaks 8.30.1
# release for linux arm64, no Alpine package having it, whose binary is taken from its archive into /usr/local/bin as
# root's own file. dash is installed at /usr/bin/dash and the process watch runs /bin/dash, so it is linked there;
# `os.userInfo()` throws for a uid with no passwd entry, so uid 1001, which the SDK runs opencode and every command as,
# has one, named for the HOME (/home/opencode) and SHELL (/bin/bash) coding-agent R8 gives its environment.
#
# Base pinned by digest (node:24-alpine, Node v24.22.3 on Alpine 3.24.4, read from Docker Hub by `docker pull` in asha's VM
# 2026-11-30; docs/plans/archive/node-24-upgrade.md R5, ahead of the other images, which stay on node:22-alpine until its step 6).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY vendor/ /tmp/vendor/
RUN apk add --no-network /tmp/vendor/*.apk && mkdir -p /opt/opencode/bin \
 && tar -xzf /tmp/vendor/opencode-linux-arm64-musl-1.19.4.tgz -C /tmp/vendor package/bin/opencode \
 && mv /tmp/vendor/package/bin/opencode /opt/opencode/bin/opencode \
 && tar -xzf /tmp/vendor/gitleaks_8.30.1_linux_arm64.tar.gz --no-same-owner -C /usr/local/bin gitleaks \
 && rm -rf /tmp/vendor \
 && ln -s /usr/bin/dash /bin/dash \
 && printf 'opencode:x:1001:1001:opencode:/home/opencode:/bin/bash\n' >> /etc/passwd && printf 'opencode:x:1001:\n' >> /etc/group \
 && mkdir -p /repo /home/opencode/.config/opencode /workspace /etc/opencode \
 && chown 1001:1001 /repo && chown node:node /workspace && chmod 0755 /repo && chmod -R 0555 /home/opencode
COPY opencode.json /etc/opencode/opencode.json
RUN chmod 0444 /etc/opencode/opencode.json
COPY app/ /app/
ENTRYPOINT ["node", "/app/images/coding-team-member/src/main.js"]
