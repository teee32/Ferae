# syntax=docker/dockerfile:1.7
# pg_dump must match the database server, so this reuses the database image and adds the Node runtime.
FROM node:24-bookworm-slim AS node
FROM pgvector/pgvector:pg17 AS backup-files
RUN --mount=type=bind,from=node,source=/usr/local/bin/node,target=/tmp/node \
    --mount=type=bind,source=.,target=/backup-source \
    install -m 0755 /tmp/node /usr/local/bin/node \
    && install -d /opt/backup \
    && install -m 0644 /backup-source/lib.mjs /backup-source/service.mjs /opt/backup/ \
    && useradd --uid 1000 --user-group --no-create-home --shell /usr/sbin/nologin ferae-backup \
    && install -d -m 700 -o 1000 -g 1000 /backups \
    && rm -f /etc/ssl/private/ssl-cert-snakeoil.key /etc/ssl/certs/ssl-cert-snakeoil.pem \
    && node --version && pg_dump --version && pg_restore --version

# A fresh filesystem keeps the database server's installer-generated TLS key
# out of every distributed backup layer, including the image history.
FROM scratch
COPY --from=backup-files / /
ENV LANG=en_US.utf8 PG_MAJOR=17 PGDATA=/var/lib/postgresql/data
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/postgresql/17/bin
WORKDIR /opt/backup
USER 1000:1000
CMD ["node", "/opt/backup/service.mjs"]
