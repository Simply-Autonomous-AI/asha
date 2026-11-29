# The thumbnail image (web plan cloud-connect-artifacts R42, the owner's answer to web-cc4-thumbnail-build,
# 2026-11-28): sharp, the Node.js runtime's standard image library, and nothing else. No operating-system package:
# the six npm packages image.json vendors, each by its pinned sha256 and npm integrity value, unpacked here with no
# network into /opt/thumbnailer/node_modules. The program blocks every libvips loader but the one the daemon names
# before it reads a byte. The daemon runs each container with no network, a read-only root, no mount, every
# capability dropped and bounds (R42); it gives the picture on standard input and reads the JPEG from standard output.
#
# Base pinned by digest: the agent images' base (images/*/Dockerfile), node:22-alpine.
FROM node:22-alpine@sha256:c610fcdfb1d5b4740dd70c284ed3cb16bb857e0f7166196e36a5501df7a3aa32
COPY vendor/ /tmp/vendor/
RUN set -e; m=/opt/thumbnailer/node_modules; mkdir -p "$m/@img"; \
  for pair in sharp:sharp-0.35.5 @img/sharp-linuxmusl-arm64:sharp-linuxmusl-arm64-0.35.5 \
      @img/sharp-libvips-linuxmusl-arm64:sharp-libvips-linuxmusl-arm64-1.3.4 @img/colour:colour-1.1.0 \
      detect-libc:detect-libc-2.1.2 semver:semver-7.8.6; do \
    name="${pair%%:*}"; file="${pair#*:}.tgz"; mkdir -p "/tmp/x/$name"; \
    tar -xzf "/tmp/vendor/$file" -C "/tmp/x/$name"; mv "/tmp/x/$name/package" "$m/$name"; \
  done; rm -rf /tmp/vendor /tmp/x; printf '{"type":"module"}\n' > /opt/thumbnailer/package.json
COPY app/images/thumbnailer/src/ /opt/thumbnailer/
USER node
ENTRYPOINT ["node", "/opt/thumbnailer/main.js"]
