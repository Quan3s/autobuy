FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=40590 \
    AUTO_BUY_BASE=/app \
    VM_DIR=/app/vmos \
    VS_DIR=/app/vsphone \
    UMO_DIR=/app/umo

RUN apt-get update && apt-get install -y --no-install-recommends \
      git curl ca-certificates xvfb tesseract-ocr unzip \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
      libasound2 libpango-1.0-0 libcairo2 libatspi2.0-0 libx11-6 libxcb1 \
      libxext6 libxi6 libxtst6 libglib2.0-0 fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/autobuy
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund

# proxyfilter binary (Go, lọc proxy song song)
RUN curl -sSL -o /usr/local/bin/proxyfilter \
      https://github.com/Quan3s/ctvm/releases/download/proxyfilter-v1/proxyfilter \
    && chmod +x /usr/local/bin/proxyfilter

# Chrome headless-shell (browser cho reg/claim)
RUN npx -y @puppeteer/browsers@2.10.4 install chrome-headless-shell@stable --path /opt/browsers \
    && ln -sf "$(find /opt/browsers/chrome-headless-shell -type f -name chrome-headless-shell | head -n1)" /usr/local/bin/chrome-headless-shell

# Source các provider (một workspace duy nhất)
RUN git clone --depth 1 -b feat/claim-trial-api https://github.com/Quan3s/VMOS.git /app/vmos \
 && git clone --depth 1 https://github.com/Quan3s/vsphone.git /app/vsphone \
 && git clone --depth 1 https://github.com/Quan3s/umo.git /app/umo \
 && git clone --depth 1 https://github.com/Quan3s/ctvm.git /app/ctvm \
 && git clone --depth 1 https://github.com/Quan3s/ctvs.git /app/ctvs

# Dependencies cho từng provider (lỗi thì fallback, không chặn build)
RUN for d in /app/vmos /app/vsphone /app/umo /app/ctvm /app/ctvs; do \
      if [ -f "$d/package.json" ]; then (cd "$d" && npm install --no-audit --no-fund) || true; fi; \
    done

COPY . .

ENV BROWSER_PATH=/usr/local/bin/chrome-headless-shell

EXPOSE 40590

CMD ["bash", "docker-entrypoint.sh"]
