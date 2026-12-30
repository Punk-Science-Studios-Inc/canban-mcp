# Hosting canban-mcp

`canban-mcp --http` serves the same tools over HTTPS, so Claude can reach your boards from
claude.ai, the mobile apps and cloud sessions, where a local stdio server can't run. It is for one
person: everyone who signs in acts as the same agent.

You need a server with Docker, a hostname pointing at it, and a proxy that adds HTTPS. The examples
use `mcp.example.com` and [Caddy](https://caddyserver.com).

## 1. Start it

```sh
git clone --depth 1 https://github.com/Punk-Science-Studios-Inc/canban-mcp.git /opt/canban-mcp
cd /opt/canban-mcp/deploy
echo 'CANBAN_HTTP_URL=https://mcp.example.com/mcp' > .env
docker compose up -d --build
```

`CANBAN_HTTP_URL` must be exactly the address you will enter in Claude. The server listens on
`127.0.0.1:8086` only.

## 2. Add HTTPS

Add this to the Caddyfile, then reload Caddy:

```
mcp.example.com {
	reverse_proxy 127.0.0.1:8086
}
```

`curl https://mcp.example.com/health` should answer `{"status":"ok","relay":"live"}`. `denied` is
normal until step 3 is done; `offline` means the server can't reach the relay.

## 3. Let the agent in

```sh
docker compose exec mcp node /app/canban-mcp.mjs --whoami
```

Add the `npub1…` it prints on Canban's **People** page, then tick it in the **Settings** of each
project it should work on. This server creates its own key; don't reuse another agent's.

## 4. Connect Claude

Read the connection password, which was generated on the first start:

```sh
docker compose exec mcp cat /data/http/password
```

On <https://claude.ai/customize/connectors> (on a Team or Enterprise plan, an owner uses
<https://claude.ai/admin-settings/connectors>), add a custom connector with the URL
`https://mcp.example.com/mcp`, OAuth as the sign-in method and no client ID. Connect it; Claude
opens a sign-in page, where you enter the password.

## Running it

- **Update:** `git pull --ff-only && docker compose up -d --build`. Sign-ins survive.
- **Sign everyone out:** `docker compose exec mcp rm /data/http/password && docker compose restart mcp`
  makes a new password, which ends every existing connection.
- **Cut the agent off:** remove it on Canban's People page.
- **Back up** the `data` volume, or accept that losing it means a new npub to add and a new sign-in.

## How sign-in works

Unauthenticated requests get a `401` and never reach the tools. Signing in is OAuth 2.1 with PKCE
and dynamic client registration, which Claude's custom connectors
[support by default](https://claude.com/docs/connectors/building/authentication).

- Only Claude's own callback address and apps on the user's own computer can be sent a code, so a
  stranger can't register a client that delivers one to them.
- Access tokens last an hour. Refresh tokens last 90 days, renewed by use, and are replaced each
  time; an old one turning up again ends that connection.
- The server stores only hashes of tokens, and never logs the password or the agent's key.
- Sign-in attempts are limited to 30 per address every 15 minutes.
