// Do the context flags on player cards say anything the projection does not already include?
// For each flag: how far players beat (+) or missed (-) their projection when it applied, against
// startable players at the same position without it. Read-only: public GET requests only.
// Usage: node --no-warnings tools/flagtest.mjs 2025:18 2026:14
import { loadRows } from './backtest.mjs';
import { weeklyStats, extraFeeds, fetchText, fetchJson, espnWeek, parseCsv, normTeam } from '../src/sources.js';

const MIN = { QB: 10, RB: 6, WR: 6, TE: 6, K: 4, DEF: 3 };
const mean = a => a.reduce((t, x) => t + x, 0) / a.length;
const r2 = x => Math.round(x * 100) / 100;

/** Observed hourly wind, gusts and rain at kickoff for outdoor games (Open-Meteo archive), keyed season:week:team. */
async function weather(season, lastWeek) {
  const games = [], geo = {}, out = {};
  for (let w = 1; w <= lastWeek; w++) for (const g of await espnWeek(season, w)) if (g.indoor === false && g.venue?.city) games.push({ ...g, w });
  const byCity = {};
  for (const g of games) (byCity[`${g.venue.city}|${g.venue.state || ''}`] ||= []).push(g);
  for (const [city, list] of Object.entries(byCity)) {
    const [name, state] = city.split('|');
    if (!state) continue; // games abroad: skipped, the US geocoder would place them wrongly
    const hit = (await extraFeeds.geocode(name, state).catch(() => null))?.results?.[0];
    if (!hit) continue;
    geo[city] = hit;
    const days = list.map(g => g.kickoff.slice(0, 10)).sort();
    const h = (await fetchJson(`https://archive-api.open-meteo.com/v1/archive?latitude=${hit.latitude}&longitude=${hit.longitude}&start_date=${days[0]}&end_date=${days.at(-1)}&hourly=precipitation,wind_speed_10m,wind_gusts_10m&wind_speed_unit=mph&timezone=GMT`)).hourly;
    for (const g of list) {
      const i = h.time.indexOf(g.kickoff.slice(0, 13) + ':00');
      if (i < 0 || h.wind_speed_10m[i] == null) continue;
      const wx = { wind: h.wind_speed_10m[i], gust: h.wind_gusts_10m[i], rain: h.precipitation[i] + (h.precipitation[i + 1] || 0) + (h.precipitation[i + 2] || 0) };
      for (const t of [g.home, g.away]) out[`${season}:${g.w}:${t}`] = wx;
    }
  }
  return out;
}

/** Adds each flag's inputs to the projection rows, using only what was known before that week. */
async function enrich(rows, season, lastWeek) {
  const team = {}, snaps = {}, xfp = {}, line = {}, gsis = {};
  for (let w = 1; w <= lastWeek; w++) for (const r of await weeklyStats(season, w)) {
    const id = String(r.player_id), s = r.stats || {};
    team[`${w}:${id}`] = normTeam(r.team || r.player?.team);
    if (s.off_snp && s.tm_off_snp) (snaps[id] ||= []).push({ w, pct: s.off_snp / s.tm_off_snp });
  }
  for (const r of parseCsv(await extraFeeds.idMap())) if (r.gsis_id && r.sleeper_id) gsis[r.gsis_id] = r.sleeper_id;
  if (!process.env.SKIP_XFP) for (const r of parseCsv(await extraFeeds.expectedPoints(season))) if (gsis[r.player_id]) (xfp[gsis[r.player_id]] ||= []).push({ w: +r.week, x: +r.total_fantasy_points_exp || 0, f: +r.total_fantasy_points || 0 });
  for (const g of parseCsv(await fetchText('https://github.com/nflverse/nfldata/raw/master/data/games.csv'))) {
    if (+g.season !== season || g.game_type !== 'REG' || !g.total_line || !g.spread_line) continue;
    const h = normTeam(g.home_team), a = normTeam(g.away_team), t = +g.total_line, s = +g.spread_line; // spread_line > 0: home favoured
    line[`${g.week}:${h}`] = { own: (t + s) / 2, opp: (t - s) / 2 };
    line[`${g.week}:${a}`] = { own: (t - s) / 2, opp: (t + s) / 2 };
  }
  const wx = await weather(season, lastWeek);
  for (const r of rows) {
    r.team = r.pos === 'DEF' ? r.id : team[`${r.w}:${r.id}`];
    r.line = line[`${r.w}:${r.team}`] || null;
    r.wx = wx[`${season}:${r.w}:${r.team}`] || null;
    // Same windows as the app: last four games with snaps, last four completed weeks of expected points.
    const sn = (snaps[r.id] || []).filter(x => x.w < r.w && x.w >= r.w - 4).map(x => x.pct);
    r.snap = sn.length >= 3 ? mean(sn.slice(-2)) - mean(sn.slice(0, -2)) : null;
    const x = (xfp[r.id] || []).filter(y => y.w < r.w && y.w >= r.w - 4);
    r.xfp = x.length >= 3 ? { x: mean(x.map(y => y.x)), f: mean(x.map(y => y.f)) } : null;
  }
  return rows;
}

const SKILL = ['QB', 'RB', 'WR', 'TE'], AIR = ['QB', 'WR', 'TE'];
export const FLAGS = [
  ['High team total (26.5+)', [...SKILL, 'K'], r => r.line && r.line.own >= 26.5],
  ['Low team total (18 or less)', [...SKILL, 'K'], r => r.line && r.line.own <= 18],
  ['DEF: opponent total 18 or less', ['DEF'], r => r.line && r.line.opp <= 18],
  ['Wind 15+ or gusts 28+ (current rule)', [...AIR, 'K'], r => r.wx && (r.wx.wind >= 15 || r.wx.gust >= 28)],
  ['Sustained wind 15+', [...AIR, 'K'], r => r.wx && r.wx.wind >= 15],
  ['Gusts 28+ but wind under 15', [...AIR, 'K'], r => r.wx && r.wx.gust >= 28 && r.wx.wind < 15],
  ['Rain or snow (1+ mm in 3 h)', [...AIR, 'K'], r => r.wx && r.wx.rain >= 1],
  ['Snap share up 15+ points', SKILL, r => r.snap != null && r.snap >= 0.15],
  ['Snap share down 20+ points', SKILL, r => r.snap != null && r.snap <= -0.2],
  ['Unlucky (3+ below expected)', SKILL, r => r.xfp && r.xfp.f - r.xfp.x <= -3 && r.xfp.x >= 8],
  ['Running hot (4+ above expected)', SKILL, r => r.xfp && r.xfp.f - r.xfp.x >= 4],
];

/** Average (actual - projection) with the flag minus the same position's average without it; error clustered by team-game. */
export function flagEffect(rows, positions, test) {
  const set = rows.filter(r => positions.includes(r.pos) && r.proj >= MIN[r.pos]);
  const on = [], base = {};
  for (const r of set) { if (test(r)) on.push(r); else (base[r.pos] ||= []).push(r.actual - r.proj); }
  if (on.length < 2) return { n: on.length };
  const diff = r => r.actual - r.proj - mean(base[r.pos]);
  const effect = mean(on.map(diff)), groups = {};
  for (const r of on) { const k = `${r.season}:${r.w}:${r.team}`; groups[k] = (groups[k] || 0) + diff(r) - effect; }
  const se = Math.sqrt(Object.values(groups).reduce((t, x) => t + x * x, 0)) / on.length;
  return { n: on.length, effect: r2(effect), lo: r2(effect - 1.96 * se), hi: r2(effect + 1.96 * se) };
}

/**
 * Would correcting projections for line and weather have helped? Effects are fitted on one season and scored on another:
 * typical miss, and how often the higher of two same-position players within 3 projected points really scored more.
 */
export function adjustTest(fit, score) {
  const rules = FLAGS.filter(([name]) => /team total|opponent total|current rule|Rain/.test(name)).map(([name, pos, test]) => ({ name, pos, test, effect: flagEffect(fit, pos, test).effect }));
  const set = score.filter(r => r.proj >= MIN[r.pos]).map(r => ({ ...r, adj: r.proj + rules.reduce((t, x) => t + (x.pos.includes(r.pos) && x.test(r) ? x.effect : 0), 0) }));
  const rmse = k => r2(Math.sqrt(mean(set.map(r => (r.actual - r[k]) ** 2))));
  const weeks = {}, hit = { proj: 0, adj: 0, n: 0, flips: 0, flipWins: 0 };
  for (const r of set) (weeks[`${r.w}:${r.pos}`] ||= []).push(r);
  for (const l of Object.values(weeks)) for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length; j++) {
    const a = l[i], b = l[j];
    if (Math.abs(a.proj - b.proj) > 3 || a.proj === b.proj || a.actual === b.actual) continue;
    const right = k => ((a[k] > b[k]) === (a.actual > b.actual) ? 1 : 0);
    hit.n++; hit.proj += right('proj'); hit.adj += right('adj');
    if (right('proj') !== right('adj')) { hit.flips++; hit.flipWins += right('adj'); }
  }
  const pct = x => Math.round(1000 * x / hit.n) / 10;
  return { rmse: { proj: rmse('proj'), adj: rmse('adj') }, close_calls: { proj: pct(hit.proj), adj: pct(hit.adj), n: hit.n }, changed_calls: { n: hit.flips, right_pct: Math.round(1000 * hit.flipWins / hit.flips) / 10 } };
}

if (process.argv[1]?.endsWith('flagtest.mjs')) {
  const rows = [];
  for (const [s, w] of process.argv.slice(2).map(a => a.split(':').map(Number))) rows.push(...await enrich(await loadRows(s, w), s, w));
  const startable = rows.filter(r => r.proj >= MIN[r.pos]);
  console.log('startable player-weeks', startable.length, '| with line', startable.filter(r => r.line).length, '| outdoor weather', startable.filter(r => r.wx).length, '| snap trend', startable.filter(r => r.snap != null).length, '| expected pts', startable.filter(r => r.xfp).length);
  const show = e => (e.effect == null ? `n${e.n}` : `${e.effect > 0 ? '+' : ''}${e.effect} [${e.lo}, ${e.hi}] n${e.n}`);
  for (const [name, pos, test] of FLAGS) {
    console.log(`\n${name}: all ${show(flagEffect(rows, pos, test))}`);
    for (const s of new Set(rows.map(r => r.season))) console.log(`   ${s}: ${show(flagEffect(rows.filter(r => r.season === s), pos, test))}`);
    if (pos.length > 1) console.log('   ' + pos.map(p => `${p} ${show(flagEffect(rows, [p], test))}`).join(' | '));
  }
  const seasons = [...new Set(rows.map(r => r.season))], of = s => rows.filter(r => r.season === s);
  if (seasons.length === 2) for (const [a, b] of [seasons, [...seasons].reverse()]) console.log(`\nadjusting projections, fitted on ${a}, scored on ${b}:`, JSON.stringify(adjustTest(of(a), of(b))));
}
