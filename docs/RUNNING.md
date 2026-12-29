# Running Blackout

Three parts: play it on your own machine, test it, and build the image.

## 1. Play locally

Needs Node 24 or newer and Docker.

1. Start the local Postgres. It is a throwaway database for development and tests:

   ```bash
   docker run -d --name blackout-test-pg -e POSTGRES_PASSWORD=blackouttest -e POSTGRES_USER=blackout \
     -p 127.0.0.1:55432:5432 postgres:17
   ```

2. Install and start:

   ```bash
   npm ci
   npm run dev:local
   ```

   `scripts/dev-local.ts` creates the database `blackout_dev` if it is missing, migrates it, uses a fresh random session key on every start, and serves http://localhost:8080 in development mode. There is no Keycloak locally; sign-in is the dev login below, which exists only when `NODE_ENV` is `development` or `test` and the public origin is `localhost` or `127.0.0.1`. Override the database with `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD` if yours differs.

3. Sign in as the Game Master (needs the `admin` or `coach` role): open
   http://localhost:8080/auth/dev-login?callsign=GameHost&roles=admin

   `callsign` is 3 to 16 characters and unique; `roles` is a comma list from `free`, `member`, `coach`, `admin` (default `member`).

4. Quickest game: **New game → Play vs bots → Play now**. You get a seat, bot teammates and a bot Game Master; the game starts at once with a 5 minute turn timer.
5. Hosting people instead: **New game → Host a game**. Pick seats, bots, rounds and difficulty; **More settings** has who can join, the turn timer, bot skill, the quiz, what happens to late players, the Game Master mode and hero, and the Gem zone. Create it.
6. In the lobby: **Add bot** fills an open seat (the ✕ on a bot removes it), the Settings panel changes the same options until the game ends, and **Invite people → Create invite link** gives a link like `http://localhost:8080/join/<code>`.
7. Players: open a **private window per player** (cookies are per browser profile, so a normal second tab would share your GM session). In each, sign in with its own callsign first, for example
   http://localhost:8080/auth/dev-login?callsign=Alice&roles=member
   then paste the invite link and join. Each player picks a hero.
8. Back as the GM, press **Start game** once at least two seats are filled.

Admins also get an **All games** tab on the home screen: every game, with buttons to add a bot or end it.

### Bots and table settings

| Setting | Values | What it does |
| --- | --- | --- |
| Game Master | Person / Bot if late / Bot | Who plays the GM's turns. "Bot if late" lets a bot play a GM turn whose timer ran out. |
| Bot skill | Easy / Normal / Hard | How well bot players answer quizzes and how freely they spend stars. |
| Turn timer | 2 min to 3 days | Time per turn before it is skipped (or played by a bot, below). |
| Quiz each turn | On / Off | Off: turns begin at once, without the quiz bonus card. |
| Late players | Skip / Bot plays | "Bot plays" lets a bot finish a human turn whose timer ran out. |
| Bot speed | Fast / Normal / Slow | Pause before a bot acts (about 1, 3 or 8 seconds), so people can follow it. |

Bots see only what their seat would see (their own hand, never the Gem; a bot GM never sees hands), and act through the same rules engine as people.

### Claude as bot players and Game Master

Bots can be played by Claude (model `claude-opus-5-5`, low effort) instead of the built-in brain.

1. **Add a key.** As an admin, open **All games**. In the **Claude plays bots** panel, paste an Anthropic API key (Claude Console → API keys) and press **Save key**, then **Test**. The key is sealed in the database (AES-256-GCM). After saving, the app only ever shows its last four characters. Alternatively, set `ANTHROPIC_API_KEY` for the server; a saved key wins over it.
2. **Switch it on per game.** On **New game** (and in a game's Settings panel), two switches appear once a key exists: **Game Master bot: Built-in / Claude** and **Bot players: Built-in / Claude**. Bots played by Claude get an orange sparkle badge.

How it plays:

- On its turn, a Claude bot gets a plain description of its own view and a numbered list of the legal moves (`src/rules/moves.ts`). It answers with the move ids to play and one line of table talk, which is posted in the game chat. It cannot see hidden information or invent an action. A Claude player also answers the real quiz question when the quiz is on.
- The call runs outside the game's lock. If anyone acts meanwhile, the answer is dropped and the bot thinks again.
- If the call fails (no network, a bad key, a refusal), the built-in bot plays that turn, so a game never stalls. Turns whose timer ran out (late players on autopilot, a late GM) always use the built-in bot.
- Every Claude turn is one API call billed to the key; a quiz is one more.

Keys and secrets: the sealing key is `BLACKOUT_DATA_KEY` (base64, 32 bytes) if set, else it is derived from `BLACKOUT_SESSION_KEY`. Rotating the session key without a data key makes a saved Claude key unreadable; the panel then says so and you save it again. `npm run dev:local` keeps a stable data key in `.dev-data-key` (git-ignored).

In production the server needs outbound HTTPS to `api.anthropic.com` for this.

Reset the local data by dropping the database: `docker exec blackout-test-pg psql -U blackout -d postgres -c 'DROP DATABASE blackout_dev'`.

### Async games and e-mail alerts

When you host a game, **More settings → Async game (e-mail alerts)** marks it as a game people play over days. In an async game:

- whoever turned on **E-mail alerts** (the row at the top of the home page) gets an e-mail two minutes after their turn starts, if it is still their turn (players at the table never get one);
- the GM (or the creator, when a bot is the GM) gets one e-mail when every seat is taken. Start the game whenever you like.

Turning alerts on is a quick trip through Keycloak, which holds the address; Blackout keeps only the sealed Keycloak id and asks Keycloak for the verified address at send time. Turning them off forgets it. The feature is off until the server has `BLACKOUT_SMTP_HOST`, `BLACKOUT_MAIL_FROM`, `BLACKOUT_KC_ADMIN_CLIENT_ID` and `BLACKOUT_KC_ADMIN_CLIENT_SECRET` (optional `BLACKOUT_SMTP_PORT`, default 2525, `BLACKOUT_SMTP_USER`, `BLACKOUT_SMTP_PASSWORD`). Locally (`npm run dev:local`, no Keycloak) the row is hidden.

## 2. Test

```bash
npm test            # unit and server tests; the harness creates and drops its own throwaway databases on the local Postgres
npm run typecheck
npm run e2e         # builds, then Playwright (browser flow)
```

## 3. Build the image

```bash
npm run build                       # dist/server.mjs (ESM bundle) and dist/public/ (client)
docker build -t blackout .
```

The image holds the bundle, the client and `content/` (the server reads cards, heroes, boards, quiz and the block list from `BLACKOUT_CONTENT_DIR` at runtime). It runs as uid 10001 and listens on 8080.

Environment (all by name; values are never in the repo):

| Variable | Purpose |
|---|---|
| `NODE_ENV=production` | production mode (no dev login) |
| `PORT` | default 8080 |
| `BLACKOUT_PUBLIC_ORIGIN` | for example `https://blackout.example.org` |
| `DATABASE_URL` | Postgres connection string |
| `BLACKOUT_SESSION_KEY` | base64, at least 32 bytes |
| `BLACKOUT_SESSION_KEY_PREVIOUS` | optional, only while rotating the key |
| `BLACKOUT_OIDC_ISSUER`, `BLACKOUT_OIDC_CLIENT_ID`, `BLACKOUT_OIDC_CLIENT_SECRET` | your Keycloak realm and client |
| `BLACKOUT_OIDC_REDIRECT_URI` | optional, default `<origin>/auth/callback` |
| `BLACKOUT_PROGRESS_TOKEN` | optional, 32+ characters: the bearer another server presents to read a member's progress (`src/server/progress.ts`); unset, the feed answers 503 |
| `BLACKOUT_CONTENT_DIR` | default `./content` (`/app/content` in the image) |

Probes: `/healthz` (process up) and `/readyz` (database reachable). Migrations run at start under an advisory lock.
