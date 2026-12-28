# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS node-base
FROM rust:1.91.1-bookworm@sha256:c1e5f19e773b7878c3f7a805dd00a495e747acbdc76fb2337a4ebf0418896b33 AS rust-build
# Keep compiler inputs read-only. A single layer also avoids copying the
# toolchain for each instruction on rootless Docker installations using VFS.
RUN --mount=type=bind,source=Cargo.toml,target=/build/Cargo.toml \
    --mount=type=bind,source=Cargo.lock,target=/build/Cargo.lock \
    --mount=type=bind,source=rust-toolchain.toml,target=/build/rust-toolchain.toml \
    --mount=type=bind,source=crates,target=/build/crates \
    --mount=type=bind,source=scripts/collect-rust-licenses.mjs,target=/build/notices.mjs \
    --mount=type=bind,from=node-base,source=/usr/local/bin/node,target=/usr/local/bin/node \
    --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=secret,id=proxy_ca,mode=0444 \
    set -eu; cd /build; \
    if [ -f /run/secrets/proxy_ca ]; then export CARGO_HTTP_CAINFO=/run/secrets/proxy_ca SSL_CERT_FILE=/run/secrets/proxy_ca; fi; \
    cargo build --locked --release --workspace; \
    cargo metadata --locked --format-version 1 --filter-platform "$(rustc -vV | sed -n 's/^host: //p')" > metadata.json; \
    mkdir /native; \
    install -m 0755 target/release/ferae-processing-worker target/release/ferae-pdf-service /native/; \
    node notices.mjs metadata.json Cargo.lock /native/licenses /usr/local/cargo/registry/src /usr/local/cargo/registry/src "$(rustc --print sysroot)/share/doc/rust"; \
    rm -rf target metadata.json

FROM node-base AS build
ARG VIBE_REVISION
ARG FERAE_REVISION=${VIBE_REVISION}
# Only build inputs enter /app. No frontend or SDK installation is required.
RUN --mount=type=bind,source=.,target=/src \
    --mount=type=bind,from=rust-build,source=/native,target=/app/native \
    --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=proxy_ca,mode=0444 \
    set -eu; cd /app; \
    if [ -f /run/secrets/proxy_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/proxy_ca; fi; \
    cp /src/Cargo.toml /src/Cargo.lock /src/rust-toolchain.toml /src/package.json /src/package-lock.json /src/tsconfig.server.json .; \
    cp -R /src/server /src/crates .; \
    mkdir scripts docs; \
    cp /src/scripts/build-server.mjs /src/scripts/build-rust.mjs /src/scripts/collect-rust-licenses.mjs /src/scripts/copy-server-assets.mjs /src/scripts/release.mjs /src/scripts/sanitize-release-dependencies.mjs scripts/; \
    cp /src/docs/openapi.json docs/; \
    npm ci --strict-ssl=true --no-audit; \
    npm run build:server -- --prebuilt-native; \
    npm prune --omit=dev --offline; \
    node scripts/sanitize-release-dependencies.mjs node_modules; \
    mkdir -p /runtime/data; \
    if grep -qx 'license = "Apache-2.0"' Cargo.toml; then cp /src/LICENSE /src/NOTICE /runtime/; fi; \
    mv package.json package-lock.json node_modules dist-server /runtime/; \
    ln -s dist-server/native /runtime/native

FROM node-base AS app
ARG VIBE_REVISION
ARG FERAE_REVISION=${VIBE_REVISION}
ARG VIBE_BEAM_ENABLED=false
ARG FERAE_BEAM_ENABLED=${VIBE_BEAM_ENABLED}
LABEL org.opencontainers.image.title="Ferae" \
      org.opencontainers.image.source="https://github.com/1GggG1/Ferae" \
      org.opencontainers.image.revision="${FERAE_REVISION}"
# The example runs only the bundled script. Keep the ordinary reading image
# free of the optional interpreter and any package-manager state.
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ "$FERAE_BEAM_ENABLED" = true ]; then \
      if [ -f /run/secrets/proxy_ca ]; then \
        printf 'Acquire::https::CaInfo "/run/secrets/proxy_ca";\n' > /etc/apt/apt.conf.d/99-ferae-build-ca; \
        sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources; \
      fi; \
      apt-get update \
      && apt-get install -y --no-install-recommends python3 \
      && python3 -I -S -c 'import json, math' \
      && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99-ferae-build-ca; \
    fi
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 DATA_DIR=/app/data
WORKDIR /app
COPY --from=build --chown=node:node /runtime/ ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "dist-server/index.js"]
