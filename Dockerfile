# Blackout server image: the bundled server (dist/server.mjs), the built client (dist/public) and the game content.
# Build:  docker build -t blackout .
# The bundle carries its own dependencies (esbuild), so the runtime stage needs no node_modules.
FROM node:24-bookworm-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY build.mjs tsconfig.json ./
COPY src ./src
COPY content ./content
RUN node build.mjs --min

FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    PORT=8080 \
    BLACKOUT_CONTENT_DIR=/app/content \
    BLACKOUT_PUBLIC_DIR=/app/dist/public
WORKDIR /app
COPY --from=build /src/dist ./dist
COPY --from=build /src/content ./content
# Fixed non-root user.
USER 10001:10001
EXPOSE 8080
CMD ["node", "dist/server.mjs"]
