// Backtest of the projection blend against what players actually scored (PPR).
// Produces the track-record table in src/calibration.js. Read-only: public GET requests only.
// Usage: node --no-warnings tools/backtest.mjs <season>:<lastWeek> [<season>:<lastWeek> ...]   e.g. 2025:18 2026:14
import { fantasyPoints } from '../src/scoring.js';
import { weeklyProjections, weeklyStats, extraFeeds, sleeper, parseCsv } from '../src/sources.js';
import { parseEspnProjections, blendProjection } from '../src/projections.js';

export const PPR = { pass_yd: 0.04, pass_td: 4, pass_int: -1, pass_2pt: 2, rush_yd: 0.1, rush_td: 6, rush_2pt: 2, rec: 1, rec_yd: 0.1, rec_td: 6, rec_2pt: 2, fum_lost: -2, fgm_0_19: 3, fgm_20_29: 3, fgm_30_39: 3, fgm_40_49: 4, fgm_50p: 5, fgmiss: -1, xpm: 1, xpmiss: -1,
  sack: 1, int: 2, fum_rec: 2, ff: 1, safe: 2, blk_kick: 2, def_td: 6, def_st_td: 6, pts_allow_0: 10, pts_allow_1_6: 7, pts_allow_7_13: 4, pts_allow_14_20: 1, pts_allow_28_34: -1, pts_allow_35p: -4 };
export const BINS = [[0, 1], [1, 2], [2, 3], [3, 5], [5, 8], [8, 12], [12, Infinity]];
const FLEX = ['RB', 'WR', 'TE'];

/** One row per player-week: projections from each source, the blend and the actual score. Players who did not play are left out. */
export async function loadRows(season, lastWeek) {
  const all = await sleeper.allPlayers(), players = {}, ids = {};
  for (const [pid, p] of Object.entries(all)) players[pid] = { n: p.full_name || `${p.first_name} ${p.last_name}`, p: p.position, t: p.team, e: p.espn_id };
  for (const r of parseCsv(await extraFeeds.idMap())) if (r.espn_id && r.sleeper_id) ids[r.espn_id] = r.sleeper_id;
  const rows = [];
  for (let w = 1; w <= lastWeek; w++) {
    const [sp, st, es] = await Promise.all([weeklyProjections(season, w), weeklyStats(season, w), extraFeeds.espnProjections(season, w, 700)]);
    const espn = parseEspnProjections(es, w, players, ids).out, stats = Object.fromEntries(st.map(r => [String(r.player_id), r.stats || {}]));
    for (const r of sp) {
      const id = String(r.player_id), pos = players[id]?.p, s = stats[id];
      if (!pos || !(s?.gp > 0)) continue;
      const b = blendProjection(Object.keys(r.stats || {}).some(k => PPR[k]) ? r.stats : null, espn[id], PPR, pos);
      if (b.proj == null) continue;
      rows.push({ season, w, id, pos, n: players[id].n, ...b, actual: fantasyPoints(s, PPR, pos, { actual: true }) });
    }
  }
  return rows;
}

/** Share of startable pairs in which the higher-projected player scored more (ties count half), by size of the projected edge. */
export function hitRates(rows, group, min) {
  const tally = BINS.map(() => ({ win: 0, n: 0, gain: 0 })), weeks = {};
  for (const r of rows) if (group.includes(r.pos) && r.proj >= min) (weeks[`${r.season}:${r.w}`] ||= []).push(r);
  for (const list of Object.values(weeks)) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const [hi, lo] = list[i].proj >= list[j].proj ? [list[i], list[j]] : [list[j], list[i]];
    const edge = hi.proj - lo.proj; if (edge < 0.05) continue;
    const t = tally[BINS.findIndex(([a, b]) => edge >= a && edge < b)];
    t.n++; t.gain += hi.actual - lo.actual; t.win += hi.actual > lo.actual ? 1 : hi.actual === lo.actual ? 0.5 : 0;
  }
  return tally.map((t, i) => ({ from: BINS[i][0], to: BINS[i][1], pairs: t.n, pct: t.n ? Math.round(1000 * t.win / t.n) / 10 : null, avg_gain: t.n ? Math.round(10 * t.gain / t.n) / 10 : null }));
}

/** Quantile regression (grid search) of actual score on projection: the [a, b] pairs in LIKELY_RANGE. */
export function fitRange(rows, pos, q) {
  const set = rows.filter(r => r.pos === pos && r.proj >= ({ K: 4, DEF: 3 }[pos] ?? 5));
  let best = [Infinity];
  for (let a = -9; a <= 12; a += 0.5) for (let b = 0.2; b <= 2.2; b += 0.05) {
    let loss = 0;
    for (const r of set) { const d = r.actual - Math.max(0, a + b * r.proj); loss += d >= 0 ? q * d : (q - 1) * d; }
    if (loss < best[0]) best = [loss, a, Math.round(b * 100) / 100];
  }
  return best.slice(1);
}

/** Average miss of "this week's projection" vs "recent average (last 6)" as predictors of a player's next 4 games (3+ played). */
export function outlookTest(rows, pos, min) {
  const by = {}, miss = { proj: 0, avg: 0, n: 0 };
  for (const r of rows) if (r.pos === pos) (by[`${r.season}:${r.id}`] ||= []).push(r);
  const mean = a => a.reduce((t, x) => t + x, 0) / a.length;
  for (const l of Object.values(by)) { l.sort((a, b) => a.w - b.w); l.forEach((r, i) => {
    const past = l.slice(Math.max(0, i - 6), i).map(x => x.actual), next = l.slice(i, i + 4).map(x => x.actual);
    if (past.length < 3 || next.length < 3 || r.proj < min) return;
    miss.proj += Math.abs(r.proj - mean(next)); miss.avg += Math.abs(mean(past) - mean(next)); miss.n++;
  }); }
  return { proj: Math.round(100 * miss.proj / miss.n) / 100, avg: Math.round(100 * miss.avg / miss.n) / 100, n: miss.n };
}

if (process.argv[1]?.endsWith('backtest.mjs')) {
  const seasons = process.argv.slice(2).map(a => a.split(':').map(Number)), rows = [];
  for (const [s, w] of seasons) { const r = await loadRows(s, w); rows.push(...r); console.log(s, 'player-weeks', r.length, 'with ESPN', r.filter(x => x.espn != null).length); }
  for (const [name, group, min] of [['FLEX', FLEX, 6], ['QB', ['QB'], 10], ['K', ['K'], 4], ['DEF', ['DEF'], 3]]) {
    for (const set of [...seasons.map(([s]) => [String(s), rows.filter(r => r.season === s)]), ['all', rows]])
      console.log(name.padEnd(5), set[0].padEnd(5), hitRates(set[1], group, min).map(b => `${b.from}-${b.to === Infinity ? '' : b.to}: ${b.pct}% (+${b.avg_gain}, n${b.pairs})`).join(' | '));
  }
  for (const pos of ['QB', 'RB', 'WR', 'TE', 'K', 'DEF']) console.log('range', pos, JSON.stringify([0.25, 0.75].map(q => fitRange(rows, pos, q))));
  for (const [pos, min] of [['QB', 5], ['RB', 2], ['WR', 2], ['TE', 2], ['K', 3], ['DEF', 2]]) console.log('outlook', pos, JSON.stringify(outlookTest(rows, pos, min)));
  if (process.env.ROWS_OUT) (await import('node:fs')).writeFileSync(process.env.ROWS_OUT, JSON.stringify(rows));
}
