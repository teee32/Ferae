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

FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
WORKDIR /opt/pdf
COPY --from=rust-build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY deploy/pdf/engine.lock.json /opt/pdf/engine.lock.json
COPY deploy/pdf/record-engine-materials.sh /opt/pdf/record-engine-materials.sh
# Fixed snapshot and exact engine/font versions are shared by full/component
# distributions. Save GPL corresponding source alongside redistribution notices.
RUN --mount=type=bind,from=rust-build,source=/native,target=/native \
    --mount=type=secret,id=proxy_ca,mode=0444 \
    if [ -f /run/secrets/proxy_ca ]; then \
      printf 'Acquire::https::CaInfo "/run/secrets/proxy_ca";\n' > /etc/apt/apt.conf.d/99-ferae-build-ca; \
    fi; \
    rm -f /etc/apt/sources.list /etc/apt/sources.list.d/*.sources \
    && printf '%s\n' \
      'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/20261115T000000Z bookworm main' \
      'deb-src [check-valid-until=no] https://snapshot.debian.org/archive/debian/20261115T000000Z bookworm main' \
      'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/20261115T000000Z bookworm-security main' \
      'deb-src [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/20261115T000000Z bookworm-security main' > /etc/apt/sources.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils=22.12.0-2+deb12u3 curl=7.88.1-10+deb12u15 fonts-noto-core=20201225-1 fonts-noto-cjk=1:20220127+repack1-1 \
    && dpkg-query -W > /opt/pdf/package-versions.txt \
    && groupadd --gid 1000 ferae && useradd --uid 1000 --gid 1000 --no-create-home ferae \
    && mkdir -p /opt/pdf/licenses /opt/pdf/source /var/lib/ferae-pdf \
    && install -m 0755 /native/ferae-pdf-service /opt/pdf/ferae-pdf-service \
    && cp -a /native/licenses /opt/pdf/rust-licenses \
    && sh /opt/pdf/record-engine-materials.sh \
    && sha256sum /usr/bin/pdfinfo /usr/bin/pdftotext /usr/bin/pdftoppm > /opt/pdf/engine-sha256.txt \
    && cat /opt/pdf/engine.lock.json /opt/pdf/package-versions.txt /opt/pdf/engine-sha256.txt | sha256sum | cut -d' ' -f1 > /opt/pdf/engine-build-id.txt \
    && cp /usr/share/doc/poppler-utils/copyright /opt/pdf/licenses/poppler-utils.txt \
    && cp /usr/share/doc/fonts-noto-core/copyright /opt/pdf/licenses/fonts-noto-core.txt \
    && cp /usr/share/doc/fonts-noto-cjk/copyright /opt/pdf/licenses/fonts-noto-cjk.txt \
    && chown ferae:ferae /var/lib/ferae-pdf && chmod 700 /var/lib/ferae-pdf \
    && rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99-ferae-build-ca
ARG VIBE_APPLICATION_SHA=unknown
ARG FERAE_APPLICATION_SHA=${VIBE_APPLICATION_SHA}
LABEL org.opencontainers.image.revision=$FERAE_APPLICATION_SHA
RUN printf 'application_sha=%s\ndistribution=isolated-pdf\nprotocol_version=1\n' "$FERAE_APPLICATION_SHA" > /opt/pdf/build-record.txt \
    && sha256sum /opt/pdf/ferae-pdf-service >> /opt/pdf/build-record.txt
ENV HOST=0.0.0.0 PORT=8082 PDF_DATA_DIR=/var/lib/ferae-pdf PDF_SANDBOX_MODE=container PDF_ENGINE_BUILD_ID_FILE=/opt/pdf/engine-build-id.txt
USER ferae
EXPOSE 8082
HEALTHCHECK --interval=20s --timeout=5s --start-period=15s --retries=3 \
  CMD curl --fail --silent http://127.0.0.1:8082/health > /dev/null || exit 1
CMD ["/opt/pdf/ferae-pdf-service"]
