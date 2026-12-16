// Extra free data sources joined to Sleeper players: game weather, ESPN news,
// official injury/practice reports, expected fantasy points and trade-market values.
// Each sync stores a compact map keyed by Sleeper player id (or team / league format)
// and keeps the last good copy when a source fails.
import { extraFeeds, parseCsv } from './sources.js';
import { kvGet, kvPut, kvMeta, blobGet, blobPut, snapshotGet, allActiveLeagues } from './store.js';
import { minutesSince, nowIso } from './time.js';
import { parseEspnProjections } from './projections.js';

const STATES = { AL: 'Alabama', AZ: 'Arizona', CA: 'California', CO: 'Colorado', FL: 'Florida', GA: 'Georgia', IL: 'Illinois', IN: 'Indiana', LA: 'Louisiana', MA: 'Massachusetts', MD: 'Maryland', MI: 'Michigan', MN: 'Minnesota', MO: 'Missouri', NC: 'North Carolina', NJ: 'New Jersey', NV: 'Nevada', NY: 'New York', OH: 'Ohio', PA: 'Pennsylvania', TN: 'Tennessee', TX: 'Texas', WA: 'Washington', WI: 'Wisconsin', DC: 'District of Columbia' };
const fresh = async (env, k, minutes) => { const m = await kvMeta(env, k); return m && minutesSince(m.updated_at) < minutes; };

// ---------- Weather at outdoor stadiums (Open-Meteo, keyed by team) ----------
async function venueCoords(env, venue) {
  if (!venue?.city) return null;
  const key = `geo:${venue.city},${venue.state || ''}`;
  const cached = await kvGet(env, key);
  if (cached) return cached;
  const r = await extraFeeds.geocode(venue.city, venue.state);
  const want = STATES[venue.state] || venue.state;
  const hit = (r?.results || []).find(x => !want || x.admin1 === want) || r?.results?.[0];
  if (!hit) return null;
  const c = { lat: hit.latitude, lon: hit.longitude };
  await kvPut(env, key, c);
  return c;
}

/** Forecast at kickoff for upcoming outdoor games (within 7 days). Returns { [team]: wx }. */
export async function syncWeather(env, sc, games) {
  const key = `wx:${sc.season}:${sc.week}`;
  if (await fresh(env, key, 170)) return { skipped: 'fresh' };
  const now = Date.now();
  const outdoor = (games || []).filter(g => g.indoor === false && g.state === 'pre' && Date.parse(g.kickoff) - now < 7 * 86400e3);
  const located = [];
  for (const g of outdoor) { const c = await venueCoords(env, g.venue); if (c) located.push({ g, c }); }
  const out = {};
  if (located.length) {
    const res = await extraFeeds.forecast(located.map(x => x.c.lat), located.map(x => x.c.lon));
    const list = Array.isArray(res) ? res : [res];
    located.forEach(({ g }, i) => {
      const h = list[i]?.hourly; if (!h) return;
      const kick = new Date(g.kickoff); kick.setUTCMinutes(0, 0, 0);
      const idx = h.time.indexOf(kick.toISOString().slice(0, 13) + ':00');
      if (idx < 0) return;
      const wx = { wind: Math.round(h.wind_speed_10m[idx]), gust: Math.round(Math.max(h.wind_gusts_10m[idx], h.wind_speed_10m[idx])) /* the forecast can list gusts below the wind */, precip: h.precipitation_probability[idx], temp: Math.round(h.temperature_2m[idx]), at: g.kickoff };
      out[g.home] = wx; out[g.away] = wx;
    });
  }
  await kvPut(env, key, out);
  return { outdoor_games: outdoor.length, forecasts: Object.keys(out).length / 2 };
}

// ---------- ESPN news headlines (keyed by Sleeper id via the players' ESPN ids) ----------
export async function syncNews(env) {
  if (await fresh(env, 'news', 55)) return { skipped: 'fresh' };
  const data = await extraFeeds.news();
  const players = await blobGet(env, 'players', {});
  const byEspn = {};
  for (const [pid, p] of Object.entries(players || {})) if (p.e) byEspn[String(p.e)] = pid;
  const prev = (await blobGet(env, 'news', {})) || {};
  const cutoff = Date.now() - 7 * 86400e3;
  const out = {};
  for (const [pid, items] of Object.entries(prev)) { const keep = items.filter(n => Date.parse(n.published) > cutoff); if (keep.length) out[pid] = keep; }
  let tagged = 0;
  for (const a of data?.articles || []) {
    const item = { headline: String(a.headline || '').slice(0, 160), description: String(a.description || '').slice(0, 280), published: a.published || nowIso(), link: a.links?.web?.href || null };
    const text = `${a.headline || ''} ${a.description || ''}`.toLowerCase();
    for (const c of (a.categories || []).filter(x => x.type === 'athlete' && x.athleteId)) {
      const pid = byEspn[String(c.athleteId)]; if (!pid) continue;
      // Roundup stories tag dozens of players; keep a story only if it names this player.
      const last = String(players[pid]?.n || c.description || '').split(' ').filter(Boolean).pop()?.toLowerCase();
      if (!last || !text.includes(last)) continue;
      const list = (out[pid] ||= []);
      if (!list.some(n => n.headline === item.headline)) { list.push(item); tagged++; }
      list.sort((x, y) => Date.parse(y.published) - Date.parse(x.published)); list.splice(3);
    }
  }
  await blobPut(env, 'news', out);
  return { articles: (data?.articles || []).length, linked: tagged };
}

// ---------- Player ID maps (gsis and ESPN -> Sleeper), daily ----------
async function idMaps(env) {
  const cached = await blobGet(env, 'idmaps', null);
  if (cached && await fresh(env, 'idmaps', 23 * 60)) return cached;
  try {
    const rows = parseCsv(await extraFeeds.idMap());
    const maps = { gsis: {}, espn: {} };
    for (const r of rows) if (r.sleeper_id) { if (r.gsis_id) maps.gsis[r.gsis_id] = r.sleeper_id; if (r.espn_id) maps.espn[r.espn_id] = r.sleeper_id; }
    if (Object.keys(maps.gsis).length < 500) throw new Error('ID map looked incomplete');
    await blobPut(env, 'idmaps', maps);
    return maps;
  } catch (e) { if (cached) return cached; throw e; }
}

// ---------- ESPN weekly projections (second source, blended with Sleeper's) ----------
export async function syncEspnProjections(env, sc) {
  if (!sc.week || sc.mode !== 'regular') return { skipped: 'regular season only' };
  const key = `proj_espn:${sc.season}:${sc.week}`;
  if (await fresh(env, key, 55)) return { skipped: 'fresh' };
  const maps = await idMaps(env).catch(() => null); // without the map, names still match most players
  const { out, unmatched } = parseEspnProjections(await extraFeeds.espnProjections(sc.season, sc.week), sc.week, await blobGet(env, 'players', {}), maps?.espn);
  if (Object.keys(out).length < 100) throw new Error(`ESPN returned too few projections (${Object.keys(out).length}); kept the previous copy.`);
  await blobPut(env, key, out);
  return { projections: Object.keys(out).length, unmatched };
}

// ---------- Official injury / practice reports (nflverse), every 3 h ----------
export async function syncPractice(env, sc) {
  if (!sc.week) return { skipped: 'no active week' };
  const key = `practice:${sc.season}:${sc.week}`;
  if (await fresh(env, key, 170)) return { skipped: 'fresh' };
  const map = (await idMaps(env)).gsis;
  const rows = parseCsv(await extraFeeds.injuries(sc.season)).filter(r => +r.week === sc.week && r.season_type === 'REG');
  const out = {};
  for (const r of rows) {
    const pid = map[r.gsis_id]; if (!pid) continue;
    out[pid] = { status: r.report_status || null, practice: r.practice_status || null, injury: r.report_primary_injury || r.practice_primary_injury || null };
  }
  await kvPut(env, key, out);
  return { reports: rows.length, linked: Object.keys(out).length };
}

// ---------- Expected fantasy points (ffopportunity), daily ----------
export async function syncExpected(env, sc) {
  if (!sc.week || sc.week <= 1) return { skipped: 'no completed weeks' };
  const key = `xfp:${sc.season}`;
  if (await fresh(env, key, 20 * 60)) return { skipped: 'fresh' };
  const map = (await idMaps(env)).gsis;
  const rows = parseCsv(await extraFeeds.expectedPoints(sc.season));
  const last = sc.week - 1, from = Math.max(1, last - 3); // last four completed weeks
  const acc = {};
  for (const r of rows) {
    const w = +r.week; if (w < from || w > last) continue;
    const pid = map[r.player_id]; if (!pid) continue;
    const a = (acc[pid] ||= { xfp: 0, fp: 0, weeks: 0 });
    a.xfp += +r.total_fantasy_points_exp || 0; a.fp += +r.total_fantasy_points || 0; a.weeks++;
  }
  const out = {};
  for (const [pid, a] of Object.entries(acc)) out[pid] = { xfp: Math.round(a.xfp / a.weeks * 10) / 10, fp: Math.round(a.fp / a.weeks * 10) / 10, weeks: a.weeks, through: last };
  await blobPut(env, key, out);
  return { players: Object.keys(out).length, weeks: `${from}-${last}` };
}

// ---------- Trade-market values (FantasyCalc), daily per league format ----------
export function marketFormat(league) {
  const pos = league?.roster_positions || [], s = league?.scoring_settings || {};
  const qbs = pos.includes('SUPER_FLEX') || pos.filter(p => p === 'QB').length >= 2 ? 2 : 1;
  const ppr = s.rec >= 0.75 ? 1 : s.rec >= 0.25 ? 0.5 : 0;
  const teams = Math.min(16, Math.max(8, league?.total_rosters || 12));
  const dynasty = league?.settings?.type === 2 || league?.settings?.type === 1;
  return { dynasty, qbs, teams, ppr, key: `${dynasty ? 'd' : 'r'}-${qbs}qb-${teams}t-${ppr}ppr` };
}

export async function syncMarket(env) {
  const formats = {};
  for (const l of await allActiveLeagues(env)) { const snap = await snapshotGet(env, l.league_id, 'league'); if (snap?.data) { const f = marketFormat(snap.data); formats[f.key] = f; } }
  let synced = 0;
  for (const f of Object.values(formats)) {
    const key = `fc:${f.key}`;
    if (await fresh(env, key, 20 * 60)) continue;
    const rows = await extraFeeds.fantasyCalc(f);
    const out = {};
    for (const r of rows || []) if (r.player?.sleeperId) out[String(r.player.sleeperId)] = { v: r.value, rank: r.overallRank, pos_rank: r.positionRank, trend: r.trend30Day ?? null };
    if (Object.keys(out).length < 50) throw new Error(`FantasyCalc returned too few values for ${f.key}; kept the previous copy.`);
    await kvPut(env, key, out);
    synced++;
  }
  return { formats: Object.keys(formats).length, synced };
}
