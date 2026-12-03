# Build context is the repo root: docker build -f web/Dockerfile .
FROM node:26-slim AS build
# Keep in sync with "packageManager" in package.json; Node 26 no longer bundles corepack.
RUN npm install -g pnpm@12.26.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
RUN pnpm install --frozen-lockfile --filter web --ignore-scripts
COPY web web
# Vite inlines VITE_* at build time; changing the API URL needs a rebuild.
ARG VITE_API_URL=https://api.rhizo.reza.dev
ARG VITE_MIRROR_NODE_URL=
ENV VITE_API_URL=$VITE_API_URL VITE_MIRROR_NODE_URL=$VITE_MIRROR_NODE_URL
RUN pnpm --filter web build

FROM nginx:1-alpine AS runtime
ARG VITE_API_URL=https://api.rhizo.reza.dev
ARG VITE_MIRROR_NODE_URL=
# The image's entrypoint renders /etc/nginx/templates/*.template into conf.d with these values only,
# leaving nginx's own $variables untouched.
ENV CSP_API_ORIGIN=$VITE_API_URL CSP_MIRROR_ORIGIN=$VITE_MIRROR_NODE_URL
RUN rm /etc/nginx/conf.d/default.conf
COPY web/nginx/ /etc/nginx/templates/
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1/ >/dev/null || exit 1
