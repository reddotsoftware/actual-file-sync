FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src
RUN npm run build \
    && npm prune --omit=dev --ignore-scripts --no-audit --no-fund \
    && node scripts/patch-actual-client.mjs

FROM node:24-bookworm-slim
ENV NODE_ENV=production HOME=/cache IMPORT_ROOT=/import ACTUAL_CACHE_PATH=/cache
WORKDIR /app
RUN mkdir -p /cache /import && chown node:node /cache /import
COPY LICENSE ./LICENSE
COPY licenses ./licenses
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
USER node
CMD ["node", "dist/main.js"]
