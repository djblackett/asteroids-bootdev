# Hull & Havoc multiplayer server, as one small image. Build from the phaser-asteroids directory:
#
#   docker build -f deploy/multiplayer/Dockerfile --build-arg MP_VERSION=$(git rev-parse --short HEAD) -t hull-havoc-mp .
#   docker run --rm -p 127.0.0.1:8790:8790 --env-file deploy/multiplayer/mp.env -e MP_HOST=0.0.0.0 hull-havoc-mp
#
# The server needs only Node: `npm run mp:build` bundles it, and the `ws` library, into one file (dist-mp/server.js).

FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json vite.config.ts ./
COPY multiplayer ./multiplayer
COPY src ./src
RUN npx vite build --config multiplayer/vite.config.ts

FROM node:22-bookworm-slim
ARG MP_VERSION=dev
ENV NODE_ENV=production MP_VERSION=${MP_VERSION} MP_HOST=0.0.0.0 MP_PORT=8790
WORKDIR /app
COPY --from=build /src/dist-mp/server.js ./server.js
USER node
EXPOSE 8790
# /health answers with the tick time and counts; the container is unhealthy if the server stops answering.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.MP_PORT||8790)+'/health').then(r=>r.json()).then(j=>process.exit(j.ok?0:1),()=>process.exit(1))"
# Node reports memory by the container limit; leave headroom for the compression contexts (about 100 KiB per connection).
CMD ["node", "--max-old-space-size=384", "server.js"]
