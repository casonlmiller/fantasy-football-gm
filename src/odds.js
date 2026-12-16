// Chance to win a fantasy matchup, and the numbers behind the playoff simulation.
// Measured on real league seasons with tools/oddstest.mjs (see docs/improvement-log.md, round 14).

// How far apart two projected lineups really are: SD of one team's score around its projection, in leagues where a
// team scores about LEVEL points a week. Other scoring levels are scaled in proportion (not tested).
export const TEAM_SD = 25, LEVEL = 137;
// Later weeks: share of today's projected gap, and of the season-average gap (shrunk by games played), that carries over.
export const LATER = { proj: 0.4, history: 0.35, shrink: 4, persist: 10 };
const GAME_MS = 3.25 * 3600e3; // typical real-time length, used for how much of a live game is left

export function normalCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

/**
 * Where a lineup is heading this week.
 * @param players [{ value, actual, game_status: null|'live'|'final', kickoff, scored_at (when `actual` was read) }]
 * @returns { mean, left } expected final score, and the share of the projection still to be played
 */
export function teamOutlook(players, now = Date.now()) {
  let mean = 0, all = 0, rest = 0;
  for (const p of players) {
    if (!p) continue;
    const value = Math.max(0, p.value || 0), seen = Date.parse(p.scored_at), gone = (seen < now ? seen : now) - Date.parse(p.kickoff); // points and clock must match
    const left = p.game_status === 'final' ? 0 : p.game_status === 'live' ? (Number.isFinite(gone) ? Math.min(1, Math.max(0.02, 1 - gone / GAME_MS)) : 0.5) : 1;
    mean += (left < 1 ? p.actual || 0 : 0) + value * left;
    all += value; rest += value * left;
  }
  return { mean, left: all ? rest / all : 0 };
}

/** Chance that team a outscores team b, from two teamOutlook results. */
export function winChance(a, b, level = LEVEL) {
  const sd = TEAM_SD * (level / LEVEL) * Math.sqrt(a.left + b.left), gap = a.mean - b.mean;
  return sd ? normalCdf(gap / sd) : gap > 0 ? 1 : gap < 0 ? 0 : 0.5;
}
