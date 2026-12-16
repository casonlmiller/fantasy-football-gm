// Backtest of win and playoff odds on real league seasons: past scores only (the old model) against projections.
// Read-only: public GET requests only. Follows previous_league_id from each league given.
// Usage: node --no-warnings tools/oddstest.mjs <firstSeason> <lastScoredWeekOfCurrentSeason> <leagueId> [<leagueId> ...]
// Set ODDS_CACHE=<file> to keep the downloaded rows between runs.
import fs from 'node:fs';
import { optimizeLineup, starterSlots, mean, stdev } from '../src/scoring.js';
import { weeklyProjections, weeklyStats, extraFeeds, sleeper, parseCsv, fetchText, normTeam } from '../src/sources.js';
import { TEAM_SD, LATER, normalCdf, teamOutlook, winChance } from '../src/odds.js';
import { parseEspnProjections, blendProjection } from '../src/projections.js';

/** One row per team-week: actual score, projected score of the lineup used and of the best lineup, starters who did not play. */
export async function loadTeams(firstSeason, lastWeek, leagueIds) {
  const all = await sleeper.allPlayers(), players = {}, ids = {}, feeds = {}, out = [];
  for (const [pid, p] of Object.entries(all)) players[pid] = { n: p.full_name || `${p.first_name} ${p.last_name}`, p: p.position, t: p.team, e: p.espn_id, fp: p.fantasy_positions || [p.position] };
  for (const r of parseCsv(await extraFeeds.idMap())) if (r.espn_id && r.sleeper_id) ids[r.espn_id] = r.sleeper_id;
  const kick = {}; // season:week:team -> Eastern kickoff, e.g. '2026-12-20 13:00' (sorts in time order)
  for (const g of parseCsv(await fetchText('https://github.com/nflverse/nfldata/raw/master/data/games.csv'))) if (+g.season >= firstSeason) for (const t of [g.home_team, g.away_team]) kick[`${g.season}:${+g.week}:${normTeam(t)}`] = `${g.gameday} ${g.gametime}`;
  const feed = (season, w) => (feeds[`${season}:${w}`] ||= Promise.all([weeklyProjections(season, w), weeklyStats(season, w), extraFeeds.espnProjections(season, w, 700).catch(() => null)]).then(([sp, st, es]) => ({
    team: Object.fromEntries([...sp, ...st].filter(r => r.team).map(r => [String(r.player_id), normTeam(r.team)])),
    sp: Object.fromEntries(sp.map(r => [String(r.player_id), r.stats || {}])), played: new Set(st.filter(r => r.stats?.gp > 0).map(r => String(r.player_id))), es: es ? parseEspnProjections(es, w, players, ids).out : {} })));
  for (const first of leagueIds) for (let id = first; id && id !== '0';) {
    const L = await sleeper.league(id); if (!L || +L.season < firstSeason) break;
    const start = L.settings.playoff_week_start, last = Math.min(start - 1, L.status === 'complete' ? 18 : lastWeek), slots = starterSlots(L.roster_positions);
    const weeks = {};
    for (let w = 1; w <= last; w++) {
      const [ms, f] = await Promise.all([sleeper.matchups(id, w), feed(L.season, w)]);
      const proj = {};
      const value = pid => (proj[pid] ??= blendProjection(Object.keys(f.sp[pid] || {}).some(k => L.scoring_settings[k]) ? f.sp[pid] : null, f.es[pid], L.scoring_settings, players[pid]?.p).proj ?? 0);
      weeks[w] = ms.filter(m => m.points > 0).map(m => {
        const st = (m.starters || []).slice(0, slots.length);
        const opt = optimizeLineup(slots, st, m.players || [], pid => ({ pos: players[pid]?.fp, value: value(pid), locked: false }));
        return { rid: m.roster_id, mid: m.matchup_id, pts: m.points, proj: st.reduce((t, p) => t + (p === '0' ? 0 : value(p)), 0), best: opt.optimal_total,
          dnp: st.filter(p => p === '0' || !f.played.has(p)).length, starters: st.map((p, i) => [players[p]?.p, Math.round(value(p) * 100) / 100, m.starters_points?.[i] ?? 0, f.team[p] || null, kick[`${L.season}:${w}:${f.team[p]}`] || null]) };
      });
    }
    out.push({ league: id, name: L.name, season: L.season, teams: L.total_rosters, spots: L.settings.playoff_teams, start, weeks });
    console.error(L.season, L.name, 'weeks', last);
    id = L.previous_league_id;
  }
  return out;
}

const loss = (p, y) => { p = Math.min(0.998, Math.max(0.002, p)); return -(y * Math.log(p) + (1 - y) * Math.log(1 - p)); };
const score = (R, k) => `Brier ${mean(R.map(r => (r[k] - r.y) ** 2)).toFixed(4)}  log loss ${mean(R.map(r => loss(r[k], r.y))).toFixed(3)}`;

/** Single games (real matchups, and every pair of teams in a week), then whole-season playoff odds from week 5 on. */
function report(data) {
  const before = (l, w) => { const t = {}; for (let k = 1; k < w; k++) for (const a of l.weeks[k]) { const q = t[a.rid] ||= { w: 0, pf: 0, h: [] }, b = l.weeks[k].find(x => x.mid === a.mid && x.rid !== a.rid); q.w += !b || a.pts < b.pts ? 0 : a.pts > b.pts ? 1 : 0.5; q.pf += a.pts; q.h.push(a.pts); } return t; };
  const pairs = [];
  for (const l of data) for (const w of Object.keys(l.weeks).map(Number)) { if (w < 4) continue; const T = l.weeks[w], t = before(l, w);
    for (let i = 0; i < T.length; i++) for (let j = i + 1; j < T.length; j++) { const a = T[i], b = T[j], ha = t[a.rid].h, hb = t[b.rid].h;
      pairs.push({ real: a.mid === b.mid, y: a.pts > b.pts ? 1 : a.pts < b.pts ? 0 : 0.5, gap: a.proj - b.proj, coin: 0.5, old: normalCdf((mean(ha) - mean(hb)) / Math.hypot(stdev(ha), stdev(hb))), now: normalCdf((a.proj - b.proj) / TEAM_SD / Math.SQRT2) }); } }
  for (const [name, R] of [['real matchups', pairs.filter(r => r.real)], ['all pairs', pairs]]) for (const k of ['coin', 'old', 'now']) console.log(name, R.length, k.padEnd(5), score(R, k));
  for (const [a, b] of [[0, 5], [5, 10], [10, 15], [15, 25], [25, 999]]) { const q = pairs.filter(r => Math.abs(r.gap) >= a && Math.abs(r.gap) < b), up = r => (r.gap < 0 ? 1 : 0); console.log(`projected ${a}-${b} ahead: won ${(100 * mean(q.map(r => Math.abs(up(r) - r.y)))).toFixed(0)}%, model ${(100 * mean(q.map(r => Math.abs(up(r) - r.now)))).toFixed(0)}% (n ${q.length})`); }

  // The same week, part played: points for games that are over, projections for the rest.
  const day = k => new Date(`${k.slice(0, 10)}T12:00Z`).getUTCDay(), early = k => ![0, 1, 2].includes(day(k));
  const stages = { 'before kickoff': () => false, 'before Sunday': early, 'after Sunday early games': k => early(k) || (day(k) === 0 && k.slice(11) < '15:00'), 'after Sunday late games': k => early(k) || (day(k) === 0 && k.slice(11) < '19:00'), 'before Monday': k => early(k) || day(k) === 0 };
  for (const [name, over] of Object.entries(stages)) { const R = [];
    for (const l of data) for (const T of Object.values(l.weeks)) { const o = T.map(t => ({ pts: t.starters.reduce((s, x) => s + x[2], 0), ...teamOutlook(t.starters.map(x => ({ value: x[1], actual: x[2], game_status: x[4] && over(x[4]) ? 'final' : null }))) }));
      for (let i = 0; i < o.length; i++) for (let j = i + 1; j < o.length; j++) if (o[i].left + o[j].left) { const p = winChance(o[i], o[j]), y = o[i].pts > o[j].pts ? 1 : o[i].pts < o[j].pts ? 0 : 0.5; R.push(p < 0.5 ? { now: 1 - p, y: 1 - y } : { now: p, y }); } }
    console.log(name, score(R, 'now'), 'n', R.length, [[0.5, 0.6], [0.6, 0.7], [0.7, 0.8], [0.8, 0.9], [0.9, 2]].map(([a, b]) => { const q = R.filter(r => r.now >= a && r.now < b); return `said ${(100 * mean(q.map(r => r.now))).toFixed(0)}% won ${(100 * mean(q.map(r => r.y))).toFixed(0)}% (${q.length})`; }).join(', ')); }

  let seed = 7; const rnd = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const normal = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const top = (l, w, pf) => Object.keys(w).sort((a, b) => w[b] - w[a] || pf[b] - pf[a]).slice(0, l.spots), out = [];
  for (const l of data) { const last = Math.max(...Object.keys(l.weeks).map(Number)); if (last < l.start - 2) continue;
    const end = before(l, last + 1), pick = k => Object.fromEntries(Object.entries(end).map(([i, x]) => [i, x[k]])), real = new Set(top(l, pick('w'), pick('pf')));
    for (let w = 5; w <= last; w++) { const t = before(l, w), ids = Object.keys(t), level = mean(ids.flatMap(i => t[i].h)), now = Object.fromEntries(l.weeks[w].map(x => [x.rid, x.best])), mid = mean(ids.map(i => now[i])), res = Object.fromEntries(ids.map(i => [i, { y: +real.has(i), left: last - w + 1, coin: 0, old: 0, now: 0 }]));
      for (const k of ['coin', 'old', 'now']) for (let s = 0; s < 1500; s++) { const W = {}, P = {}, D = {}; for (const i of ids) { W[i] = t[i].w; P[i] = t[i].pf; D[i] = LATER.persist * normal(); }
        for (let v = w; v <= last; v++) { const sc = {}, by = {}; for (const i of ids) { const h = t[i].h, g = now[i] - mid; sc[i] = k === 'old' ? mean(h) + stdev(h) * normal() : level + TEAM_SD * normal() + (k === 'coin' ? 0 : v === w ? g : LATER.proj * g + LATER.history * (mean(h) - level) * h.length / (h.length + LATER.shrink) + D[i]); P[i] += sc[i]; }
          for (const x of l.weeks[v]) (by[x.mid] ||= []).push(x.rid); for (const g of Object.values(by)) if (g.length === 2) W[sc[g[0]] > sc[g[1]] ? g[0] : g[1]]++; }
        for (const i of top(l, W, P)) res[i][k] += 1 / 1500; }
      out.push(...Object.values(res)); } }
  for (const [name, f] of [['all', () => true], ['1-3 weeks left', r => r.left <= 3], ['4-6', r => r.left > 3 && r.left < 7], ['7+', r => r.left > 6]]) for (const k of ['coin', 'old', 'now']) console.log('playoff odds', name, k.padEnd(5), score(out.filter(f), k), 'n', out.filter(f).length);
}

if (process.argv[1]?.endsWith('oddstest.mjs')) {
  const [first, last, ...leagues] = process.argv.slice(2), cache = process.env.ODDS_CACHE;
  const data = cache && fs.existsSync(cache) ? JSON.parse(fs.readFileSync(cache, 'utf8')) : await loadTeams(+first, +last, leagues);
  if (cache) fs.writeFileSync(cache, JSON.stringify(data));
  report(data);
}
