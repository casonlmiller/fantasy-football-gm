// Where a team stands in its fantasy playoffs, read from Sleeper's brackets (facts only, no odds).
// Checked against five completed seasons (Boomer Scoobs 2023-2025, CFFL 2024-2025): round r is played in week
// playoff_week_start + r - 1, and `p` marks a placement game (1 = championship, 3 = third place, ...).

/**
 * @returns null outside the playoffs or when the bracket can't be trusted yet, else
 *   { stage, label, round, rounds, week, opponent (roster id or null), plays (has a game this week), title_hopes }
 * stage: title | final | bye | placement | consolation | eliminated | missed | waiting
 */
export function playoffStatus({ mode, week, settings = {}, winners = [], losers = [], rosterId }) {
  const start = +settings.playoff_week_start;
  if (mode !== 'regular' || !start || !(week >= start) || !winners?.length || rosterId == null) return null;
  if (settings.playoff_round_type) return null; // multi-week rounds: week mapping not verified
  // Until the last regular-season week is scored, Sleeper's bracket is only a projection of the seeds.
  if (!(+settings.last_scored_leg >= start - 1)) return null;
  const round = week - start + 1, rounds = Math.max(...winners.map(m => m.r));
  if (round > rounds) return null;
  const has = m => m.t1 === rosterId || m.t2 === rosterId;
  const other = m => (m.t1 === rosterId ? m.t2 : m.t1) ?? null;
  const base = { round, rounds, week };
  const mine = winners.filter(has), now = mine.find(m => m.r === round);
  if (now) {
    const opponent = other(now), plays = true;
    if (now.p === 1) return { ...base, stage: 'final', label: 'Championship game', opponent, plays, title_hopes: true };
    if (now.p) return { ...base, stage: 'placement', label: `Playing for ${ordinal(now.p)} place`, opponent, plays, title_hopes: false };
    return { ...base, stage: 'title', label: `Playoffs, round ${round} of ${rounds}`, opponent, plays, title_hopes: true };
  }
  if (mine.length) {
    if (mine.every(m => m.r > round)) return { ...base, stage: 'bye', label: 'First-round bye', opponent: null, plays: false, title_hopes: true };
    const last = mine.reduce((a, b) => (b.r > a.r ? b : a));
    const pending = last.w == null || winners.some(m => m.r === round && [m.t1_from, m.t2_from].some(f => f && (last.w === rosterId ? f.w : f.l) === last.m));
    if (pending) return { ...base, stage: 'waiting', label: 'Playoffs: next opponent not set yet', opponent: null, plays: true, title_hopes: last.w !== null ? last.w === rosterId : null };
    return { ...base, stage: 'eliminated', label: 'Out of the playoffs', opponent: null, plays: false, title_hopes: false };
  }
  const cons = (losers || []).find(m => m.r === round && has(m));
  if (cons) return { ...base, stage: 'consolation', label: 'Missed the playoffs', opponent: other(cons), plays: true, title_hopes: false };
  const before = (losers || []).filter(m => has(m) && m.r < round);
  if (before.some(m => m.w == null)) return { ...base, stage: 'waiting', label: 'Consolation: next opponent not set yet', opponent: null, plays: true, title_hopes: false };
  // Without a losers bracket at all, Sleeper's own weekly pairing decides whether there is a game (plays: null).
  return { ...base, stage: 'missed', label: 'Missed the playoffs', opponent: null, plays: losers?.length ? false : null, title_hopes: false };
}

const ordinal = n => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;

/**
 * Last regular-season week: what a win or a loss guarantees, by trying every combination of results.
 * Teams level on wins are separated by points for only when the gap can no longer close; otherwise the tie is taken as
 * going either way, so 'in' and 'out' hold barring a large stat correction.
 * @param table [{ roster_id, wins, ties, pf }]  @param games [[a, b], ...]
 * @param live { [roster_id]: { points, done } } points so far this week, and whether every starter's game is over
 * @returns { win: 'in'|'out'|'open'|null, lose: same } (null = can no longer happen), or null when it can't be worked out
 */
const UNFINISHED_CUSHION = 10; // a player still on the field can lose points
const CORRECTION = 5;          // closer than this, a stat correction could still change the result
export function lastWeekStakes({ table, games, rosterId, spots, settings = {}, live = {} }) {
  if (settings.divisions || settings.league_average_match) return null; // seeding or records work differently
  if (!games.some(g => g.includes(rosterId)) || games.length > 12) return null;
  const state = id => live[id] || { points: 0, done: false };
  const pf = Object.fromEntries(table.map(t => [t.roster_id, (t.pf || 0) + state(t.roster_id).points]));
  const least = id => pf[id] - (state(id).done ? 0 : UNFINISHED_CUSHION);
  const beats = (a, b) => state(b).done && least(a) > pf[b] + CORRECTION; // a stays ahead of b on points for
  const out = {};
  for (const won of [true, false]) {
    let alwaysIn = true, alwaysOut = true, possible = false;
    for (let mask = 0; mask < 1 << games.length; mask++) {
      const w = Object.fromEntries(table.map(t => [t.roster_id, t.wins + (t.ties || 0) / 2]));
      let ok = true;
      games.forEach(([a, b], i) => {
        const winner = mask >> i & 1 ? a : b, loser = winner === a ? b : a;
        w[winner]++;
        if ((a === rosterId || b === rosterId) && (winner === rosterId) !== won) ok = false;
        if (state(a).done && state(b).done && state(loser).points > state(winner).points + CORRECTION) ok = false; // already decided
      });
      if (!ok) continue;
      possible = true;
      const others = table.filter(t => t.roster_id !== rosterId).map(t => t.roster_id);
      const ahead = others.filter(id => w[id] > w[rosterId]).length, level = others.filter(id => w[id] === w[rosterId]);
      if (ahead + level.filter(id => !beats(rosterId, id)).length >= spots) alwaysIn = false;
      if (ahead + level.filter(id => beats(id, rosterId)).length < spots) alwaysOut = false;
    }
    out[won ? 'win' : 'lose'] = !possible ? null : alwaysIn ? 'in' : alwaysOut ? 'out' : 'open';
  }
  return out;
}

/** @param odds { if_lose } from the simulation, so the sentence never contradicts the percentage beside it. */
export function stakesText(s, odds = {}) {
  if (!s) return null;
  const known = [s.win, s.lose].filter(Boolean);
  if (known.length && known.every(x => x === 'in')) return 'You have clinched a playoff spot.';
  if (known.length && known.every(x => x === 'out')) return 'You can no longer make the playoffs.';
  if (s.win === 'in') return `Win this week and you are in the playoffs${s.lose === 'out' ? '; lose and you are out'
    : odds.if_lose === 100 ? '; lose and you still got in every time in the simulation, though it is not settled yet'
      : '; lose and you need other results or points for to fall your way'}.`;
  return s.lose === 'out' ? 'You must win this week to have a chance at the playoffs, and you still need help.' : 'Your playoff spot also depends on other results this week.';
}
