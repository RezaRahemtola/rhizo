FROM node:26-slim AS build
# Keep in sync with "packageManager" in package.json; Node 26 no longer bundles corepack.
RUN npm install -g pnpm@12.26.0
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
  pnpm install --frozen-lockfile --filter rhizo
COPY scripts/build.mjs scripts/build.mjs
COPY src src
RUN pnpm build
# Runtime node_modules holds only the externals, pinned to the lockfile version.
RUN mkdir /runtime && cd /runtime \
  && node -e "const v=(n)=>require('/app/node_modules/'+n+'/package.json').version;const ext=['better-sqlite3','@libertai/confidential-inference'];require('fs').writeFileSync('package.json',JSON.stringify({private:true,dependencies:Object.fromEntries(ext.map((n)=>[n,v(n)]))}))" \
  && npm install --omit=dev --no-audit --no-fund

FROM node:26-slim AS runtime
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app
COPY --from=build /runtime/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node
EXPOSE 3000
CMD ["node", "--enable-source-maps", "dist/index.js"]
