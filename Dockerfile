# The hosted server (see deploy/README.md). dist/ is committed and self-contained: nothing to install.
FROM node:22-alpine
COPY dist/canban-mcp.mjs /app/canban-mcp.mjs
RUN mkdir /data && chown node:node /data
USER node
# production: error responses carry no stack trace.
ENV NODE_ENV=production
ENV CANBAN_KEY_FILE=/data/agent.nsec CANBAN_HTTP_DIR=/data/http CANBAN_HTTP_HOST=0.0.0.0 CANBAN_HTTP_PORT=8086
VOLUME /data
EXPOSE 8086
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8086/health || exit 1
ENTRYPOINT ["node", "/app/canban-mcp.mjs", "--http"]
