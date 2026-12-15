# 06 — Deploy (self-hosted)

One VM, one command. Caddy is the only public entry point: it serves the web app, proxies the
API, gets a TLS certificate automatically, and puts everything behind a password.

```text
internet -> Caddy (:443, basic auth) -> gateway (Node) -> brain (Python) -> Postgres + pgvector
                                                        worker (optional) -> Postgres
```

## Requirements

- A Linux VM with Docker and at least **4 GB RAM** (the local embedding model uses ~1.5 GB).
  Oracle Cloud Always Free (ARM) or a small Hetzner VM both work; images build on the VM, so
  ARM and x86 are both fine.
- Either a domain whose DNS `A` record points to the VM with ports 80/443 open, or a
  [Cloudflare Tunnel](#behind-a-cloudflare-tunnel) (no inbound ports at all).
- An LLM key (e.g. `GROQ_API_KEY`) and, for fast ingestion, `SUPADATA_API_KEY`.

## Configure

Create `.env` at the repository root on the VM (never commit it). On top of the app variables
in the [README](../README.md#local-setup), the deployment needs:

| Variable | Example | Purpose |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | output of `openssl rand -hex 24` | database password |
| `BRAIN_INTERNAL_TOKEN` | output of `openssl rand -hex 32` | gateway -> brain secret; the brain refuses to serve without it |
| `TUBELORE_SITE` | `tubelore.example.com` | domain for automatic HTTPS (`:80` = plain HTTP, local only) |
| `TUBELORE_ORIGIN` | `https://tubelore.example.com` | allowed browser origin |
| `TUBELORE_USER` | `bruno` | login user |
| `TUBELORE_PASSWORD_HASH` | see below | bcrypt hash of the login password |

Generate the password hash and keep it **single-quoted** in `.env` (it contains `$`):

```bash
docker run --rm caddy:2 caddy hash-password --plaintext 'your-password'
# .env:  TUBELORE_PASSWORD_HASH='$2a$14$...'
```

## Run

```bash
docker compose -f infra/compose.prod.yml --env-file .env up -d --build
```

### Behind a Cloudflare Tunnel

The tunnel dials out to Cloudflare, so the VM needs no public web ports and Cloudflare
terminates TLS. Create a tunnel and its DNS route from any machine logged in with
`cloudflared tunnel login`:

```bash
cloudflared tunnel create --credentials-file "$(mktemp -d)/creds.json" tubelore
cloudflared tunnel route dns tubelore tubelore.example.com
cloudflared tunnel token tubelore   # value for CLOUDFLARE_TUNNEL_TOKEN
```

On the Cloudflare free plan, Universal SSL covers one level of subdomains: use
`tubelore.example.com`, not `tubelore.apps.example.com`. Then set in `.env`:

| Variable | Value |
| --- | --- |
| `CLOUDFLARE_TUNNEL_TOKEN` | output of `cloudflared tunnel token` |
| `TUBELORE_SITE` | `:80` (TLS ends at Cloudflare) |
| `TUBELORE_ORIGIN` | `https://tubelore.example.com` |
| `TUBELORE_HTTP_PORT` / `TUBELORE_HTTPS_PORT` | `127.0.0.1:8080` / `127.0.0.1:8443` (loopback only) |

and start with the `tunnel` profile:

```bash
docker compose -f infra/compose.prod.yml --env-file .env --profile tunnel up -d --build
```

Migrations run automatically before the brain starts. The first question downloads the
embedding model (~1.2 GB) into the `models` volume, so it takes a minute; later ones are fast.

## Index channels

```bash
COMPOSE="docker compose -f infra/compose.prod.yml --env-file .env"
$COMPOSE run --rm worker tubelore-worker workspace create "My channels"
$COMPOSE run --rm worker tubelore-worker source add <WORKSPACE_ID> @SomeChannel
$COMPOSE --profile worker up -d worker          # keeps ingesting and syncing in the background
$COMPOSE run --rm worker tubelore-worker status <WORKSPACE_ID>
```

YouTube rate limits cloud IPs more aggressively than home connections. Captions are safe with
`TRANSCRIPT_PROVIDER=supadata`; channel listing and video metadata still go through yt-dlp, so
if the worker logs `429` cooldowns, run the worker from a home machine instead (same image,
`DATABASE_URL` pointing at the VM through an SSH tunnel).

## Update and back up

```bash
git pull && $COMPOSE up -d --build
$COMPOSE exec db pg_dump -U tubelore tubelore | gzip > tubelore-$(date +%F).sql.gz
```
