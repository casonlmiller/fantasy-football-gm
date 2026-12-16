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

**Limits.** Both feeds are unofficial. Past projections were read back afterwards, so they may include late updates. ESPN covers the 450 most-rostered players, refreshes at most hourly, and is ignored once it is over a day old.

**Sources.**
- https://www.r-bloggers.com/2017/03/who-has-the-best-fantasy-football-projections-2017-update/
- https://isaactpetersen.github.io/Fantasy-Football-Analytics-Textbook/decision-making.html
- Data: ESPN fantasy API (unofficial), Sleeper projections and stats (unofficial), Sleeper matchups (official), DynastyProcess player ID map (CC-BY 4.0)

## Round 2: two lineup-page bugs

**Bench list.** Players the app recommended starting vanished from the bench on My Team and from the comparison menu on Start/Sit, because "bench" meant "not in the optimal lineup". It now means "not in your current lineup", and recommended starters are marked `BN ↑`. Found on the real CFFL roster (Deebo Samuel was missing).

**Week label.** Pages and the briefing showed Sleeper's `display_week` (14) while the advice, matchup and projections were already for `week` (15). They now show the week the advice is for.

**Sources.** https://docs.sleeper.com/ ("Get NFL state": `display_week` "can be different than week"); live Sleeper state on 2026-12-15.
