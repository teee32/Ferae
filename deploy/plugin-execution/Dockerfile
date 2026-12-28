# Dedicated offline execution target, built by the operator, never by a plugin.
FROM node:24-trixie-slim@sha256:fc3d17e5f2086c620cceb5410af6a7b1e44e6e3079865fbd991101784c896fe6
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bubblewrap coreutils libseccomp2 python3 python3-venv tini util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && install -d -m 0700 -o node -g node /project
USER node
WORKDIR /project
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["sleep", "infinity"]
