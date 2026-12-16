# Fantasy Football GM: backend

A Cloudflare Worker that monitors your Sleeper leagues on a schedule, stores snapshots in D1, detects changes, sends email alerts and a daily briefing through Resend, and serves everything to your Claude dashboard as an MCP connector.

It is **advisory and read-only on Sleeper.** It only sends GET requests to Sleeper's public API, never asks for a password, and has no code that sets lineups, adds or drops players, or makes waiver claims or trades.

## How the pieces fit

```
Sleeper API (official) ─┐
Sleeper projections/stats/schedule (unofficial) ─┼─► Cloudflare Worker ── D1 (snapshots, alerts, settings, history)
ESPN scoreboard (unofficial, kickoff times) ─┘        │   ├─ Cron every 15 min → refresh → detect → email (Resend)
                                                      │   └─ /mcp/<token> → Claude custom connector "Fantasy Football GM"
                                                      ▼
                                   Claude dashboard artifact (and any Claude chat)
```

The artifact page cannot call outside websites, so it reaches the Worker only through the connector.

## Deploy (about 20 minutes, from a computer)

1. **Prerequisites:** Node 20+, a Cloudflare account on the **Workers Paid plan ($5/month)**, and a free Resend account. The Free plan's 10 ms CPU limit is too small to process Sleeper's player database.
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
8. Open the dashboard artifact, choose **Allow** when Claude asks about the connector, and enter your Sleeper username. The first load takes up to a minute.
9. Optional: set `DASHBOARD_URL` in `wrangler.toml` to the artifact's URL and redeploy, so emails link back to the dashboard.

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

## Local tests

`npm test` runs 125 end-to-end checks (including multi-user isolation) against the real Worker code, using D1 on SQLite and a mocked Sleeper/ESPN/Resend network built from realistic synthetic data. `test/ui/harness.mjs` renders every dashboard view in headless Chrome against that backend.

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
- **Unofficial (may break without notice):** Sleeper's weekly projections, weekly stats and NFL schedule endpoints, and ESPN's public scoreboard (kickoff times and game locks). When one fails, the last good copy is kept and the dashboard shows its age.
- **Not available for free, so not used:** FantasyPros, paid projections, news articles, Vegas lines and weather. Sleeper's API exposes only an injury status and a news timestamp, not news text.
- **Deterministic:** scoring, eligibility, lineup optimization (Hungarian assignment), waiver value and trade deltas.
- **Simple models with stated assumptions:** matchup win chance and playoff odds (a simulation from projected lineups, tested on past league seasons with `tools/oddstest.mjs`) and likely scoring ranges (the middle half of past scores for that projection, see `src/calibration.js`).
- **Rules of thumb, labelled as such:** FAAB bid ranges and the Accept/Decline thresholds for trades.
- **Waivers:** the API does not say whether an available player is on waivers or a free agent, and Sleeper's waiver-day setting is ambiguous, so deadlines point you to Sleeper rather than guessing.

## Security

- Anyone who has the connector URL can read your fantasy data and trigger emails to you. They still cannot change anything in Sleeper.
- To rotate access, set a new `ACCESS_TOKEN` and update the connector URL.
- Keys live only in Worker secrets and never reach the artifact.

## Costs

- **Cloudflare Workers Paid:** $5/month. This usage fits inside the included CPU and D1 allowances.
- **Resend Free:** 100 emails/day, 3,000/month.
- **Claude:** the assistant and scouting summaries run on your Claude plan.
