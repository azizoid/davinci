FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install --no-install-recommends -y ffmpeg ca-certificates fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /workspace
COPY package.json ./package.json
COPY src ./src

ENTRYPOINT ["node", "src/cli.mjs"]
