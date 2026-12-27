FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install --no-install-recommends -y ffmpeg python3 ca-certificates fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY host/drt_verify.py host/finish.lua ./host/

ENTRYPOINT ["node", "src/cli.mjs"]
