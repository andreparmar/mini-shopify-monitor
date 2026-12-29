# Fly.io image for the monitor. Serves one small web endpoint (:8080) for Discord buttons,
# cli.py's settings sync and Fly's health check.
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
# The live settings are on the volume (data/config.json) — edited from Discord and cli.py,
# never in this public repo. This example only seeds a brand-new, empty volume.
COPY config.example.json ./
ENV PORT=8080
EXPOSE 8080
# Saved stock state lives in /app/data (a Fly volume, see fly.toml) so it survives deploys.
CMD ["node", "dist/monitor.js"]
