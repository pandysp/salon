# Codex · 2026-12-14T17:30Z. The production image never contains this entry point or the legacy runtime.
ARG LEGACY=artifacts-platform:legacy
ARG SALON=artifacts-platform:workerd
FROM ${LEGACY} AS old
FROM ${SALON} AS current
FROM node:24-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
COPY --from=old /usr/local/bin/celld /usr/local/bin/esbuild /usr/local/bin/
# Verify the extracted Linux arm64 executables. The original image verified compressed downloads.
RUN echo '4266741f3fdac2faa10a4dbd31dfc0c1fcc88e2cbb645a3d9f21057488262294  /usr/local/bin/celld' | sha256sum -c - \
 && echo '90bd269553d258e80b19e3ccab4f98f0831f87442a2f056510ce24fd1b425fc2  /usr/local/bin/esbuild' | sha256sum -c -
ENV CELLD_ESBUILD=/usr/local/bin/esbuild
COPY --from=current /usr/local/bin/workerd /usr/local/bin/
COPY --from=current /check-store.sh /check-store.sh
COPY --from=current /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
WORKDIR /app
COPY --from=current /app/wrangler.jsonc /app/worker.js ./
COPY transfer.js migrate.mjs ./
RUN sed -i 's/"worker.js"/"transfer.js"/' wrangler.jsonc && grep -q '"main": "transfer.js"' wrangler.jsonc
ENTRYPOINT ["node", "migrate.mjs"]
