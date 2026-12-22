// Realistic synthetic Sleeper/ESPN data shaped like the real APIs, plus a fetch mock.
// Two leagues: a 12-team PPR redraft (FAAB) and a 12-team half-PPR superflex dynasty.

function prng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const rand = prng(42);
const TEAMS = ['ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE', 'DAL', 'DEN', 'DET', 'GB', 'HOU', 'IND', 'JAX', 'KC', 'LAC', 'LAR', 'LV', 'MIA', 'MIN', 'NE', 'NO', 'NYG', 'NYJ', 'PHI', 'PIT', 'SEA', 'SF', 'TB', 'TEN', 'WAS'];
const FIRST = ['Jalen', 'Marcus', 'Tyler', 'Devon', 'Chris', 'Jordan', 'Malik', 'Andre', 'Brandon', 'Cole', 'Darius', 'Evan', 'Gabe', 'Isaiah', 'Kyle', 'Luke', 'Nico', 'Omar', 'Quinn', 'Ray', 'Sam', 'Trey', 'Wes', 'Zach'];
const LAST = ['Adams', 'Brooks', 'Carter', 'Davis', 'Ellis', 'Foster', 'Grant', 'Hayes', 'Irving', 'Jones', 'King', 'Lewis', 'Moore', 'Nash', 'Owens', 'Price', 'Reed', 'Shaw', 'Turner', 'Vance', 'Walker', 'Young'];
export const SEASON = '2026', WEEK = 12, BYE_TEAMS = ['NYJ', 'SF'];

const DEPTH = { QB: 3, RB: 5, WR: 7, TE: 3, K: 1 };
export const players = {};
const quality = Object.fromEntries(TEAMS.map(t => [t, 0.8 + rand() * 0.45]));
let n = 1000;
for (const t of TEAMS) {
  for (const [pos, k] of Object.entries(DEPTH)) for (let d = 1; d <= k; d++) {
    const id = String(n++);
    players[id] = { player_id: id, first_name: FIRST[Math.floor(rand() * FIRST.length)], last_name: LAST[Math.floor(rand() * LAST.length)], position: pos, fantasy_positions: [pos], team: t, active: true, status: 'Active',
      injury_status: null, age: 22 + Math.floor(rand() * 12), years_exp: Math.floor(rand() * 10), depth_chart_order: d, search_rank: 0, espn_id: String(4000000 + n), news_updated: Date.now() - 86400e3 };
    players[id].full_name = `${players[id].first_name} ${players[id].last_name}`;
  }
  players[t] = { player_id: t, first_name: t, last_name: 'Defense', position: 'DEF', fantasy_positions: ['DEF'], team: t, active: true, status: 'Active', injury_status: null, search_rank: 0 };
  players[`OL${t}`] = { player_id: `OL${t}`, full_name: 'Offensive Lineman', position: 'OT', fantasy_positions: ['OL'], team: t, active: true };
}
const MEANS = {
  QB: [{ pass_yd: 255, pass_td: 1.9, pass_int: 0.8, rush_yd: 18, rush_td: 0.15, pass_att: 34, rush_att: 4 }, { pass_yd: 40, pass_td: 0.2, pass_att: 6 }, { pass_yd: 5, pass_att: 1 }],
  RB: [{ rush_yd: 72, rush_td: 0.55, rec: 3.2, rec_yd: 24, rec_td: 0.12, rec_tgt: 4, rush_att: 16 }, { rush_yd: 38, rush_td: 0.25, rec: 2, rec_yd: 14, rec_tgt: 2.5, rush_att: 8 }, { rush_yd: 14, rec: 0.8, rec_yd: 5, rec_tgt: 1, rush_att: 3 }, { rush_yd: 4, rush_att: 1 }, { rush_yd: 2, rush_att: 0.5 }],
  WR: [{ rec: 6.2, rec_yd: 82, rec_td: 0.5, rec_tgt: 9 }, { rec: 4.6, rec_yd: 58, rec_td: 0.35, rec_tgt: 7 }, { rec: 3.1, rec_yd: 37, rec_td: 0.2, rec_tgt: 5 }, { rec: 1.4, rec_yd: 16, rec_td: 0.08, rec_tgt: 2 }, { rec: 0.6, rec_yd: 7, rec_tgt: 1 }, { rec: 0.3, rec_yd: 3 }, { rec: 0.1, rec_yd: 1 }],
  TE: [{ rec: 4.6, rec_yd: 48, rec_td: 0.38, rec_tgt: 6 }, { rec: 1.6, rec_yd: 15, rec_td: 0.1, rec_tgt: 2 }, { rec: 0.4, rec_yd: 4 }],
  K: [{ fgm_20_29: 0.5, fgm_30_39: 0.7, fgm_40_49: 0.55, fgm_50p: 0.25, xpm: 2.4, fgmiss: 0.3 }],
  DEF: [{ sack: 2.6, int: 0.8, fum_rec: 0.6, def_td: 0.15, pts_allow: 21, yds_allow: 335 }],
};
const SNAPS = { 1: 55, 2: 28, 3: 10, 4: 4, 5: 2, 6: 1, 7: 1 };
function statLine(pid, noise) {
  const p = players[pid];
  const m = MEANS[p.position]?.[(p.depth_chart_order || 1) - 1] || MEANS[p.position]?.[0];
  if (!m) return null;
  const q = quality[p.team];
  const s = {};
  for (const [k, v] of Object.entries(m)) {
    let x = k === 'pts_allow' || k === 'yds_allow' ? v / q : v * q;
    if (noise) x = x * (0.35 + rand() * 1.3);
    s[k] = k.includes('_td') || k.startsWith('fgm') || k === 'xpm' || k === 'int' || k === 'fum_rec' || k === 'sack' || k === 'pass_int' || k === 'rec' || k.endsWith('_att') || k === 'rec_tgt'
      ? (noise ? Math.round(x) : Math.round(x * 10) / 10) : Math.round(x * (noise ? 1 : 10)) / (noise ? 1 : 10);
  }
  if (p.position !== 'DEF' && p.position !== 'K') { s.off_snp = Math.round((SNAPS[p.depth_chart_order] || 1) * (noise ? 0.85 + rand() * 0.3 : 1)); s.tm_off_snp = 64; }
  if (noise) s.gp = 1;
  return s;
}
// Search rank by expected PPR value.
const roughPts = s => (s.pass_yd || 0) * 0.04 + (s.pass_td || 0) * 4 + (s.rush_yd || 0) * 0.1 + (s.rush_td || 0) * 6 + (s.rec || 0) + (s.rec_yd || 0) * 0.1 + (s.rec_td || 0) * 6 + (s.xpm || 0) + ((s.fgm_30_39 || 0) + (s.fgm_40_49 || 0)) * 3.5 + (s.sack || 0) + (s.int || 0) * 2;
const ranked = Object.keys(players).filter(id => MEANS[players[id].position]).sort((a, b) => roughPts(statLine(b, false)) - roughPts(statLine(a, false)));
ranked.forEach((id, i) => { players[id].search_rank = i + 1; });

// NFL schedule: rotating pairings; BYE_TEAMS sit out week 12.
export const schedule = [];
for (let w = 1; w <= 18; w++) {
  const pool = TEAMS.filter(t => !(w === WEEK && BYE_TEAMS.includes(t)) && !(w === 9 && ['ARI', 'ATL'].includes(t)));
  const rot = pool.map((_, i) => pool[(i + w) % pool.length]);
  for (let i = 0; i + 1 < rot.length; i += 2) schedule.push({ week: w, date: `2026-11-${String(10 + (w % 18)).padStart(2, '0')}`, home: rot[i], away: rot[i + 1], status: w < WEEK ? 'complete' : 'pre_game', game_id: `${w}${i}` });
}
const weekGames = w => schedule.filter(g => g.week === w);
const playsIn = (team, w) => weekGames(w).some(g => g.home === team || g.away === team);

export const statsByWeek = {};
for (let w = 1; w < WEEK; w++) {
  statsByWeek[w] = [];
  for (const pid of Object.keys(players)) { const p = players[pid]; if (!MEANS[p.position] || !playsIn(p.team, w)) continue; statsByWeek[w].push({ player_id: pid, week: w, season: SEASON, stats: statLine(pid, true) }); }
}
export const projections = Object.keys(players).filter(pid => MEANS[players[pid].position] && playsIn(players[pid].team, WEEK))
  .map(pid => ({ player_id: pid, week: WEEK, season: SEASON, team: players[pid].team, stats: { ...statLine(pid, false), pts_ppr: 0 }, player: { first_name: players[pid].first_name, last_name: players[pid].last_name, position: players[pid].position, team: players[pid].team, injury_status: players[pid].injury_status } }));

// Later weeks: the same players and stats (a test can scale one player's week through net.future[week][id]).
const futureProjections = w => (w < WEEK || w > 18 ? [] : Object.keys(players).filter(pid => MEANS[players[pid].position] && playsIn(players[pid].team, w)).map(pid => {
  const k = net.future?.[w]?.[pid] ?? 1, stats = Object.fromEntries(Object.entries(statLine(pid, false)).map(([key, v]) => [key, key.endsWith('_allow') ? v : v * k]));
  return { player_id: pid, week: w, season: SEASON, team: players[pid].team, stats, player: { first_name: players[pid].first_name, last_name: players[pid].last_name, position: players[pid].position, team: players[pid].team, injury_status: null } };
}));

// ESPN scoreboard for the current week: one game already kicked off (locks), the rest in the future.
const thursdayGame = weekGames(WEEK)[0];
export const LOCKED_TEAMS = [thursdayGame.home, thursdayGame.away];
export function espnScoreboard() {
  return { events: weekGames(WEEK).map((g, i) => ({ id: `e${i}`, date: new Date(Date.now() + (i === 0 ? -3600e3 : net.kickoffHours * 3600e3 + i * 600e3)).toISOString(),
    status: { type: { state: i === 0 ? 'in' : 'pre', shortDetail: i === 0 ? '2nd Qtr' : 'Sun 1:00 PM' } },
    competitions: [{ competitors: [{ homeAway: 'home', team: { abbreviation: g.home === 'WAS' ? 'WSH' : g.home }, score: '7' }, { homeAway: 'away', team: { abbreviation: g.away === 'WAS' ? 'WSH' : g.away }, score: '3' }],
      // Real ESPN shape: line as "TEAM -3.5" + overUnder; KC's game is a shootout. Odd-numbered games are outdoors.
      odds: i === 0 ? [] : [{ details: `${g.home === 'WAS' ? 'WSH' : g.home} -3.5`, overUnder: [g.home, g.away].includes('KC') ? 56 : 44, provider: { name: 'DraftKings' } }],
      venue: { fullName: `${g.home} Stadium`, indoor: i % 2 === 0, address: { city: 'Testville', state: 'MO', country: 'USA' } } }] })) };
}

// ---------- Extra sources (ESPN news, nflverse CSVs, FantasyCalc, Open-Meteo) ----------
const gsis = pid => `00-${pid}`;
const espnMapId = id => `9${id}`;
const ESPN_IDS = { pass_yd: 3, pass_td: 4, pass_int: 20, rush_yd: 24, rush_td: 25, rec_yd: 42, rec_td: 43, rec: 53, fum_lost: 72 };
const ESPN_POSID = { QB: 1, RB: 2, WR: 3, TE: 4 };
const ESPN_TEAMID = { KC: 12, SEA: 26, MIA: 15, DEN: 7 };
function espnPlayers(week) {
  return (week === WEEK ? projections : futureProjections(week)).filter(r => ESPN_POSID[players[r.player_id]?.position] && !net.espnDrop.has(r.player_id)).map(r => {
    const p = players[r.player_id], k = net.espnScale[r.player_id] ?? 1, stats = {};
    for (const [key, id] of Object.entries(ESPN_IDS)) if (typeof r.stats[key] === 'number') stats[id] = r.stats[key] * k;
    return { player: { id: net.espnUnknown.has(r.player_id) ? 777000 + +r.player_id : +espnMapId(r.player_id), fullName: `${p.full_name} Jr.`, defaultPositionId: ESPN_POSID[p.position], proTeamId: ESPN_TEAMID[p.team] || 0,
      stats: [{ statSourceId: 0, statSplitTypeId: 1, scoringPeriodId: week, stats: { 53: 99 } }, { statSourceId: 1, statSplitTypeId: 1, scoringPeriodId: week, stats }] } };
  });
}
function extraFeed(u) {
  const p = u.pathname;
  if (u.host === 'site.api.espn.com' && p.endsWith('/nfl/news')) {
    return { articles: [{ headline: `${players[MY.qb].full_name} limited by ankle soreness`, description: 'Expected to play.', published: new Date(Date.now() - 3600e3).toISOString(), links: { web: { href: 'https://www.espn.com/nfl/story/_/id/1' } }, categories: [{ type: 'athlete', athleteId: Number(players[MY.qb].espn_id) }] }] };
  }
  // ESPN projections: the same numbers as Sleeper's unless a test changes them (net.espnScale / net.espnDrop).
  // Half the players carry an id that only the ID map knows; a few are unknown ids matched by name.
  if (u.host === 'lm-api-reads.fantasy.espn.com') return { players: espnPlayers(+u.searchParams.get('scoringPeriodId')) };
  if (u.host === 'geocoding-api.open-meteo.com') return { results: [{ latitude: 39.05, longitude: -94.48, admin1: 'Missouri' }] };
  if (u.host === 'api.open-meteo.com') {
    const n = u.searchParams.get('latitude').split(',').length;
    const start = new Date(); start.setUTCMinutes(0, 0, 0);
    const time = Array.from({ length: 168 }, (_, h) => new Date(start.getTime() + h * 3600e3).toISOString().slice(0, 13) + ':00');
    const one = { hourly: { time, wind_speed_10m: time.map(() => 22), wind_gusts_10m: time.map(() => 31), precipitation_probability: time.map(() => 20), temperature_2m: time.map(() => 38) } };
    return n > 1 ? Array.from({ length: n }, () => one) : one;
  }
  if (u.host === 'github.com' && p.endsWith('db_playerids.csv')) {
    return 'gsis_id,sleeper_id,espn_id,name\n' + Object.keys(players).filter(id => /^\d+$/.test(id)).map(id => `${gsis(id)},${id},${espnMapId(id)},"${players[id].full_name}"`).join('\n') + '\n';
  }
  if (u.host === 'github.com' && /injuries_\d+\.csv$/.test(p)) {
    const row = (pid, status, practice) => `${SEASON},REG,REG,${players[pid].team},${WEEK},${gsis(pid)},${players[pid].position},"${players[pid].full_name}",x,y,Hamstring,,${status},Hamstring,,${practice}`;
    return 'season,season_type,game_type,team,week,gsis_id,position,full_name,first_name,last_name,report_primary_injury,report_secondary_injury,report_status,practice_primary_injury,practice_secondary_injury,practice_status\n'
      + [row(MY.wr2, 'Questionable', 'Did Not Participate In Practice'), row(MY.te, 'Questionable', 'Full Participation in Practice')].join('\n') + '\n';
  }
  if (u.host === 'github.com' && /ep_weekly_\d+\.csv$/.test(p)) {
    const lines = [];
    for (let w = WEEK - 4; w < WEEK; w++) lines.push(`${SEASON},${w},${gsis(MY.benchRb)},RB,12.0,6.0`);
    return 'season,week,player_id,position,total_fantasy_points_exp,total_fantasy_points\n' + lines.join('\n') + '\n';
  }
  if (u.host === 'api.fantasycalc.com') return [...(u.searchParams.get('isDynasty') === 'true' ? pickValues : []), ...ranked.map((id, i) => ({ player: { sleeperId: id, name: players[id].full_name, position: players[id].position }, value: 10000 - i * 10, overallRank: i + 1, positionRank: 1, trend30Day: 0 }))];
  return null;
}

// ---------- Leagues ----------
const PPR = { pass_yd: 0.04, pass_td: 4, pass_int: -1, rush_yd: 0.1, rush_td: 6, rec: 1, rec_yd: 0.1, rec_td: 6, fum_lost: -2, pass_2pt: 2, rush_2pt: 2, rec_2pt: 2,
  fgm_20_29: 3, fgm_30_39: 3, fgm_40_49: 4, fgm_50p: 5, xpm: 1, fgmiss: -1, sack: 1, int: 2, fum_rec: 2, def_td: 6,
  pts_allow_0: 10, pts_allow_1_6: 7, pts_allow_7_13: 4, pts_allow_14_20: 1, pts_allow_21_27: 0, pts_allow_28_34: -1, pts_allow_35p: -4 };
const HALF_SF = { ...PPR, rec: 0.5, pass_td: 6, bonus_rec_te: 0.5 };
export const ME = { user_id: 'U1', username: 'testgm', display_name: 'TestGM', avatar: null };
export const FRIEND = { user_id: 'U100', username: 'friendgm', display_name: 'Manager1', avatar: null };

function makeLeague(id, name, scoring, positions, type, waiverType, myRosterId, myPicks) {
  const users = Array.from({ length: 12 }, (_, i) => (i + 1 === myRosterId ? { ...ME, metadata: { team_name: 'GM Test Squad' } } : { user_id: `U${100 + i}`, display_name: `Manager${i + 1}`, metadata: { team_name: `Team ${i + 1}` } }));
  const ownerOf = rid => users[rid - 1].user_id;
  const taken = new Set(myPicks);
  const rosterSize = positions.filter(p => p !== 'IR' && p !== 'TAXI').length;
  const draftable = ranked.filter(pid => !taken.has(pid) && positions.includes(players[pid].position) || (!taken.has(pid) && ['RB', 'WR', 'TE'].includes(players[pid].position)));
  const rosters = Array.from({ length: 12 }, (_, i) => ({ roster_id: i + 1, owner_id: ownerOf(i + 1), players: i + 1 === myRosterId ? [...myPicks] : [], starters: [], reserve: null, taxi: null,
    settings: { wins: 0, losses: 0, ties: 0, fpts: 0, fpts_decimal: 0, fpts_against: 0, fpts_against_decimal: 0, waiver_position: i + 1, waiver_budget_used: i * 3, total_moves: i } }));
  const needs = positions.filter(p => !['BN', 'IR', 'TAXI', 'FLEX', 'SUPER_FLEX'].includes(p));
  let k = 0;
  for (let round = 0; round < rosterSize; round++) for (const r of (round % 2 ? [...rosters].reverse() : rosters)) {
    if (r.roster_id === myRosterId) continue;
    const have = r.players.map(p => players[p].position);
    const missing = needs.filter(p => have.filter(x => x === p).length < needs.filter(x => x === p).length);
    let pick = draftable.find(pid => !taken.has(pid) && (missing.length && round >= rosterSize - missing.length - 2 ? missing.includes(players[pid].position) : positions.includes(players[pid].position) || ['RB', 'WR', 'TE'].includes(players[pid].position)));
    if (!pick) pick = draftable.find(pid => !taken.has(pid));
    taken.add(pick); r.players.push(pick); k++;
  }
  // naive starters for others: best by rank per slot
  const slots = positions.filter(p => !['BN', 'IR', 'TAXI'].includes(p));
  const elig = { QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'], FLEX: ['RB', 'WR', 'TE'], SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'] };
  for (const r of rosters) {
    if (r.roster_id === myRosterId) continue;
    const used = new Set();
    r.starters = slots.map(s => { const pid = r.players.filter(p => !used.has(p) && elig[s].includes(players[p].position)).sort((a, b) => players[a].search_rank - players[b].search_rank)[0] || '0'; used.add(pid); return pid; });
  }
  // schedule: round robin pairings by week (circle method)
  const ids = rosters.map(r => r.roster_id);
  const pairs = w => { const arr = [ids[0], ...ids.slice(1).map((_, i) => ids[1 + ((i + w) % 11)])]; const out = []; for (let i = 0; i < 6; i++) out.push([arr[i], arr[11 - i]]); return out; };
  const matchups = {};
  const indepPts = (s, pos) => {
    // Independent re-implementation of scoring for the cross-check (straight weights + DEF tiers + TE bonus).
    let t = 0; for (const [kk, v] of Object.entries(s)) if (scoring[kk]) t += v * scoring[kk];
    if (pos === 'TE' && scoring.bonus_rec_te) t += (s.rec || 0) * scoring.bonus_rec_te;
    if (pos === 'DEF') { const pa = s.pts_allow; const tier = pa === 0 ? 'pts_allow_0' : pa <= 6 ? 'pts_allow_1_6' : pa <= 13 ? 'pts_allow_7_13' : pa <= 20 ? 'pts_allow_14_20' : pa <= 27 ? 'pts_allow_21_27' : pa <= 34 ? 'pts_allow_28_34' : 'pts_allow_35p'; t += scoring[tier] || 0; }
    return Math.round(t * 100) / 100;
  };
  for (let w = 1; w <= 14; w++) {
    matchups[w] = [];
    pairs(w).forEach(([a, b], mi) => {
      for (const rid of [a, b]) {
        const r = rosters[rid - 1];
        const pp = {};
        if (w < WEEK) for (const pid of r.players) { const row = statsByWeek[w].find(x => x.player_id === pid); if (row) pp[pid] = indepPts(row.stats, players[pid].position); }
        // Current week: players in the game that already kicked off have live points.
        if (w === WEEK) for (const pid of r.players) if (LOCKED_TEAMS.includes(players[pid].team)) pp[pid] = 11.5;
        const pts = w < WEEK ? Math.round(Object.values(pp).sort((x, y) => y - x).slice(0, slots.length).reduce((x, y) => x + y, 0) * 100) / 100 : (w === WEEK ? 21.4 : 0);
        const st = w <= WEEK ? r.starters : [];
        // Sleeper sends each starter's points in starters_points (0 for a starter who did not score).
        matchups[w].push({ roster_id: rid, matchup_id: mi + 1, points: pts, starters: st, starters_points: st.map(pid => pp[pid] ?? 0), players: r.players, players_points: pp });
      }
    });
    if (w < WEEK) pairs(w).forEach(([a, b]) => {
      const ma = matchups[w].find(x => x.roster_id === a), mb = matchups[w].find(x => x.roster_id === b);
      const ra = rosters[a - 1].settings, rb = rosters[b - 1].settings;
      ra.fpts += Math.floor(ma.points); rb.fpts += Math.floor(mb.points); ra.fpts_against += Math.floor(mb.points); rb.fpts_against += Math.floor(ma.points);
      if (ma.points > mb.points) { ra.wins++; rb.losses++; } else { rb.wins++; ra.losses++; }
    });
  }
  const league = { league_id: id, name, season: SEASON, sport: 'nfl', status: 'in_season', season_type: 'regular', total_rosters: 12, scoring_settings: scoring, roster_positions: positions,
    settings: { type, waiver_type: waiverType, waiver_budget: 100, waiver_day_of_week: 2, playoff_week_start: 15, playoff_teams: 6, trade_deadline: 13, start_week: 1, leg: WEEK, last_scored_leg: WEEK - 1 } };
  return { league, users, rosters, matchups };
}

// My L1 team: hand-built to exercise byes, locks and a better bench option.
const pick = (team, pos, depth) => Object.keys(players).find(id => players[id].team === team && players[id].position === pos && (players[id].depth_chart_order || 1) === depth);
const L1_POS = ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'FLEX', 'K', 'DEF', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'IR'];
export const MY = {
  qb: pick('KC', 'QB', 1), rb1: pick(LOCKED_TEAMS[0], 'RB', 1), rb2: pick('MIA', 'RB', 3), wr1: pick('SF', 'WR', 1), wr2: pick('DAL', 'WR', 2), te: pick('BAL', 'TE', 1),
  flex: pick('CHI', 'WR', 4), k: pick('PHI', 'K', 1), def: 'PIT', benchRb: pick('DEN', 'RB', 1), benchWr: pick('SEA', 'WR', 2), lockedBench: pick(LOCKED_TEAMS[1], 'WR', 1),
  bench3: pick('TEN', 'TE', 2), bench4: pick('NO', 'QB', 2), bench5: pick('LV', 'RB', 4),
};
const myPicks1 = Object.values(MY);
export const L1 = makeLeague('L1', 'Sunday Funday PPR', PPR, L1_POS, 0, 2, 3, myPicks1);
L1.rosters[2].starters = [MY.qb, MY.rb1, MY.rb2, MY.wr1, MY.wr2, MY.te, MY.flex, MY.k, MY.def];
// Last season of L1 (linked through previous_league_id), finished: three weeks with known ≤0 starters.
L1.league.previous_league_id = 'L1P';
const L1P_STARTERS = [MY.qb, MY.rb1, MY.rb2, MY.wr1, MY.wr2, MY.te, MY.flex, MY.k, MY.def];
const l1pRow = (rid, mid, pts, starters = L1P_STARTERS) => ({ roster_id: rid, matchup_id: mid, points: 100, starters, starters_points: pts, players: starters.filter(p => p !== '0'), players_points: {} });
export const L1P = {
  league: { ...L1.league, league_id: 'L1P', season: '2025', status: 'complete', previous_league_id: null, settings: { ...L1.league.settings, last_scored_leg: 3, playoff_week_start: 3 } },
  users: L1.users, rosters: L1.rosters,
  matchups: {
    1: [l1pRow(3, 1, [20, 10, 0, 12, 8, 5, 7, 9, -2]), l1pRow(1, 1, [18, 11, 9, 12, 8, 5, 7, 9, 4])],
    2: [l1pRow(3, 1, [20, 10, 3, 12, 8, 5, 7, 9, 6]), l1pRow(1, 1, [18, 11, 9, 12, 8, 5, 7, -1.5, 4])],
    3: [l1pRow(3, 1, [20, 10, 3, 12, 8, 5, 0, 9, 6], [...L1P_STARTERS.slice(0, 6), '0', ...L1P_STARTERS.slice(7)]), l1pRow(1, 1, [18, 11, 9, 12, 8, 5, 7, 9, 4]),
      // A team with no game that week (eliminated, matchup_id null): its 0s never counted.
      l1pRow(5, null, [0, 0, 0, 0, 0, 0, 0, 0, 0])],
    4: [], // never played (season ended at week 3)
  },
};

const L2_POS = ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'FLEX', 'SUPER_FLEX', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'BN', 'IR', 'TAXI', 'TAXI'];
const myPicks2 = [pick('BUF', 'QB', 1), pick('CIN', 'QB', 1), pick('ATL', 'RB', 1), pick('HOU', 'RB', 2), pick('MIN', 'WR', 1), pick('LAR', 'WR', 2), pick('TB', 'WR', 3), pick('DET', 'TE', 1), pick('IND', 'RB', 2), pick('NYG', 'WR', 2), pick('CAR', 'RB', 3), pick('JAX', 'TE', 2), pick('ARI', 'WR', 3), pick('CLE', 'QB', 2), pick('NE', 'RB', 3), pick('LAC', 'WR', 4), pick('GB', 'TE', 2)].filter(Boolean);
export const L2 = makeLeague('L2', 'Dynasty Superflex Society', HALF_SF, L2_POS, 2, 0, 7, myPicks2);
{ const r = L2.rosters[6]; r.starters = [myPicks2[0], myPicks2[2], myPicks2[3], myPicks2[4], myPicks2[5], myPicks2[6], myPicks2[7], myPicks2[8], myPicks2[1]]; }

export const transactions = {
  L1: { [WEEK]: [{ transaction_id: 'T1', type: 'trade', status: 'complete', leg: WEEK, created: Date.now() - 7200e3, status_updated: Date.now() - 7200e3, roster_ids: [1, 2], adds: { [L1.rosters[0].players[3]]: 2, [L1.rosters[1].players[4]]: 1 }, drops: { [L1.rosters[0].players[3]]: 1, [L1.rosters[1].players[4]]: 2 }, settings: null }], [WEEK - 1]: [{ transaction_id: 'T0', type: 'waiver', status: 'complete', leg: WEEK - 1, created: Date.now() - 5 * 86400e3, roster_ids: [3], adds: { [MY.bench5]: 3 }, drops: null, settings: { waiver_bid: 7 } }] },
  L2: { [WEEK]: [], [WEEK - 1]: [] },
};

// Retry waits are real time that proves nothing here: run them at once (request timeouts keep their length).
const realTimeout = globalThis.setTimeout;
export const fastRetries = () => { globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, ms < 15000 ? Math.min(ms, 2) : ms, ...a); };

// ---------- fetch mock ----------
// kickoffHours: how far ahead the unlocked games kick off. projStub: player ids whose projection row
// is an empty stub, the way real Sleeper publishes some Questionable players (seen live, week 11 2026).
// Draft picks as FantasyCalc publishes them (ids seen 2026-12-21): plain ids count rounds from 1, tiered ids from 0.
const pickValues = [2027, 2028].flatMap(y => [1, 2, 3, 4].flatMap(r => [[`FP_${y}_${r}`, 3000 / r - (y - 2027) * 200], ...(y === 2027 ? [['early', 1.4], ['mid', 1.1], ['late', 0.9]].map(([t, k]) => [`FP_${y}_${t}_${r - 1}`, Math.round(3000 * k / r)]) : [])]))
  .map(([sleeperId, value]) => ({ player: { sleeperId, name: sleeperId, position: 'PICK' }, value: Math.round(value), overallRank: 1, positionRank: 1, trend30Day: 0 }));
export const net = { calls: [], fail: new Set(), emails: [], discord: [], mutate: null, kickoffHours: 72, projStub: new Set(), espnScale: {}, espnDrop: new Set(), espnUnknown: new Set() };
export function installFetch() {
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = (init.method || 'GET').toUpperCase();
    net.calls.push({ url, method });
    const ok = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    for (const f of net.fail) if (url.includes(f)) return new Response('upstream error', { status: 500 });
    if (url.startsWith('https://api.resend.com/emails')) { const b = JSON.parse(init.body); net.emails.push(b); return ok({ id: `email_${net.emails.length}` }); }
    const u = new URL(url);
    const p = u.pathname;
    const extra = extraFeed(u);
    if (extra != null) return typeof extra === 'string' ? new Response(extra, { status: 200, headers: { 'content-type': 'text/csv' } }) : ok(extra);
    if (u.host === 'api.sleeper.app' && p === '/v1/state/nfl') return ok({ week: net.week ?? WEEK, leg: net.week ?? WEEK, season: SEASON, season_type: net.seasonType || 'regular', display_week: net.week ?? WEEK, league_season: SEASON, previous_season: '2025' });
    if (u.host === 'discord.com' && p.startsWith('/api/webhooks/')) { net.discord.push({ url, body: JSON.parse(init.body) }); return new Response(null, { status: 204 }); }
    if (p === '/v1/user/testgm' || p === '/v1/user/U1') return ok(ME);
    // A second person: owns roster 1 in L1 (shared league) and follows only L1.
    if (p === '/v1/user/friendgm' || p === '/v1/user/U100') return ok(FRIEND);
    if (p.startsWith('/v1/user/') && p.split('/').length === 4) return new Response('null', { status: 200 });
    if (p === `/v1/user/U1/leagues/nfl/${SEASON}`) return ok([L1.league, L2.league]);
    if (p === `/v1/user/U100/leagues/nfl/${SEASON}`) return ok([L1.league]);
    const lm = p.match(/^\/v1\/league\/(L1P|L1|L2)(\/.*)?$/);
    if (lm) {
      const L = lm[1] === 'L1' ? L1 : lm[1] === 'L1P' ? L1P : L2; const rest = lm[2] || '';
      if (net.mutate) net.mutate(L);
      if (!rest) return ok(L.league);
      if (rest === '/rosters') return ok(L.rosters);
      if (rest === '/users') return ok(L.users);
      let m;
      if ((m = rest.match(/^\/matchups\/(\d+)$/))) return ok(L.matchups[m[1]] || []);
      if ((m = rest.match(/^\/transactions\/(\d+)$/))) return ok(transactions[lm[1]][m[1]] || []);
      if (rest === '/traded_picks') return ok(lm[1] === 'L2' ? [{ season: '2027', round: 1, roster_id: 4, previous_owner_id: 4, owner_id: 7 }] : []);
      if (rest === '/winners_bracket') return ok(net.brackets?.[lm[1]]?.w || []);
      if (rest === '/losers_bracket') return ok(net.brackets?.[lm[1]]?.l || []);
    }
    if (p === '/v1/players/nfl') return ok(players);
    if (p.startsWith('/v1/players/nfl/trending/add')) return ok(ranked.slice(150, 170).map((pid, i) => ({ player_id: pid, count: 5000 - i * 200 })));
    let m;
    if ((m = p.match(/^\/projections\/nfl\/(\d+)\/(\d+)$/))) return ok(+m[2] === WEEK ? projections.map(r => ({ ...r, ...(net.projStub.has(r.player_id) ? { stats: { adp_dd_ppr: 999 }, opponent: null } : {}), player: { ...r.player, injury_status: players[r.player_id].injury_status } })) : futureProjections(+m[2]));
    if ((m = p.match(/^\/stats\/nfl\/(\d+)\/(\d+)$/))) return ok(statsByWeek[+m[2]] || []);
    if (p === `/schedule/nfl/regular/${SEASON}`) return ok(schedule);
    if (u.host === 'site.api.espn.com') return ok(espnScoreboard());
    return new Response('not found', { status: 404 });
  };
}
