# Blackout

Turn-based networking board game: field engineers bring a dark network back online while the Game Master runs the outage. A pure TypeScript rules engine, a Node server (HTTP, WebSocket, Postgres) and a web client.

Play it at [blackout.hackxpert.com](https://blackout.hackxpert.com).

![The board, seen by a player](docs/screens/board-player.png)

## Run it

You need Node 24 or newer and Docker (for a throwaway Postgres).

```bash
docker run -d --name blackout-test-pg -e POSTGRES_PASSWORD=blackouttest -e POSTGRES_USER=blackout \
  -p 127.0.0.1:55432:5432 postgres:17
npm ci
npm run dev:local
```

Then sign in as the Game Master at http://localhost:8080/auth/dev-login?callsign=GameHost&roles=admin and pick **New game → Play vs bots → Play now**. Everything else, including playing with other people, the settings and the tests, is in [docs/RUNNING.md](docs/RUNNING.md).

## Find your way around

| Folder | What is in it |
|---|---|
| `src/rules` | The rules engine: pure functions, no database and no clock |
| `src/server` | HTTP, WebSocket, sign-in, games, collections and bots |
| `src/client` | The web client |
| `content` | Cards, heroes, boards, lessons and the quiz (with the answers, so spoilers ahead) |
| `sim`, `balance` | The balance simulator and its reports |
| `tests` | Unit, server and browser tests |

[docs/THEME.md](docs/THEME.md) lists the words used on screen and in the code. Some code comments point to sections (§) of design notes that are not published.

This repository is a copy of the source that is updated from a private one, so it has no earlier history.

## License

Blackout is **source-available, not open source**. It uses the [PolyForm Noncommercial License 1.0.0](LICENSE.md).

- You may read, run, change and share it for any noncommercial purpose, such as personal use, study or hobby projects.
- Schools, charities and government institutions may use it too.
- You may not sell it or use it commercially. For commercial use, ask The XSS Rat for a separate license first.
- If you share it, pass on the license and its `Required Notice` line.

This is a summary; `LICENSE.md` is what counts. Third-party material keeps its own license: see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
