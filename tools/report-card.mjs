// Season report card rebuilt from public data: the points you scored, the points the lineup with the highest projections
// would have scored, and the best lineup in hindsight. Works without the Worker. Read-only: public GET requests only.
// Usage: node --no-warnings tools/report-card.mjs <season> <lastWeek> <Sleeper user id> <league id> [...]   (HISTORY_CACHE=<dir> keeps downloads)
// This is NOT the advice as it was given: Sleeper keeps only each week's last projections, and clears them for players who
// did not play, which spares the rebuilt lineup some late scratches. Weeks where a starter you used did not play are marked.
import { loadPlayers, loadWeek } from './history.mjs';
import { sleeper, pool } from '../src/sources.js';
import { optimizeLineup, starterSlots } from '../src/scoring.js';
import { blendProjection } from '../src/projections.js';
import { bestPossible } from '../src/grade.js';

export async function rebuild(season, lastWeek, userId, leagueId) {
  const [{ players }, L, rosters] = await Promise.all([loadPlayers(), sleeper.league(leagueId), sleeper.rosters(leagueId)]);
  const mine = rosters.find(r => r.owner_id === userId || (r.co_owners || []).includes(userId)), slots = starterSlots(L.roster_positions);
  const taxi = new Set(mine.taxi || []), posOf = id => players[id]?.fp || [];
  const weeks = await pool(Array.from({ length: lastWeek }, (_, i) => i + 1), 3, async w => {
    const [ms, h] = await Promise.all([sleeper.matchups(leagueId, w), loadWeek(season, w)]);
    const m = ms.find(x => x.roster_id === mine.roster_id);
    if (!m || m.matchup_id == null || !(m.points > 0)) return null;
    const pts = m.players_points || {}, ids = m.players.filter(p => !taxi.has(p));
    const value = id => blendProjection(Object.keys(h.sp[id] || {}).some(k => L.scoring_settings[k]) ? h.sp[id] : null, h.es[id], L.scoring_settings, players[id]?.p).proj ?? 0;
    const opt = optimizeLineup(slots, slots.map((_, i) => m.starters[i] || '0'), ids, id => ({ pos: posOf(id), value: value(id), locked: false }));
    const by = opt.optimal.reduce((t, id) => t + (pts[id] || 0), 0), best = bestPossible(slots, ids, pts, posOf).optimal_total;
    const name = id => `${players[id]?.n} ${pts[id] ?? 0}`;
    return { week: w, actual: m.points, projected: by, best, dnp: m.starters.filter(id => id === '0' || !(h.st[id]?.gp > 0)).length,
      start: opt.optimal.filter(id => id !== '0' && !m.starters.includes(id)).map(name), sit: m.starters.filter(id => id !== '0' && !opt.optimal.includes(id)).map(name) };
  });
  return { league: L.name, weeks: weeks.filter(Boolean) };
}

if (process.argv[1]?.endsWith('report-card.mjs')) {
  const [season, last, user, ...ids] = process.argv.slice(2), f = x => x.toFixed(1).padStart(7);
  for (const id of ids) {
    const { league, weeks } = await rebuild(+season, +last, user, id), sum = (k, l = weeks) => l.reduce((t, w) => t + w[k], 0), healthy = weeks.filter(w => !w.dnp);
    console.log(`\n${league}\nweek  actual  by proj     best  starters out  projections would have changed`);
    for (const w of weeks) console.log(String(w.week).padStart(4), f(w.actual), ' ', f(w.projected), ' ', f(w.best), String(w.dnp || '').padStart(8), '     ', w.start.length ? `start ${w.start.join(', ')} | sit ${w.sit.join(', ') || 'empty slot'}` : 'nothing');
    console.log(`total${f(sum('actual'))}  ${f(sum('projected'))}  ${f(sum('best'))}   you got ${(100 * sum('actual') / sum('best')).toFixed(1)}% of the best lineup, projections ${(100 * sum('projected') / sum('best')).toFixed(1)}%`);
    console.log(`weeks with every starter playing (${healthy.length}): projections ${(sum('projected', healthy) - sum('actual', healthy)).toFixed(1)} points against you; better in ${healthy.filter(w => w.projected > w.actual + 0.05).length}, worse in ${healthy.filter(w => w.projected < w.actual - 0.05).length}`);
  }
}
