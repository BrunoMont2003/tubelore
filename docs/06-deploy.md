# 06 — Deploy (self-hosted)

One VM, one command. Caddy is the only public entry point: it serves the web app, proxies the
API, gets a TLS certificate automatically, and forwards sign-in to the gateway: users log in
with Google and only invited emails get an account.

```text
internet -> Caddy (:443) -> gateway (Node, Google sign-in) -> brain (Python) -> Postgres + pgvector
                                                        worker (optional) -> Postgres
```

## Requirements

- A Linux VM with Docker and at least **4 GB RAM** (the local embedding model uses ~1.5 GB).
  Oracle Cloud Always Free (ARM) or a small Hetzner VM both work; images can build on the VM, so
  ARM and x86 are both fine.
- Either a domain whose DNS `A` record points to the VM with ports 80/443 open, or a
  [Cloudflare Tunnel](#behind-a-cloudflare-tunnel) (no inbound ports at all).
- An LLM key (e.g. `GROQ_API_KEY`) and, for fast ingestion, `SUPADATA_API_KEY` and/or `FETCHTRANSCRIPT_API_KEY`.

## Configure

Create `.env` at the repository root on the VM (never commit it). On top of the app variables
in the [README](../README.md#local-setup), the deployment needs:

| Variable | Example | Purpose |
| --- | --- | --- |
| `POSTGRES_PASSWORD` | output of `openssl rand -hex 24` | database password |
| `BRAIN_INTERNAL_TOKEN` | output of `openssl rand -hex 32` | gateway -> brain secret; the brain refuses to serve without it |
| `TUBELORE_SITE` | `tubelore.example.com` | domain for automatic HTTPS (`:80` = plain HTTP, local only) |
| `TUBELORE_ORIGIN` | `https://tubelore.example.com` | allowed browser origin |
| `BETTER_AUTH_SECRET` | output of `openssl rand -hex 32` | signs session cookies; the gateway refuses to start without it |
| `GOOGLE_CLIENT_ID` | `123-abc.apps.googleusercontent.com` | Google OAuth client, see [Google sign-in](#google-sign-in) |
| `GOOGLE_CLIENT_SECRET` | from the Google console | Google OAuth client secret |
| `BYOK_ENCRYPTION_KEY` | output of `openssl rand -hex 32` | optional; encrypts users' own API keys. Unset disables own keys (quotas still apply). Never change it once keys are stored, or users must re-enter them |
| `DAILY_MESSAGE_LIMIT` | `20` (default) | questions per user per day on the owner's key |
| `MAX_VIDEOS_PER_USER` | `300` (default) | new videos each user may request; the worker reads it from the env file |
| `TELEGRAM_BOT_TOKEN` | from @BotFather | optional; the Telegram bot, see [Telegram bot](#telegram-bot). Set all three Telegram variables or none |
| `TELEGRAM_BOT_USERNAME` | `tubelore_bot` | the bot's username without `@` |
| `TELEGRAM_WEBHOOK_SECRET` | output of `openssl rand -hex 32` | Telegram sends it back in a header; 1-256 chars of `A-Za-z0-9_-` |

The gateway derives its public URL (`BETTER_AUTH_URL`) from `TUBELORE_ORIGIN`, so the Google
redirect URI is `<TUBELORE_ORIGIN>/v1/auth/callback/google`.

## Google sign-in

Creating the OAuth client is a manual step in Google Cloud Console:

1. Create (or pick) a project, then **APIs & Services -> OAuth consent screen** and set it up
   (External; add yourself under test users while it is in testing mode).
2. **Credentials -> Create credentials -> OAuth client ID -> Web application**.
3. Under **Authorized redirect URIs** add:
   - `https://<domain>/v1/auth/callback/google` (production)
   - `http://localhost:5173/v1/auth/callback/google` (local development)
4. Copy the client ID and secret into `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, and set
   `BETTER_AUTH_SECRET` to the output of `openssl rand -hex 32`.

Locally put the same three variables in the repo-root `.env`.

## Invite users

Sign-up is invite-only: Google login creates an account only for an invited email. Invite from
the VM (the `worker` service shares the database; emails are trimmed and lowercased):

```bash
# With the pull deployer (see "Continuous deployment"), run the image that is deployed; without
# these two variables compose falls back to a `tubelore/*:local` image it builds on the VM.
export TUBELORE_IMAGES=ghcr.io/<owner>/tubelore TUBELORE_TAG=sha-$(git rev-parse HEAD)
COMPOSE="docker compose -f infra/compose.prod.yml --env-file .env"
$COMPOSE run --rm worker tubelore-worker invite add friend@example.com
$COMPOSE run --rm worker tubelore-worker invite list
$COMPOSE run --rm worker tubelore-worker invite remove friend@example.com
```

Removing an invite does not delete a user who already signed in. They keep their account and
workspaces.

## Give your existing workspace an owner

Workspaces created before sign-in existed have no owner and are invisible in the web app. Invite
yourself, sign in once from the browser (this creates your user), then assign them:

```bash
$COMPOSE run --rm worker tubelore-worker invite add you@example.com
# sign in at https://<domain> with that Google account, then:
$COMPOSE run --rm worker tubelore-worker workspace list
$COMPOSE run --rm worker tubelore-worker workspace assign <WORKSPACE_ID> you@example.com
```

`workspace assign` fails if the email has not signed in yet. New workspaces can also be created
for a user with `workspace create "Name" --owner you@example.com`.

## Quotas and own API keys

- Each user gets **20 questions per day** (UTC) on the owner's key (`DAILY_MESSAGE_LIMIT`).
  A deep question (web "Deep" toggle or Telegram `/deep`) uses 3 of them and is refused when
  fewer than 3 are left. Without an own key, questions run on the free model first and use the
  owner's paid model only within a budget (see [LLM routing](#llm-routing-and-the-owner-budget)).
  A user who saves their own key (Groq, OpenAI, Anthropic or Google Gemini, in Settings) has
  **no limit** and their questions use that key. Own keys need `BYOK_ENCRYPTION_KEY`; without it
  the settings form is hidden and quotas still work.
- Each user may request **300 new videos** (`MAX_VIDEOS_PER_USER`). Videos already indexed for
  anyone are shared and free. Videos over the limit are skipped and the source shows how many.
- A brain error does not refund a question: the count goes up before the brain is called.

Show and change a user's limits from the VM (the user must have signed in once; an option you
leave out keeps its value, `default` goes back to the env value):

```bash
$COMPOSE run --rm worker tubelore-worker quota show friend@example.com
$COMPOSE run --rm worker tubelore-worker quota set friend@example.com --messages 50 --videos 600
$COMPOSE run --rm worker tubelore-worker quota set friend@example.com --messages default
$COMPOSE run --rm worker tubelore-worker quota set you@example.com --videos unlimited   # owner
```

## LLM routing and the owner budget

Questions without an own key never go straight to a paid provider. For every model call the
brain estimates the input tokens and:

1. uses the free model (`LLM_MODEL`, Groq) when the call fits what is left of
   `FREE_LLM_INPUT_TPM` in the last minute;
2. otherwise, or when Groq answers 429, uses `PAID_LLM_MODEL` (for example
   `openai/gpt-4.1-mini` with `OPENAI_API_KEY` in the VM env file), if the owner budget allows:
   at most `OWNER_LLM_MONTHLY_USD` per UTC month (default US$2) and
   `OWNER_LLM_USER_DAILY_PAID_ANSWERS` paid answers per user per day (default 5);
3. without budget, it waits once for Groq (up to 20 s) and deep questions run in a reduced form
   (2 steps, short excerpts, at most 8 passages) with a note suggesting an own key.

Users with their own key are never routed or counted. Each call logs
`llm route=free|paid model=… reason=…` in the brain log. The spend is counted in `llm_spend`
and shown by `tubelore-worker budget`.

## Telegram bot

Optional. Without the three variables the bot is disabled and Settings shows that Telegram is
not enabled.

1. In Telegram open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the
   prompts. Copy the bot **username** (without `@`) and the **token**.
2. Generate the webhook secret: `openssl rand -hex 32`.
3. Add `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` and `TELEGRAM_WEBHOOK_SECRET` to `.env` on
   the VM (all three; a partial set stops the gateway at startup) and restart the stack.
4. On start the gateway registers the webhook at `<TUBELORE_ORIGIN>/v1/telegram/webhook`
   (Caddy already proxies `/v1/*` to the gateway, so there is no extra route). A failure to
   register is logged and does not stop the gateway.
5. Users link their account from **Settings → Connect Telegram**: the link opens the bot with a
   single-use token that expires in 10 minutes.

The bot works in **private chats only**. Commands: `/workspace` (switch workspace), `/new`
(start a new conversation; the bot remembers the last 6 turns), `/deep <question>` (deep
mode for multi-step questions; uses 3 questions) and `/help`. Answers count
against the same daily quota as the web, or use the user's own key. A gateway restart drops
answers in progress ([ADR-017](04-decisions.md)).

## Ingestion worker

The worker indexes new sources and checks every channel and playlist once a day for new
uploads. It runs on the VM, behind the `worker` compose profile: captions come from a provider
chain, [Supadata](https://supadata.ai) and [FetchTranscript](https://fetchtranscript.com)
(the compose file fixes `TRANSCRIPT_PROVIDER=chain`, so the VM never fetches captions with yt-dlp; the API keys go in the env file), because
YouTube blocks them from cloud IPs, while listing and metadata use yt-dlp, which works from the
VM ([ADR-018](04-decisions.md), [ADR-021](04-decisions.md)). Nothing here needs a home machine.

The chain spends the free monthly quotas first (Supadata 100, FetchTranscript 100), then paid
FetchTranscript calls up to a limit you set (default 0 = none). Providers without a key are
skipped; with only `SUPADATA_API_KEY` it behaves like the old `TRANSCRIPT_PROVIDER=supadata`.
`TRANSCRIPT_PROVIDER=ytdlp|supadata` still work.

Enable it with the pull deployer: set `PROFILES=tunnel,worker` in `/etc/default/tubelore-deploy`
and restart the service (or wait for the next timer tick, which re-reads the file):

```bash
sudo systemctl restart tubelore-deploy.service
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `TRANSCRIPT_PROVIDER` | `chain` (fixed in `compose.prod.yml`) | outside the prod compose: `chain`, `supadata` or `ytdlp` |
| `SUPADATA_API_KEY` | | key of the Supadata account (one account) |
| `FETCHTRANSCRIPT_API_KEY` | | key of the FetchTranscript account (one account) |
| `SUPADATA_FREE_MONTHLY` | `TRANSCRIPT_MONTHLY_LIMIT`, else `100` | Supadata requests per UTC month (its free tier) |
| `FETCHTRANSCRIPT_FREE_MONTHLY` | `100` | FetchTranscript free calls per UTC month |
| `FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT` | `0` | paid FetchTranscript calls per UTC month, after both free quotas; `0` = never pay |
| `TRANSCRIPT_MONTHLY_LIMIT` | `100` | with `TRANSCRIPT_PROVIDER=supadata`: requests per UTC month; with `chain`: default of `SUPADATA_FREE_MONTHLY` |
| `INGEST_CONCURRENCY` | `4` | videos ingested at once with API providers (`--concurrency`); yt-dlp always runs one at a time |
| `SYNC_INTERVAL_HOURS` | `24` | a source is checked again when its last check is older than this (also read by the gateway) |
| `SYNC_CHECK_SECONDS` | `600` | how often the worker looks for sources that are due |

Both free tiers are 100 requests a month; the limits keep the worker from going past them.
Listing a channel is free, only new videos spend a request. Already indexed videos are never
fetched again.

To pay for more than the free 200 videos a month: create a FetchTranscript account, open its
billing page and buy credits (pay as you go, US$1 per 1,000 calls, failed calls are free, credits
last 12 months), put the key in the env file and set the most paid calls you accept per month,
for example `FETCHTRANSCRIPT_PAID_MONTHLY_LIMIT=500` (about US$0.50). Every call is
reserved against the counter before it is made and given back only when the provider did not
bill it (404, 429, 402, 5xx, network error; a 200 is always billed, even with no usable text), so
the worker never exceeds that number, even with several videos in flight. A 429, or a 402 when
your credits run out, pauses only that provider (600 s, doubling up to 2 h) while the others keep
working; the chain waits for the next month only when every quota is spent. When a quota is full
but another video's call on it is still in flight (and may be given back), the worker waits up to
5 s and then requeues the video in 30 s (`transcript providers busy, will retry`). Supadata gets one
call in flight at a time (each 429 costs a credit), FetchTranscript up to `INGEST_CONCURRENCY`,
and source listings run one at a time.

Check the budget from the VM (pin the deployed image as in "Invite users"):

```bash
export TUBELORE_IMAGES=ghcr.io/<owner>/tubelore TUBELORE_TAG=sha-$(git rev-parse HEAD)
$COMPOSE run --rm worker tubelore-worker budget
# transcripts supadata	<used> / <limit>
# transcripts fetchtranscript	<used> / <limit>
# transcripts fetchtranscript (paid)	<used> / <limit>
# paused videos	<n>
```

(With `TRANSCRIPT_PROVIDER=supadata` the three lines are the single `transcripts this month`
line.) When every provider's budget is spent, new videos are not fetched: they stay pending and the Sources panel
shows how many are waiting for next month's budget. They resume by themselves on the first day
of the next UTC month. Questions about already indexed videos keep working.

The same command shows the paid-model spend: `llm spend this month $0.42 / $2`.

Run only one worker against the production database. The budget limit is enforced per
process: a second worker (for example one on a local Mac) shares the monthly `transcript_usage`
counter but applies its own limits, and provider cooldowns are not shared, so together they can go past the
limit you intended, and two schedulers can queue duplicate jobs for the same source.

A video that fails (for example, the provider keeps answering with an error) is not retried
automatically, neither by the daily check nor by a manual sync: retrying every day would keep
spending transcript requests on it. Once the cause is fixed, requeue the failed videos of a
workspace by hand (pin the image as above):

```bash
$COMPOSE run --rm worker tubelore-worker retry <workspace-id>
# requeued <n> jobs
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
CREDS=$(mktemp -d)   # the token replaces the credentials file, so it is deleted right away
cloudflared tunnel create --credentials-file "$CREDS/creds.json" tubelore && rm -rf "$CREDS"
cloudflared tunnel route dns tubelore tubelore.example.com
cloudflared tunnel token tubelore   # value for CLOUDFLARE_TUNNEL_TOKEN
```

`route dns` writes to the zone of the local origin certificate (`~/.cloudflared/cert.pem`) and
honours the `tunnel:` key of `~/.cloudflared/config.yml`. If that machine was logged in to a
different zone, or has a default config for another tunnel, the record lands in the wrong place
(for example `tubelore.example.com.other-zone.com`). In that case skip `route dns` and add the
record in the dashboard instead: a proxied `CNAME tubelore -> <TUNNEL_ID>.cfargotunnel.com`.

Caddy redirects visitors who arrive over plain HTTP to HTTPS before the session cookie is
sent (it reads Cloudflare's `Cf-Visitor` header) and sends HSTS on HTTPS, so the zone-wide
"Always Use HTTPS" setting is optional.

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

Signed-in users create workspaces and add channels, playlists and videos from the web app; each
source queues a sync job for the worker. The CLI does the same:

```bash
$COMPOSE run --rm worker tubelore-worker workspace create "My channels" --owner you@example.com
$COMPOSE run --rm worker tubelore-worker source add <WORKSPACE_ID> @SomeChannel
$COMPOSE --profile worker up -d worker          # keeps ingesting and syncing in the background
$COMPOSE run --rm worker tubelore-worker status <WORKSPACE_ID>
```

YouTube rate limits cloud IPs more aggressively than home connections. With the VM worker
([Ingestion worker](#ingestion-worker)) captions come from the provider chain; channel listing
and video metadata still go through yt-dlp, so if the worker logs `429` cooldowns while listing,
wait for the cooldown (or, as a last resort, run a worker from a home machine: same image,
`DATABASE_URL` pointing at the VM through an SSH tunnel; production does not depend on it).

## Update and back up

Without [continuous deployment](#continuous-deployment), update by hand from the clone
(with the deployer installed, never do this: it checks out detached commits for you):

```bash
git pull && $COMPOSE up -d --build
```

Back up the database at any time:

```bash
$COMPOSE exec db pg_dump -U tubelore tubelore | gzip > tubelore-$(date +%F).sql.gz
```

## Continuous deployment

Merges to `main` deploy themselves. GitHub never gets SSH access to the VM: CI publishes
images and a timer on the VM pulls them.

**How CI publishes.** On `push` to `main` only, after the `python` and `node` jobs pass, CI
builds `linux/arm64` images on native ARM runners and pushes
`ghcr.io/brunomont2003/tubelore/{python,gateway,web}` tagged `sha-<full commit sha>` and
`main`. Other branches and pull requests never publish.

**One-time GHCR step.** Packages are private on first publish. Either make the three packages
(`tubelore/python`, `tubelore/gateway`, `tubelore/web`) public in the GitHub package settings,
or run `docker login ghcr.io` on the VM with a token that has `read:packages`.
Anonymous GHCR answers `denied` both for a private package and for one that was never
published, so until the first image is published and made public the deployer logs
`cannot inspect ...: denied` every tick. That is expected before the first merge to `main`.

**VM setup** (as the `ubuntu` user, who must be in the `docker` group). Clone the public repo
and keep the `.env` you already created in the Configure section inside the clone:

```bash
git clone https://github.com/brunomont2003/tubelore ~/tubelore
# Or, if ~/tubelore is an older copy without .git, turn it into a clone in place
# (untracked files such as .env are kept):
#   cd ~/tubelore && git init -q && git remote add origin https://github.com/brunomont2003/tubelore
#   git fetch -q origin && git checkout -q -f --detach origin/main
sudo cp ~/tubelore/infra/deploy/tubelore-deploy.default /etc/default/tubelore-deploy
sudo install -d -o ubuntu /var/lib/tubelore-deploy
sudo cp ~/tubelore/infra/deploy/tubelore-deploy.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now tubelore-deploy.timer
```

Edit `/etc/default/tubelore-deploy` (`REPO_DIR`, `BRANCH`, `IMAGES`, `PROFILES`) and the
`User=` / `ExecStart=` paths in the service unit if your layout differs.

Every 2 minutes the deployer fetches `origin/main`. If the tip is already deployed it does
nothing. If its three images are not published yet it logs `waiting for images for <sha>` and
tries again next tick. Otherwise it checks out the commit (detached; untracked files such as
`.env` are kept), runs `docker compose pull` and `up -d --remove-orphans` with
`TUBELORE_IMAGES` / `TUBELORE_TAG=sha-<sha>` (`--no-build`: production only runs published
images), waits for `brain` to be healthy (`HEALTH_TIMEOUT`, default 300 s) and only then
records the sha, then deletes this project's images that no container uses anymore (filtered
by the `org.opencontainers.image.source` label CI sets) so repeated deploys do not fill the
disk. A failed deploy records nothing and is retried. A registry error other than
"not published yet" (for example `denied` on a private package without login) fails the run
and shows up in the journal. `PROFILES` is comma-separated (`tunnel,worker`; spaces are ignored); empty enables no
profile.

**Logs:** `journalctl -u tubelore-deploy` (timer state: `systemctl list-timers tubelore-deploy`).

**Rollback:** revert the bad commit on `main`; CI publishes the revert and the VM deploys it.
