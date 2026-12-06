# Cloud Coding Compute daemon — Fly Machine image.
# Zero runtime dependencies: the compiled dist/ and package.json are all
# the process needs (SQLite is node:sqlite, the MCP layer is hand-rolled).
FROM node:22-slim

WORKDIR /app
COPY package.json ./
COPY dist ./dist
# The image ships the runtime only: compiled tests (and their fixture
# strings) stay out (audit F11).
RUN rm -rf dist/test
COPY docker-entrypoint.sh ./
RUN chmod +x docker-entrypoint.sh

# CAC_DATA_DIR points at the Fly volume mount (see fly.toml [[mounts]]).
RUN mkdir -p /data

ENV NODE_ENV=production
# The entrypoint drops privileges to the node user before exec'ing this.
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "dist/src/index.js"]
