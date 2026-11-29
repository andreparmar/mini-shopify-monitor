# Fly.io image for the monitor (outbound-only worker, no web server).
# Debian "slim" base (glibc) so impit's prebuilt linux-x64-gnu binary loads.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY config.json ./
# Saved stock state lives in /app/data (a Fly volume, see fly.toml) so it survives deploys.
CMD ["node", "dist/monitor.js"]
