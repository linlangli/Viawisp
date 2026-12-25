FROM python:3.13-slim
RUN apt-get update -qq && apt-get install -y --no-install-recommends ruby curl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server/requirements.txt /tmp/
RUN pip install --no-cache-dir -r /tmp/requirements.txt
ARG TARGETARCH
RUN set -eu; case "$TARGETARCH" in \
    arm64) arch=arm64; sha=daaf78a6240a282cdfd75bcbf98fe321f6bd52765cc29e79f344191198f0b50f ;; \
    amd64) arch=amd64-v1; sha=0c07340a01408d033dda4088ea2a4c1e4d82aeed7b2f84f7c046e93b6ff3290c ;; \
    *) exit 1 ;; esac; \
    curl -fsSL --retry 3 "https://github.com/MetaCubeX/mihomo/releases/download/v1.19.34/mihomo-linux-$arch-v1.19.34.gz" -o /tmp/core.gz; \
    echo "$sha  /tmp/core.gz" | sha256sum -c -; gzip -dc /tmp/core.gz > /usr/local/bin/mihomo; \
    chmod 755 /usr/local/bin/mihomo; rm /tmp/core.gz
COPY package.json ./
COPY bin/viawisp.rb bin/
COPY lib/ lib/
COPY router/catalog.json router/
COPY templates/base.yaml templates/
COPY server/*.py server/presets.json server/diagnosis.json server/build_diagnostics.json server/
WORKDIR /app/server
RUN mkdir /state && chown 10001:10001 /state && chmod -R a+rX /app && chmod a+x /app/bin/viawisp.rb
USER 10001:10001
ENV HOME=/tmp PILOT_DATA_DIR=/state PYTHONDONTWRITEBYTECODE=1
