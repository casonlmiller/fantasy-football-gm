# Improvement log

One entry per round of the "improve lineup advice" loop, started 2026-12-15 on branch `lineup-advice-loop`.
Nothing here is deployed until the owner says so.

## Round 1: second projection source (ESPN), blended with Sleeper's

**Change.** Projections are now the plain average of Sleeper's and ESPN's weekly projections, both scored with the league's own settings. If only one source has a player, that one is used. Start/Sit and the dashboard say whether each source, taken alone, also prefers the recommended lineup ("Both sources agree" / "Sources split"), and the player comparison shows both numbers.

**Why.** The app relied on a single projection feed.
- Published tests found that averaged projections beat every single source in each season tested (2012-2017), and that no single source stayed best. Those tests are old, and their author sells an averaging tool.
- Own backtest, 2026 weeks 1-14, PPR scoring, players projected for 6+ points (2+ for K/DEF), 3,358 player-weeks:

| | Sleeper | ESPN | Average |
|---|---|---|---|
| Typical miss (RMSE) | 6.68 | 6.70 | **6.64** |
| Right on close calls (same position, within 3 projected points) | 55.3% | 55.4% | **56.0%** |
| Boomer Scoobs: points per team-week from the suggested lineup (140) | 132.73 | 131.46 | **132.78** |
| CFFL: same (112) | 142.96 | **143.35** | 143.23 |

**How much it helps.** A little: +0.05 to +0.27 points a week, which is within noise. The bigger practical gains are filling gaps in Sleeper's feed and showing when a call is a toss-up.

**Limits.** Both feeds are unofficial. Past projections were read back afterwards, and Sleeper clears the projection of a player who ends up not playing (found in round 4). So the points-per-team rows had hindsight about late scratches and are higher than live advice would have scored; the hindsight applies to every column that uses Sleeper. The RMSE and close-call rows only count players who played. ESPN covers the 450 most-rostered players, refreshes at most hourly, and is ignored once it is over a day old.

**Sources.**
- https://www.r-bloggers.com/2017/03/who-has-the-best-fantasy-football-projections-2017-update/
- https://isaactpetersen.github.io/Fantasy-Football-Analytics-Textbook/decision-making.html
- Data: ESPN fantasy API (unofficial), Sleeper projections and stats (unofficial), Sleeper matchups (official), DynastyProcess player ID map (CC-BY 4.0)

## Round 2: two lineup-page bugs

**Bench list.** Players the app recommended starting vanished from the bench on My Team and from the comparison menu on Start/Sit, because "bench" meant "not in the optimal lineup". It now means "not in your current lineup", and recommended starters are marked `BN ↑`. Found on the real CFFL roster (Deebo Samuel was missing).

**Week label.** Pages and the briefing showed Sleeper's `display_week` (14) while the advice, matchup and projections were already for `week` (15). They now show the week the advice is for.

**Sources.** https://docs.sleeper.com/ ("Get NFL state": `display_week` "can be different than week"); live Sleeper state on 2026-12-15.

## Round 3: the track record of projected edges

**Change.** Each suggested swap, and the two-player comparison, now says how often players with that size of projected edge have actually scored more: coin flip, slight, solid or strong edge, with the percentage. It replaces a fixed "5+ points is a clear edge" note.

**Evidence.** `tools/backtest.mjs`, 2025 weeks 1-18 and 2026 weeks 1-14, PPR, Sleeper/ESPN average. RB/WR/TE pairs, both projected for 6+ points:

| Projected edge | 2025 | 2026 | Both | Average actual gain |
|---|---|---|---|---|
| 0-1 | 52.5% | 52.2% | 52.4% | +0.5 |
| 1-2 | 57.0% | 56.8% | 56.9% | +1.5 |
| 2-3 | 60.2% | 60.9% | 60.5% | +2.3 |
| 3-5 | 66.7% | 66.9% | 66.8% | +4.0 |
| 5-8 | 73.6% | 74.5% | 74.0% | +6.4 |
| 8-12 | 80.9% | 83.0% | 81.9% | +9.3 |
| 12+ | 88.0% | 90.2% | 89.1% | +14.4 |

QB, K and DEF have their own tables; their two seasons agree less closely, mostly in the small bins. The projected edge is close to the real average gain, so the projections are well calibrated.

**Limits.** Only players who played are counted, so it ignores the risk of a late scratch. Measured in PPR; other scoring was not tested. Pairs share players, so the pair counts overstate how much independent evidence there is. Pairs across groups (QB vs WR in superflex) show nothing, because they were not tested.

**Sources.** Sleeper projections and stats, ESPN projections (both unofficial), DynastyProcess ID map. A web search found no published equivalent; the nearest was an analysis of ESPN's average error: https://deadspin.com/how-accurate-are-espns-fantasy-football-projections-1669439884/

## Round 4: game-day plan for Questionable starters

**Change.**
- Every Questionable player in the recommended lineup gets a plan on Start/Sit: the best replacement whose game will not have started by his kickoff, the points it would cost, when to check, and a warning if nobody could replace him late. Alerts and the action list use the same plan; before, they could name a backup whose game had already started.
- If he is officially listed, the plan compares waiting with switching now, using measured play rates.
- Slot tip: when an early player fills a FLEX and a later one fills a fixed spot, it suggests swapping them.
- Doubtful players now count as 0 in the lineup. Before, they kept their full projection.

**Evidence.** nflverse injury reports joined to Sleeper stats, 2024 and 2025 (weeks 1-18) and 2026 (weeks 1-14):

| Official status | Played |
|---|---|
| Doubtful (all positions) | 0 of 129 |
| Questionable, RB/WR/TE, did not practice | 52% of 143 |
| Questionable, RB/WR/TE, limited | 67% of 549 |
| Questionable, RB/WR/TE, full | 75% of 251 |

Footballguys measured 71% (limited) and 86% (full) for everyone on the practice report, 2017-2023, which is the same pattern in a wider group.

**Limits.** The rates cover all listed RB/WR/TE, not only fantasy starters. QBs and kickers get a plan but no rate. Sleeper's own tag early in the week is not the official report, so no rate is shown until that comes out. Each plan handles one scratch at a time.

**Sources.**
- https://www.footballguys.com/article/2024-injury-index-chance-to-play-practice-participation
- FLEX for late games: https://www.thefantasyfootballers.com/articles/fantasy-football-flex-strategies/ and https://flurrysports.org/how-to-use-the-flex-spot-no-flex-on-thursday/
- Inactives due 90 minutes before kickoff: https://nfl.com/news/new-rule-to-allow-teams-to-replace-late-covid-19-inactives
- Data: nflverse injuries (CC-BY 4.0), Sleeper weekly stats (unofficial), DynastyProcess ID map (CC-BY 4.0)

## Round 5: "Safe" and "High upside" lineups removed, likely ranges fixed

**Change.** The two alternative lineups are gone, and underdogs are no longer told to prefer the upside one. Each player's floor and ceiling is now a "likely range" based on his projection; half of actual scores land inside it.

**Why.** The old versions picked players by the 25th or 75th percentile of their own past scores. Replayed for every real team in Boomer Scoobs and CFFL, 2026 weeks 5-14 (180 team-weeks):

| Lineup | Average | Bad week (10th pct) | Big week (90th pct) | Wins when a 10+ underdog (46) |
|---|---|---|---|---|
| Highest projection | **136.5** | **98.3** | **177.5** | **26.1%** |
| Safe | 133.1 | 96.3 | 170.1 | 19.6% |
| High upside | 132.3 | 96.4 | 171.6 | 21.7% |

- Past volatility did not carry over. At the same projection, the most volatile third of players missed their projection by as much as the steadiest third (spread 6.95 vs 7.23 points).
- Old floors and ceilings were off: 31% of scores fell below the "25th percentile" floor and 32% above the "75th percentile" ceiling. Ranges based on the projection fit better (error 11% lower on both ends; 26% and 25%).
- Lineups built from the better ranges were tried too (10th, 25th, 75th and 90th percentile, 252 team-weeks). None beat the highest projection by more than noise, so no replacement is offered.

**Limits.** The win rates rest on 46-59 underdog games in two leagues. The same hindsight about scratches as in round 1 applies to every lineup compared. Ranges were fitted in PPR and are not shown for projections under 5 points (4 for K, 3 for DEF).

**Deploying.** Republish the dashboard before the Worker: the old page reads `lineup.variants`, which is no longer sent.

**Sources.** Idea of ranges conditioned on the projection: https://www.4for4.com/nfl-dfs-floor-ceiling-projections. Data as in round 3, plus Sleeper matchups (official).

## Round 6: pickups ranked by outlook, not by hot streaks

**Change.** Waiver, trade and position-strength numbers for the coming weeks now start from the current projection instead of the average of the last 6 games. Each waiver card also says whom the pickup would replace this week and how often an edge that size has won. Trade ideas no longer use kickers or defenses, and the other team must gain at least 0.3 points a week.

**Why.** Average miss when predicting a player's next 4 games (points per game, 2025 weeks 1-18 and 2026 weeks 1-14):

| | QB | RB | WR | TE | K | DEF |
|---|---|---|---|---|---|---|
| Recent average (old) | 4.35 | 3.75 | 3.42 | 2.85 | 2.54 | 3.09 |
| Current projection | **3.86** | **3.35** | **3.04** | **2.46** | **2.10** | **2.43** |

- The projection won at every position in 2026 alone too.
- Gaps between QBs, kickers and defenses fade over the next weeks, so they are shrunk (slopes 0.52, 0.38, 0.66). RB/WR/TE slopes were 0.90-0.94 and are left alone.
- Players without a projection (bye, injured) keep their recent average, pulled toward the position's norm.

**Does picking up a kicker or defense weekly pay?** Replayed for every team in both leagues, 2026 weeks 1-14, whenever the best free agent was projected at least 0.5 points higher:

| | Times | Projected gain | Actual gain |
|---|---|---|---|
| Defense, Boomer Scoobs | 69 | +1.5 | +6.1 |
| Defense, CFFL | 46 | +1.5 | +3.5 |
| Kicker, Boomer Scoobs | 67 | +1.1 | -2.2 |
| Kicker, CFFL | 35 | +1.1 | -1.1 |

Those cases overlap heavily (the same free agent counts for several teams), so the sizes are not reliable. League-wide pairs are the better guide: a defense projected 2-3 points higher won 67-70% of the time; a kicker projected 1-2 higher won 53-59%.

**Limits.** The kicker slope is unstable (0.85 in 2025, about 0 in 2026). The outlook says nothing about injury return dates or future opponents. The synthetic test leagues now produce no trade proposals, so the trade rules were checked on the real leagues only.

**Sources.** Data as in round 3, plus Sleeper matchups and rosters (official). A search for published streaming studies found none with usable numbers.

## Round 7: no trade advice after the deadline

**Change.** Once a league's trade deadline has passed, the trade finder, daily briefing, strategy tips and AI assistant tool stop suggesting trades. The Trade Center says trading is closed; the analyzer still works for comparing players. During the deadline week, the strategy tips lead with a "last chance to trade" reminder. Leagues with trading turned off are handled the same way.

**Why.** Both leagues' deadlines passed in week 11, but in week 15 the app still proposed trades that Sleeper would not allow.

**How the deadline works.** Sleeper says it falls when the final game of the chosen week ends. Transactions agree: in 7 league seasons (Boomer Scoobs 2023-2026, CFFL 2024-2026, all set to week 11), trades were made during week 11, as late as Sunday afternoon, and none after it.

**Limits.** "No deadline" is assumed to be stored as a week past 18 (neither league uses it). Off-season trading in dynasty leagues is treated as open; not checked on a real league.

**Sources.** https://support.sleeper.com/en/articles/2435411-when-is-my-trade-deadline; https://support.sleeper.com/en/articles/4258022-can-i-disable-trading; Sleeper transactions and league settings (official API, read 2026-12-15).

## Round 8: playoff status and the right opponent

**Change.** Once the fantasy playoffs start, the app reads Sleeper's brackets and shows whether you are in, on a bye, in a placement or consolation game, or out. The opponent comes from the bracket, strategy tips follow your status, and lineup chores and alerts stop in a week with no game. In the last regular-season week it states what a win or a loss guarantees.

**Why.** In week 15 (2026) Boomer Scoobs' playoffs had started, but the app said "Early season". It also showed the wrong opponent: Sleeper's weekly matchups still listed a regular-season pairing (a team with a first-round bye), while the bracket had the real consolation game.

**Evidence.** The bracket logic was replayed on every playoff week of five completed seasons (Boomer Scoobs 2023-2025, CFFL 2024-2025). It named the same opponent, or no game, as Sleeper's final matchups in 122 of 122 team-weeks.

**Win/lose statements** are certain, not estimated: every combination of the week's results is tried, and any tie on wins counts as going either way. They are not shown for leagues with divisions or median games. The playoff percentage is still the simple simulation from before.

**Limits.** Leagues with multi-week playoff rounds get no status, because that format was not available to check. In the past consolation brackets checked by hand (2024 and 2025, both leagues), Sleeper advanced the lower-scoring team in the first round, so "winning" there may mean heading toward last place. The app only says to check the league's rules.

**Sources.** Sleeper brackets, matchups and league settings (official API, https://docs.sleeper.com/), read 2026-12-15.

## Round 9: alerts that close themselves

**Change.** An alert now closes when it no longer applies: the problem is fixed, the week or kickoff has passed, the player was picked up, or the news is old (7 days; 3 for roster moves). A lineup alert is updated in place and only sent again when the gain grows by 3 or more points. "Player was dropped" alerts appear only when he would help your team. Injury-backup alerts are limited to running backs and your own players. With the title out of reach, new pickup alerts are info only. Closed alerts stay under History, and anything you marked yourself is left alone.

**Why.** On 2026-12-15 production had 99 open alerts: 27 of 29 lineup alerts were past their deadline (13 from week 14 alone), and 72 alerts were over a week old. Nothing ever closed them, and every shift in projections created another.

**Evidence.** On a local copy with live data, one refresh took open alerts from 26 to 11. In production, the first refresh after the deploy took them from 99 to 6.

**Limits.** The 3-point, 7-day and 1.5-value cut-offs are judgements, not tested numbers.

## Round 10: weeks ahead

**Change.** The dashboard shows the next two weeks, up to the league's last playoff week: each player's projection and opponent, whether the matchup is better or worse than his own average, any slot nobody can fill, and free agents who would help then. Hidden for a team whose title chances are over.

**Evidence.** Sleeper and ESPN both already publish weeks 16 and 17 (checked 2026-12-15, CFFL scoring). They agree closely on RB, WR and TE (correlation 0.92-0.95), less on QB (0.79-0.85), DEF (0.64-0.78) and K (0.49-0.50). They also mostly agree on how a player's number moves with his matchup (0.57-0.87), so the differences between weeks are not one site's noise.

**Limits.** Agreement is not accuracy. Neither site keeps its early projections, so how well they hold up one or two weeks ahead could not be tested, and the page says so. Kickers are only suggested when a week would otherwise have none.

## Round 11: one plan for the week

**Change.** Pickups, drops and the lineup are now worked out together and shown as ordered steps with one total, plus what to do if a pickup falls through. The briefing has the same plan in one line. The safest player to drop is never someone who starts this week or in the next two, a game-day backup, or a starting RB's own backup who has been scoring well. The waivers page uses the same drop order.

**Why.** For CFFL the app suggested starting one player on one page and adding another on a second page, and suggested dropping a current starter. The waivers page also broke near-ties by rounding, so a less safe drop could win.

**How it decides.** One pickup at a time (three at most), by this week's gain plus half the gain of the coming weeks; at least 1.5 points this week or 2.5 in all. Redraft leagues drop whoever is closest to what is free at his position; dynasty and keeper leagues drop the lowest trade value (FantasyCalc).

**Checked.** Both real leagues on live data, desktop and phone width. CFFL: one pickup and two lineup changes, +7.9 projected points (+3.2 without the pickup). Boomer Scoobs: lineup only, because its title chances are over.

**Limits.** The half weight, the cut-offs and the rule to keep a starting RB's backup are judgements. Sleeper does not say whether a player is on waivers or free, so the plan cannot promise a claim works.

**Sources (rounds 9-11).** Sleeper rosters, matchups and league settings (official API, https://docs.sleeper.com/); Sleeper projections and schedule, ESPN projections (unofficial); FantasyCalc trade values. Read 2026-12-15.

## Round 12: what the card flags are worth, and two wrong explanations

**Change.**
- The "snap share up/down" flags are gone (the numbers stay in the comparison table). "Unlucky" and "Running hot" are now neutral grey. Betting-line and weather flags show the average effect we measured, and wind is amber instead of red. Practice status comes first, because cards show only two flags.
- **Bug: start/bench pairs.** With two or more swaps, the app could name the wrong benched player. For CFFL it paired Jordan Love (QB) with Kyle Monangai (RB, +12.6) and Deebo Samuel with C.J. Stroud (-4.7), and so showed no track record for either. Pairs now follow the lineup slots: Love for Stroud (+4.7), Samuel for Monangai (+3.2). The recommended moves were always right.
- **Bug: "weak at TE".** With two FLEX spots, the league comparison added up each team's best two tight ends, so a team with one good TE looked weak there. FLEX now counts for RB and WR only. CFFL went from "weak at TE" to "strong at TE" (Brock Bowers).
- Forecast gusts are never shown lower than the wind.

**Evidence.** `tools/flagtest.mjs`, 2025 weeks 1-18 and 2026 weeks 1-14, PPR, 7,461 startable player-weeks. How far players beat or missed their projection when the flag applied, compared with the same position without it (95% range, clustered by team and game):

| Flag | Effect | 2025 | 2026 | Cases |
|---|---|---|---|---|
| Team total 26.5+ | +0.7 (0.2 to 1.2) | +0.6 | +0.9 | 995 |
| Team total 18 or less | -0.8 (-1.3 to -0.3) | -1.1 | -0.5 | 856 |
| Defense, opponent total 18 or less | +1.3 (0.3 to 2.3) | +0.9 | +1.8 | 133 |
| Wind 15+ mph or gusts 28+ | -1.2 (-2.2 to -0.3) | -1.6 | -0.4 | 317 |
| Rain or snow, 1+ mm | -0.8 (-1.5 to 0.0) | -0.7 | -1.0 | 418 |
| Snap share up 15+ points | +0.1 (-0.6 to 0.7) | +0.6 | -0.6 | 497 |
| Snap share down 20+ points | +0.2 (-0.9 to 1.2) | -0.2 | +0.8 | 190 |
| Unlucky | +0.7 (-0.1 to 1.4) | +0.3 | +1.1 | 444 |
| Running hot | -0.7 (-1.6 to 0.1) | -0.8 | -0.7 | 347 |

**Should projections be adjusted for line and weather? No.** Effects fitted on one season and applied to the other:

| | Typical miss (RMSE) | Right on close calls | When the adjustment changed the call |
|---|---|---|---|
| Fit 2025, score 2026 | 6.67 → 6.66 | 56.2% → 56.1% | right 49.3% of 3,182 |
| Fit 2026, score 2025 | 6.73 → 6.72 | 56.4% → 56.5% | right 51.4% of 2,801 |

**Limits.** Eleven flag rules were tested at once, so one or two could look real by chance; rain is the weakest of those kept. The test used closing lines and the weather that actually occurred, while live advice sees earlier lines and a forecast, so real effects are probably a bit smaller. Live rain flags use a 60% chance of rain, which was not tested itself. Games outside the US were left out of the weather rows. Only players who played are counted. That a TE never takes a FLEX spot is a simplification.

**Sources.** nflverse games table (closing lines, https://github.com/nflverse/nfldata), Open-Meteo weather archive (https://open-meteo.com/), ESPN scoreboard (kickoffs and venues, unofficial), ffopportunity expected points (CC-BY 4.0), and the round 3 data. Read 2026-12-15.


## Round 13: safer pickups in the weekly plan

**Change.**
- A Questionable pickup who would start this week, and whom nobody on the bench could replace late, gives way to any healthy pickup that gains at least as much this week.
- The plan adds at most one quarterback, kicker and defense when only one can start. Between two, the one who helps this week wins unless the other scores at least 1.5 higher overall.

**Why.** On 2026-12-16 the CFFL plan was to add Patrick Mahomes (Questionable, Monday night, no backup, +1.5) over a healthy Jayden Daniels (+2.5), because Mahomes has a better week 17 matchup. With only the first rule in place, the plan added two quarterbacks (Trevor Lawrence for later weeks, then Daniels).

**Checked.** With that day's rosters the plan is now one move: add Daniels, drop Jordyn Tyson, start Daniels over C.J. Stroud (+2.5).

**Limits.** Both rules are judgements, not backtested. The risk that a Questionable pickup sits is still not subtracted from his projected gain; he only loses to a healthy player who gains as much.

## Round 14: playoff odds that use projections, and a tested chance to win

**Change.** Playoff odds now start from each team's best projected lineup instead of only its past scores, and count points already scored once games begin. The app also shows your chance to win this week's matchup, and your playoff odds if you win or lose it, and which other games this week to root for. A week Sleeper has already counted in the standings is no longer simulated again.

**Why.** The old odds were never tested, and their single-game chances were worse than a coin flip. When the old model gave a team 80% or more, it won 69% of the time.

**Evidence.** `tools/oddstest.mjs`: Boomer Scoobs 2023-2026 and CFFL 2024-2026, regular-season weeks, lower is better.

| Log loss | Coin flip | Old model | New model |
|---|---|---|---|
| One game, 360 real matchups | 0.693 | 0.712 | **0.623** |
| One game, all 2,960 same-week pairs | 0.693 | 0.720 | **0.637** |
| Playoff odds, 1-3 weeks left | 0.245 | 0.256 | **0.226** |
| Playoff odds, 4-6 weeks left | 0.356 | 0.363 | **0.345** |
| Playoff odds, 7+ weeks left | 0.474 | 0.554 | 0.474 |

| Projected lead | 0-5 | 5-10 | 10-15 | 15-25 | 25+ |
|---|---|---|---|---|---|
| Actually won | 52% | 58% | 62% | 70% | 83% |
| Model says | 53% | 58% | 64% | 71% | 84% |

**Partway through a week.** Same teams, with finished games counted as points and the rest as projections (3,057 to 3,752 pairs per row):

| | Said 50-60% | 60-70% | 70-80% | 80-90% | 90%+ |
|---|---|---|---|---|---|
| Before kickoff, won | 54% | 64% | 78% | 85% | 89% |
| After Sunday's early games, won | 52% | 68% | 79% | 86% | 97% |
| After Sunday's late games, won | 60% | 70% | 77% | 87% | 98% |
| Before Monday, won | 59% | 64% | 78% | 91% | 99% |

**Tried and left out.** A separate spread for each position (0.6349 against 0.6349 before kickoff, and no steady gain later). Weighting QB, kicker and defense gaps differently (0.636 against 0.635 on seasons it was not fitted on).

- Past scores added nothing to projections for the current week. For later weeks a mix of both was best.
- Leaving each season out in turn gave nearly the same single-game result (0.639), so it does not depend on one season.

**Live on 2026-12-16.** CFFL playoff odds went from 67% to 58%: 100% with a win this week, 28% with a loss. The chance to win is 41%. Barbway beating Dooby, or McSkids beating Johnnie Walker Big Band, would each lift the odds to 73%.

**Limits.**
- With 7 or more weeks left the new odds are no better than treating every remaining game as a coin flip.
- The playoff test covers only 7 league seasons, the same ones used to choose the model's settings. The old model was slightly better on one of two measures (Brier score) with 4-6 weeks left.
- Only lineups as actually played were tested for single games. Live odds assume both teams start their best lineup. Scoring the best lineup instead was slightly worse (0.650 against 0.639).
- The spread (25 points per team) was chosen on the same seasons it is scored on.
- Sleeper clears projections of players who did not play, which helps the test a little. Without those teams the result was 0.647.
- While a game is on, the remaining share of its projection is estimated from time since kickoff. Only the gaps between game windows were tested, not games in progress. Other scoring levels are scaled in proportion, also untested.

**Sources.** Sleeper matchups, rosters and league settings (official), Sleeper and ESPN projections (unofficial). Read 2026-12-16.

## Round 15: grading the advice, two backtests, and dynasty mode
Not deployed. Written and tested locally on 2026-12-21.

**A contradiction fixed.** CFFL showed 100% playoff odds beside "you need other results or points-for". The text compared wins only. It now counts finished games and points for, and says when a loss is safe in every simulation but not yet settled.

**Has the advice helped?** Advice was never saved, so this was rebuilt from 30 stored briefings (Nov 22 to Dec 21). Of the swaps that stood until kickoff, 7 could be graded: 3 were right, projected +27.1 points, really +6.6. That is far too few to judge by. From now on the app saves its advice before kickoff and grades it (Report Card tab).

Whole season, weeks 1-14, starting by the last projections before kickoff against what was really started:

| | You | By projection | Best in hindsight | Weeks projections did better / worse |
|---|---|---|---|---|
| Boomer Scoobs | 1709.1 (84.4%) | 1755.3 (86.6%) | 2026.0 | 4 / 4 of the 11 weeks with every starter playing |
| CFFL | 2057.4 (90.7%) | 2079.9 (91.7%) | 2267.8 | 4 / 2 of 14 |

The Boomer Scoobs total is flattered: three weeks had a starter who did not play, and Sleeper clears those projections. In the other 11 weeks projections were 29.1 points worse there, and 22.5 better in CFFL. No clear edge either way.

**Pickup rules** (`tools/pickuptest.mjs`, both leagues, 2023-2026). Projected gain of the best free agent this week against the real gain, with 95% ranges:

| | 0.5-1 | 1-1.5 | 1.5-2.5 | 2.5-4 |
|---|---|---|---|---|
| RB, WR, TE | 1.07 (-0.66 to 2.94) | 1.60 (-0.53 to 3.97) | 4.94 (2.87 to 6.90) | 4.71 (1.86 to 7.39) |
| DEF | 2.33 (0.88 to 3.77) | 3.11 (1.61 to 4.56) | 4.39 (2.94 to 5.64) | |
| K | -0.19 (-1.06 to 0.79) | -1.02 (-2.47 to 0.55) | | |

- Changed: a defense is suggested from 1 point up (was 1.5). It paid off in each of the four seasons.
- Changed: a healthy pickup now beats a Questionable one nobody can cover when he is within 1 point (was 0.05). Questionable players who played fell 0.97 points further short of projection than untagged ones (555 cases; 0.69 to 1.44 by season when measured on ESPN projections alone).
- Kept: 1.5 points for everyone else, and the drop order. In redraft, ranking drops by three weeks of projections lost 0.32 points a week less, but the range (-0.05 to 0.72) includes zero, on 75 cases.
- Rejected: taking that point off Questionable players in start/sit. Fitted on other seasons, the changed calls were right 51.3% of the time, and worse than a coin flip in two of four seasons.

**Projection weights by position** (`tools/weighttest.mjs`, 16,907 player-weeks). Rejected. Fitted on three seasons and tested on the fourth, the miss was the same to about 0.001 points every time and changed calls were right 50.5%. The plain average stays.

**Dynasty mode.** Draft picks now have values (FantasyCalc does list them), and the Dynasty tab ranks teams, flags aging players and suggests 1-for-1, 1-for-2 and 2-for-1 trades. Share of a starter's points kept two seasons later, 2012-2025:

| | Youngest band | | | Oldest band |
|---|---|---|---|---|
| RB | 24 or less: 72% | 25-26: 60% | 27: 53% | 28+: 39% |
| WR | 24 or less: 85% | 25-26: 73% | 27-29: 61% | 30+: 42% |
| TE | 24 or less: 85% | 25-27: 68% | 28-31: 61% | 32+: 45% |
| QB | 35 or less: 74% | | | 36+: 57% |

**Limits.**
- Trade values may already price in age; that was not tested. The 4-20% extra for two-for-one offers, the direction labels and the early/middle/late guess for next year's picks are judgements.
- Only final projections are kept for past weeks, so the weight on future weeks in the weekly plan (0.5) cannot be tested honestly.
- Two leagues supply all pickup cases, and free agents are those nobody had rostered in that week's matchups. The rule changes were chosen on the same seasons they are measured on.
- Dynasty drops go by trade value first, which has no history, so that rule is untested.

**Sources.** Sleeper matchups and rosters (official); Sleeper and ESPN projections, FantasyCalc values (unofficial); nflverse injuries and player stats. Read 2026-12-21.

## Round 16: saving projections and trade values before they are gone

**Change.** `tools/snapshot.mjs` saves the projections of this week and the next three (Sleeper and ESPN), betting lines with kickoff times, and FantasyCalc trade values. Each run adds one compressed file under `history/` (ignored by git) and never changes an older one. It works without the Worker.

**Why.** Three things could not be tested because this data is overwritten: the weight of coming weeks in the weekly plan, dynasty drops by trade value, and how good projections are one or two weeks early (rounds 10 and 15). The hosted copy shuts down on 2026-12-22, and its database only kept the newest version of each week anyway.

**Checked.** 10 new tests. First real run on 2026-12-21, before the Monday night game: weeks 15 to 18, 475 to 560 Sleeper and 414 to 431 ESPN projections a week, trade values for both leagues' formats, 192 KB, no source failed.

**Limits.** It only saves when someone runs it. The last weeks of one season are too little to test a rule. The kickoff forecast is not saved.

## Round 17: the hosted copy's history can be brought into the local copy

**Change.** `tools/import-backup.mjs` reads a database export and copies daily briefings, alerts and saved advice into the local database. It only reports unless `--write` is given, never changes what is already there, and leaves out people who are not in the local copy. Alerts that were still open arrive as closed.

**Why.** The hosted copy shuts down on 2026-12-22. Its briefings are the only record of the advice as it was given, and nothing could read the export.

**Checked.** 8 new tests, and a real export of the local database (`wrangler d1 export --local`) imported into a scratch copy: 37 alerts and 1 briefing added, 2 saved lineups skipped because they were already there, nothing added on a second run.

**Limits.** Not run on the hosted export, which does not exist until 2026-12-22. The hosted copy never ran round 15, so it has no saved lineups to grade.

## Round 18: one matchup score on every page

**Change.** The league page, overview, briefing and the lineup note now share one pair of numbers for this week's matchup. Before kickoff it is your best lineup against theirs as set, by projection. Once games start it is points scored plus what is still to come, the same numbers the chance to win uses. A finished matchup says so.

**Why.** On 2026-12-21, before the Monday night game, CFFL showed 144.6 against 156.3 and "Projected to lose by 10+" beside an 84% chance to win: the points already scored were left out of the first two. Boomer Scoobs said "Close matchup: start the highest projections" about a game that was over and lost by 42.4.

**Checked.** 4 new tests, and both real leagues: CFFL now reads 165.7 against 155.7, expected to win by 10, 84%. Boomer Scoobs reads 106.9 against 149.3, final. Both checked in the rendered dashboard.

**Limits.** No forecast changed, only which number is shown. The expected score of a game in progress still assumes a steady pace (round 14).

## Round 19: the waivers page explains itself after the games

**Change.** Once every player outside your best lineup has played, the waivers page says that there is no drop to suggest right now and lists the pickups "Weeks ahead" already names, with their injury tag. Before, it said "No available player improves your lineup right now".

**Why.** On the Monday evening of week 15, CFFL's waivers page was empty while the dashboard named three pickups for weeks 16 and 17 (Fernando Mendoza +4.7, Trevor Lawrence +4.1, New Orleans defense +2.4). With a full roster every pickup needs a drop, and players whose game has started were never offered as one.

**Tried and left out.** Offering players who have already played as drops for a later claim, scored by the usual outlook. For CFFL that put Drake Maye first (ruled out, +0.7), again a different answer from the weeks-ahead panel. Scoring such claims by the coming weeks' projections would be a new advice rule, and early projections are untested.

**Checked.** 3 new tests, and both real leagues. Boomer Scoobs still had a bench player to drop, so its page did not change.

**Limits.** Sleeper's own rules on dropping players after kickoff were not checked. While one bench player is still unlocked, the page judges pickups against dropping him only.

## Round 20: no call for waiver adds once the title is gone

**Change.** The strategy panel no longer says "Your bench is thin: prioritise waiver adds for injury insurance" when the title is out of reach.

**Why.** Boomer Scoobs showed that line beside a weekly plan that said "Your title chances are over, so no pickups are suggested". In a dynasty league it also clashed with the panel's own advice to use bench spots on young players.

**Checked.** 2 new tests, and both real leagues: the line is gone for Boomer Scoobs and nothing changed for CFFL.

**Limits.** A wording fix, not a tested rule. No pickup, drop or lineup advice changed.

## Deployed
Rounds 15 and later are not deployed.

2026-12-15: rounds 1-8 went live (dashboard first, then the Worker). A full refresh on the live system succeeded for every source.

2026-12-15 (evening CT): rounds 9-11 went live, in the same order. A full refresh succeeded for every source and closed 93 old alerts, leaving 6 open.

2026-12-16 (morning CT): round 12 went live, dashboard first, then the Worker. A refresh succeeded for every source, and the live advice showed the corrected pairs and flags.

2026-12-16 (later that morning CT): round 13 went live (Worker only). A live refresh succeeded for every source and the CFFL plan showed the single Daniels move.

2026-12-16 (afternoon UTC): round 14 went live, dashboard first, then the Worker. A live refresh succeeded for every source, and production returned the same CFFL odds as the local test.
