# --- Stage 1: build the client bundle -------------------------------------
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# --- Stage 2: runtime ------------------------------------------------------
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# The server resolves the client at ../client/dist relative to server/,
# so the directory layout must be preserved.
COPY server ./server
COPY shared ./shared
COPY --from=build /app/client/dist ./client/dist

# PORT set explicitly: the server treats an assigned PORT as authoritative
# and will not wander to another port inside the container.
ENV PORT=3001
EXPOSE 3001

USER node

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD wget -q --spider http://localhost:3001/ || exit 1

CMD ["npx", "tsx", "server/index.ts"]
