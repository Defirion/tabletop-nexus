# Nexus-only image: games are NOT baked in. They are bind-mounted read-only at
# /games and updated with deploy/update-game.sh, so a game change never
# rebuilds this image.
# Build context is the REPO ROOT:  docker compose -f deploy/compose.yaml up -d --build
FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json ./
COPY src/ src/
COPY public/ public/
COPY deploy/install-game.mjs deploy/install-game.mjs

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    NEXUS_CONFIG=/config/nexus.config.json

# Mount points for sockets shared between containers. A new volume copies this
# ownership. Runner (compose.isolated.yaml): 1001 writes, group 2200 connects.
# Players (compose.split.yaml): Nexus writes, group 2100 connects. The audit log
# is private to Nexus.
RUN install -d -o 1001 -g 2200 -m 0750 /run/nexus-runner \
  && install -d -o 1000 -g 2100 -m 0750 /run/nexus-player \
  && install -d -o 1000 -g 1000 -m 0700 /var/lib/nexus-audit

# The image's built-in unprivileged user. Without the isolated profile, games
# launched by Nexus inherit it.
USER node
EXPOSE 3000

CMD ["node", "src/server.js"]
