# Backlog

Ranked list for the improvement rounds. The top open item is next. One small change per round, each with a test and an entry in [improvement-log.md](improvement-log.md).

Order: data that cannot be fetched again later, contradictions between pages, known gaps, then advice rules. An advice rule only changes if it wins on seasons it was not fitted on and its 95% range excludes zero. Ideas the log rejected are not listed again.

## 1. Data we can't get back

1. **Save projections and trade values as they stand today.** Sleeper and ESPN overwrite a week's projections until kickoff, Sleeper then clears players who did not play, and FantasyCalc has no history. The log names this as the reason three rules could not be tested.
2. **Bring the hosted copy's history into the local copy.** The hosted database is exported on 2026-12-22. Its briefings, saved advice and alerts exist nowhere else, and nothing reads that file yet.
3. **Save the kickoff forecast.** The weather flags were tested with the weather that occurred, not with the forecast the app shows.

## 2. Contradictions between pages

4. **Compare the pages on the real leagues.** Build every page from the same data and check that they agree on totals, opponents, drops, pickups and odds. Each contradiction found becomes its own item here.

## 3. Known gaps

5. Trade Center's finder only looks for 1-for-1 trades (the Dynasty tab already does 1-for-2 and 2-for-1).
6. Waiver deadlines are not computed. Blocked: the meaning of Sleeper's `waiver_day_of_week` is unverified.
7. Leagues with multi-week playoff rounds get no playoff status. Blocked: no such league to check against.

## 4. Advice rules

8. Weight of the coming weeks in the weekly plan (0.5 now). Needs several weeks of item 1 first.
9. Drop order in dynasty leagues (trade value first). Needs trade values over time from item 1.

## Done

Nothing yet.
