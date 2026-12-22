// League analysis: builds a per-league context from stored snapshots and turns
// it into deterministic recommendations. No network calls happen here.
import { kvGet, blobGet, snapshotsForLeague, getSettings, activeLeagues } from './store.js';
import { fantasyPoints, optimizeLineup, starterSlots, eligible, scoringFormat, percentile, mean, r1, slotLabel } from './scoring.js';
import { SOURCES } from './sources.js';
import { marketFormat } from './extras.js';
import { blendProjection } from './projections.js';
import { minutesSince } from './time.js';
import { weeklyPlan, lookAhead, dropOrder } from './weekplan.js';
import { playoffStatus, lastWeekStakes, stakesText } from './playoffs.js';
import { trackRecord, likelyRange, outlook, TRACK_RECORD, TRACK_NOTE, FLAG_EFFECT } from './calibration.js';
import { gamePlan, planText } from './gameplan.js';
import { teamOutlook, winChance, TEAM_SD, LEVEL, LATER } from './odds.js';
import { draftPicks, ageBand } from './dynasty.js';

export const OUT_STATUSES = new Set(['Out', 'IR', 'PUP', 'Sus', 'NFI', 'DNR', 'COV']);
const RISK_STATUSES = new Set(['Doubtful', 'Questionable']);
export const sleeperLeagueUrl = id => `https://sleeper.com/leagues/${id}`;

/** Which NFL season/week the app should work on, from Sleeper's state. */
export function seasonContext(state) {
  if (!state) return { mode: 'unknown', season: null, week: null };
  const t = state.season_type;
  if (t === 'regular') return { mode: 'regular', season: String(state.season), week: +state.week, display_week: +(state.display_week || state.week) };
  if (t === 'pre') return { mode: 'preseason', season: String(state.season), week: 1, display_week: +(state.display_week || 1) };
  if (t === 'post') return { mode: 'postseason', season: String(state.season), week: +state.week, display_week: +(state.display_week || state.week) };
  return { mode: 'offseason', season: String(state.league_season || state.season), week: null, display_week: null };
}

export async function loadShared(env) {
  const [state, settings, players] = await Promise.all([kvGet(env, 'nfl_state'), getSettings(env), blobGet(env, 'players', {})]);
  const me = env.USER?.sleeper_user || null; // whose team "my roster" means
  const sc = seasonContext(state);
  const [proj, games, schedule, usage, trending, wx, news, practice, xfp, espnProj] = await Promise.all([
    sc.week ? blobGet(env, `proj:${sc.season}:${sc.week}`, {}) : {},
    sc.week ? kvGet(env, `games:${sc.season}:${sc.week}`, []) : [],
    kvGet(env, `schedule:${sc.season}`, []),
    blobGet(env, `usage:${sc.season}`, {}),
    kvGet(env, 'trending_add', []),
    sc.week ? kvGet(env, `wx:${sc.season}:${sc.week}`, {}) : {},
    blobGet(env, 'news', {}),
    sc.week ? kvGet(env, `practice:${sc.season}:${sc.week}`, {}) : {},
    blobGet(env, `xfp:${sc.season}`, {}),
    sc.week ? blobGet(env, `proj_espn:${sc.season}:${sc.week}`, {}) : {},
  ]);
  const meta = {
    proj: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`proj:${sc.season}:${sc.week}`).first(),
    espnProj: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`proj_espn:${sc.season}:${sc.week}`).first(),
    players: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind('players').first(),
    games: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`games:${sc.season}:${sc.week}`).first(),
  };
  meta.extras = {
    wx: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`wx:${sc.season}:${sc.week}`).first(),
    news: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind('news').first(),
    practice: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`practice:${sc.season}:${sc.week}`).first(),
    xfp: await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`xfp:${sc.season}`).first(),
  };
  // Projections already published for the next two weeks (look-ahead and roster moves only).
  const ahead = {};
  if (sc.mode === 'regular' && sc.week) for (const w of [sc.week + 1, sc.week + 2]) {
    if (w > 18) continue;
    const [p, e, m] = await Promise.all([blobGet(env, `proj:${sc.season}:${w}`, null), blobGet(env, `proj_espn:${sc.season}:${w}`, null), env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`proj:${sc.season}:${w}`).first()]);
    if (p && minutesSince(m?.updated_at) < 48 * 60) ahead[w] = { proj: p, espn: e || {}, updated_at: m.updated_at };
  }
  // A second source that stopped updating is worse than none: ignore it after a day.
  const espnFresh = !!meta.espnProj && minutesSince(meta.espnProj.updated_at) < 24 * 60;
  return { state, sc, settings, players, me, proj: proj || {}, espnProj: (espnFresh && espnProj) || {}, espnFresh, games: games || [], schedule: schedule || [], usage: usage || {}, trending: trending || [],
    wx: wx || {}, news: news || {}, practice: practice || {}, xfp: xfp || {}, ahead, meta };
}

export async function buildContext(env, leagueId, shared) {
  shared = shared || await loadShared(env);
  const snaps = await snapshotsForLeague(env, leagueId);
  if (!snaps.league || !snaps.rosters || !snaps.users) return null;
  const league = snaps.league.data, rosters = snaps.rosters.data, users = snaps.users.data;
  const { sc, players, proj, games, schedule, usage, me } = shared;
  const meId = me?.user_id;
  const myRoster = rosters.find(r => r.owner_id === meId || (r.co_owners || []).includes(meId)) || null;
  const userById = Object.fromEntries(users.map(u => [u.user_id, u]));
  const ptsLog = (await blobGet(env, `pts:${leagueId}`, {})) || {};
  const scoring = league.scoring_settings || {};
  const slots = starterSlots(league.roster_positions);
  const week = sc.week;
  const now = shared.now ?? Date.now();
  // Projections refresh more often than the daily player database, so their
  // embedded injury status wins when it is newer.
  const projNewer = (shared.meta.proj?.updated_at || '') > (shared.meta.players?.updated_at || '');

  const teamGame = {};
  for (const g of games) { if (g.home) teamGame[g.home] = { ...g, opp: g.away, is_home: true }; if (g.away) teamGame[g.away] = { ...g, opp: g.home, is_home: false }; }
  const schedWeek = schedule.filter(g => g.week === week);
  const teamsPlaying = new Set([...schedWeek.flatMap(g => [g.home, g.away]), ...Object.keys(teamGame)]);
  const scheduleKnown = teamsPlaying.size >= 16;

  const owner = {};
  for (const r of rosters) for (const pid of [...(r.players || []), ...(r.reserve || []), ...(r.taxi || [])]) owner[pid] = r.roster_id;

  // This week's points so far, as Sleeper reports them in the matchups feed (league scoring,
  // updated on each refresh). Sleeper only lists rostered players, so free agents have none.
  const scoredNow = {};
  for (const m of snaps.matchups?.data || []) for (const [pid, pts] of Object.entries(m.players_points || {})) scoredNow[pid] = pts;
  const scoredAt = snaps.matchups?.fetched_at || null;
  // Trade-market values for this league's format (FantasyCalc), keyed by Sleeper id.
  const market = marketFormat(league);
  const marketValues = (await kvGet(env, `fc:${market.key}`, {})) || {};
  const marketAt = (await env.DB.prepare('SELECT updated_at FROM kv WHERE k = ?').bind(`fc:${market.key}`).first())?.updated_at || null;

  /**
   * Betting line, weather, practice report, news, expected points and snap trend for one
   * player, plus short flags (tone good/warn/bad/info; `effect` = measured points vs projection) used as start/sit and waiver context.
   * None of this changes projections; it is shown beside them.
   */
  function gameContext(pid, primary, team, g, bye, use) {
    const flags = [];
    // Practice status first: cards show only the first two flags, and whether he plays matters most.
    const pr = shared.practice?.[pid] || null;
    if (pr?.practice) {
      const p = pr.practice.toLowerCase();
      if (p.startsWith('did not')) flags.push({ tone: 'bad', text: 'Did not practice' });
      else if (p.startsWith('limited')) flags.push({ tone: 'warn', text: 'Limited in practice' });
      else if (p.startsWith('full') && pr.status) flags.push({ tone: 'good', text: 'Full practice' });
    }
    const odds = g?.odds || null;
    const implied = odds?.implied?.[team] ?? null;
    const spread = odds && odds.spread != null && team ? (odds.fav === team ? -odds.spread : odds.fav ? odds.spread : 0) : null;
    if (!bye && implied != null && primary !== 'DEF') {
      if (implied >= 26.5) flags.push({ tone: 'good', text: `High team total (~${implied} pts)`, effect: FLAG_EFFECT.high_total });
      else if (implied <= 18) flags.push({ tone: 'warn', text: `Low team total (~${implied} pts)`, effect: FLAG_EFFECT.low_total });
    }
    if (!bye && primary === 'DEF' && implied != null) {
      const oppImplied = odds?.implied?.[g.opp] ?? null;
      if (oppImplied != null && oppImplied <= 18) flags.push({ tone: 'good', text: `Opponent projected ~${oppImplied} pts`, effect: FLAG_EFFECT.weak_opponent });
    }
    const wx = !bye && team && g?.indoor === false ? shared.wx?.[team] || null : null;
    if (wx && ['QB', 'WR', 'TE', 'K'].includes(primary)) {
      if (wx.wind >= 15 || wx.gust >= 28) flags.push({ tone: 'warn', text: `Wind ${wx.wind} mph${wx.gust >= 25 ? `, gusts ${wx.gust}` : ''}`, effect: FLAG_EFFECT.wind });
      else if (wx.precip >= 60) flags.push({ tone: 'warn', text: `Rain or snow likely (${wx.precip}%)`, effect: FLAG_EFFECT.rain });
    }
    const x = shared.xfp?.[pid] || null;
    if (x && x.weeks >= 3) {
      const d = Math.round((x.fp - x.xfp) * 10) / 10;
      // Neutral tone: both leaned the expected way in the backtest, but not clearly enough to rule out chance.
      if (d <= -3 && x.xfp >= 8) flags.push({ tone: 'info', text: `Unlucky: ${x.fp} pts vs ${x.xfp} expected` });
      else if (d >= 4) flags.push({ tone: 'info', text: `Running hot: ${x.fp} pts vs ${x.xfp} expected` });
    }
    const snaps = (use || []).filter(u => u.snp_pct != null).map(u => u.snp_pct);
    let snapTrend = null;
    if (snaps.length >= 3) {
      const recent = mean(snaps.slice(-2)), prior = mean(snaps.slice(0, -2));
      snapTrend = { recent: Math.round(recent * 100), prior: Math.round(prior * 100) };
      // Shown as a number only: rising or falling snaps said nothing beyond the projection (tools/flagtest.mjs).
    }
    const news = (shared.news?.[pid] || [])[0] || null;
    return { implied, spread, total: odds?.total ?? null, wx, practice: pr, xfp: x, snap_trend: snapTrend, news, flags: flags.slice(0, 4) };
  }

  const cache = new Map();
  function pinfo(pid) {
    if (!pid || pid === '0') return null;
    if (cache.has(pid)) return cache.get(pid);
    const p = players[pid] || {};
    const pr = proj[pid];
    const pos = p.fp?.length ? p.fp : (p.p ? [p.p] : (pr?.pos ? [pr.pos] : []));
    const primary = p.p || pos[0] || '?';
    const team = p.t || pr?.t || null;
    const inj = projNewer && pr && 'inj' in pr ? pr.inj : (p.inj ?? pr?.inj ?? null);
    const g = team ? teamGame[team] : null;
    const bye = scheduleKnown && team ? !teamsPlaying.has(team) : false;
    const locked = !!(g && (g.state !== 'pre' || (g.kickoff && Date.parse(g.kickoff) <= now)));
    const blend = blendProjection(pr?.s, shared.espnProj?.[pid], scoring, primary);
    let projPts = blend.proj;
    const out = OUT_STATUSES.has(inj) || (!team && primary !== 'DEF');
    if (projPts !== null && (bye || out)) projPts = 0;
    const log = ptsLog[pid] || [];
    const played = log.filter(x => x && x.g).map(x => x.p);
    const recent = played.slice(-6);
    const avg = recent.length ? r1(mean(recent)) : null;
    const info = {
      id: pid, name: p.n || pr?.n || pid, pos, primary, team, inj, inj_body: p.ib || null, inj_notes: p.in || null,
      age: p.age ?? null, exp: p.exp ?? null, depth: p.dc ?? null, news_updated: p.nu ?? null,
      proj: projPts === null ? null : r1(projPts), has_proj: projPts !== null,
      // What each source says on its own (proj is their average when both have one).
      proj_by: projPts === null || bye || out ? null : { sleeper: r1(blend.sleeper), espn: r1(blend.espn) },
      // No projection (Sleeper sometimes publishes an empty stub row, e.g. for a Questionable
      // player): fall back to the recent per-game average rather than treating the player as 0.
      // Doubtful counts as 0: none of the 129 players listed Doubtful since 2024 played (see gameplan.js).
      value: inj === 'Doubtful' ? 0 : projPts ?? (bye || out ? 0 : (avg ?? 0)),
      value_source: projPts !== null ? 'projection' : (bye || out ? 'none' : (avg != null ? 'recent_avg' : 'none')),
      bye, locked, out,
      kickoff: g?.kickoff || null, opp: g ? `${g.is_home ? 'vs' : '@'} ${g.opp}` : (pr?.opp ? `vs ${pr.opp}` : null), game_state: g?.state || null,
      // Points scored this week once the game has kicked off: 'live' while it is on, 'final' after.
      actual: locked && !bye ? (scoredNow[pid] != null ? r1(scoredNow[pid]) : owner[pid] !== undefined ? 0 : null) : null,
      game_status: !locked || bye ? null : g?.state === 'post' ? 'final' : 'live',
      scored_at: locked && !bye ? scoredAt : null,
      ...gameContext(pid, primary, team, g, bye, usage[pid]),
      market: marketValues[pid] ? { value: marketValues[pid].v, rank: marketValues[pid].rank, pos_rank: marketValues[pid].pos_rank, trend: marketValues[pid].trend } : null,
      games: played.length, avg, ros: r1(outlook(primary, { proj: projPts, avg, games: played.length })),
      // Likely range around the projection: half of actual scores land inside (calibration.js).
      floor: likelyRange(primary, projPts)?.[0] ?? null, ceiling: likelyRange(primary, projPts)?.[1] ?? null,
      last: log.slice(-5).map(x => (x ? (x.g ? x.p : null) : null)),
      owner_roster_id: owner[pid] ?? null,
      usage: usage[pid] || null,
    };
    cache.set(pid, info);
    return info;
  }
  const teamName = r => { const u = userById[r?.owner_id]; return u?.metadata?.team_name || u?.display_name || `Team ${r?.roster_id}`; };
  const managerName = r => userById[r?.owner_id]?.display_name || 'Unclaimed';

  return {
    leagueId, league, rosters, users, snaps, myRoster, meId, userById, scoring, slots, week, sc, shared, pinfo, teamName, managerName, owner, market, marketValues, marketAt,
    playoffs: playoffStatus({ mode: sc.mode, week, settings: league.settings, winners: snaps.bracket?.data, losers: snaps.lbracket?.data, rosterId: myRoster?.roster_id }),
    trading: tradeWindow({ mode: sc.mode, week, settings: league.settings, games }),
    scheduleKnown, settingsL: league.settings || {}, formatTags: scoringFormat(scoring, league.roster_positions || []),
    leagueType: ({ 0: 'Redraft', 1: 'Keeper', 2: 'Dynasty' })[league.settings?.type] || 'Redraft',
  };
}

export const activePool = r => (r?.players || []).filter(pid => !(r.reserve || []).includes(pid) && !(r.taxi || []).includes(pid));
export const rosterLimit = league => (league.roster_positions || []).filter(p => p !== 'IR' && p !== 'TAXI').length;

export function lineupFor(ctx, roster, valueKey = 'value', poolOverride) {
  const pool = poolOverride || activePool(roster);
  const current = (roster?.starters || []).slice(0, ctx.slots.length);
  while (current.length < ctx.slots.length) current.push('0');
  const info = pid => { const p = ctx.pinfo(pid); return p ? { pos: p.pos, value: valueOf(p, valueKey), locked: valueKey === 'ros' ? false : p.locked } : null; };
  return optimizeLineup(ctx.slots, current, pool, info);
}
function valueOf(p, key) {
  if (key === 'value') return p.value;
  if (key === 'ros') return p.out && p.inj === 'IR' ? 0 : p.ros;
  return 0;
}

export function card(ctx, pid) {
  const p = ctx.pinfo(pid);
  if (!p) return null;
  return { id: p.id, name: p.name, pos: p.primary, team: p.team, inj: p.inj, proj: p.proj, avg: p.avg, floor: p.floor, ceiling: p.ceiling,
    opp: p.opp, kickoff: p.kickoff, locked: p.locked, bye: p.bye, last: p.last, age: p.age, has_proj: p.has_proj, proj_by: p.proj_by, value_source: p.value_source, games: p.games,
    actual: p.actual, game_status: p.game_status,
    implied: p.implied, spread: p.spread, total: p.total, wx: p.wx, practice: p.practice, xfp: p.xfp, snap_trend: p.snap_trend,
    news: p.news ? { headline: p.news.headline, published: p.news.published, link: p.news.link } : null,
    market: p.market?.value ?? null, flags: p.flags };
}

/**
 * The two numbers every page shows for this week's matchup. Before kickoff: my best lineup and theirs as set, by projection.
 * Once games have started: points already scored plus what is still to come, the same numbers the chance to win uses.
 */
export function matchupScore(matchup, optimalTotal) {
  if (!matchup?.opponent) return null;
  const c = matchup.chance, started = !!c && (c.in_progress || c.over);
  const mine = started ? c.my_expected : r1(optimalTotal ?? matchup.my_projected), theirs = started ? c.opp_expected : matchup.opp_projected;
  return { basis: c?.over ? 'final' : started ? 'in_progress' : 'projected', mine, theirs, margin: mine != null && theirs != null ? r1(mine - theirs) : null };
}

/** Lineup analysis for my team (current vs optimal). */
export function lineupAnalysis(ctx, matchup = null) {
  const r = ctx.myRoster;
  if (!r || !ctx.week) return null;
  const opt = lineupFor(ctx, r, 'value');
  const issues = [];
  ctx.slots.forEach((slot, i) => {
    const pid = opt.current[i];
    if (!pid || pid === '0') { issues.push({ type: 'empty', severity: 'critical', slot, text: `${slotLabel(slot)} slot is empty` }); return; }
    const p = ctx.pinfo(pid);
    if (p.locked) return;
    if (p.bye) issues.push({ type: 'bye', severity: 'critical', slot, player: pid, text: `${p.name} is on bye` });
    else if (p.out) issues.push({ type: 'out', severity: 'critical', slot, player: pid, text: `${p.name} is ${p.inj || 'not on an NFL roster'}` });
    else {
      if (RISK_STATUSES.has(p.inj)) issues.push({ type: 'risk', severity: p.inj === 'Doubtful' ? 'important' : 'info', slot, player: pid, text: `${p.name} is ${p.inj}${p.inj === 'Doubtful' ? ' (counted as 0: no player listed Doubtful has played since 2024)' : ''}` });
      if (!p.has_proj) issues.push({ type: 'noproj', severity: 'info', slot, player: pid, text: `No projection available for ${p.name}${p.value_source === 'recent_avg' ? ` (using recent average, ${p.avg})` : ''}` });
    }
  });
  // Would each projection source, on its own, also prefer the recommended lineup over the current one?
  const bySource = (ids, src) => ids.reduce((t, pid) => { const p = ctx.pinfo(pid); return t + (p ? (p.value ? p.proj_by?.[src] ?? p.value : 0) : 0); }, 0);
  const sourceCheck = opt.gain >= 0.05 && ctx.shared.espnFresh ? Object.fromEntries(['sleeper', 'espn'].map(s => [s, r1(bySource(opt.optimal, s) - bySource(opt.current, s))])) : null;
  const score = matchupScore(matchup, opt.optimal_total), margin = score?.margin ?? null;
  let posture = null;
  if (margin != null && score.basis !== 'final') {
    posture = margin >= 10 ? 'favored' : margin <= -10 ? 'underdog' : 'close';
  }
  return {
    slots: ctx.slots.map(slotLabel), raw_slots: ctx.slots,
    current: opt.current.map(pid => (pid === '0' ? null : card(ctx, pid))),
    optimal: opt.optimal.map(pid => (pid === '0' ? null : card(ctx, pid))),
    // Everyone not in the CURRENT lineup, including players recommended to start (marked in `changes`).
    bench: activePool(r).filter(pid => !opt.current.includes(pid)).map(pid => card(ctx, pid)).sort((a, b) => (b.proj ?? -1) - (a.proj ?? -1)),
    ir: (r.reserve || []).map(pid => card(ctx, pid)), taxi: (r.taxi || []).map(pid => card(ctx, pid)),
    current_total: opt.current_total, optimal_total: opt.optimal_total, gain: opt.gain,
    source_check: sourceCheck ? { ...sourceCheck, agree: sourceCheck.sleeper > 0 && sourceCheck.espn > 0 } : null,
    changes: opt.changes.map(c => { const start = card(ctx, c.start), bench = c.bench ? card(ctx, c.bench) : null; return { start, bench, gain: c.gain, track: trackRecord(start, bench) }; }),
    track_record: { table: TRACK_RECORD, note: TRACK_NOTE },
    moves: opt.moves.map(m => ({ slot: slotLabel(m.slot), raw_slot: m.slot, index: m.index, out: m.out ? card(ctx, m.out) : null, in: m.in ? card(ctx, m.in) : null, moved: m.moved, gain: m.gain })),
    // The lineup must be set before the FIRST kickoff among every player the changes touch.
    act_by: opt.moves.flatMap(m => [m.out, m.in]).filter(Boolean).map(pid => ctx.pinfo(pid)).filter(p => p && !p.locked && p.kickoff).map(p => p.kickoff).sort()[0] || null,
    locked: opt.locked, issues,
    game_plan: gamePlan({ slots: ctx.slots, optimal: opt.optimal, pool: activePool(r), pinfo: ctx.pinfo }),
    posture, projected_margin: margin,
    posture_note: score?.basis === 'final' ? 'Every game in this matchup is over.' : posture === 'underdog' ? 'Projected to lose by 10+. Still start the highest projections: in backtests, chasing upside did not produce more big weeks or wins.'
      : posture === 'favored' ? 'Projected to win by 10+. Still start the highest projections: in backtests, "safe" lineups were not safer.'
      : posture === 'close' ? 'Close matchup: start the highest projections.' : null,
  };
}

export function teamTable(ctx) {
  const rows = ctx.rosters.map(r => {
    const s = r.settings || {};
    return {
      roster_id: r.roster_id, team: ctx.teamName(r), manager: ctx.managerName(r), is_me: r === ctx.myRoster,
      wins: s.wins || 0, losses: s.losses || 0, ties: s.ties || 0,
      pf: r1((s.fpts || 0) + (s.fpts_decimal || 0) / 100), pa: r1((s.fpts_against || 0) + (s.fpts_against_decimal || 0) / 100),
      waiver_position: s.waiver_position ?? null, faab_used: s.waiver_budget_used ?? 0, moves: s.total_moves ?? 0,
    };
  });
  rows.sort((a, b) => (b.wins + b.ties / 2) - (a.wins + a.ties / 2) || b.pf - a.pf);
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

/** Expected final score of a team's best lineup this week (locked players stay put, points already scored count). */
export function weekOutlook(ctx, roster) {
  const now = ctx.shared.now ?? Date.now();
  return teamOutlook(lineupFor(ctx, roster).optimal.map(pid => ctx.pinfo(pid)), now);
}
/** Points a team scores in a typical week here; 137 (the tested leagues) before any week is complete. */
function scoringLevel(ctx) {
  const pts = Object.entries(ctx.snaps).filter(([k]) => k.startsWith('mh:')).flatMap(([, v]) => v.data.map(x => x.points || 0)).filter(x => x > 0);
  return pts.length ? mean(pts) : LEVEL;
}
function matchupChance(ctx, oppRoster) {
  if (!oppRoster) return null;
  const a = weekOutlook(ctx, ctx.myRoster), b = weekOutlook(ctx, oppRoster);
  if (!(a.mean > 0 && b.mean > 0)) return null;
  const p = winChance(a, b, scoringLevel(ctx)), over = a.left + b.left === 0;
  return { pct: over ? null : Math.min(99, Math.max(1, Math.round(100 * p))), my_expected: r1(a.mean), opp_expected: r1(b.mean), in_progress: a.left < 1 || b.left < 1, over,
    note: `Estimate from the gap between both teams' best lineups. Tested on 360 real matchups and 2,960 same-week team pairs from this app's two original leagues, 2023 to 2026: teams projected 10 to 15 points ahead won 62% of the time. Also tested partway through past weeks, between game windows. While a game is on, it assumes a steady scoring pace; that part is not tested.` };
}

export function matchupInfo(ctx) {
  const m = ctx.snaps.matchups?.data || [];
  const me = ctx.myRoster;
  if (!me || !m.length) return null;
  const mine = m.find(x => x.roster_id === me.roster_id);
  // In the playoffs the bracket decides the pairing: Sleeper's weekly matchups can still show the old
  // regular-season pairing early in the week.
  const po = ctx.playoffs;
  if (po?.plays === false || (!po?.opponent && (!mine || mine.matchup_id == null))) return { bye_week: true, label: po?.label || null };
  if (po?.stage === 'waiting' || !mine) return { week: ctx.week, opponent: null, label: po?.label || null };
  const opp = po?.opponent ? m.find(x => x.roster_id === po.opponent) : m.find(x => x.matchup_id === mine.matchup_id && x.roster_id !== me.roster_id);
  const oppRoster = ctx.rosters.find(r => r.roster_id === (po?.opponent ?? opp?.roster_id));
  const projOf = starters => r1((starters || []).reduce((t, pid) => t + (ctx.pinfo(pid)?.proj ?? 0), 0));
  const remainingOf = starters => r1((starters || []).reduce((t, pid) => { const p = ctx.pinfo(pid); return t + (p && !p.locked ? (p.proj ?? 0) : 0); }, 0));
  return {
    week: ctx.week, label: po?.label || null, opponent: oppRoster ? { roster_id: oppRoster.roster_id, team: ctx.teamName(oppRoster), manager: ctx.managerName(oppRoster) } : null,
    my_points: r1(mine.points ?? 0), opp_points: r1(opp?.points ?? 0),
    my_projected: projOf(mine.starters), opp_projected: projOf(opp?.starters),
    my_remaining_projection: remainingOf(mine.starters), opp_remaining_projection: remainingOf(opp?.starters),
    chance: matchupChance(ctx, oppRoster),
    opp_starters: (opp?.starters || []).map(pid => (pid === '0' ? null : card(ctx, pid))),
    note: 'Projected totals average Sleeper\'s and ESPN\'s weekly projections (unofficial endpoints), scored with your league settings. Points already scored come from Sleeper matchups.',
  };
}

// ---------- Waivers ----------
export function waiverAnalysis(ctx, { limit = 15, position = null } = {}) {
  const r = ctx.myRoster;
  if (!r) return { candidates: [], note: 'Your team was not found in this league.' };
  const posNeeded = new Set(ctx.slots.flatMap(s => ({ FLEX: ['RB', 'WR', 'TE'], SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'], WRRB_FLEX: ['RB', 'WR'], REC_FLEX: ['WR', 'TE'], IDP_FLEX: ['DL', 'LB', 'DB'] }[s] || [s])));
  const players = ctx.shared.players;
  const trend = Object.fromEntries((ctx.shared.trending || []).map(t => [t.player_id, t.count]));
  const pool = activePool(r);
  const limitN = rosterLimit(ctx.league);
  const full = pool.length >= limitN;
  const baseW = ctx.week ? lineupFor(ctx, r, 'value').optimal_total : 0;
  const baseR = lineupFor(ctx, r, 'ros').optimal_total;
  const optimalNow = new Set(ctx.week ? lineupFor(ctx, r, 'value').optimal : []);
  const droppable = (ctx.week ? dropOrder(ctx, pool, [...optimalNow])
    : pool.map(pid => ctx.pinfo(pid)).filter(Boolean).sort((a, b) => (a.ros ?? 0) - (b.ros ?? 0))).slice(0, 4);
  const injuredStarterPos = new Set(lineupAnalysis(ctx)?.issues.filter(i => ['out', 'bye', 'empty'].includes(i.type)).map(i => ctx.pinfo(i.player)?.primary || i.slot) || []);

  const fa = [];
  for (const [pid, p] of Object.entries(players)) {
    if (ctx.owner[pid] !== undefined) continue;
    const fp = p.fp?.length ? p.fp : [p.p];
    if (!fp.some(x => posNeeded.has(x))) continue;
    if (position && !fp.includes(position)) continue;
    if (!p.t && p.p !== 'DEF') continue;
    const info = ctx.pinfo(pid);
    if (!info || (info.ros <= 0 && (info.proj ?? 0) <= 0)) continue;
    fa.push(info);
  }
  fa.sort((a, b) => Math.max(b.ros, b.proj ?? 0) - Math.max(a.ros, a.proj ?? 0));
  const faab = ctx.settingsL.waiver_type === 2 ? { budget: ctx.settingsL.waiver_budget ?? 100, remaining: (ctx.settingsL.waiver_budget ?? 100) - (r.settings?.waiver_budget_used || 0) } : null;

  const out = [];
  for (const f of fa.slice(0, 120)) {
    let best = null;
    const options = full ? droppable : [null];
    for (const d of options) {
      const newPool = [...pool.filter(x => x !== d?.id), f.id];
      const wk = ctx.week ? lineupFor(ctx, r, 'value', newPool) : null;
      const w = wk ? wk.optimal_total - baseW : 0;
      const ro = lineupFor(ctx, r, 'ros', newPool).optimal_total - baseR;
      const score = 0.6 * ro + 0.4 * w;
      // `droppable` is ordered safest first, so a later option must be clearly better, not a rounding tie.
      if (!best || score > best.raw + 0.05) best = { drop: d, week_gain: r1(w), ros_gain: r1(ro), raw: score, score: r1(score), lineup: wk?.optimal };
    }
    if (!best || best.score <= 0.2) continue;
    const reasons = [];
    if (best.week_gain > 0.5) reasons.push(`+${best.week_gain} projected points in this week's optimal lineup`);
    if (best.ros_gain > 0.5) reasons.push(`+${best.ros_gain} pts/week to your best lineup in the coming weeks`);
    // Who he would replace in this week's lineup, and how often an edge that size has paid off.
    const out1 = best.lineup?.includes(f.id) ? [...optimalNow].filter(x => x !== '0' && !best.lineup.includes(x)) : [];
    const replaces = out1.length === 1 ? card(ctx, out1[0]) : null;
    const track = replaces ? trackRecord(card(ctx, f.id), replaces) : null;
    if (track) reasons.push(`${track.label.toLowerCase()} over ${replaces.name} this week: an edge this size won ${track.pct}% of the time`);
    if (injuredStarterPos.has(f.primary)) reasons.push(`covers an injured, bye-week or empty ${f.primary} starter spot`);
    if (trend[f.id]) reasons.push(`${trend[f.id].toLocaleString('en-US')} Sleeper adds in the last 24h`);
    if (f.usage?.length) {
      const u = f.usage[f.usage.length - 1];
      if (u.snp_pct != null) reasons.push(`${Math.round(u.snp_pct * 100)}% snap share in week ${u.w}`);
    }
    // Role, luck and practice context (game-day weather/totals stay on the start/sit side).
    for (const fl of (f.flags || []).filter(x => !/team total|Wind|Rain|Opponent projected/.test(x.text))) reasons.push(fl.text);
    if (f.news) reasons.push(`News: ${f.news.headline}`);
    let bid = null;
    if (faab) {
      const pct = best.score >= 8 ? [15, 25] : best.score >= 5 ? [8, 15] : best.score >= 3 ? [3, 8] : [0, 2];
      bid = { low: Math.max(1, Math.round(faab.remaining * pct[0] / 100)), high: Math.max(1, Math.round(faab.remaining * pct[1] / 100)), basis: 'Heuristic tiers by value score, as % of your remaining FAAB. No market/bid data is available.' };
    }
    out.push({ player: card(ctx, f.id), drop: best.drop ? card(ctx, best.drop.id) : null, week_gain: best.week_gain, ros_gain: best.ros_gain, score: best.score,
      replaces, track, reasons, faab_bid: bid, trending_adds: trend[f.id] || 0, usage: f.usage || null });
  }
  out.sort((a, b) => b.score - a.score);
  // Late in the week everyone outside the best lineup may have played already: no drop is possible, so no pickup is either.
  // Say so, and point to the same pickups as the weeks-ahead panel instead of showing an empty list.
  const blocked = full && ctx.week && !droppable.length ? {
    text: 'There is no drop to suggest right now, so no pickup either: every player outside your best lineup has already played this week or is playing.',
    coming: (lookAhead(ctx, weeklyPlan(ctx)?.pickups || [])?.pickups || []).filter(p => !position || p.pos === position),
  } : null;
  return {
    candidates: out.slice(0, limit), blocked, roster_full: full, roster_count: pool.length, roster_limit: limitN, faab,
    waiver_type: ({ 0: 'Rolling', 1: 'Reverse standings', 2: 'FAAB' })[ctx.settingsL.waiver_type] ?? 'Unknown',
    waiver_priority: r.settings?.waiver_position ?? null,
    waiver_schedule_note: waiverScheduleNote(ctx.settingsL),
    method: 'Score = 0.6 × rest-of-season gain + 0.4 × this-week gain, both measured as the change in your optimal lineup total (league scoring) after adding the player and dropping the best drop candidate. Rest of season uses the current projection, which predicted the next four games better than recent averages in our backtest (QB, K and DEF gaps are shrunk because they fade fastest); players without one use a toned-down recent average. "Available" means not on any roster; the API does not say whether a player is on waivers or a free agent.',
  };
}
function waiverScheduleNote(s) {
  if (s.daily_waivers) return `Custom daily waivers are on (processing hour setting ${s.daily_waivers_hour ?? '?'}). Check the exact deadline in Sleeper.`;
  if (s.waiver_day_of_week !== undefined) return `Weekly waivers (Sleeper setting waiver_day_of_week = ${s.waiver_day_of_week}). Check the exact deadline in Sleeper.`;
  return 'Check your league\'s waiver deadline in Sleeper.';
}

// ---------- Trades ----------
/**
 * Can this league still trade? Sleeper closes trading when the last game of the deadline week ends
 * (support.sleeper.com article 2435411; in 7 real league seasons the last trades came during that week).
 * Sleeper stores "no deadline" as a week past the season (99).
 */
export function tradeWindow({ mode, week, settings = {}, games = [] }) {
  const deadline = +settings.trade_deadline || null;
  const real = deadline && deadline <= 18 ? deadline : null;
  if (settings.disable_trades) return { open: false, deadline_week: real, note: 'The commissioner has turned trading off in this league.' };
  if (!real) return { open: true, deadline_week: null, note: null };
  const over = mode === 'postseason' || (mode === 'regular' && (week > real || (week === real && games.length > 0 && games.every(g => g.state === 'post'))));
  if (over) return { open: false, deadline_week: real, note: `Trading closed after the last game of week ${real}. No more trades this season.` };
  return { open: true, deadline_week: real, last_week: mode === 'regular' && week === real,
    note: mode === 'regular' && week === real ? `Last chance to trade: the deadline is the end of this week's final game (week ${real}).` : `Trade deadline: the end of week ${real}'s final game.` };
}
function rosterAfter(roster, give, get) {
  const pool = activePool(roster).filter(p => !give.includes(p)).concat(get);
  return pool;
}
export function evaluateTrade(ctx, partnerRosterId, give = [], get = [], picks = {}) {
  const me = ctx.myRoster;
  const them = ctx.rosters.find(r => r.roster_id === +partnerRosterId);
  if (!me || !them) throw new Error('Unknown roster');
  const bad = [...give.filter(p => !(me.players || []).includes(p)), ...get.filter(p => !(them.players || []).includes(p))];
  if (bad.length) throw new Error(`Players not on the expected roster: ${bad.join(', ')}`);
  // Picks travel by id (season:round:original team); each side can only give what it owns.
  const all = (picks.give || []).length || (picks.get || []).length ? draftPicks(ctx) : [];
  const pickSide = (ids, roster) => (ids || []).map(id => { const p = all.find(x => x.id === id); if (!p || p.owner !== roster.roster_id) throw new Error(`Draft pick not owned by the expected team: ${id}`); return p; });
  const givePicks = pickSide(picks.give, me), getPicks = pickSide(picks.get, them);
  const side = (roster, out, inn) => {
    const limitN = rosterLimit(ctx.league);
    let pool = rosterAfter(roster, out, inn);
    const forcedDrops = [];
    if (pool.length > limitN) {
      const optKeep = new Set(lineupFor(ctx, roster, 'ros', pool).optimal);
      const extra = pool.filter(p => !optKeep.has(p)).map(p => ctx.pinfo(p)).sort((a, b) => a.ros - b.ros).slice(0, pool.length - limitN);
      forcedDrops.push(...extra.map(p => p.id));
      pool = pool.filter(p => !forcedDrops.includes(p));
    }
    const wb = ctx.week ? lineupFor(ctx, roster, 'value').optimal_total : null;
    const wa = ctx.week ? lineupFor(ctx, roster, 'value', pool).optimal_total : null;
    const rb = lineupFor(ctx, roster, 'ros').optimal_total;
    const ra = lineupFor(ctx, roster, 'ros', pool).optimal_total;
    return { week_before: wb, week_after: wa, week_delta: wb == null ? null : r1(wa - wb), ros_before: r1(rb), ros_after: r1(ra), ros_delta: r1(ra - rb), forced_drops: forcedDrops.map(p => card(ctx, p)) };
  };
  const mine = side(me, give, get), theirs = side(them, get, give);
  let verdict, why = [];
  if (mine.ros_delta >= 1 && (mine.week_delta ?? 0) >= -3) { verdict = 'Accept'; why.push(`Raises your best lineup by ${mine.ros_delta} pts/week.`); }
  else if (mine.ros_delta <= -1) { verdict = 'Decline'; why.push(`Lowers your best lineup by ${Math.abs(mine.ros_delta)} pts/week.`); }
  else { verdict = 'Negotiate'; why.push(`Roughly neutral for you (${mine.ros_delta >= 0 ? '+' : ''}${mine.ros_delta} pts/week); ask for a small add-on.`); }
  if (mine.week_delta != null && mine.week_delta < -3) why.push(`Costs ${Math.abs(mine.week_delta)} projected points this week.`);
  if (theirs.ros_delta < -2) why.push(`It costs them ${Math.abs(theirs.ros_delta)} pts/week, so they are unlikely to accept as-is.`);
  else if (theirs.ros_delta >= 0) why.push('It also helps their lineup, so it is a realistic offer.');
  const risks = [];
  for (const pid of [...give, ...get]) {
    const p = ctx.pinfo(pid);
    if (p.inj) risks.push(`${p.name}: ${p.inj}${p.inj_body ? ` (${p.inj_body})` : ''}`);
    if (p.games < 3) risks.push(`${p.name}: only ${p.games} games of data this season`);
    const band = ctx.leagueType === 'Redraft' ? null : ageBand(p.primary, p.age);
    if (band?.stage === 'aging') risks.push(`${p.name} is ${p.age}: ${p.primary} starters of ${band.from} or more kept about ${band.two}% of their points two seasons later`);
  }
  const unpriced = [...givePicks, ...getPicks].filter(p => p.value == null);
  if (unpriced.length) risks.push(`No market value for ${unpriced.map(p => p.label).join(', ')}, counted as 0.`);
  const market = marketCompare(ctx, give, get, [...givePicks], [...getPicks]);
  // With no lineup to win this season, a dynasty trade is about long-term value.
  const longTerm = ctx.leagueType !== 'Redraft' && (!ctx.week || ctx.playoffs?.title_hopes === false || !ctx.trading.open) && market.diff_pct != null;
  if (longTerm) {
    verdict = market.diff_pct >= 8 ? 'Accept' : market.diff_pct <= -8 ? 'Decline' : 'Negotiate';
    why = [`Judged on long-term trade value, because this season's lineup no longer decides it (your best lineup now: ${mine.ros_delta >= 0 ? '+' : ''}${mine.ros_delta} pts/week).`];
  }
  if (market.give && market.get) {
    why.push(`Trade market (FantasyCalc, ${market.format}): you give ${market.give.toLocaleString('en-US')} in value and get ${market.get.toLocaleString('en-US')} (${market.diff >= 0 ? '+' : ''}${market.diff_pct}%).`);
    if (market.diff_pct <= -25) risks.push(`By trade-market value you get about ${Math.abs(market.diff_pct)}% less than you give.`);
  }
  if (!ctx.trading.open) why.unshift(`${ctx.trading.note} This verdict is for reference only.`);
  return {
    trading: ctx.trading, partner: { roster_id: them.roster_id, team: ctx.teamName(them), manager: ctx.managerName(them) },
    give: give.map(p => card(ctx, p)), get: get.map(p => card(ctx, p)), picks: { give: givePicks.map(p => p.label), get: getPicks.map(p => p.label) }, basis: longTerm ? 'market' : 'lineup',
    you: mine, them: theirs, verdict, reasons: why, risks, market,
    method: 'Compares each team\'s optimal starting lineup before and after the trade, using (a) this week\'s projections and (b) an outlook for the coming weeks: the current projection (QB, K and DEF pulled toward average, as their gaps fade), or a toned-down recent average for players without one (bye, injured). Accept ≥ +1.0 pts/week for you; Decline ≤ −1.0. Thresholds are rules of thumb, not acceptance probabilities.' + (longTerm ? ' In a dynasty league with nothing left to win this season, the verdict uses trade value instead: Accept at +8% or more, Decline at −8% or less.' : ''),
  };
}

/** Sum of FantasyCalc values on each side, draft picks included. */
export function marketCompare(ctx, give, get, givePicks = [], getPicks = []) {
  const val = ids => ids.reduce((t, p) => t + (ctx.pinfo(p)?.market?.value ?? 0), 0);
  const missing = [...give, ...get].filter(p => ctx.pinfo(p)?.market?.value == null).map(p => ctx.pinfo(p)?.name || p);
  const worth = l => l.reduce((t, p) => t + (p.value ?? 0), 0);
  const g = val(give) + worth(givePicks), t = val(get) + worth(getPicks);
  return { give: g || null, get: t || null, diff: g && t ? t - g : null, diff_pct: g && t ? Math.round((t - g) / g * 100) : null, missing,
    format: `${ctx.market.dynasty ? 'dynasty' : 'redraft'}, ${ctx.market.qbs === 2 ? 'superflex' : '1QB'}, ${ctx.market.teams} teams, ${ctx.market.ppr} PPR`,
    source: { name: SOURCES.fantasycalc.name, at: ctx.marketAt }, note: 'Crowd-sourced trade values; context only. Players without a value count as 0.' };
}

export function tradeFinder(ctx, { maxPerPartner = 2, limit = 8 } = {}) {
  const me = ctx.myRoster;
  if (!me) return { proposals: [] };
  if (!ctx.trading.open) return { proposals: [], trading: ctx.trading, method: ctx.trading.note };
  const top = (roster, n) => activePool(roster).map(p => ctx.pinfo(p)).filter(p => p && p.games >= 2 && !p.out && !['K', 'DEF'].includes(p.primary)).sort((a, b) => b.ros - a.ros).slice(0, n);
  const mine = top(me, 12);
  const proposals = [];
  for (const them of ctx.rosters) {
    if (them === me || !them.owner_id) continue;
    const theirs = top(them, 12);
    const found = [];
    for (const a of mine) for (const b of theirs) {
      if (a.primary === b.primary) continue;
      const ev = evaluateTrade(ctx, them.roster_id, [a.id], [b.id]);
      if (ev.you.ros_delta >= 0.8 && ev.them.ros_delta >= 0.3) {
        found.push({ ev, a, b, key: Math.min(ev.you.ros_delta, ev.them.ros_delta + 0.5) + ev.you.ros_delta * 0.25 });
      }
    }
    found.sort((x, y) => y.key - x.key);
    for (const f of found.slice(0, maxPerPartner)) {
      const gap = Math.abs(f.ev.you.ros_delta - f.ev.them.ros_delta);
      proposals.push({
        partner: f.ev.partner, give: [card(ctx, f.a.id)], get: [card(ctx, f.b.id)],
        your_gain: f.ev.you.ros_delta, their_gain: f.ev.them.ros_delta, your_week_delta: f.ev.you.week_delta, market_diff_pct: f.ev.market.diff_pct,
        fairness: gap <= 1 ? 'Balanced' : f.ev.you.ros_delta > f.ev.them.ros_delta ? 'Favors you' : 'Favors them',
        why_they_might: `Their lineup improves by ${f.ev.them.ros_delta} pts/week by adding a ${f.a.primary} while giving up ${f.b.primary} depth.`,
        risks: f.ev.risks,
        negotiation: f.ev.you.ros_delta - f.ev.them.ros_delta > 2 ? 'Lead with this; you have room to add a bench sweetener if they hesitate.' : 'Offer as-is; if declined, ask what they need at your surplus position.',
      });
    }
  }
  proposals.sort((x, y) => y.your_gain + y.their_gain - (x.your_gain + x.their_gain));
  return { proposals: proposals.slice(0, limit), trading: ctx.trading, method: '1-for-1 swaps across positions (no kickers or defenses: similar ones are usually free on waivers) where both teams\' optimal lineups improve on the outlook for the coming weeks (current projections; toned-down recent averages for players without one). Mutual lineup gain makes an offer plausible; it does not prove a manager will accept.' };
}

// ---------- Standings, playoff odds, league intelligence ----------
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

export function playoffOdds(ctx, sims = 4000) {
  const L = ctx.settingsL;
  const playoffStart = L.playoff_week_start || 15;
  const nPlayoff = L.playoff_teams || 6;
  const history = {};
  for (const [kind, snap] of Object.entries(ctx.snaps)) {
    if (!kind.startsWith('mh:')) continue;
    for (const row of snap.data) (history[row.roster_id] ||= []).push(row.points || 0);
  }
  const sched = ctx.snaps.sched?.data || {};
  const weeks = Object.keys(sched).map(Number).filter(w => w >= (ctx.week || 1) && w < playoffStart && !(+L.last_scored_leg >= w)).sort((a, b) => a - b);
  const allScores = Object.values(history).flat();
  const table = teamTable(ctx);
  if (!weeks.length || !allScores.length) {
    return { available: false, reason: !allScores.length ? 'No completed weeks yet.' : ctx.playoffs || ctx.week >= playoffStart ? 'The regular season is over.' : 'Schedule unavailable.', teams: table.map(t => ({ roster_id: t.roster_id, playoff_pct: null })) };
  }
  const rand = rng(12345);
  const normal = () => { let u = 0, v = 0; while (!u) u = rand(); while (!v) v = rand(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
  // Projections say more about this week than past scores do; for later weeks a mix of both tested best.
  const level = mean(allScores), scale = level / LEVEL, now = {}, later = {};
  for (const r of ctx.rosters) now[r.roster_id] = weekOutlook(ctx, r);
  // A team is finished when every starter it actually set is; its points are the ones Sleeper has counted.
  const live = {};
  if (weeks[0] === ctx.week) for (const m of ctx.snaps.matchups?.data || []) {
    const st = (m.starters || []).map(pid => ctx.pinfo(pid)).filter(Boolean);
    live[m.roster_id] = { points: m.points || 0, done: st.length > 0 && st.every(p => p.bye || p.game_status === 'final') };
  }
  const stakes = weeks.length === 1 && ctx.myRoster ? lastWeekStakes({ table, games: sched[weeks[0]], rosterId: ctx.myRoster.roster_id, spots: nPlayoff, settings: L, live }) : null;
  const full = Object.fromEntries(ctx.rosters.map(r => [r.roster_id, lineupFor(ctx, r).optimal_total]));
  const projLevel = mean(Object.values(full));
  for (const r of ctx.rosters) {
    const h = history[r.roster_id] || [];
    later[r.roster_id] = level + LATER.proj * (full[r.roster_id] - projLevel) + (h.length ? LATER.history * (mean(h) - level) * h.length / (h.length + LATER.shrink) : 0);
  }
  const mineId = ctx.myRoster?.roster_id, split = { win: [0, 0], lose: [0, 0] };
  const others = sched[weeks[0]].filter(g => !g.includes(mineId)).map(([a, b]) => ({ a, b, won: { [a]: [0, 0], [b]: [0, 0] } }));
  const made = Object.fromEntries(table.map(t => [t.roster_id, 0])), winsSum = { ...made };
  for (let s = 0; s < sims; s++) {
    const w = Object.fromEntries(table.map(t => [t.roster_id, t.wins + t.ties / 2]));
    const pf = Object.fromEntries(table.map(t => [t.roster_id, t.pf]));
    const drift = Object.fromEntries(table.map(t => [t.roster_id, LATER.persist * scale * normal()]));
    const score = (rid, wk) => (wk === ctx.week ? now[rid].mean + TEAM_SD * scale * Math.sqrt(now[rid].left) * normal() : later[rid] + drift[rid] + TEAM_SD * scale * normal());
    const winners = []; // of the other games in the first simulated week, in the order of `others`
    let first = null; // my result in the first simulated week
    for (const wk of weeks) for (const [a, b] of sched[wk]) {
      const sa = score(a, wk), sb = score(b, wk);
      pf[a] += sa; pf[b] += sb;
      if (sa === sb) { w[a] += 0.5; w[b] += 0.5; } else w[sa > sb ? a : b]++;
      if (wk === weeks[0] && sa !== sb && (a === mineId || b === mineId)) first = (sa > sb ? a : b) === mineId ? 'win' : 'lose';
      else if (wk === weeks[0]) winners.push(sa === sb ? null : sa > sb ? a : b);
    }
    const order = Object.keys(w).map(Number).sort((x, y) => w[y] - w[x] || pf[y] - pf[x]);
    order.slice(0, nPlayoff).forEach(rid => { made[rid]++; });
    if (mineId != null) winners.forEach((rid, i) => { if (rid == null) return; const n = others[i].won[rid]; n[0]++; if (order.indexOf(mineId) < nPlayoff) n[1]++; });
    if (first) { split[first][0]++; if (order.indexOf(mineId) < nPlayoff) split[first][1]++; }
    for (const rid of order) winsSum[rid] += w[rid];
  }
  // 0 and 100 are kept for "in none / all of the simulated seasons".
  const pct = (n, of) => (n === 0 ? 0 : n === of ? 100 : Math.min(99, Math.max(1, Math.round(100 * n / of))));
  const given = k => (split[k][0] >= 100 ? pct(split[k][1], split[k][0]) : null);
  // Other games this week that move my odds by 4+ points (simulation noise is about 1-2).
  const name = rid => ctx.teamName(ctx.rosters.find(r => r.roster_id === rid));
  const rooting = mineId == null ? [] : others.filter(g => Object.values(g.won).every(n => n[0] >= 200)).map(({ a, b, won }) => {
    const pa = pct(won[a][1], won[a][0]), pb = pct(won[b][1], won[b][0]);
    return pa >= pb ? { root_for: name(a), against: name(b), pct_if: pa, pct_else: pb } : { root_for: name(b), against: name(a), pct_if: pb, pct_else: pa };
  }).filter(g => g.pct_if - g.pct_else >= 4).sort((x, y) => (y.pct_if - y.pct_else) - (x.pct_if - x.pct_else));
  return {
    available: true, sims, rooting, stakes: stakesText(stakes, { if_lose: given('lose') }), weeks_simulated: weeks, playoff_teams: nPlayoff, playoff_week_start: playoffStart,
    next_week: weeks[0], if_win: given('win'), if_lose: given('lose'),
    teams: table.map(t => ({ roster_id: t.roster_id, playoff_pct: pct(made[t.roster_id], sims), proj_wins: r1(winsSum[t.roster_id] / sims) })),
    assumptions: [
      weeks[0] === ctx.week ? `Week ${ctx.week}: each team's best lineup by projection (Sleeper and ESPN average), plus points already scored, give or take ${r1(TEAM_SD * scale)} points (SD) for a full lineup.` : `Week ${ctx.week} is already counted in the standings.`,
      'Later weeks: 40% of today\'s projected gap between teams plus up to 35% of the gap in season averages, with extra uncertainty.',
      `Schedule from Sleeper matchups, weeks ${weeks[0]}–${weeks[weeks.length - 1]}. Top ${nPlayoff} by wins make the playoffs; ties broken by points for. Divisions, median games and custom tiebreakers are ignored.`,
      'Tested on 7 league seasons (2023 to 2026): better than the old model, which used past scores only, but with several weeks left it was only slightly better than treating every game as a coin flip.',
    ],
  };
}

const POS_GROUPS = ['QB', 'RB', 'WR', 'TE'];
export function positionalStrength(ctx) {
  const need = Object.fromEntries(POS_GROUPS.map(p => [p, ctx.slots.filter(s => s === p).length]));
  const flexN = ctx.slots.filter(s => ['FLEX', 'WRRB_FLEX', 'REC_FLEX', 'SUPER_FLEX'].includes(s)).length;
  const res = {};
  for (const r of ctx.rosters) {
    const ps = activePool(r).map(p => ctx.pinfo(p)).filter(Boolean);
    res[r.roster_id] = {};
    for (const pos of POS_GROUPS) {
      // FLEX spots count for RB and WR only: adding a second TE made every team with one good TE look weak there.
      const n = Math.max(1, need[pos] + (pos === 'QB' ? (ctx.slots.includes('SUPER_FLEX') ? 1 : 0) : pos === 'TE' ? 0 : Math.ceil(flexN / 3)));
      const vals = ps.filter(p => p.primary === pos).map(p => p.ros).sort((a, b) => b - a);
      res[r.roster_id][pos] = { starters: r1(vals.slice(0, n).reduce((t, x) => t + x, 0)), depth: r1(vals.slice(n, n + 2).reduce((t, x) => t + x, 0)), count: vals.length };
    }
  }
  const medians = {};
  for (const pos of POS_GROUPS) {
    const v = Object.values(res).map(x => x[pos].starters).sort((a, b) => a - b);
    medians[pos] = percentile(v, 0.5);
  }
  const out = {};
  for (const [rid, byPos] of Object.entries(res)) {
    out[rid] = { by_pos: byPos, strengths: [], weaknesses: [] };
    for (const pos of POS_GROUPS) {
      const d = byPos[pos].starters - medians[pos];
      if (medians[pos] > 0 && d >= medians[pos] * 0.15) out[rid].strengths.push(pos);
      if (medians[pos] > 0 && d <= -medians[pos] * 0.15) out[rid].weaknesses.push(pos);
    }
  }
  return { teams: out, medians };
}

export function strategy(ctx, odds, table, strength) {
  const me = table.find(t => t.is_me);
  if (!me) return null;
  const pct = odds?.teams?.find(t => t.roster_id === me.roster_id)?.playoff_pct;
  const myStr = strength.teams[me.roster_id];
  const benchDepth = POS_GROUPS.reduce((t, p) => t + (myStr?.by_pos[p]?.depth || 0), 0);
  const leagueDepth = Object.values(strength.teams).map(t => POS_GROUPS.reduce((s, p) => s + (t.by_pos[p]?.depth || 0), 0)).sort((a, b) => a - b);
  const depthRank = leagueDepth.filter(d => d > benchDepth).length + 1;
  let label, advice = [];
  const po = ctx.playoffs;
  if (po) {
    label = po.label;
    const dynasty = ctx.leagueType !== 'Redraft';
    if (po.stage === 'bye') advice.push('You have no game this week, so your lineup does not count. Use the week to add backups and next week\'s defense.');
    else if (po.stage === 'waiting') advice.push('Sleeper has not set your next playoff game yet. Keep your lineup ready.');
    else if (po.title_hopes) advice.push(`${po.stage === 'final' ? 'This is the championship.' : 'Lose and your title run ends.'} Start your highest projections and check every Questionable starter before kickoff.`);
    else {
      advice.push(po.stage === 'placement' ? 'The title is out of reach, but this week still decides your final place.' : po.plays === false ? 'Your season is over: no more games that count.' : 'The title is out of reach. Check your league\'s rules for what the consolation games decide.');
      if (dynasty) advice.push('Use bench spots on young players who could help next season rather than one-week fill-ins.');
    }
  }
  else if (ctx.week && ctx.week >= (ctx.settingsL.playoff_week_start || 99)) { label = 'Playoffs'; advice.push('The fantasy playoffs have started. Check your bracket in Sleeper.'); }
  else if (pct == null) { label = ctx.sc.mode === 'offseason' ? 'Offseason' : 'Early season'; advice.push('Not enough completed weeks for playoff odds; prioritise lineup quality and high-upside waiver adds.'); }
  else if (pct >= 70) { label = 'Contender'; advice.push(`Prioritise starting-lineup quality${ctx.trading.open ? '; consolidate depth into stronger starters' : ': pick up backups for your key starters'}.`); }
  else if (pct >= 30) { label = 'Bubble'; advice.push('Prioritise immediate wins: maximise this week\'s projection and stream favourable matchups.'); }
  else { label = ctx.leagueType === 'Dynasty' ? 'Rebuild candidate' : 'Long shot'; advice.push(ctx.leagueType === 'Dynasty' ? (ctx.trading.open ? 'Consider selling older producers for younger players and picks.' : 'Use bench spots on young players now; sell older producers once trading reopens after the season.') : 'Use waivers on players who could earn a bigger role; keep starting your highest projections.'); }
  if (depthRank <= Math.ceil(table.length / 3)) advice.push(`Your bench is among the deepest in the league${ctx.trading.open ? ': look for 2-for-1 consolidation trades' : ''}.`);
  // Without title hopes the weekly plan suggests no pickups, so do not ask for them here either.
  if (depthRank > table.length - Math.ceil(table.length / 3) && po?.title_hopes !== false) advice.push('Your bench is thin: prioritise waiver adds for injury insurance.');
  if (odds?.stakes) advice.unshift(odds.stakes);
  if (ctx.trading.last_week) advice.unshift(ctx.trading.note);
  if (myStr?.weaknesses.length) advice.push(`Weakest starting group vs league median: ${myStr.weaknesses.join(', ')}.`);
  return { label, playoff_pct: pct ?? null, advice, bench_depth_rank: depthRank };
}

export function transactionsFeed(ctx, limit = 25) {
  const tx = ctx.snaps.tx?.data || [];
  const rosterName = rid => ctx.teamName(ctx.rosters.find(r => r.roster_id === rid));
  return tx.slice(0, limit).map(t => ({
    id: t.transaction_id, type: t.type, status: t.status, created: t.status_updated || t.created, week: t.leg,
    teams: (t.roster_ids || []).map(rosterName),
    adds: Object.entries(t.adds || {}).map(([pid, rid]) => ({ player: ctx.pinfo(pid)?.name || pid, pos: ctx.pinfo(pid)?.primary, to: rosterName(rid), mine: rid === ctx.myRoster?.roster_id })),
    drops: Object.entries(t.drops || {}).map(([pid, rid]) => ({ player: ctx.pinfo(pid)?.name || pid, pos: ctx.pinfo(pid)?.primary, from: rosterName(rid), mine: rid === ctx.myRoster?.roster_id })),
    faab: t.settings?.waiver_bid ?? null,
    involves_me: (t.roster_ids || []).includes(ctx.myRoster?.roster_id),
  }));
}

/** Compare our computed points with Sleeper's own per-player points for the last completed week. */
export function scoringCheck(ctx) {
  const weeks = Object.keys(ctx.snaps).filter(k => k.startsWith('mh:')).map(k => +k.slice(3)).sort((a, b) => b - a);
  if (!weeks.length) return { available: false, reason: 'No completed week stored yet.' };
  const wk = weeks[0];
  const rows = ctx.snaps[`mh:${wk}`].data;
  return { week: wk, rows, needs_stats: true };
}

export async function scoringCheckFull(env, ctx) {
  const base = scoringCheck(ctx);
  if (!base.available && base.available !== undefined) return base;
  const stats = await blobGet(env, `stats:${ctx.sc.season}:${base.week}`, null);
  if (!stats) return { available: false, reason: `Weekly stats for week ${base.week} not stored.` };
  let compared = 0, matched = 0; const mismatches = [];
  for (const row of base.rows) for (const [pid, sleeperPts] of Object.entries(row.players_points || {})) {
    const st = stats[pid];
    if (!st) continue;
    const mine = fantasyPoints(st, ctx.scoring, ctx.pinfo(pid)?.primary, { actual: true });
    compared++;
    if (Math.abs(mine - sleeperPts) <= 0.05) matched++;
    else if (mismatches.length < 8) mismatches.push({ player: ctx.pinfo(pid)?.name || pid, sleeper: sleeperPts, computed: mine });
  }
  return { available: compared > 0, week: base.week, compared, matched, match_rate: compared ? Math.round(1000 * matched / compared) / 10 : null, mismatches,
    note: 'Independent check: our deterministic scoring of raw weekly stats vs the per-player points Sleeper reports in matchups. Differences usually come from stat corrections or scoring keys missing from the stats feed.' };
}

export async function leagueDashboard(env, leagueId, shared) {
  const ctx = await buildContext(env, leagueId, shared);
  if (!ctx) return null;
  const table = teamTable(ctx);
  const matchup = matchupInfo(ctx);
  const lineup = lineupAnalysis(ctx, matchup);
  if (matchup) matchup.score = matchupScore(matchup, lineup?.optimal_total);
  const odds = playoffOdds(ctx);
  const strength = positionalStrength(ctx);
  const strat = strategy(ctx, odds, table, strength);
  const waivers = waiverAnalysis(ctx, { limit: 8 });
  const plan = weeklyPlan(ctx), ahead = lookAhead(ctx, plan?.pickups || []);
  const fetched = Object.fromEntries(Object.entries(ctx.snaps).filter(([k]) => !/^(mh|pw):/.test(k)).map(([k, v]) => [k, v.fetched_at]));
  const picks = (ctx.snaps.picks?.data || []).filter(p => p.owner_id === ctx.myRoster?.roster_id || p.previous_owner_id === ctx.myRoster?.roster_id)
    .map(p => ({ season: p.season, round: p.round, original: ctx.teamName(ctx.rosters.find(r => r.roster_id === p.roster_id)), own: p.owner_id === ctx.myRoster?.roster_id }));
  return {
    league: {
      id: ctx.leagueId, name: ctx.league.name, season: ctx.league.season, status: ctx.league.status, total_rosters: ctx.league.total_rosters,
      type: ctx.leagueType, format: ctx.formatTags, roster_positions: ctx.league.roster_positions, scoring_settings: ctx.scoring,
      playoff_week_start: ctx.settingsL.playoff_week_start, playoff_teams: ctx.settingsL.playoff_teams, trade_deadline: ctx.settingsL.trade_deadline, trading: ctx.trading,
      waiver_type: waivers.waiver_type, waiver_budget: ctx.settingsL.waiver_budget, sleeper_url: sleeperLeagueUrl(ctx.leagueId),
    },
    me: ctx.myRoster ? { roster_id: ctx.myRoster.roster_id, team: ctx.teamName(ctx.myRoster) } : null,
    season: ctx.sc, standings: table.map(t => ({ ...t, playoff_pct: odds.teams?.find(o => o.roster_id === t.roster_id)?.playoff_pct ?? null, proj_wins: odds.teams?.find(o => o.roster_id === t.roster_id)?.proj_wins ?? null,
      strengths: strength.teams[t.roster_id]?.strengths || [], weaknesses: strength.teams[t.roster_id]?.weaknesses || [] })),
    matchup, lineup, plan, ahead, waivers, playoff: { available: odds.available, assumptions: odds.assumptions || [], reason: odds.reason || null, sims: odds.sims, status: ctx.playoffs, stakes: odds.stakes || null, next_week: odds.next_week ?? null, if_win: odds.if_win ?? null, if_lose: odds.if_lose ?? null, rooting: odds.rooting || [] },
    strategy: strat, strength: strength.teams[ctx.myRoster?.roster_id] || null,
    transactions: transactionsFeed(ctx), draft_picks: picks, scoring_check: await scoringCheckFull(env, ctx),
    sources: {
      league_data: { ...SOURCES.sleeper, fetched },
      projections: { ...SOURCES.sleeper_proj, fetched_at: ctx.shared.meta.proj?.updated_at || null },
      projections_espn: { ...SOURCES.espn_proj, fetched_at: ctx.shared.meta.espnProj?.updated_at || null, used: ctx.shared.espnFresh },
      players: { ...SOURCES.sleeper, fetched_at: ctx.shared.meta.players?.updated_at || null },
      kickoffs: { ...SOURCES.espn_scoreboard, fetched_at: ctx.shared.meta.games?.updated_at || null, known: ctx.scheduleKnown },
      lines: { ...SOURCES.espn_odds, fetched_at: ctx.shared.meta.games?.updated_at || null },
      weather: { ...SOURCES.open_meteo, fetched_at: ctx.shared.meta.extras?.wx?.updated_at || null },
      practice: { ...SOURCES.nflverse_injuries, fetched_at: ctx.shared.meta.extras?.practice?.updated_at || null },
      news: { ...SOURCES.espn_news, fetched_at: ctx.shared.meta.extras?.news?.updated_at || null },
      expected_points: { ...SOURCES.ffopportunity, fetched_at: ctx.shared.meta.extras?.xfp?.updated_at || null },
      market: { ...SOURCES.fantasycalc, fetched_at: ctx.marketAt, format: marketCompare(ctx, [], []).format },
    },
  };
}

/** Ranked actions for one league (used by overview, briefing and alerts). */
/** "Bench A, B · Start C (TE), D (FLEX)" from slot-level moves. */
export function lineupMoveText(lineup) {
  const outs = lineup.moves.filter(m => m.out && !lineup.moves.some(x => x.in?.id === m.out.id)).map(m => m.out.name);
  const ins = lineup.moves.filter(m => m.in && !m.moved).map(m => `${m.in.name} (${m.slot})`);
  const shifts = lineup.moves.filter(m => m.in && m.moved).map(m => `move ${m.in.name} to ${m.slot}`);
  return [outs.length && `Bench ${outs.join(', ')}`, ins.length && `Start ${ins.join(', ')}`, shifts.length && shifts.join(', ')].filter(Boolean).join(' · ') || 'No changes';
}

export function leagueActions(ctx, settings) {
  const actions = [];
  const matchup = matchupInfo(ctx);
  const lineup = lineupAnalysis(ctx, matchup);
  if (matchup) matchup.score = matchupScore(matchup, lineup?.optimal_total);
  // No fantasy game this week (playoff bye, eliminated): the lineup doesn't count, so nothing to fix.
  if (lineup && ctx.playoffs?.plays !== false) {
    // Questionable starters stay 'info' here; alerts.js promotes them to 'important' near kickoff.
    for (const is of lineup.issues.filter(i => i.severity !== 'info' || i.type === 'risk')) {
      const repl = lineup.changes.find(c => c.bench?.id === is.player) || (is.type === 'risk' ? null : lineup.changes[0]);
      const inOptimal = new Set(lineup.optimal.map(p => p?.id));
      const backup = !repl && is.slot ? lineup.bench.filter(b => b && !inOptimal.has(b.id) && !b.bye && !b.locked && !['Out', 'IR', 'Doubtful'].includes(b.inj) && eligible(is.slot, [b.pos]))
        .sort((a, b) => (b.proj ?? b.avg ?? 0) - (a.proj ?? a.avg ?? 0))[0] : null;
      const plan = lineup.game_plan.plans.find(x => x.player.id === is.player);
      const fallback = plan ? planText(plan) : is.type === 'risk'
        ? `Still your best start; check the status before kickoff${backup ? `; best bench backup: ${backup.name} (${backup.proj ?? '—'} proj)` : ''}`
        : backup ? `Start ${backup.name} (${backup.proj ?? '—'} proj) instead` : 'Find a replacement (no eligible bench option)';
      actions.push({ severity: is.severity, category: is.type === 'risk' ? 'injury' : 'lineup', kind: is.type, player: is.player,
        title: is.text, action: repl ? `Start ${repl.start.name} (${repl.start.proj ?? '—'} proj) instead` : fallback, gain: repl?.gain ?? null,
        deadline: is.player ? ctx.pinfo(is.player)?.kickoff : null });
    }
    if (lineup.gain >= (settings?.lineup_alert_threshold ?? 3)) {
      actions.push({ severity: 'important', category: 'lineup', kind: 'optimize', title: `Lineup can gain +${lineup.gain} projected pts`,
        action: lineupMoveText(lineup), gain: lineup.gain, moves: lineup.moves,
        deadline: lineup.act_by,
        fingerprint: lineup.changes.map(c => `${c.start.id}>${c.bench?.id}`).sort().join(',') });
    }
  }
  const wv = waiverAnalysis(ctx, { limit: 3 });
  const top = wv.candidates[0];
  if (top && top.score >= (settings?.waiver_alert_threshold ?? 4)) {
    actions.push({ severity: 'important', category: 'waiver', kind: 'waiver', player: top.player.id, title: `Add ${top.player.name} (${top.player.pos}, ${top.player.team})`,
      action: `${top.drop ? `Drop ${top.drop.name}. ` : ''}${top.reasons[0] || ''}${top.faab_bid ? `. Suggested FAAB ${top.faab_bid.low === top.faab_bid.high ? `$${top.faab_bid.low}` : `$${top.faab_bid.low}–$${top.faab_bid.high}`}` : ''}`, gain: top.score, deadline: null });
  } else if (top) {
    actions.push({ severity: 'info', category: 'waiver', kind: 'waiver', player: top.player.id, title: `Best available: ${top.player.name} (${top.player.pos})`, action: top.reasons[0] || '', gain: top.score });
  }
  const rank = { critical: 0, important: 1, info: 2 };
  actions.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.gain ?? 0) - (a.gain ?? 0));
  return { actions, lineup, matchup, waivers: wv };
}

export async function overview(env) {
  const shared = await loadShared(env);
  const leagues = await activeLeagues(env);
  const out = [], queue = [], ctxs = [];
  for (const l of leagues) {
    const ctx = await buildContext(env, l.league_id, shared);
    if (!ctx) { out.push({ league_id: l.league_id, name: l.name, error: 'No data yet — run a refresh.' }); continue; }
    ctxs.push(ctx);
    const { actions, lineup, matchup, waivers } = leagueActions(ctx, shared.settings);
    const table = teamTable(ctx);
    const odds = playoffOdds(ctx);
    const meRow = table.find(t => t.is_me);
    out.push({
      league_id: l.league_id, name: ctx.league.name, format: ctx.formatTags, type: ctx.leagueType, sleeper_url: sleeperLeagueUrl(l.league_id),
      record: meRow ? `${meRow.wins}-${meRow.losses}${meRow.ties ? `-${meRow.ties}` : ''}` : null, rank: meRow?.rank ?? null, teams: table.length,
      pf: meRow?.pf ?? null, playoff_pct: odds.teams?.find(t => t.roster_id === meRow?.roster_id)?.playoff_pct ?? null,
      playoff_status: ctx.playoffs, playoff_stakes: odds.stakes || null,
      matchup: matchup?.opponent ? { opponent: matchup.opponent?.team, my_projected: lineup?.optimal_total ?? matchup.my_projected, opp_projected: matchup.opp_projected, score: matchup.score, my_points: matchup.my_points, opp_points: matchup.opp_points, chance: matchup.chance } : null,
      lineup_gain: lineup?.gain ?? null, issues: lineup?.issues.filter(i => i.severity !== 'info').length ?? 0,
      top_waiver: waivers.candidates[0] ? { name: waivers.candidates[0].player.name, pos: waivers.candidates[0].player.pos, score: waivers.candidates[0].score } : null,
    });
    for (const a of actions) queue.push({ ...a, league_id: l.league_id, league_name: ctx.league.name });
  }
  // Cross-league: good players I roster somewhere that are available elsewhere.
  const cross = [];
  for (const ctx of ctxs) {
    const mine = new Set((ctx.myRoster?.players || []));
    for (const other of ctxs) {
      if (other === ctx) continue;
      for (const pid of mine) {
        if (other.owner[pid] !== undefined) continue;
        const p = other.pinfo(pid);
        if (!p || p.ros < 6) continue;
        cross.push({ player: card(other, pid), available_in: other.league.name, available_league_id: other.leagueId, rostered_by_you_in: ctx.league.name, avg_in_that_league: p.avg });
      }
    }
  }
  cross.sort((a, b) => (b.avg_in_that_league ?? 0) - (a.avg_in_that_league ?? 0));
  const rank = { critical: 0, important: 1, info: 2 };
  queue.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.gain ?? 0) - (a.gain ?? 0));
  return { season: shared.sc, leagues: out, action_queue: queue.slice(0, 30), cross_league: cross.slice(0, 10), settings: { timezone: shared.settings.timezone } };
}
