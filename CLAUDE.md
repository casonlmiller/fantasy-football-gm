# Fantasy Football GM: project handoff

Built in a claude.ai chat (Nov 19, 2026) and moved here to continue in Claude Code. The original spec is in `docs/original-spec.txt`. Read it for full requirements.

## What this is
A personal, **advisory-only** fantasy football GM for the user's Sleeper leagues. Hard rules from the user:
- Never submit lineups, add/drop, waiver claims or trades, or change league settings. Never ask for the Sleeper password. Only GET requests to Sleeper.
- Never claim a feature works until it has been tested. Don't make up win probabilities, confidence percentages or paid data.
- Keep verified facts, external projections, AI estimates and opinions separate. Show sources and timestamps.

## Multi-user (added 2026-11-22, before first deploy)
- The owner signs in with the `ACCESS_TOKEN` secret (user id `owner`, admin). Invited people get personal tokens (only SHA-256 hashes stored in `users`). `src/users.js` resolves the token from the URL and attaches the person as `env.USER`; most functions still take `(env, …)`.
- Shared: player DB, projections, stats, schedule, kickoffs, trending, league snapshots, `pts:<league>`, `injury_map`. Per person: settings (`users.settings`), Sleeper identity, `user_leagues`, alerts, briefings, deliveries, refresh log, `u:<id>:` kv keys.
- Cron (`tick`, no user attached) syncs the union of everyone's leagues once (capped at 40 per run, rotating), computes injury transitions once, then runs detection and the briefing per person. Refresh cadence follows the owner's interval settings.
- Owner-only MCP tools (`admin: true` in `src/tools.js`, hidden from others): `gm_admin_invite`, `gm_admin_users`, `gm_admin_revoke`, `gm_admin_reissue`. `/run/<token>` is owner-only.
- Notifications per person: in-app always; email to `users.email` (non-owners only when `EMAIL_FROM` is a verified domain, not the `onboarding@resend.dev` sandbox); Discord via `users.discord_webhook`.
- The artifact declares all 23 tools; re-declare `capabilities` explicitly when adding tools.

## Zero-point starters (added 2026-12-01, `src/zeros.js`, tool `gm_zero_starters`, dashboard tab "Zero Starters")
- Every starter slot Sleeper scored ≤ 0 in a finalized week, all teams, from matchups `starters` + `starters_points` (verified on the real API). Empty slots ('0') count as 0.
- Past seasons follow `previous_league_id` (chain cached a day in kv `zs_chain:<league>`); `season: "all"` combines them, grouped by manager (owner id).
- Finalized = up to `settings.last_scored_leg` (and never the week in progress). Teams with `matchup_id: null` (playoff bye, eliminated) are skipped.
- Cache kv `zs:<season league id>`: a complete season is fetched once; the current season's newest week is re-read every 6 h until a later week is scored.

## Projections (since 2026-12-15, `src/projections.js`)
- `proj` = average of Sleeper's and ESPN's weekly projections in league scoring; one source alone when the other has none. `proj_by` on every card has each source's number; `lineup.source_check` says whether each source alone prefers the recommended lineup.
- ESPN comes from `lm-api-reads.fantasy.espn.com` (`kona_player_info`, filter in the `x-fantasy-filter` header), kv `proj_espn:<season>:<week>`, joined through the DynastyProcess ID map (`idmaps` kv) because Sleeper's own `espn_id` is mostly missing. Ignored when over a day old.
- `src/calibration.js`: measured win rate of the higher-projected player by size of edge (`changes[].track`, `lineup.track_record`). Regenerate with `node --no-warnings tools/backtest.mjs 2025:18 2026:14`; the dashboard's `trackFor` repeats the same lookup rule.
- `src/gameplan.js` (`lineup.game_plan`): for each Questionable player in the recommended lineup, the best replacement still unlocked at his kickoff, when to check (90 min before), measured play rates (official tags only), plus FLEX slot tips. Doubtful players have `value` 0.
- Gotcha for backtests: Sleeper clears past projections of players who did not play, so never use its history to judge scratch risk.
- `ros` (waivers, trades, position strength) is `outlook()` in `src/calibration.js`: the current projection, with QB/K/DEF gaps shrunk; players without a projection use a shrunk recent average.
- `floor`/`ceiling` on cards are the likely range around the projection (`likelyRange`), not the player's own history.
- Deployed 2026-12-15 (dashboard version `1797383914-5c8e`, then Worker `d5734528`). To roll back, go in reverse: Worker first, then dashboard, because the old page needs `lineup.variants`, which only the old Worker sends.
- Second deploy the same evening (rounds 9-11): dashboard `1797385399-37f8`, Worker `e303272b`. Either order works for rolling this one back.
- Round 12 deployed 2026-12-16: dashboard `1797429657-e6dc`, Worker `3d52cce3`. Either order works for rolling it back. Round 13 the same day: Worker `0e672682` only.
- `tradeWindow()` in `src/analysis.js` (`ctx.trading`): trading closes after the last game of `settings.trade_deadline`; check it before suggesting any trade.
- `src/playoffs.js` (`ctx.playoffs`): status and opponent from Sleeper's winners/losers brackets once the last regular-season week is scored. Never take a playoff opponent from the weekly matchups alone: early in the week they can still hold the old pairing. `plays: false` means the lineup does not count this week.
- Card flags: `FLAG_EFFECT` in `src/calibration.js` holds the measured size of line and weather flags (`tools/flagtest.mjs`, about 10+ min because GitHub serves the expected-points files slowly; `SKIP_XFP=1` skips them). Never add them to projections: tested, no gain. No snap-share flags for the same reason.
- `changes` from `optimizeLineup` pairs each newcomer with the player he displaces by following slots, so gains are never negative.
- `docs/improvement-log.md` records every change of the lineup-advice loop, with evidence and sources.

## Alerts, weeks ahead, weekly plan (added 2026-12-15)
- `closeStale()` in `src/alerts.js` sets alerts to `expired` when they no longer apply. `detectAll` fills `live` with the keys that still do, so a new action alert must be added there or it is closed on the next refresh.
- `syncAhead` stores the next two weeks' projections (`proj:` and `proj_espn:` keys, twice a day); `shared.ahead` holds them. They never change this week's numbers.
- `src/weekplan.js`: `weeklyPlan` (`plan` in `gm_league`), `lookAhead` (`ahead`), `dropOrder` (also used by the waivers page). Keep all drop advice on `dropOrder` so pages agree. `choosePickup` picks the next pickup (healthy over an uncovered Questionable player; one new QB/K/DEF at most).

## Win and playoff odds (round 14, 2026-12-16, `src/odds.js`)
- `matchup.chance` (win estimate) and `playoffOdds` use `weekOutlook`: best lineup by projection, points already scored, share still to play. Constants come from `tools/oddstest.mjs` (`node --no-warnings tools/oddstest.mjs 2023 14 <league ids>`; `ODDS_CACHE=<file>` keeps the download). `playoff.if_win` / `if_lose` are my odds after this week's result; `playoff.rooting` lists other games that move them by 4+ points.
- Deployed 2026-12-16: dashboard `1797431350-88d9`, Worker `f2e21dde`. Either order works for rolling it back.
- Do not go back to past scores for the current week: tested worse than a coin flip.
- `matchupScore()` in `src/analysis.js` (`matchup.score`) is the pair of numbers every page shows for the matchup; never show `opp_projected` next to the chance to win once games have started.

## Report card, backtests, dynasty mode (round 15, 2026-12-21; NOT deployed)
- `src/grade.js` (tool `gm_report_card`, tab "Report Card"): `detectAll` saves the fully advised lineup in `recommendations`, frozen player by player at kickoff; the daily briefing saves suggested pickups. Graded once a week is final. Only works while the Worker runs; `tools/report-card.mjs` and `tools/grade-briefings.mjs` work without it.
- `src/dynasty.js` (tool `gm_dynasty`, tab "Dynasty", hidden for redraft): pick ownership and values, team totals, `AGE_CURVE` (from `tools/agetest.mjs`), direction by points rank, trade ideas. `gm_trade_evaluate` takes pick ids `season:round:original roster id`; in the offseason or with no title hopes a dynasty verdict uses trade value (`basis: 'market'`).
- `lastWeekStakes` in `src/playoffs.js` counts finished games and points for. `pw:<week>` snapshots hold fantasy playoff weeks, kept apart from `mh:` so averages and odds do not move.
- Tested and rejected: projection weights by position, taking points off Questionable players, other drop orders. See the improvement log before trying again.
- Backtests share `tools/history.mjs`; set `HISTORY_CACHE=<folder>` (first download of four seasons took 6 minutes).
- When deploying: the artifact must declare the two new tools (25 in all), or those tabs cannot load.

## Extra data sources (added 2026-11-22, `src/extras.js`)
- Betting lines + projected team points from the ESPN scoreboard (`parseOdds` in `src/sources.js`; ESPN drops a line after the game, so the last one seen is kept).
- Kickoff weather for outdoor games from Open-Meteo (venue city geocoded once, cached as `geo:` kv).
- Official injury/practice reports from nflverse `injuries_<season>.csv`, joined via the DynastyProcess ID map (gsis -> Sleeper).
- ESPN news headlines, linked by ESPN athlete id and kept only when the story names the player.
- Expected fantasy points (ffopportunity, last 4 completed weeks) and snap-share trend (from Sleeper usage).
- FantasyCalc trade values per league format (dynasty/redraft, QBs, teams, PPR). It also lists draft picks (seen 2026-12-21): `FP_<year>_<round>` counts rounds from 1, `FP_<year>_early|mid|late_<round>` (next draft only) counts them from 0.
- All of it is context only: it never changes projections or the optimizer. Flags (`p.flags`, tone good/warn/bad) summarize it on cards. These steps are in `EXTRA_STEPS` and don't mark a refresh as failed.

## Architecture
- **Backend:** a Cloudflare Worker (`src/`). D1 for storage. A cron runs every 15 minutes (`tick` decides what is due). Email goes through Resend.
- **Exposed as an MCP server** (Streamable HTTP, JSON responses) at `POST /mcp/<ACCESS_TOKEN>`. It is added to claude.ai as a custom connector named exactly **`Fantasy Football GM`**. Also: `GET /health/<token>` and `POST /run/<token>?job=tick|refresh|briefing|test-email|simulate`.
- **Frontend:** the claude.ai artifact "Fantasy Football GM" (https://claude.ai/artifact/S8oyEGJSyqcVnMrT17Uzd7, slug `cb8b9e6c-d268-4472-9734-7d4166a818ca`). Its source is `artifact-dashboard.html`.
  - Why a connector: artifact pages cannot fetch other hosts (CSP), so the page reads data only through the connector, via `claude.use("mcp")`.
  - It also uses `claude.use("sample")` for the AI assistant and scouting summaries.
  - Declared capabilities: mcp (server "Fantasy Football GM", 18 `gm_*` tools) and sample.
  - Claude Code (desktop app) can republish it with the Artifact tool: read the URL first, then publish `artifact-dashboard.html` with that `url` and no `capabilities` (keeps the mcp + sample declaration). Version 3 (2026-11-22) is the UI/UX refresh.
  - Local preview with live data: start `wrangler dev`, then the `dashboard-live` launch config (`test/ui/preview-live.mjs`, port 8790), which proxies the page's connector calls to the local Worker.

## Files
- `src/index.js`: fetch and scheduled handlers, auth (constant-time token compare), MCP JSON-RPC, automatic schema creation.
- `src/tools.js`: the 18 MCP tools. Read tools are annotated `readOnlyHint` so the artifact can cache them.
- `src/sync.js`: Sleeper and feed ingestion; `refresh()`; `tick()` scheduling (game windows run from 3 h before each kickoff to 4 h after).
- `src/analysis.js`:
  - per-league context and player info
  - lineup optimizer wrapper (the safe/upside variants were removed: they lost points and were neither safer nor higher-ceiling, see the improvement log)
  - waivers, trade evaluate/finder
  - playoff Monte Carlo, positional strength, strategy
  - overview, scoring check
- `src/scoring.js`: league-scoring points, slot eligibility, Hungarian-algorithm lineup optimizer.
- `src/alerts.js`: detection, dedupe (`dedupe_key` + fingerprint), escalation, routing.
- `src/notify.js`: channel interface (email via Resend, optional Discord webhook), quiet hours, email template.
- `src/briefing.js`: daily briefing, sent once per local date (idempotent).
- `src/sources.js`: HTTP with retry/backoff; official Sleeper endpoints plus unofficial ones (Sleeper projections/stats/schedule, ESPN scoreboard).
- `src/store.js`: D1 helpers, chunked JSON blobs, settings defaults.
- `schema.sql` is the source of truth for the schema; `src/schema.js` is generated from it.
  - The tests fail if the two differ. Regenerate with: `node -e "const fs=require('fs');fs.writeFileSync('src/schema.js','// Generated from schema.sql (kept in sync by test/run-tests.js).\nexport const SCHEMA = '+JSON.stringify(fs.readFileSync('schema.sql','utf8'))+';\n')"`
- `docs/backlog.md`: ranked list for the improvement rounds. `tools/snapshot.mjs <username>` saves projections and trade values to `history/` (gitignored; cannot be fetched again, so never delete it). `tools/import-backup.mjs` adds the hosted copy's history to the local database.
- `test/run-all.js` runs every `*-tests.js` in parallel: `run-tests.js` (end to end, including multi-user isolation), `report-tests.js`, `dynasty-tests.js`, `snapshot-tests.js`, `backup-tests.js`, using a D1 shim on `node:sqlite` and mocked Sleeper/ESPN/Resend (`test/fixtures.js`, synthetic but API-shaped).
- `test/ui/harness.mjs`: renders every dashboard view in headless Chrome with a stubbed `window.claude`. It needs Playwright; the import path inside is from the old machine.

## Commands
- `npm install`
- `npm test` (needs Node 22.5+ for `node:sqlite`)
- `npx wrangler d1 create ffgm`, then put the id in `wrangler.toml`
- `npx wrangler secret put ACCESS_TOKEN | RESEND_API_KEY | ALERT_EMAIL_TO`
- `npm run deploy`
- See README.md for the full deploy and verification checklist.

## Status (as of 2026-11-22)
- **Done and tested locally:** every phase in the spec. All 70 tests pass. The UI renders all 10 views with no script errors.
- **2026-11-22 local run against real Sleeper (wrangler dev, user `casonn`, leagues Boomer Scoobs + CFFL):** all sources OK, real response shapes match fixtures, scoring check 100% in both leagues. Fixed two real-data bugs: Sleeper projection stub rows (no stats, e.g. a Questionable player) were valued at 0, and Questionable-near-kickoff alerts never fired. Now 74 tests. D1 `ffgm` created (id in wrangler.toml). Deploy blocked until the account is on Workers Paid and has a workers.dev subdomain.
- **Connector + artifact verified** the same day via `wrangler dev --tunnel` (quick tunnel). The user added the "Fantasy Football GM" connector with the tunnel URL (saved in gitignored `connector-url.local.txt`), and all dashboard views looked right with live data. After the real deploy, the connector URL must be changed to the workers.dev one, with the production ACCESS_TOKEN.
- **Deployed 2026-11-22 (evening CT):** `https://fantasy-football-gm.casonn.workers.dev` on Workers Paid, D1 `ffgm`, cron `*/15`. Production `ACCESS_TOKEN` is set; the owner connector URL is in gitignored `prod-connector-url.local.txt` and the claude.ai connector points there. Owner set up as `casonn` (Central time). First full setup ran in 7.4 s with no failures. Not yet set: `RESEND_API_KEY` (email), no invites sent yet.
  - Gotcha: piping a secret from Windows PowerShell into `wrangler secret put` stores a trailing CR, so the token never matches. Pipe from Node (no newline) or paste it at the interactive prompt.
  - A new workers.dev subdomain took ~3 min before TLS worked.
- **Older note (superseded):** the Worker had not been deployed. Nothing has run against the user's real Sleeper account (the old sandbox couldn't reach Sleeper). The user's Sleeper username isn't known yet; the dashboard asks for it on setup.
- **Still unverified with real data:** real Sleeper response shapes (especially the unofficial projections/stats endpoints), cron with the artifact closed, Resend delivery, and the connector working from the artifact.

## Suggested next steps
1. Deploy with the user (needs the Workers Paid plan at $5/month, because the Free plan's 10 ms CPU limit is too small for the player database).
2. `curl` real Sleeper endpoints to confirm response shapes match `test/fixtures.js`, especially:
   - `api.sleeper.app/projections/nfl/{season}/{week}?season_type=regular&position[]=QB...`
   - `/stats/...`
   - `api.sleeper.com/schedule/nfl/regular/{season}`
   - the ESPN scoreboard
3. Add the connector in claude.ai and run the dashboard's acceptance buttons (Simulate critical event, Send test notification).
4. Known gaps:
   - Waiver deadlines aren't computed (Sleeper's `waiver_day_of_week` meaning is unverified).
   - No news text or weather, because no free official source was found.
   - Trade finder is 1-for-1 only.
