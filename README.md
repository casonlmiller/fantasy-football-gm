# Fantasy Football GM

A Cloudflare Worker that monitors your Sleeper leagues on a schedule, stores snapshots in D1, detects changes, sends email alerts and a daily briefing through Resend, and serves everything to your Claude dashboard as an MCP connector.

It is **advisory and read-only on Sleeper.** It only sends GET requests to Sleeper's public API, never asks for a password, and has no code that sets lineups, adds or drops players, or makes waiver claims or trades.

> **Status, December 21, 2026:** the hosted copy is scheduled to shut down on December 22, 2026. After that, run it [on your own computer](#run-it-on-your-own-computer) or [deploy it again](#deploy-about-20-minutes-from-a-computer). The Report Card and Dynasty tabs, draft pick values and the newest pickup rules were never deployed.

## What it does

| Tab | What you get |
|---|---|
| GM Dashboard, All Leagues | Record, matchup, estimated chance to win, playoff odds and the daily briefing |
| My Team, Start/Sit | The best legal lineup by projection, what to change, and a backup plan for Questionable players |
| Waivers | Pickups ranked by what they add to your lineup, with who to drop |
| Trade Center | Evaluates a trade for both teams, draft picks included, and finds 1-for-1 ideas |
| Dynasty | Team values with draft picks, aging players, whether to contend or rebuild, and 1-for-1, 1-for-2 and 2-for-1 ideas (hidden for redraft leagues) |
| Report Card | Your score, the advised lineup and the best possible lineup for each finished week, and how suggested pickups did |
| Zero Starters | Every starter in the league who scored zero or less, by week, season and manager |
| Player Research, League Intelligence | Player details, team strengths and a check of the scoring math |
| Alerts, Settings | Alert history, notifications, refresh intervals and invited people |

## How the pieces fit

```
Sleeper API (official) ─┐
Sleeper projections/stats/schedule (unofficial) ─┼─► Cloudflare Worker ── D1 (snapshots, alerts, settings, history)
ESPN, FantasyCalc, nflverse, Open-Meteo ─────────┘    │   ├─ Cron every 15 min → refresh → detect → email (Resend)
                                                      │   └─ /mcp/<token> → Claude custom connector "Fantasy Football GM"
                                                      ▼
                                   Claude dashboard artifact (and any Claude chat)
```

The artifact page cannot call outside websites, so it reaches the Worker only through the connector.

## Deploy (about 20 minutes, from a computer)

1. **Prerequisites:** Node 22.5+, a Cloudflare account on the **Workers Paid plan ($5/month)**, and a free Resend account. The Free plan's 10 ms CPU limit is too small to process Sleeper's player database.
2. In this folder, run `npm install`, then `npx wrangler login`.
3. Run `npx wrangler d1 create ffgm`, then paste the `database_id` it prints into `wrangler.toml`.
4. Set the secrets:
   ```sh
   openssl rand -hex 24            # copy the output, then:
   npx wrangler secret put ACCESS_TOKEN      # paste that random string
   npx wrangler secret put RESEND_API_KEY    # from resend.com → API Keys
   npx wrangler secret put ALERT_EMAIL_TO    # the email you signed up to Resend with
   ```
   The default sender `onboarding@resend.dev` can only deliver to your own Resend sign-up address. To send to any other address, verify a domain in Resend and change `EMAIL_FROM`.
5. Run `npm run deploy`. Note the URL it prints, for example `https://fantasy-football-gm.<you>.workers.dev`. The database tables are created automatically on the first request. You can also run `npm run db:init` to create them yourself.
6. Check that it's running: `curl https://<worker>/health/<ACCESS_TOKEN>` should return JSON with `"configured": false`.
7. **Add the connector in Claude:** open claude.ai → Customize → Connectors → Add custom connector.
   - Name: **`Fantasy Football GM`** (exactly; the dashboard looks for this name)
   - URL: `https://<worker>/mcp/<ACCESS_TOKEN>`
   - Leave OAuth empty.
8. Publish `artifact-dashboard.html` as a claude.ai artifact that declares the `mcp` capability with the connector's 25 `gm_*` tools, plus `sample` for the AI assistant. A tool that is not declared cannot be used by the page.
9. Open the dashboard artifact, choose **Allow** when Claude asks about the connector, and enter your Sleeper username. The first load takes up to a minute.
10. Optional: set `DASHBOARD_URL` in `wrangler.toml` to the artifact's URL and redeploy, so emails link back to the dashboard.

### Sharing with league-mates

One deployment serves several people, each with their own Sleeper account.

1. In the dashboard, open **Settings → People**, enter a name and press **Create invite link**. Copy the connector URL (shown once) and send it privately.
2. Share the dashboard artifact with them from its **Share** menu.
3. They add a custom connector named exactly `Fantasy Football GM` with their URL, open the dashboard and enter their Sleeper username.

Each person sees only their own leagues, alerts, briefings and settings. Shared leagues are fetched once for everyone. Revoke or replace a link from the same panel. Alerts always show in the dashboard; each person can add their own Discord webhook, and email works for everyone once you verify a sending domain in Resend and set `EMAIL_FROM` to it (the default sandbox sender only reaches your own address).

You can also use the connector in any Claude chat, for example: "Using Fantasy Football GM, who should I start at flex in my PPR league?"

## Verify the live deployment (acceptance tests 1, 6–9, 11)

| Test | How |
|---|---|
| Leagues discovered, teams identified | Dashboard → All Leagues shows each league with your record |
| Scoring applied correctly | League Intelligence → *Scoring check* compares our math with Sleeper's own points for last week |
| Manual refresh | Press **Refresh now**; the *Updated* chip resets and Settings → Refresh history logs a `manual` run |
| Background refresh with the artifact closed | Close the dashboard for 30+ minutes, then reopen it: Settings → Refresh history should show `tick · cron` rows |
| Simulated critical event | Alerts → **Simulate critical event** (creates a `[TEST]` alert and emails it) |
| Notification delivery | Settings → **Send test notification**; check your inbox and *Recent deliveries* |
| Duplicate suppression | Press *Simulate* a second time; it reports "duplicates suppressed: 1+" and sends no email |
| Manual job trigger | `curl -X POST "https://<worker>/run/<TOKEN>?job=tick"` (also `refresh`, `briefing`, `test-email`, `simulate`) |

## Run it on your own computer

This needs no Cloudflare plan. It works while the two programs below are running.

1. Install Node 22.5+ and run `npm install`.
2. Create a file named `.dev.vars` with one line, `ACCESS_TOKEN=` followed by a long random string of letters and digits. Git ignores this file.
3. Start the backend: `npx wrangler dev --port 8787`. Its database is kept in `.wrangler/`.
4. In a second terminal, start the page: `node test/ui/preview-live.mjs 8790`, then open `http://localhost:8790`.
5. The first time, enter your Sleeper username.

Differences from the hosted version:

- The 15-minute schedule does not run by itself, so press **Refresh now** to update. A refresh before kickoff also saves that week's lineup advice for the Report Card.
- The daily briefing is not automatic. **Settings → Send today's briefing now** creates it and saves its suggested pickups for the Report Card.
- The AI assistant is not available.
- It does not include the hosted copy's history. To add the briefings, alerts and saved advice from a database export, stop the backend and run the line below. It shows what it would add; add `--write` to import.

```sh
node --no-warnings tools/import-backup.mjs <file.sql>
```

## Tests

`npm test` runs every check (including multi-user isolation) against the real Worker code, using D1 on SQLite and a mocked Sleeper/ESPN/Resend network built from realistic synthetic data. `test/ui/harness.mjs` renders the dashboard in headless Chrome against that backend; it needs Playwright, and its import path must be changed to match your computer.

## Backtests

The advice rules are tested on past seasons. Results, limits and rejected ideas are in [docs/improvement-log.md](docs/improvement-log.md). Each script only reads public data and lists its exact arguments at the top of the file. Run them with `node --no-warnings tools/<name>`.

| Script | Question it answers |
|---|---|
| `backtest.mjs` | How often does the higher-projected player score more? |
| `weighttest.mjs` | Should Sleeper and ESPN projections be weighted by position? (No) |
| `flagtest.mjs` | Do the flags on player cards add anything to projections? |
| `oddstest.mjs` | How accurate are the win and playoff odds? |
| `pickuptest.mjs` | When is a waiver pickup worth it, and who is safest to drop? |
| `agetest.mjs` | How well do starters hold up with age? |
| `report-card.mjs` | How did your lineups compare with projections and the best possible? |
| `grade-briefings.mjs` | Were the start/sit tips in stored briefings right? |

Set `HISTORY_CACHE` to a folder to keep downloads for `weighttest`, `pickuptest`, `agetest` and `report-card`. The first download of four seasons takes about 6 minutes.

## Keep projections and trade values

Projections and trade values are overwritten at the source and cannot be downloaded later. To keep a copy for future backtests, run this now and then during the season, ideally early in the week and again shortly before the Sunday games:

```sh
node --no-warnings tools/snapshot.mjs <your Sleeper username>
```

Each run adds a file of about 200 KB under `history/`, which git ignores. Include that folder in your own backups.

## Monitoring schedule (defaults; change them in Settings)

- **Cron:** every 15 minutes. Each tick decides what is due, so ticks are idempotent and nothing is fetched twice.
- **Rosters, matchups and transactions:** every 60 minutes; every 15 minutes in game windows.
- **Projections, injuries and kickoff times:** every 60 minutes; every 15 minutes in game windows. A game window runs from 3 hours before each kickoff to 4 hours after, which covers Thursday, Sunday and Monday games automatically.
- **Player database:** once a day, as Sleeper requests.
- **Weekly stats, history and remaining schedule:** daily.
- **Daily briefing:** 7:00 AM in your time zone (set from the device you run setup on; America/Chicago if unknown). The dashboard always shows times in the viewing device's own zone. Timezone and DST are handled with IANA zones, and the briefing is sent once per local date.
- **Not real-time.** Injury news reaches the app only as fast as Sleeper's feeds update and the next check runs.

## Alert rules

- **Critical** (sent immediately, even during quiet hours): a starter ruled out or on IR, a starter on bye, or an empty lineup slot, unless that game has already locked.
- **Important** (held during quiet hours): a Doubtful starter, a Questionable starter within 24 hours of kickoff, a lineup gain at or above your threshold, a strong waiver add, a valuable player dropped into the pool, or an injury that opens a role for an available backup.
- **Info:** trades in the league and moves on your roster. These go into the daily digest only.
- **Deduplication:** each alert subject has a key and a fingerprint (its current status). The same state never re-alerts; a changed state (for example Doubtful → Out) does.

## Data sources and honesty notes

- **Official:** Sleeper league, roster, user, matchup, transaction, traded-pick, player and trending endpoints.
- **Unofficial (may break without notice):** Sleeper's weekly projections, weekly stats and NFL schedule endpoints, and ESPN's public scoreboard (kickoff times, game locks and betting lines), weekly projections and news headlines. When one fails, the last good copy is kept and the dashboard shows its age.
- **Other free sources:** FantasyCalc (trade values, draft picks included), nflverse (official injury and practice reports), DynastyProcess (player ID map), ffopportunity (expected points) and Open-Meteo (kickoff weather).
- **Projections** are the plain average of Sleeper's and ESPN's. Betting lines, weather, news and practice reports are shown as context and never change a projection.
- **Not used:** FantasyPros and paid projections.
- **Deterministic:** scoring, eligibility, lineup optimization (Hungarian assignment), waiver value and trade deltas.
- **Simple models with stated assumptions:** matchup win chance and playoff odds (a simulation from projected lineups, tested on past league seasons with `tools/oddstest.mjs`) and likely scoring ranges (the middle half of past scores for that projection, see `src/calibration.js`).
- **Rules of thumb, labelled as such:** FAAB bid ranges, the Accept/Decline thresholds for trades, and the Dynasty tab's direction and trade ideas. In a dynasty league with nothing left to win this season, trades are judged on trade value instead of your lineup.
- **Waivers:** the API does not say whether an available player is on waivers or a free agent, and Sleeper's waiver-day setting is ambiguous, so deadlines point you to Sleeper rather than guessing.

## Security

- Anyone who has the connector URL can read your fantasy data and trigger emails to you. They still cannot change anything in Sleeper.
- To rotate access, set a new `ACCESS_TOKEN` and update the connector URL.
- Keys live only in Worker secrets and never reach the artifact.

## Costs

- **Cloudflare Workers Paid:** $5/month. This usage fits inside the included CPU and D1 allowances.
- **Resend Free:** 100 emails/day, 3,000/month.
- **Claude:** the assistant and scouting summaries run on your Claude plan.
