// Second projection source (ESPN) and the blend used for lineup values.
// Why a blend: averaging independent projections has beaten single sources in published
// tests, and did (slightly) in our own 2026 backtest. See docs/improvement-log.md.
import { fantasyPoints } from './scoring.js';
import { normTeam } from './sources.js';

const ESPN_POS = { 1: 'QB', 2: 'RB', 3: 'WR', 4: 'TE', 5: 'K', 16: 'DEF' };
// ESPN pro team ids -> abbreviations (team defenses are keyed by team in Sleeper).
const ESPN_TEAM = { 1: 'ATL', 2: 'BUF', 3: 'CHI', 4: 'CIN', 5: 'CLE', 6: 'DAL', 7: 'DEN', 8: 'DET', 9: 'GB', 10: 'TEN', 11: 'IND', 12: 'KC', 13: 'LV', 14: 'LAR', 15: 'MIA', 16: 'MIN', 17: 'NE', 18: 'NO', 19: 'NYG', 20: 'NYJ', 21: 'PHI', 22: 'ARI', 23: 'PIT', 24: 'LAC', 25: 'SF', 26: 'SEA', 27: 'TB', 28: 'WAS', 29: 'CAR', 30: 'JAX', 33: 'BAL', 34: 'HOU' };

// ESPN stat ids -> Sleeper stat keys. Only ids whose meaning is certain are listed.
const OFFENSE = { 0: 'pass_att', 1: 'pass_cmp', 2: 'pass_inc', 3: 'pass_yd', 4: 'pass_td', 19: 'pass_2pt', 20: 'pass_int', 23: 'rush_att', 24: 'rush_yd', 25: 'rush_td', 26: 'rush_2pt',
  42: 'rec_yd', 43: 'rec_td', 44: 'rec_2pt', 53: 'rec', 68: 'fum', 72: 'fum_lost' };
const KICKER = { 74: 'fgm_50p', 77: 'fgm_40_49', 80: 'fgm_30_39', 83: 'fgm', 85: 'fgmiss', 86: 'xpm', 88: 'xpmiss' };
const DEFENSE = { 95: 'int', 96: 'fum_rec', 97: 'blk_kick', 98: 'safe', 99: 'sack', 106: 'ff', 120: 'pts_allow', 127: 'yds_allow', 89: 'pts_allow_0', 90: 'pts_allow_1_6', 91: 'pts_allow_7_13', 123: 'pts_allow_28_34' };

/** One ESPN projected stat line -> Sleeper stat keys, so the same league scoring applies. Null when ESPN has no projection. */
export function espnStatLine(stats, pos) {
  if (!stats || !Object.keys(stats).length) return null;
  const n = id => (typeof stats[id] === 'number' ? stats[id] : 0);
  const out = {};
  for (const [id, key] of Object.entries(pos === 'K' ? KICKER : pos === 'DEF' ? DEFENSE : OFFENSE)) if (typeof stats[id] === 'number') out[key] = stats[id];
  // ESPN has one "under 40 yards" bucket; leagues score those distances alike, so it all goes in 30-39.
  if (pos === 'K') { out.fgm_0_19 = 0; out.fgm_20_29 = 0; }
  if (pos === 'DEF') {
    // ESPN's 14-17 / 18-21 / 22-27 tiers vs Sleeper's 14-20 / 21-27: 18-21 is split 3:1.
    out.pts_allow_14_20 = n(92) + 0.75 * n(121); out.pts_allow_21_27 = 0.25 * n(121) + n(122); out.pts_allow_35p = n(124) + n(125);
    out.def_td = n(103) + n(104) + n(93); out.def_st_td = n(101) + n(102);
  }
  return out;
}

const normName = s => String(s || '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').replace(/ /g, '');

/**
 * ESPN kona_player_info payload -> { [sleeper id]: Sleeper-keyed stat line }.
 * Players join on the ESPN id (ID map, then Sleeper's own espn_id), else on a unique name + position + team.
 */
export function parseEspnProjections(data, week, players, espnToSleeper = {}) {
  const ids = { ...espnToSleeper }, byName = {};
  for (const [pid, p] of Object.entries(players || {})) {
    if (p.e) ids[String(p.e)] ??= pid;
    (byName[`${normName(p.n)}|${p.p}|${p.t}`] ||= []).push(pid);
  }
  const out = {}; let unmatched = 0;
  for (const row of data?.players || []) {
    const p = row.player || {}, pos = ESPN_POS[p.defaultPositionId];
    if (!pos) continue;
    const line = espnStatLine((p.stats || []).find(s => s.statSourceId === 1 && s.statSplitTypeId === 1 && s.scoringPeriodId === week)?.stats, pos);
    if (!line) continue;
    const team = normTeam(ESPN_TEAM[p.proTeamId]);
    let pid = pos === 'DEF' ? team : ids[String(p.id)];
    if (!pid) { const hit = byName[`${normName(p.fullName)}|${pos}|${team}`]; if (hit?.length === 1) pid = hit[0]; }
    if (!pid) { unmatched++; continue; }
    out[pid] = line;
  }
  return { out, unmatched };
}

/**
 * League-scored projection from both sources. `proj` is their plain average when both exist,
 * else whichever one exists. Stats ESPN does not publish (e.g. yardage-bonus odds) are taken
 * from Sleeper's line, so leagues that score them compare like with like.
 */
export function blendProjection(sleeperStats, espnStats, scoring, pos) {
  const sleeper = sleeperStats ? fantasyPoints(sleeperStats, scoring, pos, { actual: false }) : null;
  let espn = null;
  if (espnStats) {
    const base = { ...(sleeperStats || {}) };
    for (const k of ['bonus_rec_rb', 'bonus_rec_wr', 'bonus_rec_te']) delete base[k]; // re-derived from ESPN's receptions
    espn = fantasyPoints({ ...base, ...espnStats }, scoring, pos, { actual: false });
  }
  const proj = sleeper != null && espn != null ? (sleeper + espn) / 2 : sleeper ?? espn;
  return { proj, sleeper, espn };
}
