// How often the higher-projected player actually scored more, by size of the projected edge.
// Measured, not modelled: `node tools/backtest.mjs 2025:18 2026:14` (PPR scoring, Sleeper/ESPN blend,
// every same-week pair of startable players who played; ties count half). Only bins with 300+ pairs are kept.
// The two seasons agreed within 3 percentage points in every RB/WR/TE bin.
export const TRACK_RECORD = {
  FLEX: [[0, 1, 52], [1, 2, 57], [2, 3, 61], [3, 5, 67], [5, 8, 74], [8, 12, 82], [12, null, 89]],
  QB: [[0, 1, 53], [1, 2, 55], [2, 3, 58], [3, 5, 62], [5, 8, 71], [8, null, 79]],
  K: [[0, 1, 51], [1, 2, 56], [2, null, 61]],
  DEF: [[0, 1, 54], [1, 2, 61], [2, 3, 69], [3, null, 74]],
};
export const TRACK_NOTE = 'Track record: every same-week pair of startable players who both played (so it ignores the risk that an injured player sits out), 2025 weeks 1-18 and 2026 weeks 1-14, PPR scoring, using the same Sleeper/ESPN average. It is what happened in the past, not a prediction for this game.';

// Likely range: the middle half of actual scores (25th to 75th percentile) for a given projection.
// [a, b] per position: a + b * projection, fitted by quantile regression on the same data.
// Fitted on 2025 alone, 46-49% of 2026 RB/WR/QB scores landed inside (44% TE, 50-53% K/DEF); the target is 50%.
// A player's own past volatility is deliberately not used: it did not predict how far he strayed from his projection.
export const LIKELY_RANGE = {
  QB: [[-5.5, 1], [7, 0.85]], RB: [[-2.5, 0.75], [1, 1.2]], WR: [[-3, 0.75], [-0.5, 1.35]], TE: [[-3, 0.8], [1.5, 1.2]], K: [[-0.5, 0.65], [4, 0.9]], DEF: [[-4.5, 1.05], [-1.5, 1.65]],
};
const MIN_PROJ = { K: 4, DEF: 3 };
export function likelyRange(pos, proj) {
  const fit = LIKELY_RANGE[pos];
  if (!fit || !(proj >= (MIN_PROJ[pos] ?? 5))) return null; // not fitted for smaller projections
  return fit.map(([a, b]) => Math.max(0, Math.round((a + b * proj) * 10) / 10));
}

// Coming weeks: which number best predicts a player's next four games? This week's projection beat the
// recent average at every position (2025 and 2026, see docs/improvement-log.md), so it is the outlook when
// there is one. Without it (bye, injury) the average is pulled toward the position's norm, because averages
// overstate hot and cold streaks; for K and DEF they carry almost no information.
const SHRINK = { QB: [12.4, 0.28], RB: [2.9, 0.75], WR: [2.2, 0.73], TE: [2, 0.69], K: [7.1, 0.15], DEF: [6.3, 0.07] };
// For QB, K and DEF a one-week gap also fades over the next games (matchups change): [intercept, slope, smallest
// projection it applies to]. RB/WR/TE slopes were 0.90-0.94, close enough to leave alone. The K slope is shaky
// (0.85 in 2025, about 0 in 2026).
const FADE = { QB: [8.2, 0.52, 10], K: [5.2, 0.38, 4], DEF: [2.2, 0.66, 3] };
export function outlook(pos, { proj, avg, games }) {
  if (proj > 0) { const f = FADE[pos]; return f && proj >= f[2] ? f[0] + f[1] * proj : proj; }
  if (avg == null) return 0;
  const s = SHRINK[pos];
  return s && games >= 3 && avg >= 5 ? s[0] + s[1] * avg : avg; // bench-level averages were not fitted
}

// How far players beat (+) or missed (-) their projection, on average, when a game-day flag applied, against others at
// their position without it: `node tools/flagtest.mjs 2025:18 2026:14`. Context only. Adding these to the projections
// changed which of two close players ranked higher in 6-9% of pairs and was right about half of those times.
export const FLAG_EFFECT = { high_total: 0.7, low_total: -0.8, weak_opponent: 1.3, wind: -1.2, rain: -0.8 };

const group = pos => (['RB', 'WR', 'TE'].includes(pos) ? 'FLEX' : pos);

/**
 * Track record for starting one player over another. Null when the pair was not tested
 * (different groups, e.g. QB vs WR) or either player has no real projection.
 */
export function trackRecord(start, bench) {
  if (!start?.has_proj || !bench?.has_proj || !(start.proj > 0) || !(bench.proj > 0)) return null;
  if (start.inj === 'Doubtful' || bench.inj === 'Doubtful') return null; // counted as 0, not by projection
  const g = group(start.pos), rows = g === group(bench.pos) ? TRACK_RECORD[g] : null;
  const edge = start.proj - bench.proj;
  if (!rows || edge < 0.05) return null;
  const [from, to, pct] = rows.find(([a, b]) => edge >= a && (b === null || edge < b));
  return { pct, from, to, label: pct < 55 ? 'Coin flip' : pct < 65 ? 'Slight edge' : pct < 75 ? 'Solid edge' : 'Strong edge' };
}
