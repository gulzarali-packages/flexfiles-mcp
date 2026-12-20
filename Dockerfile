# Builds the FlexFiles MCP server for directories that inspect servers in a
# container (Glama). Apps run it with npx; this image is not published.
#
#   docker build -t flexfiles-mcp .
#   docker run -i --rm -e FLEXFILES_API_KEY=... flexfiles-mcp
#
# Without FLEXFILES_API_KEY it still starts and lists its tools.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc tsconfig.json tsconfig.build.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
