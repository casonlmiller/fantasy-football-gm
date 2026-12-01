// "Zero or worse" starters: every time a starting-lineup slot scored 0 or fewer points in a
// finalized week, for one league and any of its past seasons (followed via previous_league_id).
// Data: Sleeper matchups (official, `starters` + `starters_points`), so the points are exactly
// what Sleeper credited, in that league's scoring.
import { sleeper, pool, SOURCES } from './sources.js';
import { kvGet, kvPut, blobGet } from './store.js';
import { nowIso } from './time.js';

const NON_STARTER = new Set(['BN', 'IR', 'TAXI']);
const MAX_WEEK = 18;
const RECHECK_MS = 6 * 3600e3; // re-read a not-yet-settled week at most every 6 h (stat corrections)
const CHAIN_TTL_MS = 24 * 3600e3;

/** Seasons of this league, newest first: [{ season, league_id, name, status }]. Cached a day. */
export async function leagueSeasons(env, leagueId) {
  const key = `zs_chain:${leagueId}`;
  const cached = await kvGet(env, key);
  if (cached && Date.now() - Date.parse(cached.at) < CHAIN_TTL_MS) return cached.seasons;
  const seasons = [];
  const seen = new Set();
  let id = String(leagueId);
  while (id && id !== '0' && !seen.has(id) && seasons.length < 15) {
    seen.add(id);
    const l = await sleeper.league(id);
    if (!l) break;
    seasons.push({ season: String(l.season), league_id: String(l.league_id), name: l.name, status: l.status });
    id = l.previous_league_id ? String(l.previous_league_id) : null;
  }
  await kvPut(env, key, { at: nowIso(), seasons });
  return seasons;
}

/**
 * Bring the cached per-week data for one season's league up to date and return it.
 * Cache `zs:<league_id>`: league meta, team names, and per week the ≤0 starters plus a count of
 * all starts. Weeks of a completed season never change; the current season's latest week is
 * re-read until a later week has been scored (Sleeper applies stat corrections in between).
 */
export async function seasonData(env, seasonLeagueId, { currentWeek = null, isCurrentSeason = false } = {}) {
  const key = `zs:${seasonLeagueId}`;
  const cache = (await kvGet(env, key)) || { weeks: {} };
  const complete = cache.status === 'complete';
  const now = Date.now();
  if (complete && cache.teams && cache.through != null) return cache;

  const [league, users, rosters] = await Promise.all([sleeper.league(seasonLeagueId), sleeper.users(seasonLeagueId), sleeper.rosters(seasonLeagueId)]);
  const userById = Object.fromEntries((users || []).map(u => [u.user_id, u]));
  const teams = {};
  for (const r of rosters || []) {
    const u = userById[r.owner_id];
    teams[r.roster_id] = { team: u?.metadata?.team_name || u?.display_name || `Team ${r.roster_id}`, manager: u?.display_name || 'Unclaimed', owner_id: r.owner_id || null, co_owners: r.co_owners || [] };
  }
  const slots = (league.roster_positions || []).filter(p => !NON_STARTER.has(p));
  const start = Math.max(1, +league.settings?.start_week || 1);
  // Last finalized week: Sleeper's last_scored_leg; for the live season never the week in progress.
  let through = Number.isFinite(+league.settings?.last_scored_leg) ? +league.settings.last_scored_leg : (currentWeek ? currentWeek - 1 : 0);
  if (isCurrentSeason && league.status !== 'complete' && currentWeek) through = Math.min(through, currentWeek - 1);
  through = Math.min(through, MAX_WEEK);
  const nowComplete = league.status === 'complete';

  const todo = [];
  for (let w = start; w <= through; w++) {
    const c = cache.weeks[w];
    if (!c || (!c.settled && now - Date.parse(c.at) > RECHECK_MS)) todo.push(w);
  }
  const errors = [];
  await pool(todo, 4, async w => {
    try {
      const m = await sleeper.matchups(seasonLeagueId, w);
      const rows = [];
      let starts = 0;
      // A team with no game that week (playoff bye, eliminated) has matchup_id null: its lineup
      // did not count, so skip it. Leagues without head-to-head games have no ids at all.
      const h2h = (m || []).some(x => x.matchup_id != null);
      for (const x of m || []) {
        if (h2h && x.matchup_id == null) continue;
        const st = x.starters || [], sp = x.starters_points || [];
        for (let i = 0; i < st.length; i++) {
          const pts = sp[i];
          if (pts == null) continue; // no score recorded for this slot
          starts++;
          if (+pts <= 0) rows.push({ roster_id: x.roster_id, matchup_id: x.matchup_id ?? null, slot: slots[i] || null, player_id: st[i] && st[i] !== '0' ? String(st[i]) : null, points: Math.round(+pts * 100) / 100 });
        }
      }
      // A week where nobody has a starter score yet (season over early, or not played) is skipped.
      cache.weeks[w] = { at: nowIso(), settled: nowComplete || w < through, starts, rows };
    } catch (e) { errors.push(`week ${w}: ${e.message}`); }
  });
  Object.assign(cache, {
    league_id: String(seasonLeagueId), season: String(league.season), name: league.name, status: league.status,
    playoff_week_start: +league.settings?.playoff_week_start || null, start, through, teams, slots,
    // Only mark a finished season as final once every week loaded without error.
    ...(nowComplete && errors.length ? { status: 'in_season' } : {}),
    updated_at: nowIso(),
  });
  await kvPut(env, key, cache);
  return { ...cache, errors };
}

function playerInfo(players, pid) {
  if (!pid) return { player: 'Empty slot', pos: null, nfl_team: null };
  const p = players[pid];
  if (p) return { player: p.n || pid, pos: p.p || null, nfl_team: p.t || null };
  if (/^[A-Z]{2,3}$/.test(pid)) return { player: `${pid} D/ST`, pos: 'DEF', nfl_team: pid };
  return { player: `Player ${pid}`, pos: null, nfl_team: null };
}

/**
 * Report for one league: `season` is a season string, or 'all' for every season Sleeper links.
 * meId marks "my" team (owner or co-owner of the roster in that season).
 */
export async function zeroStarters(env, leagueId, { season = null, meId = null, currentSeason = null, currentWeek = null } = {}) {
  const seasons = await leagueSeasons(env, leagueId);
  if (!seasons.length) throw new Error('League not found on Sleeper.');
  const wanted = season === 'all' ? seasons : [seasons.find(s => s.season === String(season)) || seasons[0]];
  if (season && season !== 'all' && !seasons.some(s => s.season === String(season))) throw new Error(`No ${season} season is linked to this league. Available: ${seasons.map(s => s.season).join(', ')}`);
  const players = await blobGet(env, 'players', {});

  const rows = [], perSeason = [], errors = [];
  let starts = 0;
  for (const s of wanted) {
    const d = await seasonData(env, s.league_id, { currentWeek, isCurrentSeason: s.season === String(currentSeason) });
    if (d.errors?.length) errors.push(...d.errors.map(e => `${s.season} ${e}`));
    const weeks = Object.keys(d.weeks).map(Number).filter(w => w <= d.through).sort((a, b) => a - b);
    let seasonStarts = 0;
    for (const w of weeks) {
      const wk = d.weeks[w];
      seasonStarts += wk.starts || 0;
      for (const r of wk.rows) {
        const t = d.teams[r.roster_id] || { team: `Team ${r.roster_id}`, manager: '—' };
        rows.push({
          season: d.season, week: w, phase: d.playoff_week_start && w >= d.playoff_week_start ? 'playoffs' : 'regular',
          roster_id: r.roster_id, team: t.team, manager: t.manager, owner_id: t.owner_id || null,
          is_me: !!meId && (t.owner_id === meId || (t.co_owners || []).includes(meId)),
          slot: r.slot, player_id: r.player_id, ...playerInfo(players, r.player_id), points: r.points, empty: !r.player_id,
        });
      }
    }
    starts += seasonStarts;
    perSeason.push({ season: d.season, league_id: d.league_id, name: d.name, status: d.status, weeks: weeks.length, through_week: d.through, starts: seasonStarts, fetched_at: d.updated_at });
  }
  rows.sort((a, b) => b.season.localeCompare(a.season) || a.week - b.week || a.points - b.points || a.team.localeCompare(b.team));

  // Aggregate per manager (owner id, so renamed teams stay together across seasons).
  const by = new Map();
  for (const r of rows) {
    const k = r.owner_id || `${r.season}:${r.roster_id}`;
    const a = by.get(k) || { team: r.team, manager: r.manager, is_me: false, count: 0, zeros: 0, negatives: 0, empty: 0, total: 0, worst: null };
    if (r.season >= (a._season || '')) { a.team = r.team; a.manager = r.manager; a._season = r.season; }
    a.is_me ||= r.is_me; a.count++;
    if (r.empty) a.empty++; else if (r.points < 0) a.negatives++; else a.zeros++;
    a.total = Math.round((a.total + r.points) * 100) / 100;
    if (!a.worst || r.points < a.worst.points) a.worst = { player: r.player, points: r.points, week: r.week, season: r.season };
    by.set(k, a);
  }
  const by_team = [...by.values()].map(({ _season, ...a }) => a).sort((a, b) => b.count - a.count || a.total - b.total || a.team.localeCompare(b.team));
  const byPlayer = new Map();
  for (const r of rows) if (r.player_id) {
    const a = byPlayer.get(r.player_id) || { player_id: r.player_id, player: r.player, pos: r.pos, count: 0, total: 0 };
    a.count++; a.total = Math.round((a.total + r.points) * 100) / 100; byPlayer.set(r.player_id, a);
  }
  const by_player = [...byPlayer.values()].filter(p => p.count > 1).sort((a, b) => b.count - a.count || a.total - b.total).slice(0, 15);

  return {
    league_id: String(leagueId), season: season === 'all' ? 'all' : wanted[0].season,
    seasons: seasons.map(s => ({ season: s.season, league_id: s.league_id, name: s.name, status: s.status })),
    per_season: perSeason, starts, rows, by_team, by_player,
    totals: { count: rows.length, zeros: rows.filter(r => !r.empty && r.points === 0).length, negatives: rows.filter(r => r.points < 0).length, empty: rows.filter(r => r.empty).length, points: Math.round(rows.reduce((t, r) => t + r.points, 0) * 100) / 100 },
    errors,
    note: 'Every starting-lineup slot that Sleeper scored at 0 or below in a finalized week, all teams. Points are Sleeper\'s own per-starter points in this league\'s scoring (stat corrections included). Empty slots count as 0. A week appears once Sleeper finalizes it, usually Tuesday or Wednesday.',
    sources: [SOURCES.sleeper], generated_at: nowIso(),
  };
}
