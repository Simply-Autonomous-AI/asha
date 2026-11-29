# The coding team's scripted director (docs/plans/coding-team.md R4, R11, R13; its build notes "The file tree" and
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
# Base pinned by digest (node:22-alpine, the same as images/default-image/Dockerfile), coding-agent R5's.
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
WORKDIR /app
RUN printf '{"type":"module"}\n' > /app/package.json && mkdir -p /workspace && chown node:node /workspace
COPY vendor/ /tmp/vendor/
RUN apk add --no-network /tmp/vendor/*.apk && rm -rf /tmp/vendor \
 && mkdir -p /repo /packages /director/home /director/no-hooks /director/record /director/installed /bundle /result /changed \
 && chown 1001:1001 /repo /packages && chmod 0755 /repo /packages /bundle /changed \
 && chmod 0700 /director /director/home /director/no-hooks /director/record /director/installed /result
COPY app/ /app/
ENTRYPOINT ["node", "/app/images/coding-team-director/src/main.js"]
