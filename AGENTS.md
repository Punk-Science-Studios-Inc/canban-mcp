# AGENTS.md

canban-mcp: an MCP server for Canban boards on Nostr, over stdio or, with `--http`, over HTTPS. `README.md` is written for agents
*installing* it; this file is for agents *working on* it.

- `npm test` runs the tools against `test/relay.ts`, an in-process relay that enforces NIP-42.
- `npm run build` bundles everything into `dist/canban-mcp.mjs`, which is committed so
  a plain `git clone` gives a runnable server with no build step. Rebuild and commit it
  with every source change; CI fails on a stale bundle.
- `src/domain/` is a copy from the Canban web app (`Punk-Science-Studios-Inc/canban`,
  `src/domain/`). Change it there first, then `npm run sync-domain`. Never edit it only here.
- All writes go through `src/domain/commands.ts`; the server must not build events any other way.
- Never log or return the agent's secret key, the connection password or a token.
- `src/http.ts` and `src/oauth.ts` are public-facing: nothing may reach the tools before the bearer check.
