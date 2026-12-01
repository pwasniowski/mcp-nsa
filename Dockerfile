# Dockerfile - lets Glama (or any sandbox) build and introspect this MCP server.
# Builds from the repository source (https://github.com/pwasniowski/mcp-nsa), so it does not depend on an npm release.
FROM node:20-slim
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY src ./src
RUN npm ci && npm run build && npm prune --omit=dev
ENTRYPOINT ["node", "/app/dist/index.js"]
