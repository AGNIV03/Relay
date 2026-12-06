# ─── Build stage ───
FROM node:26-alpine AS build
WORKDIR /app
COPY server/package*.json ./server/
WORKDIR /app/server
RUN npm install
COPY server/ /app/server/
# `npm run build` runs `prisma generate` first. Generate doesn't connect to the
# DB, but prisma.config.ts evaluates env("DATABASE_URL"), so give it a dummy URL
# for the build (the real one is injected by docker-compose at runtime).
ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"
RUN npm run build

# ─── Production dependencies ───
# Installed in their own stage so the runtime image needs no package manager.
# Prisma 7 is a prod dependency (the runtime needs the CLI for `migrate deploy`),
# so --omit=dev still installs prisma + @prisma/client + @prisma/adapter-pg.
FROM node:26-alpine AS deps
WORKDIR /app/server
ENV NODE_ENV=production
COPY server/package*.json ./
RUN npm install --omit=dev && npm cache clean --force \
    # TypeScript 7 (a native Go binary) comes in as a peer of Prisma, but nothing
    # uses it at runtime: `prisma migrate deploy` loads prisma.config.ts without
    # it. Dropping it removes the Go standard library CVEs from the image.
    && rm -rf node_modules/typescript node_modules/@typescript

# ─── Runtime stage ───
FROM node:26-alpine AS runtime
# Pick up Alpine security fixes published since the base image was built.
# ffmpeg powers on-the-fly transcoding; su-exec drops root after fixing volume perms.
RUN apk upgrade --no-cache && apk add --no-cache ffmpeg su-exec
# chromaprint provides `fpcalc` for the opt-in AcoustID auto-tagging
# (ACOUSTID_API_KEY). Optional: if the package is unavailable the build still
# succeeds and the server just logs that auto-tagging is disabled.
RUN apk add --no-cache chromaprint || echo "chromaprint unavailable — fpcalc (auto-tagging) disabled"
# Nothing at runtime installs packages, so drop npm, npx, corepack and yarn:
# they are only attack surface (and most of the base image's CVE count).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /root/.npm
WORKDIR /app/server
ENV NODE_ENV=production
COPY server/package*.json ./
COPY --from=deps /app/server/node_modules ./node_modules
# The Prisma 7 client is Rust-free and compiled into dist (no node_modules/.prisma
# engine to copy). Bring the compiled app, the schema/migrations, and the Prisma
# config (needed by `migrate deploy`).
COPY --from=build /app/server/dist ./dist
COPY --from=build /app/server/prisma ./prisma
COPY --from=build /app/server/prisma.config.ts ./prisma.config.ts
COPY server/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh
EXPOSE 4000
# The entrypoint fixes volume ownership as root, then runs the app as `node`.
ENTRYPOINT ["docker-entrypoint.sh"]
# The Prisma CLI is run through node directly (there is no npx in this image).
CMD ["sh", "-c", "node node_modules/prisma/build/index.js migrate deploy && exec node dist/index.js"]
