# 2026-12-14T17:25Z Codex 01a27488. Verified Linux arm64 binaries and the pre-built Worker (npm run build).
FROM debian:trixie-slim
ARG WORKERD_V=1.20261211.1 WORKERD_SHA=b121ae5201988cab3f765a1692c8fa667658b70b398c7e808e11a480cf469da9
ARG TS_V=1.104.7 TS_SHA=d6bed2720310b328b861f943d7b4016c5358a9bad60575eb51e8143b79068484
ARG ESBUILD_V=0.28.2 ESBUILD_SHA=a96dbfa41d3ef5dbd1ef22b1c10d5187be9267e86093a870f06402a7ec931596
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates iproute2 curl procps && rm -rf /var/lib/apt/lists/* \
 && cd /tmp \
 && curl -fsSL -o workerd.gz https://github.com/cloudflare/workerd/releases/download/v$WORKERD_V/workerd-linux-arm64.gz \
 && curl -fsSL -o ts.tgz https://pkgs.tailscale.com/stable/tailscale_${TS_V}_arm64.tgz \
 && curl -fsSL -o esbuild.tgz https://registry.npmjs.org/@esbuild/linux-arm64/-/linux-arm64-$ESBUILD_V.tgz \
 && printf '%s  workerd.gz\n%s  ts.tgz\n%s  esbuild.tgz\n' $WORKERD_SHA $TS_SHA $ESBUILD_SHA | sha256sum -c - \
 && gunzip -c workerd.gz > /usr/local/bin/workerd && chmod +x /usr/local/bin/workerd \
 && workerd --version \
 && tar -xzf ts.tgz --strip-components=1 -C /usr/local/bin tailscale_${TS_V}_arm64/tailscale tailscale_${TS_V}_arm64/tailscaled \
 && tar -xzf esbuild.tgz --strip-components=2 -C /usr/local/bin package/bin/esbuild \
 && rm -f /tmp/workerd.gz /tmp/ts.tgz /tmp/esbuild.tgz
COPY app/wrangler.jsonc app/worker.js /app/
COPY infra/entrypoint.sh /entrypoint.sh
COPY scripts/check-store.sh /check-store.sh
COPY scripts/worker-env.sh /worker-env.sh
ENV WORKERD_ESBUILD=/usr/local/bin/esbuild
WORKDIR /app
ENTRYPOINT ["/entrypoint.sh"]
