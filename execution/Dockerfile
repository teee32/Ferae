# syntax=docker/dockerfile:1.7
FROM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc
# Optional build-network CA. Only the OS CA bundle remains in the runtime.
RUN --mount=type=secret,id=proxy_ca,mode=0444 \
    set -eu; \
    if [ -f /run/secrets/proxy_ca ]; then \
      printf 'Acquire::https::CaInfo "/run/secrets/proxy_ca";\n' > /etc/apt/apt.conf.d/99-ferae-build-ca; \
      sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources; \
    fi; \
    apt-get update; \
    apt-get install -y --no-install-recommends python3-venv ca-certificates libglu1-mesa tini; \
    rm -rf /var/lib/apt/lists/* /etc/apt/apt.conf.d/99-ferae-build-ca; \
    useradd -m -u 1000 scientist; \
    install -d -o scientist -g scientist /project
USER scientist
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["sleep","infinity"]
