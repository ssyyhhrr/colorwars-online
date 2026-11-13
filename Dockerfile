# syntax=docker/dockerfile:1
# Color Wars Online production image.
#
# Stage 1 installs everything and builds the client into client/dist; stage 2
# is Node, the production dependencies and the server's TypeScript, which tsx
# runs directly. Running it: the README's Self-hosting section.

# Build on the native platform: the output is plain JavaScript and CSS, so one
# build serves every target architecture without emulating npm under QEMU.
FROM --platform=$BUILDPLATFORM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build

FROM node:24-slim
# PORT set explicitly: the server treats an assigned PORT as authoritative and
# will not wander to another port inside the container.
ENV NODE_ENV=production \
    PORT=3001
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
# The server resolves the client at ../client/dist relative to server/, so the
# directory layout must be preserved.
COPY server ./server
COPY shared ./shared
COPY --from=build /app/client/dist ./client/dist
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node_modules/.bin/tsx", "server/index.ts"]
