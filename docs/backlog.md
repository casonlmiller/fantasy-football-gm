# Backlog

Ranked list for the improvement rounds. The top open item is next. One small change per round, each with a test and an entry in [improvement-log.md](improvement-log.md).

Order: data that cannot be fetched again later, contradictions between pages, known gaps, then advice rules. An advice rule only changes if it wins on seasons it was not fitted on and its 95% range excludes zero. Ideas the log rejected are not listed again.

## 1. Data we can't get back

3. **Save the kickoff forecast.** The weather flags were tested with the weather that occurred, not with the forecast the app shows.

## 2. Contradictions between pages

Found on 2026-12-21 by building every page for Boomer Scoobs and CFFL before the Monday night game:

4. **"Projected to lose by 10+" beside an 84% chance to win** (CFFL). The note and the big matchup numbers use the projections from before kickoff, the chance counts points already scored. Boomer Scoobs shows "Close matchup" for a game that is over and lost by 42.
5. **The waivers page is empty while "weeks ahead" names pickups** (CFFL: Fernando Mendoza +4.7). Once most games have started nobody counts as droppable, so every candidate is thrown away. That is the evening people plan their claims.
6. **"Prioritise waiver adds" beside "no pickups are suggested"** (Boomer Scoobs, title chances over).
7. **"Available in another league" lists players on injured reserve** (Puka Nacua for CFFL), whom the waivers page leaves out.
8. **Two answers on draft picks.** The league page lists 2026 picks, which have been used; the Dynasty tab leaves them out.

## 3. Known gaps

9. Trade Center's finder only looks for 1-for-1 trades (the Dynasty tab already does 1-for-2 and 2-for-1).
10. Waiver deadlines are not computed. Blocked: the meaning of Sleeper's `waiver_day_of_week` is unverified.
11. Leagues with multi-week playoff rounds get no playoff status. Blocked: no such league to check against.

## 4. Advice rules

12. Weight of the coming weeks in the weekly plan (0.5 now). Needs several weeks of item 1 first.
13. Drop order in dynasty leagues (trade value first). Needs trade values over time from item 1.

## Done

- Round 16: save projections and trade values as they stand today (was item 1).
- Round 17: bring the hosted copy's history into the local copy (was item 2).
