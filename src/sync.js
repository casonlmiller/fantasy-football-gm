// Data collection: Sleeper + supporting feeds -> D1. Every step is isolated so a
// failing source is logged and skipped, and last-good data is never erased.
import { sleeper, weeklyProjections, weeklyStats, nflSchedule, espnWeek, normTeam, pool } from './sources.js';
import { kvGet, kvPut, kvMeta, blobGet, blobPut, snapshotPut, snapshotGet, activeLeagues, allActiveLeagues, logStart, logEnd, getSettings } from './store.js';
import { seasonContext } from './analysis.js';
import { fantasyPoints } from './scoring.js';
import { nowIso, minutesSince } from './time.js';
import { detectAll, injuryTransitions } from './alerts.js';
import { maybeSendBriefing } from './briefing.js';
import { syncWeather, syncNews, syncPractice, syncExpected, syncMarket, syncEspnProjections } from './extras.js';
import { withUser, ensureOwner, configuredUsers, usersFollowing, updateUserFields } from './users.js';

// Guard against one cron run fetching too much: beyond this many leagues the
// shared refresh rotates through them across ticks.
export const MAX_LEAGUES_PER_TICK = 40;
const EXTRA_STEPS = new Set(['espn_projections', 'coming_weeks', 'weather', 'news', 'practice_reports', 'expected_points', 'market_values']);

const FANTASY_POS = new Set(['QB', 'RB', 'WR', 'TE', 'K', 'DEF']);
const IDP_POS = new Set(['DL', 'LB', 'DB', 'DE', 'DT', 'CB', 'S']);
const USAGE_KEYS = ['rec_tgt', 'rush_att', 'pass_att', 'off_snp', 'tm_off_snp', 'gp', 'gs', 'pts_allow', 'yds_allow', 'rec', 'pass_yd', 'rush_yd', 'rec_yd'];

export async function syncState(env) {
  const state = await sleeper.state();
  await kvPut(env, 'nfl_state', state);
  return state;
}

export async function discover(env, username) {
  const state = await syncState(env);
  const sc = seasonContext(state);
  const user = await sleeper.user(username.trim());
  if (!user || !user.user_id) throw new Error(`Sleeper user "${username}" was not found. Check the spelling of your Sleeper username.`);
  if (!env.USER) throw new Error('No user attached to this request.');
  const sleeperUser = { user_id: user.user_id, username: user.username, display_name: user.display_name, avatar: user.avatar };
  await updateUserFields(env, env.USER.id, { sleeper_user: sleeperUser });
  env.USER.sleeper_user = sleeperUser;
  const leagues = (await sleeper.leagues(user.user_id, sc.season)) || [];
  const ts = nowIso();
  // Replace only this person's league list; other people's follows are untouched.
  const stmts = [env.DB.prepare('UPDATE user_leagues SET active = 0 WHERE user_id = ?').bind(env.USER.id)];
  for (const l of leagues) {
    stmts.push(env.DB.prepare('INSERT INTO leagues (league_id, season, name, active, updated_at) VALUES (?, ?, ?, 1, ?) ON CONFLICT(league_id) DO UPDATE SET season = excluded.season, name = excluded.name, active = 1, updated_at = excluded.updated_at')
      .bind(l.league_id, String(l.season), l.name, ts));
    stmts.push(env.DB.prepare('INSERT INTO user_leagues (user_id, league_id, active) VALUES (?, ?, 1) ON CONFLICT(user_id, league_id) DO UPDATE SET active = 1')
      .bind(env.USER.id, l.league_id));
  }
  await env.DB.batch(stmts);
  return { user: { user_id: user.user_id, username: user.username, display_name: user.display_name }, season: sc.season, leagues: leagues.map(l => ({ league_id: l.league_id, name: l.name, status: l.status, total_rosters: l.total_rosters })) };
}

function trimPlayer(p) {
  return {
    n: p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' '), p: p.position, fp: p.fantasy_positions || (p.position ? [p.position] : []),
    t: normTeam(p.team), st: p.status || null, inj: p.injury_status || null, ib: p.injury_body_part || null, in: p.injury_notes || null,
    age: p.age ?? null, exp: p.years_exp ?? null, dc: p.depth_chart_order ?? null, r: p.search_rank ?? null, e: p.espn_id ?? null, nu: p.news_updated ?? null,
  };
}

/** Sleeper asks callers to fetch /players/nfl at most once a day. */
export async function syncPlayers(env, { force = false, includeIdp = false } = {}) {
  const meta = await kvMeta(env, 'players');
  if (!force && meta && minutesSince(meta.updated_at) < 23 * 60) return { skipped: 'fresh' };
  const all = await sleeper.allPlayers();
  const out = {};
  for (const [pid, p] of Object.entries(all || {})) {
    const fp = p.fantasy_positions || [p.position];
    const relevant = fp.some(x => FANTASY_POS.has(x) || (includeIdp && IDP_POS.has(x)));
    if (!relevant) continue;
    if (!p.active && !p.team && p.position !== 'DEF') continue;
    out[pid] = trimPlayer(p);
  }
  if (Object.keys(out).length < 500) throw new Error(`Player database looked incomplete (${Object.keys(out).length} players); kept the previous copy.`);
  await blobPut(env, 'players', out);
  return { players: Object.keys(out).length };
}

function trimStats(stats, keep) {
  const out = {};
  for (const [k, v] of Object.entries(stats || {})) if (typeof v === 'number' && v !== 0 && keep.has(k)) out[k] = v;
  return out;
}

async function scoringKeys(env) {
  const keys = new Set(USAGE_KEYS);
  for (const l of await allActiveLeagues(env)) {
    const snap = await snapshotGet(env, l.league_id, 'league');
    for (const k of Object.keys(snap?.data?.scoring_settings || {})) keys.add(k);
  }
  if (keys.size <= USAGE_KEYS.length) for (const k of ['pass_yd', 'pass_td', 'pass_int', 'rush_yd', 'rush_td', 'rec', 'rec_yd', 'rec_td', 'fum_lost', 'pass_2pt', 'rush_2pt', 'rec_2pt', 'fgm', 'xpm']) keys.add(k);
  return keys;
}

async function usesIdp(env) {
  for (const l of await allActiveLeagues(env)) {
    const snap = await snapshotGet(env, l.league_id, 'league');
    if ((snap?.data?.roster_positions || []).some(p => ['DL', 'LB', 'DB', 'IDP_FLEX'].includes(p))) return true;
  }
  return false;
}

/** The next two weeks' projections, twice a day, for the look-ahead. */
export async function syncAhead(env, sc) {
  if (!sc.week || sc.mode !== 'regular') return { skipped: 'regular season only' };
  const out = {};
  for (const week of [sc.week + 1, sc.week + 2]) {
    if (week > 18) continue;
    const meta = await kvMeta(env, `proj:${sc.season}:${week}`);
    if (meta && minutesSince(meta.updated_at) < 11 * 60) continue;
    out[week] = (await syncProjections(env, { ...sc, week })).projections;
    await syncEspnProjections(env, { ...sc, week }).catch(e => { out[`espn_${week}`] = String(e.message || e); }); // one source is enough here
  }
  return Object.keys(out).length ? out : { skipped: 'fresh' };
}

export async function syncProjections(env, sc) {
  if (!sc.week) return { skipped: 'no active week' };
  const keep = await scoringKeys(env);
  const seasonType = sc.mode === 'postseason' ? 'post' : 'regular';
  const rows = await weeklyProjections(sc.season, sc.week, seasonType, await usesIdp(env));
  const out = {};
  for (const r of rows) {
    const pid = String(r.player_id);
    const s = trimStats(r.stats, keep);
    const pl = r.player || {};
    // Stub rows (no scoring stats) still carry the freshest injury status, so keep them without `s`.
    if (!Object.keys(s).length && !r.player) continue;
    out[pid] = { s: Object.keys(s).length ? s : null, inj: pl.injury_status ?? null, t: normTeam(r.team || pl.team), opp: normTeam(r.opponent) || null,
      n: [pl.first_name, pl.last_name].filter(Boolean).join(' ') || undefined, pos: pl.position || undefined };
  }
  if (!Object.keys(out).length) throw new Error('Projection feed returned no rows; kept previous projections.');
  await blobPut(env, `proj:${sc.season}:${sc.week}`, out);
  return { projections: Object.keys(out).length };
}

export async function syncGames(env, sc) {
  if (!sc.week) return { skipped: 'no active week' };
  const games = await espnWeek(sc.season, sc.week, sc.mode === 'postseason' ? 3 : 2);
  if (!games.length) throw new Error('ESPN scoreboard returned no games; kept previous kickoff data.');
  // ESPN drops a game's line once it is over; keep the last one we saw.
  const prev = Object.fromEntries(((await kvGet(env, `games:${sc.season}:${sc.week}`, [])) || []).map(g => [g.id, g]));
  for (const g of games) if (!g.odds && prev[g.id]?.odds) g.odds = prev[g.id].odds;
  await kvPut(env, `games:${sc.season}:${sc.week}`, games);
  return { games: games.length, lines: games.filter(g => g.odds).length };
}

export async function syncSchedule(env, sc) {
  const meta = await kvMeta(env, `schedule:${sc.season}`);
  if (meta && minutesSince(meta.updated_at) < 20 * 60) return { skipped: 'fresh' };
  const sched = await nflSchedule(sc.season, 'regular');
  if (sched.length < 100) throw new Error('Schedule feed looked incomplete; kept previous copy.');
  await kvPut(env, `schedule:${sc.season}`, sched);
  return { games: sched.length };
}

export async function syncTrending(env) {
  const meta = await kvMeta(env, 'trending_add');
  if (meta && minutesSince(meta.updated_at) < 55) return { skipped: 'fresh' };
  const t = await sleeper.trending('add', 24, 100);
  await kvPut(env, 'trending_add', t || []);
  return { trending: (t || []).length };
}

/** Weekly stats for completed weeks (each fetched once; the latest re-fetched daily for stat corrections). */
export async function syncStats(env, sc) {
  if (!sc.week || sc.week <= 1) return { changed: false };
  const keep = await scoringKeys(env);
  const idp = await usesIdp(env);
  const last = sc.mode === 'postseason' ? 18 : sc.week - 1;
  let changed = false; const fetched = [];
  const weeks = Array.from({ length: last }, (_, i) => i + 1);
  await pool(weeks, 3, async w => {
    const meta = await kvMeta(env, `stats:${sc.season}:${w}`);
    const stale = !meta || (w >= last - 1 && minutesSince(meta.updated_at) > 20 * 60);
    if (!stale) return;
    const rows = await weeklyStats(sc.season, w, 'regular', idp);
    const out = {};
    for (const r of rows) { const s = trimStats(r.stats, keep); if (Object.keys(s).length) out[String(r.player_id)] = s; }
    if (Object.keys(out).length < 50) return;
    await blobPut(env, `stats:${sc.season}:${w}`, out);
    changed = true; fetched.push(w);
  });
  return { changed, fetched };
}

/** Per-league weekly fantasy points (league scoring) + league-agnostic usage. */
export async function rebuildPoints(env, sc) {
  if (!sc.week) return { skipped: true };
  const last = sc.mode === 'postseason' ? 18 : sc.week - 1;
  const weeks = [];
  for (let w = 1; w <= last; w++) weeks.push(await blobGet(env, `stats:${sc.season}:${w}`, null));
  const players = await blobGet(env, 'players', {});
  const usage = {};
  weeks.forEach((wk, i) => {
    if (!wk || i < last - 4) return;
    for (const [pid, s] of Object.entries(wk)) {
      if (!s.off_snp && !s.rec_tgt && !s.rush_att && !s.pass_att) continue;
      (usage[pid] ||= []).push({ w: i + 1, tgt: s.rec_tgt ?? 0, ra: s.rush_att ?? 0, pa: s.pass_att ?? 0, snp: s.off_snp ?? null, tsnp: s.tm_off_snp ?? null, snp_pct: s.off_snp && s.tm_off_snp ? Math.round(1000 * s.off_snp / s.tm_off_snp) / 1000 : null });
    }
  });
  await blobPut(env, `usage:${sc.season}`, usage);
  for (const l of await allActiveLeagues(env)) {
    const snap = await snapshotGet(env, l.league_id, 'league');
    const scoring = snap?.data?.scoring_settings;
    if (!scoring) continue;
    const out = {};
    weeks.forEach((wk, i) => {
      if (!wk) return;
      for (const [pid, s] of Object.entries(wk)) {
        const pos = players[pid]?.p || (/^[A-Z]{2,3}$/.test(pid) ? 'DEF' : null);
        if (!pos) continue;
        const played = (s.gp ?? 0) > 0 || (s.off_snp ?? 0) > 0 || Object.keys(s).some(k => !USAGE_KEYS.includes(k));
        (out[pid] ||= new Array(last).fill(null))[i] = { p: fantasyPoints(s, scoring, pos, { actual: true }), g: played ? 1 : 0 };
      }
    });
    await blobPut(env, `pts:${l.league_id}`, out);
  }
  return { weeks: weeks.filter(Boolean).length };
}

/** One league: core snapshots every run; history and future schedule daily. */
export async function syncLeague(env, leagueId, sc, { daily = false } = {}) {
  const [league, rosters, users] = await Promise.all([sleeper.league(leagueId), sleeper.rosters(leagueId), sleeper.users(leagueId)]);
  const prev = {};
  prev.league = (await snapshotPut(env, leagueId, 'league', league)).previous;
  prev.rosters = (await snapshotPut(env, leagueId, 'rosters', rosters)).previous;
  prev.users = (await snapshotPut(env, leagueId, 'users', users)).previous;
  const optional = async (kind, fn) => { try { const d = await fn(); prev[kind] = (await snapshotPut(env, leagueId, kind, d)).previous; return true; } catch (e) { return `${kind}: ${e.message}`; } };
  const warnings = [];
  if (sc.week) {
    const r1 = await optional('matchups', () => sleeper.matchups(leagueId, sc.week));
    const r2 = await optional('tx', async () => {
      const lists = await Promise.all([sleeper.transactions(leagueId, sc.week), sc.week > 1 ? sleeper.transactions(leagueId, sc.week - 1) : []]);
      return lists.flat().sort((a, b) => (b.status_updated || b.created || 0) - (a.status_updated || a.created || 0)).slice(0, 80);
    });
    [r1, r2].forEach(r => { if (r !== true) warnings.push(r); });
  }
  const r3 = await optional('picks', () => sleeper.tradedPicks(leagueId));
  if (r3 !== true) warnings.push(r3);
  const playoffStart = league.settings?.playoff_week_start || 15;
  if (sc.week && sc.week >= playoffStart - 1) { const r = await optional('bracket', () => sleeper.winnersBracket(leagueId)); if (r !== true) warnings.push(r); }
  if (sc.week && sc.week >= playoffStart) { const r = await optional('lbracket', () => sleeper.losersBracket(leagueId)); if (r !== true) warnings.push(r); }

  if (sc.week && sc.mode === 'regular') {
    // Completed weeks' scores (immutable once final; latest re-fetched daily).
    const lastDone = sc.week - 1;
    const weeks = [];
    for (let w = Math.max(1, league.settings?.start_week || 1); w <= Math.min(lastDone, playoffStart - 1); w++) {
      const have = await env.DB.prepare('SELECT fetched_at FROM snapshots WHERE league_id = ? AND kind = ?').bind(leagueId, `mh:${w}`).first();
      if (!have || (daily && w === lastDone)) weeks.push(w);
    }
    await pool(weeks, 3, async w => {
      try {
        const m = await sleeper.matchups(leagueId, w);
        await snapshotPut(env, leagueId, `mh:${w}`, m.map(x => ({ roster_id: x.roster_id, matchup_id: x.matchup_id, points: x.points ?? 0, starters: x.starters || [], players_points: x.players_points || {} })));
      } catch (e) { warnings.push(`mh:${w}: ${e.message}`); }
    });
    // Remaining regular-season pairings for the playoff simulation.
    const have = await snapshotGet(env, leagueId, 'sched');
    if (daily || !have) {
      const sched = {};
      const fut = []; for (let w = sc.week; w < playoffStart; w++) fut.push(w);
      try {
        await pool(fut, 3, async w => {
          const m = await sleeper.matchups(leagueId, w);
          const by = {};
          for (const x of m) if (x.matchup_id != null) (by[x.matchup_id] ||= []).push(x.roster_id);
          sched[w] = Object.values(by).filter(p => p.length === 2);
        });
        await snapshotPut(env, leagueId, 'sched', sched);
      } catch (e) { warnings.push(`sched: ${e.message}`); }
    }
  }
  // Playoff weeks, for the report card only: kept apart from mh:, which feeds season averages and the odds.
  if (sc.week && ['regular', 'postseason'].includes(sc.mode)) {
    const lastDone = sc.mode === 'postseason' ? 18 : sc.week - 1;
    for (let w = playoffStart; w <= lastDone; w++) {
      const have = await env.DB.prepare('SELECT fetched_at FROM snapshots WHERE league_id = ? AND kind = ?').bind(leagueId, `pw:${w}`).first();
      if (have && !(daily && w === lastDone)) continue;
      const r = await optional(`pw:${w}`, async () => (await sleeper.matchups(leagueId, w)).filter(x => x.matchup_id != null).map(x => ({ roster_id: x.roster_id, matchup_id: x.matchup_id, points: x.points ?? 0, starters: x.starters || [], players_points: x.players_points || {} })));
      if (r !== true) warnings.push(r);
    }
  }
  await env.DB.prepare('UPDATE leagues SET name = ?, updated_at = ? WHERE league_id = ?').bind(league.name, nowIso(), leagueId).run();
  return { league_id: leagueId, name: league.name, prev, warnings };
}

export function isGameWindow(games, now = Date.now()) {
  return (games || []).some(g => {
    const k = Date.parse(g.kickoff);
    return Number.isFinite(k) && now >= k - 3 * 3600e3 && now <= k + 4 * 3600e3;
  });
}

/**
 * Full or partial refresh. `what` selects steps; missing steps reuse stored data.
 * Returns a summary; never throws for a single failing source.
 */
export async function refresh(env, { trigger = 'manual', leagueId = null, players = false, league = true, week = true, daily = false, detect = true } = {}) {
  const logId = await logStart(env, leagueId ? `refresh:${leagueId}` : 'refresh', trigger);
  const ok = [], failed = [], leaguePrev = {};
  const step = async (name, fn) => { try { const r = await fn(); ok.push({ step: name, ...(r && typeof r === 'object' ? r : {}) }); return r; } catch (e) { failed.push({ step: name, error: String(e.message || e).slice(0, 300) }); return null; } };
  let state = await step('nfl_state', () => syncState(env));
  if (!state) state = await kvGet(env, 'nfl_state');
  const sc = seasonContext(state);
  const notes = [];
  // A person's own refresh covers their leagues; the cron covers everyone's (rotating past the cap).
  let leagues = leagueId ? [{ league_id: leagueId }] : env.USER ? await activeLeagues(env) : await allActiveLeagues(env);
  if (!leagueId && !env.USER && leagues.length > MAX_LEAGUES_PER_TICK) {
    const cursor = ((await kvGet(env, 'job:league_cursor', 0)) || 0) % leagues.length;
    const rotated = [...leagues.slice(cursor), ...leagues.slice(0, cursor)];
    notes.push(`${leagues.length} leagues followed; synced ${MAX_LEAGUES_PER_TICK} this run, the rest on the next runs.`);
    leagues = rotated.slice(0, MAX_LEAGUES_PER_TICK);
    await kvPut(env, 'job:league_cursor', (cursor + MAX_LEAGUES_PER_TICK) % rotated.length);
  }
  if (league) {
    for (const l of leagues) {
      const r = await step(`league:${l.league_id}`, () => syncLeague(env, l.league_id, sc, { daily }));
      if (r) { leaguePrev[l.league_id] = r.prev; for (const w of r.warnings) failed.push({ step: `league:${l.league_id}`, error: w }); }
    }
  }
  if (players) await step('players', async () => syncPlayers(env, { force: players === 'force', includeIdp: await usesIdp(env) }));
  if (week && sc.week) {
    await step('projections', () => syncProjections(env, sc));
    await step('espn_projections', () => syncEspnProjections(env, sc));
    await step('coming_weeks', () => syncAhead(env, sc));
    await step('kickoffs', () => syncGames(env, sc));
    await step('trending', () => syncTrending(env));
    // Extra context (each throttles itself, so most runs skip quickly).
    await step('weather', async () => syncWeather(env, sc, await kvGet(env, `games:${sc.season}:${sc.week}`, [])));
    await step('news', () => syncNews(env));
    await step('practice_reports', () => syncPractice(env, sc));
  }
  if (daily || players) {
    await step('schedule', () => syncSchedule(env, sc));
    const st = await step('stats', () => syncStats(env, sc));
    if (st?.changed || daily) await step('league_points', () => rebuildPoints(env, sc));
    await step('expected_points', () => syncExpected(env, sc));
    await step('market_values', () => syncMarket(env));
  }
  let alerts = null;
  if (detect) {
    alerts = await step('alerts', () => detectForPeople(env, { leaguePrev, leagueIds: leagues.map(l => l.league_id) }));
  }
  const summary = { at: nowIso(), trigger, season: sc, ok: ok.map(o => o.step), failed, notes, alerts: alerts || null };
  await kvPut(env, 'last_refresh', summary);
  // Optional context sources are reported but do not make a refresh count as failed.
  const coreFailed = failed.filter(f => !EXTRA_STEPS.has(f.step));
  if (!coreFailed.length) await kvPut(env, 'last_success', summary.at);
  await logEnd(env, logId, coreFailed.length === 0, { ok: ok.map(o => o.step), failed });
  return summary;
}

/**
 * Alert detection after a data refresh. Injury transitions are computed once for
 * everyone, then each affected person gets their own detection run. A person's own
 * refresh checks them plus anyone sharing the refreshed leagues; the cron checks everyone.
 * Returns the calling person's result (or totals for the cron).
 */
export async function detectForPeople(env, { leaguePrev = {}, leagueIds = [] } = {}) {
  const inj = await injuryTransitions(env);
  let people = env.USER ? await usersFollowing(env, leagueIds) : await configuredUsers(env);
  if (env.USER && !people.some(p => p.id === env.USER.id)) people = [env.USER, ...people];
  const { USER, ...base } = env;
  let mine = null; const totals = { people: 0, created: 0, suppressed: 0, sent: 0 };
  for (const p of people) {
    const person = USER && p.id === USER.id ? USER : p; // keep in-memory edits to the caller's row
    const r = await detectAll(withUser(base, person), { leaguePrev, inj });
    totals.people++; totals.created += r.created; totals.suppressed += r.suppressed; totals.sent += r.notified?.sent || 0;
    if (USER && p.id === USER.id) mine = r;
  }
  return mine ? { ...mine, people_checked: totals.people } : totals;
}

/** Cron entry point. Decides what is due; idempotent and safe to run often. Runs without a person attached. */
export async function tick(env, { trigger = 'cron', now = Date.now() } = {}) {
  if (env.USER) { const { USER, ...rest } = env; env = rest; }
  const people = await configuredUsers(env);
  if (!people.length) return { skipped: 'Not set up yet (no one has connected a Sleeper username).' };
  // Refresh cadence is global and follows the owner's interval settings.
  const settings = await getSettings(withUser(env, await ensureOwner(env)));
  const state = await kvGet(env, 'nfl_state');
  const sc = seasonContext(state);
  const games = sc.week ? await kvGet(env, `games:${sc.season}:${sc.week}`, []) : [];
  const gameday = isGameWindow(games, now);
  const since = async k => minutesSince((await kvGet(env, k)) || null, now);
  const iv = settings.intervals;
  const slack = 2; // cron jitter tolerance (minutes)
  const due = {
    league: (await since('job:league_at')) >= (gameday ? iv.gameday_minutes : iv.league_minutes) - slack,
    week: (await since('job:week_at')) >= (gameday ? iv.gameday_minutes : iv.injury_minutes) - slack,
    players: (await since('job:players_at')) >= 24 * 60 - slack,
    daily: (await since('job:daily_at')) >= 20 * 60,
  };
  let result = null;
  if (due.league || due.week || due.players || due.daily) {
    result = await refresh(env, { trigger, league: due.league || due.daily, week: due.week || due.league, players: due.players, daily: due.daily });
    const ts = nowIso(new Date(now));
    const okSteps = new Set(result.ok);
    if (due.league || due.daily) await kvPut(env, 'job:league_at', ts);
    if (due.week || due.league) await kvPut(env, 'job:week_at', ts);
    if (due.players && okSteps.has('players')) await kvPut(env, 'job:players_at', ts);
    if (due.daily) await kvPut(env, 'job:daily_at', ts);
  }
  const briefings = [];
  for (const p of people) {
    try { briefings.push({ user: p.id, ...(await maybeSendBriefing(withUser(env, p), { now })) }); }
    catch (e) { briefings.push({ user: p.id, error: String(e.message || e).slice(0, 200) }); }
  }
  return { gameday, due, refresh: result ? { ok: result.ok, failed: result.failed, notes: result.notes, alerts: result.alerts } : null, briefings };
}
