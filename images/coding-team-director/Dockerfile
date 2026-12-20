# The coding team's scripted director (docs/plans/archive/coding-team.md R4, R11, R13; its build notes "The file tree" and
# "The images' folders"): it consults no model, alone runs the repository's commands and decides the run's result. The
# build notes' 33 Alpine files — coding-agent's 17 (git, ripgrep, bash among them) and the team's 16 for Python 3,
# pip and zsh — are vendored by their pinned sha256 by the harness's staging (image.json's `vendor`) and installed here with no
# network. No USER line: the director runs as uid 0 (R4) and runs every command of record as uid 1001 (R13). /repo is
# uid 1001's, so a new workspace volume mounted there takes that owner (Q11), and so is /packages, so the launch's
# packages volume mounted there in the install's fetch container, which runs this image as uid 1001, can be written
# (R36: npm's cache and /packages/in/node_modules, pip's downloads); /director and its folders, which no
# member may read, and /result are root's at 0700; /bundle, coding-agent R12's copy target, and
# /changed, whose file of changed paths every command of record may read (R13), root's at 0755. Until the
# plan's step 7 builds its protocol, src/main.ts refuses every delivery by name, and no recipe names this image.
#
# The harness's own unit suite runs as this image's commands of record (debt D277), so it vendors the member image's
# files for that suite too, entry for entry but opencode: 45 more Alpine files (python3's numpy and Pillow, curl, zip,
# jq, openssl, perl, lsof, procps-ng's ps, GNU tar and coreutils, dash, with their libraries) and the gitleaks 8.30.1
# release for linux arm64, whose binary is taken from its archive into /usr/local/bin as root's own file. dash is
# installed at /usr/bin/dash and the process watch runs /bin/dash, so it is linked there; `os.userInfo()` throws for a
# uid with no passwd entry, so uid 1001, which every command of record runs as, has one, named for the HOME (/tmp) R13
# gives its environment and the image's /bin/sh.
#
# Base pinned by digest (node:24-alpine, Node v24.22.3 on Alpine 3.24.4, read from Docker Hub by `docker pull` in asha's VM
# 2026-11-30; docs/plans/archive/node-24-upgrade.md R5, ahead of the other images, which stay on node:22-alpine until its step 6).
FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY vendor/ /tmp/vendor/
RUN apk add --no-network /tmp/vendor/*.apk \
 && tar -xzf /tmp/vendor/gitleaks_8.30.1_linux_arm64.tar.gz --no-same-owner -C /usr/local/bin gitleaks \
 && rm -rf /tmp/vendor \
 && ln -s /usr/bin/dash /bin/dash \
 && printf 'runner:x:1001:1001:runner:/tmp:/bin/sh\n' >> /etc/passwd && printf 'runner:x:1001:\n' >> /etc/group \
 && mkdir -p /repo /packages /director/home /director/no-hooks /director/record /director/installed /bundle /result /changed \
 && chown 1001:1001 /repo /packages && chmod 0755 /repo /packages /bundle /changed \
 && chmod 0700 /director /director/home /director/no-hooks /director/record /director/installed /result
COPY app/ /app/
ENTRYPOINT ["node", "/app/images/coding-team-director/src/main.js"]
