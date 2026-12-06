# Cloud Coding Compute daemon — Fly Machine image.
# Zero runtime dependencies: the compiled dist/ and package.json are all
# the process needs (SQLite is node:sqlite, the MCP layer is hand-rolled).
FROM node:22-slim

WORKDIR /app
COPY package.json ./
COPY dist ./dist

# CAC_DATA_DIR points at the Fly volume mount (see fly.toml [[mounts]]).
RUN mkdir -p /data

ENV NODE_ENV=production
CMD ["node", "dist/src/index.js"]
