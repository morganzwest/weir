# syntax=docker/dockerfile:1.7
# Weir Postgres image: Postgres 16 + pgvector (from the pgvector image) + pgcrypto (contrib) + WAL-G.
# Used by local dev (infra/compose/docker-compose.dev.yml) and, later, production (T0.6).
# WAL-G is installed but inert unless archive_mode / archive_command are configured (production only).
# No package manager is used: WAL-G is fetched with a pinned checksum, so builds need only GitHub.

ARG PG_MAJOR=16
ARG PGVECTOR_VERSION=0.8.7
ARG WALG_VERSION=v3.0.10

# WAL-G release archives, one stage per architecture (selected by TARGETARCH below).
FROM scratch AS walg-amd64
ARG WALG_VERSION
ADD --checksum=sha256:5dac31ca337fda10a0e22cf722ee751cd64d4b972fb99fe3cedac1f73f5a2fa4 \
    https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-22.04-amd64.tar.gz /walg.tar.gz

FROM scratch AS walg-arm64
ARG WALG_VERSION
ADD --checksum=sha256:d1b720fc1f6f716939fbf29c32b755994dd96a9b374de03cdab607d036bfaea7 \
    https://github.com/wal-g/wal-g/releases/download/${WALG_VERSION}/wal-g-pg-22.04-aarch64.tar.gz /walg.tar.gz

FROM walg-${TARGETARCH} AS walg

FROM pgvector/pgvector:${PGVECTOR_VERSION}-pg${PG_MAJOR}-bookworm
RUN --mount=type=bind,from=walg,source=/walg.tar.gz,target=/tmp/walg.tar.gz \
    set -eux; \
    mkdir /tmp/walg; \
    tar -xzf /tmp/walg.tar.gz -C /tmp/walg; \
    install -m 0755 /tmp/walg/wal-g-pg-* /usr/local/bin/wal-g; \
    rm -r /tmp/walg; \
    wal-g --version
COPY init/ /docker-entrypoint-initdb.d/
