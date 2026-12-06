FROM node:24-bookworm-slim AS build

WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
RUN npm ci

COPY . .
ENV DATABASE_URL=postgresql://localhost:5432/restate
RUN npm run db:generate \
  && npm run build --workspace @restate/contracts \
  && npm run build --workspace @restate/server \
  && cp -a node_modules/.prisma /tmp/restate-prisma-generated \
  && cp package-lock.json /tmp/restate-package-lock.json \
  && npm prune --omit=dev --ignore-scripts \
  && mkdir -p node_modules/.prisma \
  && cp -a /tmp/restate-prisma-generated/. node_modules/.prisma/ \
  && rm -rf /tmp/restate-prisma-generated \
  && RESTATE_PRUNE_LOCKFILE=/tmp/restate-package-lock.json node scripts/prune-runtime-dependencies.mjs \
  && rm -f /tmp/restate-package-lock.json

FROM node:24-bookworm-slim
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/prisma ./apps/server/prisma
COPY --from=build /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
CMD ["node", "apps/server/dist/index.js"]
